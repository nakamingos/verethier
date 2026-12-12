-- Restore-on-loss checks for 20261212010000_role_action_restore_on_loss.sql.
-- Run after the migration in a disposable database with the role-action tables.
DO $$
DECLARE s text:='111111111111111111'; actor text:='222222222222222222';
 t text:='333333333333333333'; w text:='444444444444444444'; r jsonb; stamp timestamptz; n int;
BEGIN
 -- Older callers (no p_restore) still work and default to off.
 PERFORM public.verifier_portal_role_action(s,actor,t,ARRAY[w],NULL,gen_random_uuid());
 IF (SELECT restore_on_loss FROM verifier_role_actions WHERE trigger_role_id=t) THEN RAISE EXCEPTION 'default not off'; END IF;
 INSERT INTO verifier_user_roles(server_id,user_id,role_id,status) VALUES(s,'off',t,'active');
 DELETE FROM verifier_reconciliation_jobs;
 UPDATE verifier_user_roles SET status='revoked' WHERE user_id='off';
 IF EXISTS(SELECT 1 FROM verifier_reconciliation_jobs) THEN RAISE EXCEPTION 'queued loss while off'; END IF;
 -- Turn it on.
 SELECT updated_at INTO stamp FROM verifier_role_actions WHERE trigger_role_id=t;
 r:=public.verifier_portal_role_action(s,actor,t,ARRAY[w],stamp,'00000000-0000-0000-0000-000000000001',true);
 IF NOT (SELECT restore_on_loss FROM verifier_role_actions WHERE trigger_role_id=t) THEN RAISE EXCEPTION 'not saved'; END IF;
 IF NOT (SELECT (after_rule->>'restore_on_loss')::boolean FROM verifier_portal_actions WHERE request_id='00000000-0000-0000-0000-000000000001') THEN RAISE EXCEPTION 'audit missing setting'; END IF;
 -- Replay is idempotent; a replay with a different setting conflicts.
 PERFORM public.verifier_portal_role_action(s,actor,t,ARRAY[w],stamp,'00000000-0000-0000-0000-000000000001',true);
 BEGIN
  PERFORM public.verifier_portal_role_action(s,actor,t,ARRAY[w],stamp,'00000000-0000-0000-0000-000000000001',false);
  RAISE EXCEPTION 'conflict accepted';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM='conflict accepted' THEN RAISE; END IF; END;
 -- A NULL setting keeps the saved value.
 SELECT updated_at INTO stamp FROM verifier_role_actions WHERE trigger_role_id=t;
 PERFORM public.verifier_portal_role_action(s,actor,t,ARRAY[w],stamp,gen_random_uuid(),NULL);
 IF NOT (SELECT restore_on_loss FROM verifier_role_actions WHERE trigger_role_id=t) THEN RAISE EXCEPTION 'NULL cleared setting'; END IF;
 -- Losing an active trigger queues one job; other updates do not.
 INSERT INTO verifier_user_roles(server_id,user_id,role_id,status) VALUES(s,'lily',t,'active'),(s,'lily','999999999999999999','active');
 DELETE FROM verifier_reconciliation_jobs;
 UPDATE verifier_user_roles SET status='revoked' WHERE user_id='lily';
 SELECT count(*) INTO n FROM verifier_reconciliation_jobs WHERE user_id='lily' AND role_action_role_id=t AND action_id IS NULL;
 IF n<>1 OR (SELECT count(*) FROM verifier_reconciliation_jobs)<>1 THEN RAISE EXCEPTION 'loss job count %',n; END IF;
 UPDATE verifier_reconciliation_jobs SET status='completed';
 UPDATE verifier_user_roles SET updated_at=now() WHERE user_id='lily';
 IF (SELECT count(*) FROM verifier_reconciliation_jobs)<>1 THEN RAISE EXCEPTION 'revoked-to-revoked queued'; END IF;
 -- Re-granting still queues removal.
 UPDATE verifier_user_roles SET status='active' WHERE user_id='lily' AND role_id=t;
 IF (SELECT count(*) FROM verifier_reconciliation_jobs WHERE status='pending')<>1 THEN RAISE EXCEPTION 'grant not queued'; END IF;
 -- Turn it off explicitly.
 SELECT updated_at INTO stamp FROM verifier_role_actions WHERE trigger_role_id=t;
 PERFORM public.verifier_portal_role_action(s,actor,t,ARRAY[w],stamp,gen_random_uuid(),false);
 IF (SELECT restore_on_loss FROM verifier_role_actions WHERE trigger_role_id=t) THEN RAISE EXCEPTION 'not cleared'; END IF;
 IF has_function_privilege('anon','public.verifier_portal_role_action(text,text,text,text[],timestamptz,uuid,boolean)','EXECUTE')
  OR has_function_privilege('authenticated','public.verifier_portal_role_action(text,text,text,text[],timestamptz,uuid,boolean)','EXECUTE')
  OR NOT has_function_privilege('service_role','public.verifier_portal_role_action(text,text,text,text[],timestamptz,uuid,boolean)','EXECUTE')
 THEN RAISE EXCEPTION 'grants wrong'; END IF;
 IF EXISTS(SELECT 1 FROM pg_proc WHERE proname='verifier_portal_role_action' AND pronargs=6) THEN RAISE EXCEPTION 'old overload kept'; END IF;
 RAISE NOTICE 'restore-on-loss checks passed';
END $$;
