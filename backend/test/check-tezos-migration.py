"""Rehearse Tezos wallet support using a private backup in disposable PostgreSQL.
Usage: python3 backend/test/check-tezos-migration.py BACKUP [GUARDED_SQL]
No remote database is changed. Existing application values must remain identical.
"""
from pathlib import Path
import hashlib
import os
import re
import subprocess
import sys
import time
import uuid

root = Path(__file__).resolve().parents[2]
backup = Path(sys.argv[1]).resolve()
migrations = root / "backend/supabase/migrations"
container = f"bouncer-tezos-{os.getpid()}"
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
        rows = sql(f"SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) FROM public.\"{table}\" t;")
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
    }
    applied = set()
    for name in sorted(p.name for p in migrations.glob("*.sql")):
        version = name.split("_")[0]
        if version in present and sql(present[version]).strip() != "t":
            sql("SET ROLE postgres;\n" + (migrations / name).read_text())
            applied.add(version)
    block_fn = "SELECT prosrc FROM pg_proc WHERE oid='public.verifier_portal_wallet_block(text,text,text,boolean,text,uuid)'::regprocedure;"
    block_before = sql(block_fn)
    before = fingerprints()
    if len(sys.argv) > 2:
        sql("SET ROLE postgres; CREATE SCHEMA IF NOT EXISTS supabase_migrations; "
            "CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations(version text PRIMARY KEY,name text,statements text[]); "
            "INSERT INTO supabase_migrations.schema_migrations(version) VALUES('20261208010000') ON CONFLICT DO NOTHING;")
        sql(Path(sys.argv[2]).read_text())
        assert sql("SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version='20261230010000';").strip() == "1"
        # The guard refuses a second run.
        assert rejected(Path(sys.argv[2]).read_text()), "Guarded migration ran twice"
    else:
        sql("SET ROLE postgres;\n" + (migrations / "20261230010000_tezos_wallets.sql").read_text())
    assert fingerprints() == before, "Existing application values changed"
    # The portal block function changes only by the new Tezos label.
    tezos_case = " WHEN p_address ~ '^tz[1-4][1-9A-HJ-NP-Za-km-z]{33}$' THEN 'tezos'"
    block_after = sql(block_fn)
    assert tezos_case in block_after and block_after.replace(tezos_case, "", 1) == block_before, "Block function differs beyond the Tezos label"

    server, request = "900000000000000001", lambda: str(uuid.uuid4())
    sql(f"SELECT public.verifier_portal_mutate_rule('{server}','admin','{request()}',NULL,'{{\"server_id\":\"{server}\",\"server_name\":\"Test\",\"channel_id\":\"verify\",\"channel_name\":\"verify\",\"role_id\":\"977777777777777779\",\"role_name\":\"Holder\",\"asset_type\":\"ethscription\",\"chain_id\":1,\"slug\":\"nakamingos\",\"min_items\":1}}'::jsonb);")
    # All four account types save as Tezos wallets through the normal proof function.
    for i, address in enumerate([TZ1, TZ2, TZ3, TZ4]):
        sql(f"SELECT public.verifier_link_verified_wallet('tezos-member-{i}','{address}','tezos',NULL,'{request()}','discord','{server}',NULL);")
    assert sql("SELECT count(*) FROM public.user_wallets WHERE wallet_type='tezos';").strip() == "4"
    # Contracts, tz5 and misspelt addresses stay out; Tezos addresses can't pose as another type.
    for bad in ["KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn", "tz5" + "a" * 33, "tz1short"]:
        assert rejected(f"SELECT public.verifier_link_verified_wallet('bad','{bad}','tezos',NULL,'{request()}','discord','{server}',NULL);"), bad
    assert rejected(f"INSERT INTO public.user_wallets(user_id,address,wallet_type) VALUES('pose','{TZ1}x','tezos');")
    # Existing wallet types still save.
    sql(f"SELECT public.verifier_link_verified_wallet('evm-member','0x{'ab' * 20}','evm',NULL,'{request()}','discord','{server}',NULL);")
    sql(f"SELECT public.verifier_link_verified_wallet('sol-member','So11111111111111111111111111111111111111112','solana',NULL,'{request()}','discord','{server}',NULL);")
    # The portal block labels Tezos accounts as Tezos, not Solana.
    sql(f"SELECT public.verifier_portal_wallet_block('{server}','900000000000000002','{TZ2}',true,'test','{request()}');")
    assert sql(f"SELECT wallet_type FROM public.verifier_wallet_blocks WHERE address='{TZ2}';").strip() == "tezos"
    sql(f"SELECT public.verifier_portal_wallet_block('{server}','900000000000000002','So11111111111111111111111111111111111111112',true,NULL,'{request()}');")
    assert sql("SELECT wallet_type FROM public.verifier_wallet_blocks WHERE address='So11111111111111111111111111111111111111112';").strip() == "solana"
    for table in ["verifier_member_flows", "verifier_blocked_verification_attempts"]:
        definition = sql(f"SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname='{table}_wallet_type_check';")
        assert "'tezos'" in definition and "'solana'" in definition, table
    print(f"PASS: preserved {len(before)} public tables after {len(applied)} later migrations; tz1-tz4 save, contracts/tz5/bad "
          "addresses refused, EVM and Solana unchanged, portal blocks label Tezos correctly", flush=True)
finally:
    run("docker", "stop", container)
    print("Disposable migration database removed", flush=True)
