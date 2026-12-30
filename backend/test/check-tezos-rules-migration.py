"""Rehearse Tezos NFT rules using a private backup in disposable PostgreSQL.
Usage: python3 backend/test/check-tezos-rules-migration.py BACKUP [GUARDED_SQL]
No remote database is changed. Existing application values must remain identical.
"""
from pathlib import Path
import hashlib
import os
import re
import subprocess
import sys
import time
import json
import uuid

root = Path(__file__).resolve().parents[2]
backup = Path(sys.argv[1]).resolve()
migrations = root / "backend/supabase/migrations"
container = f"bouncer-tezos-rules-{os.getpid()}"
error_log = Path("/tmp/bouncer-tezos-migration-error.private.log")
# Test-only addresses derived from the public BIP-39 test mnemonic and a fixed BLS key.
TZ1, TZ2, TZ3, TZ4 = ("tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL", "tz2V8sWp1WJGnFuWmCpcLVuGknMNWXE95bf4",
                      "tz3Z2ieN3G57rFR8G24pnL2u4FPisJhHxVrt", "tz4FjhGf11XiVwuP68qcNkrcdivQLEFooGxt")


def run(*args, **kwargs):
    result = subprocess.run(args, capture_output=True, **kwargs)
    if result.returncode:
        with os.fdopen(os.open(error_log, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as log:
            log.write(result.stderr)
        raise RuntimeError(f"Migration rehearsal failed; details in {error_log}")
    return result.stdout.decode()


def sql(source):
    return run("docker", "exec", "-i", container, "psql", "-X", "-U", "supabase_admin",
               "-d", "rehearsal", "-v", "ON_ERROR_STOP=1", "-qAt", input=source.encode())


def rejected(source):
    result = subprocess.run(["docker", "exec", "-i", container, "psql", "-X", "-U", "supabase_admin", "-d", "rehearsal",
                             "-v", "ON_ERROR_STOP=1", "-qAt"], input=source.encode(), capture_output=True)
    return result.returncode != 0


files = {name: (backup / f"{name}.sql").read_text() for name in ["roles", "schema", "data"]}
tables = re.findall(r'-- Data for Name: ([a-z_]+); Type: TABLE DATA; Schema: public;', files['data'])
if not {'user_wallets', 'verifier_wallet_blocks', 'verifier_member_flows'}.issubset(set(tables)):
    raise RuntimeError('Incomplete application backup')


def fingerprints():
    result = {}
    for table in tables:
        # The new column is NULL on every existing rule; compare everything else.
        rows = sql(f"SELECT coalesce(jsonb_agg(to_jsonb(t)-'tezos_criteria' ORDER BY (to_jsonb(t)-'tezos_criteria')::text),'[]'::jsonb) FROM public.\"{table}\" t;")
        result[table] = hashlib.sha256(rows.encode()).hexdigest()
    return result


run("docker", "run", "--rm", "--detach", "--pull=never", "--name", container,
    "--env", "POSTGRES_PASSWORD=disposable-audit-test", "public.ecr.aws/supabase/postgres:17.12.0.000")
try:
    for _ in range(45):
        ready = subprocess.run(["docker", "exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "supabase_admin"], capture_output=True)
        if ready.returncode == 0:
            break
        time.sleep(1)
    else:
        raise RuntimeError("Disposable PostgreSQL did not become ready")
    run("docker", "exec", container, "createdb", "-U", "supabase_admin", "--owner", "postgres", "rehearsal")
    sql("CREATE SCHEMA IF NOT EXISTS extensions; CREATE SCHEMA IF NOT EXISTS vault; CREATE PUBLICATION supabase_realtime;")
    # The dump also holds Supabase's own (empty) auth and storage tables; restore only application data.
    blocks = re.split(r'(?=^-- Data for Name: )', files["data"], flags=re.M)
    public_data = blocks[0] + "".join(b for b in blocks[1:] if "Schema: public;" in b.split("\n", 1)[0])
    sql(files["roles"] + "\n" + files["schema"] + "\nSET session_replication_role=replica;\n" + public_data)
    # Bring an older backup up to the release before this one; a newer backup already has these.
    present = {
        "20261208010000": "SELECT to_regclass('public.ordinal_inscription_numbers') IS NOT NULL;",
        "20261211010000": "SELECT to_regclass('public.ethscription_market_contracts') IS NOT NULL;",
        "20261212010000": "SELECT count(*)>0 FROM information_schema.columns WHERE table_schema='public' AND table_name='verifier_role_actions' AND column_name='restore_on_loss';",
        "20261230010000": "SELECT pg_get_constraintdef(oid) LIKE '%tezos%' FROM pg_constraint WHERE conname='user_wallets_address_check';",
    }
    applied = set()
    for name in sorted(p.name for p in migrations.glob("*.sql")):
        version = name.split("_")[0]
        if version in present and sql(present[version]).strip() != "t":
            sql("SET ROLE postgres;\n" + (migrations / name).read_text())
            applied.add(version)

    # Every replaced function must start exactly as production has it.
    def bodies(text):
        found = {}
        for match in re.finditer(r"CREATE (?:OR REPLACE )?FUNCTION public\.([a-z_]+)\(.*?AS \$\$(.*?)\$\$", text, re.S):
            found[match.group(1)] = match.group(2)
        return found
    target = bodies((migrations / "20261230020000_tezos_rules.sql").read_text())
    previous = {**bodies((migrations / "20261109060000_wallet_dormancy.sql").read_text()), **bodies((migrations / "20261118010000_counterparty_rules.sql").read_text())}
    replaced = [name for name in target if name != "verifier_tezos_criteria_valid"]
    assert len(replaced) == 6, replaced
    source = lambda name: sql(f"SELECT prosrc FROM pg_proc WHERE proname='{name}' AND pronamespace='public'::regnamespace;")
    for name in replaced:
        assert source(name) == previous[name] + "\n", f"{name} differs from production"
    before = fingerprints()
    if len(sys.argv) > 2:
        sql("SET ROLE postgres; CREATE SCHEMA IF NOT EXISTS supabase_migrations; "
            "CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations(version text PRIMARY KEY,name text,statements text[]); "
            "INSERT INTO supabase_migrations.schema_migrations(version) VALUES('20261230010000') ON CONFLICT DO NOTHING;")
        sql(Path(sys.argv[2]).read_text())
        assert sql("SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version='20261230020000';").strip() == "1"
        assert rejected(Path(sys.argv[2]).read_text()), "Guarded migration ran twice"
    else:
        sql("SET ROLE postgres;\n" + (migrations / "20261230020000_tezos_rules.sql").read_text())
    assert fingerprints() == before, "Existing application values changed"
    for name in replaced:
        assert source(name) == target[name] + "\n", f"{name} was not replaced"

    server, request = "900000000000000001", lambda: str(uuid.uuid4())
    dos, hen = "KT1CURMaenpEVhaw4wtzWh39pK1fk9fC3xEA", "KT1RJ6PbjHpwc3M5rw5s2Nbmefwbuwbdxton"
    def rule(criteria, role="977777777777777779", minimum=1, traits=None, **extra):
        fields = {"server_id": server, "server_name": "Test", "channel_id": "verify", "channel_name": "verify", "role_id": role,
                  "role_name": "Holder", "asset_type": "tezos_nft", "tezos_criteria": criteria, "chain_id": None, "min_items": minimum,
                  "trait_filter": traits, **extra}
        return json.dumps(fields).replace("'", "''")
    create = lambda after: sql(f"SELECT public.verifier_portal_mutate_rule('{server}','admin','{request()}',NULL,'{after}'::jsonb);")
    # Each scope saves: a contract, token IDs, an artist, an artist in one contract with traits.
    create(rule({"contract": dos}))
    create(rule({"contract": dos, "token_ids": ["1", "2", "10"]}))
    create(rule({"creator": TZ1}))
    create(rule({"creator": TZ1, "contract": hen}, traits={"operator": "OR", "conditions": [{"key": "Background", "value": "Blue"}]}))
    assert sql("SELECT count(*) FROM public.verifier_rules WHERE asset_type='tezos_nft';").strip() == "4"
    # Malformed scopes and fields from other rule types are refused.
    for bad in [rule({}), rule({"contract": dos, "creator": TZ1, "token_ids": ["1"]}), rule({"creator": TZ1, "token_ids": ["1"]}),
                rule({"contract": dos, "token_ids": ["2", "1"]}), rule({"contract": dos, "token_ids": ["1", "1"]}), rule({"contract": dos, "token_ids": []}),
                rule({"contract": dos, "token_ids": [1]}), rule({"contract": "KT1short"}), rule({"creator": "tz5" + "a" * 33}),
                rule({"creator": dos}), rule({"contract": TZ1}), rule({"contract": dos, "extra": 1}), rule({"contract": dos}, minimum=0),
                rule({"contract": dos}, minimum=None), rule({"contract": dos}, slug="dos"), rule({"contract": dos}, chain_id=1),
                rule({"contract": dos}, contract_address="0x" + "ab" * 20), rule({"contract": dos}, min_balance="1"),
                rule({"contract": dos}, solana_criteria={"kind": "collection"}), rule(None)]:
        assert rejected(f"SELECT public.verifier_portal_mutate_rule('{server}','admin','{request()}',NULL,'{bad}'::jsonb);"), bad
    # An identical Tezos rule for the same role is a duplicate; another role or scope is not.
    assert rejected(f"SELECT public.verifier_portal_mutate_rule('{server}','admin','{request()}',NULL,'{rule({'contract': dos})}'::jsonb);")
    create(rule({"contract": dos}, role="977777777777777780"))
    create(rule({"contract": hen}))
    # Edits keep the scope: the minimum can change, the contract can't.
    current = sql(f"SELECT to_jsonb(r) FROM public.verifier_rules r WHERE asset_type='tezos_nft' AND tezos_criteria='{{\"contract\":\"{hen}\"}}'::jsonb;").strip().replace("'", "''")
    edited = json.loads(current); edited["min_items"] = 3
    sql(f"SELECT public.verifier_portal_mutate_rule('{server}','admin','{request()}','{current}'::jsonb,'{json.dumps(edited).replace("'", "''")}'::jsonb);")
    current = sql(f"SELECT to_jsonb(r) FROM public.verifier_rules r WHERE asset_type='tezos_nft' AND tezos_criteria='{{\"contract\":\"{hen}\"}}'::jsonb;").strip().replace("'", "''")
    moved = json.loads(current); moved["tezos_criteria"] = {"contract": dos, "token_ids": ["5"]}
    assert rejected(f"SELECT public.verifier_portal_mutate_rule('{server}','admin','{request()}','{current}'::jsonb,'{json.dumps(moved).replace("'", "''")}'::jsonb);")
    assert sql(f"SELECT min_items FROM public.verifier_rules WHERE tezos_criteria='{{\"contract\":\"{hen}\"}}'::jsonb;").strip() == "3"
    # Tezos rules check Tezos wallets, and a Tezos wallet can be marked dormant and reactivated.
    assert sql("SELECT DISTINCT public.verifier_wallet_rule_network(to_jsonb(r)) FROM public.verifier_rules r WHERE asset_type='tezos_nft';").strip() == "tezos"
    assert sql("SELECT public.verifier_wallet_rule_network(to_jsonb(r)) FROM public.verifier_rules r WHERE asset_type='ethscription' LIMIT 1;").strip() == "ethereum"
    sql(f"SELECT public.verifier_link_verified_wallet('tezos-member','{TZ2}','tezos',NULL,'{request()}','discord','{server}',NULL);")
    rules = sql(f"SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.verifier_rules r WHERE server_id='{server}' AND asset_type='tezos_nft';").strip().replace("'", "''")
    proven = sql(f"SELECT last_verified_at FROM public.user_wallets WHERE address='{TZ2}';").strip()
    mark = lambda network: sql(f"SELECT public.verifier_mark_wallet_dormant('tezos-member','{server}','{TZ2}','{network}','{proven}'::timestamptz,'{rules}'::jsonb);").strip()
    assert mark("solana") == "f", "A Tezos wallet went dormant on the Solana network"
    assert mark("tezos") == "t"
    assert sql(f"SELECT network FROM public.verifier_wallet_dormancy WHERE address='{TZ2}';").strip() == "tezos"
    sql(f"SELECT public.verifier_reactivate_signed_wallet('tezos-member','{TZ2}','tezos','{server}',NULL);")
    assert sql(f"SELECT count(*) FROM public.verifier_wallet_dormancy WHERE address='{TZ2}';").strip() == "0"
    # Existing rule types still save.
    sql(f"SELECT public.verifier_portal_mutate_rule('{server}','admin','{request()}',NULL,'{{\"server_id\":\"{server}\",\"server_name\":\"Test\",\"channel_id\":\"verify\",\"channel_name\":\"verify\",\"role_id\":\"977777777777777781\",\"role_name\":\"Holder\",\"asset_type\":\"ethscription\",\"chain_id\":1,\"slug\":\"nakamingos\",\"min_items\":1}}'::jsonb);")
    print(f"PASS: preserved {len(before)} public tables after {len(applied)} earlier migrations; 6 functions replaced from their production "
          "versions; contract, token ID and artist rules save; bad scopes, duplicates and scope edits refused; Tezos dormancy works", flush=True)
finally:
    run("docker", "stop", container)
    print("Disposable migration database removed", flush=True)
