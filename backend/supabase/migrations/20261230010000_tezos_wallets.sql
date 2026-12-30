BEGIN;
-- Tezos wallet proofs (tz1-tz4 personal accounts). Additive only: existing rows are not rewritten.
-- The backend keeps Tezos off (TEZOS_ENABLED) until Tezos rules and holdings checks ship.
ALTER TABLE public.user_wallets DROP CONSTRAINT user_wallets_address_check;
ALTER TABLE public.user_wallets ADD CONSTRAINT user_wallets_address_check CHECK (
 (wallet_type='evm' AND address ~ '^0x[a-fA-F0-9]{40}$') OR
 (wallet_type='bitcoin' AND (address ~ '^(bc1p[ac-hj-np-z02-9]{58}|bc1q[ac-hj-np-z02-9]{38})$' OR public.verifier_bitcoin_base58_valid(address) IS TRUE)) OR
 (wallet_type='solana' AND address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$') OR
 (wallet_type='tezos' AND address ~ '^tz[1-4][1-9A-HJ-NP-Za-km-z]{33}$'));
ALTER TABLE public.verifier_wallet_blocks DROP CONSTRAINT verifier_wallet_blocks_wallet_type_check;
ALTER TABLE public.verifier_wallet_blocks ADD CONSTRAINT verifier_wallet_blocks_wallet_type_check CHECK(wallet_type IN ('evm','bitcoin','solana','tezos'));
ALTER TABLE public.verifier_wallet_blocks DROP CONSTRAINT verifier_wallet_blocks_address_check;
ALTER TABLE public.verifier_wallet_blocks ADD CONSTRAINT verifier_wallet_blocks_address_check CHECK (
 (wallet_type='evm' AND address ~ '^0x[0-9a-f]{40}$') OR
 (wallet_type='bitcoin' AND (address ~ '^(bc1p[ac-hj-np-z02-9]{58}|bc1q[ac-hj-np-z02-9]{38})$' OR public.verifier_bitcoin_base58_valid(address) IS TRUE)) OR
 (wallet_type='solana' AND address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$') OR
 (wallet_type='tezos' AND address ~ '^tz[1-4][1-9A-HJ-NP-Za-km-z]{33}$'));
ALTER TABLE public.verifier_member_flows DROP CONSTRAINT verifier_member_flows_wallet_type_check;
ALTER TABLE public.verifier_member_flows ADD CONSTRAINT verifier_member_flows_wallet_type_check CHECK(wallet_type IN ('evm','bitcoin','solana','tezos'));
ALTER TABLE public.verifier_blocked_verification_attempts DROP CONSTRAINT verifier_blocked_verification_attempts_wallet_type_check;
ALTER TABLE public.verifier_blocked_verification_attempts ADD CONSTRAINT verifier_blocked_verification_attempts_wallet_type_check CHECK(wallet_type IN ('evm','bitcoin','solana','tezos'));

-- Tezos accounts are also Base58, so label them before the Solana fallback.
CREATE OR REPLACE FUNCTION public.verifier_portal_wallet_block(p_server text,p_actor text,p_address text,
 p_blocked boolean,p_reason text,p_request uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE prior public.verifier_wallet_blocks; replacement public.verifier_wallet_blocks;
 action public.verifier_portal_actions; total integer; action_kind text;
BEGIN
 IF p_blocked IS NULL THEN RAISE EXCEPTION 'Invalid restriction'; END IF;
 action_kind:=CASE WHEN p_blocked THEN 'wallet_block' ELSE 'wallet_unblock' END;
 p_reason:=nullif(btrim(p_reason),'');
 PERFORM pg_advisory_xact_lock(hashtextextended('member-wallet:'||p_address,0));
 SELECT * INTO action FROM public.verifier_portal_actions WHERE request_id=p_request;
 IF FOUND THEN
  IF action.server_id<>p_server OR action.actor_id<>p_actor OR action.kind<>action_kind
   OR coalesce(action.after_rule->>'address',action.before_rule->>'address') IS DISTINCT FROM p_address
   OR (p_blocked AND action.after_rule->>'reason' IS DISTINCT FROM p_reason)
  THEN RAISE EXCEPTION 'Request conflict'; END IF;
  SELECT count(*) INTO total FROM public.verifier_reconciliation_jobs WHERE action_id=action.id;
  RETURN jsonb_build_object('address',p_address,'blocked',p_blocked,'jobs',total,'action_id',action.id);
 END IF;
 SELECT * INTO prior FROM public.verifier_wallet_blocks WHERE server_id=p_server AND address=p_address FOR UPDATE;
 IF p_blocked THEN
  INSERT INTO public.verifier_wallet_blocks(server_id,address,wallet_type,reason,blocked_by)
  VALUES(p_server,p_address,CASE WHEN p_address LIKE '0x%' THEN 'evm' WHEN p_address LIKE 'bc1%' OR public.verifier_bitcoin_base58_valid(p_address) IS TRUE THEN 'bitcoin' WHEN p_address ~ '^tz[1-4][1-9A-HJ-NP-Za-km-z]{33}$' THEN 'tezos' ELSE 'solana' END,p_reason,p_actor)
  ON CONFLICT(server_id,address) DO UPDATE SET reason=excluded.reason,blocked_by=excluded.blocked_by,blocked_at=now()
  RETURNING * INTO replacement;
 ELSE
  DELETE FROM public.verifier_wallet_blocks WHERE server_id=p_server AND address=p_address;
 END IF;
 INSERT INTO public.verifier_portal_actions(server_id,actor_id,kind,before_rule,after_rule,request_id)
 VALUES(p_server,p_actor,action_kind,CASE WHEN prior.address IS NULL THEN jsonb_build_object('address',p_address) ELSE to_jsonb(prior) END,
  CASE WHEN p_blocked THEN to_jsonb(replacement) ELSE NULL END,p_request) RETURNING * INTO action;
 INSERT INTO public.verifier_reconciliation_jobs(action_id,server_id,user_id)
 SELECT action.id,p_server,user_id FROM public.user_wallets WHERE address=p_address;
 GET DIAGNOSTICS total=ROW_COUNT;
 RETURN jsonb_build_object('address',p_address,'blocked',p_blocked,'jobs',total,'action_id',action.id);
END $$;

NOTIFY pgrst,'reload schema';
COMMIT;
