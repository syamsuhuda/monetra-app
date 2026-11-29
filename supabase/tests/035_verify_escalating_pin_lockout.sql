-- =============================================================================
-- Non-Destructive SQL Verification Script for Migration 035
-- (Escalating PIN Lockout, Hard Lockout & Anti-Spam Intrusion Alert Gating)
-- =============================================================================
-- Safe to run in Supabase SQL Editor: wraps all writes in BEGIN ... ROLLBACK.
-- =============================================================================

BEGIN;

DO $$
DECLARE
  v_test_user TEXT := 'verify-035-lockout-' || gen_random_uuid()::TEXT;
  v_rec RECORD;
  v_status RECORD;
  v_reset RECORD;
  v_i INTEGER;
  v_func_name TEXT;
  v_proconfig TEXT[];
  v_anon_exec BOOLEAN;
  v_auth_exec BOOLEAN;
BEGIN
  -- 1. Initial status for fresh user must be unlocked with 5 until next / 20 until hard lock
  SELECT * INTO v_status FROM public.check_pin_lockout_status(v_test_user);
  IF v_status.is_locked OR v_status.is_hard_locked OR v_status.lockout_level <> 0
     OR v_status.attempts_until_next_lockout <> 5 OR v_status.attempts_until_hard_lock <> 20 THEN
    RAISE EXCEPTION 'FAIL [1]: Unexpected initial lockout status: %', v_status;
  END IF;

  -- 2. Failures 1..4 -> unlocked, should_send_alert = false, remaining 4..1
  FOR v_i IN 1..4 LOOP
    SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.10', 'TestAgent/1.0');
    IF v_rec.is_locked OR v_rec.is_hard_locked OR v_rec.should_send_alert THEN
      RAISE EXCEPTION 'FAIL [2]: Failure % should not lock or alert: %', v_i, v_rec;
    END IF;
    IF v_rec.failed_attempts <> v_i OR v_rec.attempts_until_next_lockout <> (5 - v_i)
       OR v_rec.attempts_until_hard_lock <> (20 - v_i) THEN
      RAISE EXCEPTION 'FAIL [2]: Wrong counters at failure %: %', v_i, v_rec;
    END IF;
  END LOOP;

  -- 3. Failure 5 -> Level 1 (5 minutes = 300s), should_send_alert = true, alert_level = 1
  SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.10', 'TestAgent/1.0');
  IF NOT v_rec.is_locked OR v_rec.is_hard_locked OR v_rec.lockout_level <> 1
     OR v_rec.retry_after_seconds <> 300 OR NOT v_rec.should_send_alert OR v_rec.alert_level <> 1 THEN
    RAISE EXCEPTION 'FAIL [3]: Failure 5 expected Level 1 (300s + alert), got: %', v_rec;
  END IF;

  -- 3b. Spam attempt during active Level 1 cooldown -> does NOT increment, should_send_alert = false
  SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.11', 'SpamBot/1.0');
  IF NOT v_rec.is_locked OR v_rec.failed_attempts <> 5 OR v_rec.should_send_alert THEN
    RAISE EXCEPTION 'FAIL [3b]: Active cooldown spam must not increment or alert: %', v_rec;
  END IF;

  -- 4. Expire Level 1 cooldown; failures 6..9 keep cumulative count; failure 10 -> Level 2 (15m = 900s)
  UPDATE public.app_security_settings
  SET pin_locked_until = now() - INTERVAL '1 second'
  WHERE user_id = v_test_user;

  FOR v_i IN 6..9 LOOP
    SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.10', 'TestAgent/1.0');
    IF v_rec.is_locked OR v_rec.should_send_alert OR v_rec.failed_attempts <> v_i THEN
      RAISE EXCEPTION 'FAIL [4]: Failure % unexpected state: %', v_i, v_rec;
    END IF;
  END LOOP;

  SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.10', 'TestAgent/1.0');
  IF NOT v_rec.is_locked OR v_rec.is_hard_locked OR v_rec.lockout_level <> 2
     OR v_rec.retry_after_seconds <> 900 OR NOT v_rec.should_send_alert OR v_rec.alert_level <> 2 THEN
    RAISE EXCEPTION 'FAIL [4b]: Failure 10 expected Level 2 (900s + alert), got: %', v_rec;
  END IF;

  -- 5. Expire Level 2 cooldown; failures 11..14; failure 15 -> Level 3 (60m = 3600s)
  UPDATE public.app_security_settings
  SET pin_locked_until = now() - INTERVAL '1 second'
  WHERE user_id = v_test_user;

  FOR v_i IN 11..14 LOOP
    SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.10', 'TestAgent/1.0');
    IF v_rec.is_locked OR v_rec.should_send_alert OR v_rec.failed_attempts <> v_i THEN
      RAISE EXCEPTION 'FAIL [5]: Failure % unexpected state: %', v_i, v_rec;
    END IF;
  END LOOP;

  SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.10', 'TestAgent/1.0');
  IF NOT v_rec.is_locked OR v_rec.is_hard_locked OR v_rec.lockout_level <> 3
     OR v_rec.retry_after_seconds <> 3600 OR NOT v_rec.should_send_alert OR v_rec.alert_level <> 3 THEN
    RAISE EXCEPTION 'FAIL [5b]: Failure 15 expected Level 3 (3600s + alert), got: %', v_rec;
  END IF;

  -- 6. Expire Level 3 cooldown; failures 16..19; failure 20 -> Level 4 HARD LOCKOUT
  UPDATE public.app_security_settings
  SET pin_locked_until = now() - INTERVAL '1 second'
  WHERE user_id = v_test_user;

  FOR v_i IN 16..19 LOOP
    SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.10', 'TestAgent/1.0');
    IF v_rec.is_locked OR v_rec.should_send_alert OR v_rec.failed_attempts <> v_i THEN
      RAISE EXCEPTION 'FAIL [6]: Failure % unexpected state: %', v_i, v_rec;
    END IF;
  END LOOP;

  SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.10', 'TestAgent/1.0');
  IF NOT v_rec.is_locked OR NOT v_rec.is_hard_locked OR v_rec.lockout_level <> 4
     OR v_rec.locked_until IS NOT NULL OR v_rec.hard_locked_at IS NULL
     OR NOT v_rec.should_send_alert OR v_rec.alert_level <> 4 THEN
    RAISE EXCEPTION 'FAIL [6b]: Failure 20 expected Level 4 HARD LOCKOUT, got: %', v_rec;
  END IF;

  -- 7. Repeated attempt while hard-locked -> stays hard-locked, counter stays 20, should_send_alert = false (anti-spam)
  SELECT * INTO v_rec FROM public.record_pin_failure_atomic(v_test_user, '203.0.113.99', 'SpamBot/2.0');
  IF NOT v_rec.is_hard_locked OR v_rec.failed_attempts <> 20 OR v_rec.should_send_alert THEN
    RAISE EXCEPTION 'FAIL [7]: Spam while hard-locked must not increment or re-alert: %', v_rec;
  END IF;

  -- Verify check_pin_lockout_status reports hard lock
  SELECT * INTO v_status FROM public.check_pin_lockout_status(v_test_user);
  IF NOT v_status.is_locked OR NOT v_status.is_hard_locked OR v_status.lockout_level <> 4 THEN
    RAISE EXCEPTION 'FAIL [7b]: check_pin_lockout_status did not report hard lock: %', v_status;
  END IF;

  -- 8. reset_pin_lockout_atomic clears all flags/counters and reports was_hard_locked = true
  SELECT * INTO v_reset FROM public.reset_pin_lockout_atomic(v_test_user);
  IF NOT v_reset.was_hard_locked OR v_reset.previous_lockout_level <> 4 THEN
    RAISE EXCEPTION 'FAIL [8]: reset_pin_lockout_atomic returned wrong previous state: %', v_reset;
  END IF;

  SELECT * INTO v_status FROM public.check_pin_lockout_status(v_test_user);
  IF v_status.is_locked OR v_status.is_hard_locked OR v_status.lockout_level <> 0
     OR v_status.failed_attempts <> 0 OR v_status.attempts_until_next_lockout <> 5
     OR v_status.attempts_until_hard_lock <> 20 THEN
    RAISE EXCEPTION 'FAIL [8b]: Post-reset status not completely clean: %', v_status;
  END IF;

  -- 9. Verify SECURITY DEFINER search_path & privilege revocation on all 035 RPCs
  FOREACH v_func_name IN ARRAY ARRAY[
    'public.check_pin_lockout_status(text)',
    'public.record_pin_failure_atomic(text,text,text)',
    'public.reset_pin_lockout_atomic(text)',
    'public.reset_pin_lockout(text)',
    'public.record_failed_pin_attempt(text,integer)'
  ] LOOP
    SELECT proconfig INTO v_proconfig
    FROM pg_proc
    WHERE oid = v_func_name::regprocedure;

    IF v_proconfig IS NULL OR NOT ('search_path=public, pg_temp' = ANY(v_proconfig)) THEN
      RAISE EXCEPTION 'FAIL [9]: % missing search_path=public, pg_temp (proconfig=%)', v_func_name, v_proconfig;
    END IF;

    SELECT
      has_function_privilege('anon', v_func_name, 'EXECUTE'),
      has_function_privilege('authenticated', v_func_name, 'EXECUTE')
    INTO v_anon_exec, v_auth_exec;

    IF v_anon_exec OR v_auth_exec THEN
      RAISE EXCEPTION 'FAIL [9b]: % executable by anon (%) or authenticated (%)', v_func_name, v_anon_exec, v_auth_exec;
    END IF;
  END LOOP;

  RAISE NOTICE 'PASS: All Migration 035 escalating PIN lockout, hard-lock, anti-spam & security checks succeeded!';
END;
$$;

ROLLBACK;
