-- 024_pin_brute_force_lockout.sql
-- AUD-07: Persistent atomic PIN brute-force lockout on app_security_settings

ALTER TABLE public.app_security_settings
  ADD COLUMN IF NOT EXISTS failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS pin_lockout_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_failed_pin_at TIMESTAMPTZ NULL;

CREATE OR REPLACE FUNCTION public.record_failed_pin_attempt(
  p_user_id TEXT,
  p_max_attempts INTEGER DEFAULT 5
)
RETURNS TABLE (
  is_locked BOOLEAN,
  failed_attempts INTEGER,
  remaining_attempts INTEGER,
  locked_until TIMESTAMPTZ,
  retry_after_seconds INTEGER,
  lockout_count INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_max_attempts INTEGER := GREATEST(1, COALESCE(p_max_attempts, 5));
  v_failed INTEGER := 0;
  v_locked_until TIMESTAMPTZ := NULL;
  v_lockout_count INTEGER := 0;
  v_lock_minutes INTEGER := 15;
BEGIN
  -- Ensure row exists so row-level locking is deterministic even on first login failure
  INSERT INTO public.app_security_settings (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  -- Lock row exclusively to eliminate concurrent brute-force TOCTOU race conditions
  SELECT
    s.failed_pin_attempts,
    s.pin_locked_until,
    s.pin_lockout_count
  INTO
    v_failed,
    v_locked_until,
    v_lockout_count
  FROM public.app_security_settings AS s
  WHERE s.user_id = p_user_id
  FOR UPDATE;

  -- If already inside an active lockout window, do not increment counters further
  IF v_locked_until IS NOT NULL AND v_locked_until > v_now THEN
    RETURN QUERY SELECT
      TRUE,
      v_failed,
      0,
      v_locked_until,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_locked_until - v_now)))::INTEGER),
      v_lockout_count;
    RETURN;
  END IF;

  -- Previous lockout window expired: restart attempt counter from 0, retain lockout_count for escalation
  IF v_locked_until IS NOT NULL AND v_locked_until <= v_now THEN
    v_failed := 0;
    v_locked_until := NULL;
  END IF;

  v_failed := COALESCE(v_failed, 0) + 1;

  IF v_failed >= v_max_attempts THEN
    v_lockout_count := COALESCE(v_lockout_count, 0) + 1;
    IF v_lockout_count = 1 THEN
      v_lock_minutes := 15;
    ELSIF v_lockout_count = 2 THEN
      v_lock_minutes := 30;
    ELSE
      v_lock_minutes := 60;
    END IF;

    v_locked_until := v_now + make_interval(mins => v_lock_minutes);

    UPDATE public.app_security_settings
    SET
      failed_pin_attempts = 0,
      pin_locked_until = v_locked_until,
      pin_lockout_count = v_lockout_count,
      last_failed_pin_at = v_now,
      updated_at = v_now
    WHERE user_id = p_user_id;

    RETURN QUERY SELECT
      TRUE,
      v_max_attempts,
      0,
      v_locked_until,
      v_lock_minutes * 60,
      v_lockout_count;
    RETURN;
  END IF;

  UPDATE public.app_security_settings
  SET
    failed_pin_attempts = v_failed,
    pin_locked_until = NULL,
    last_failed_pin_at = v_now,
    updated_at = v_now
  WHERE user_id = p_user_id;

  RETURN QUERY SELECT
    FALSE,
    v_failed,
    GREATEST(0, v_max_attempts - v_failed),
    NULL::TIMESTAMPTZ,
    0,
    COALESCE(v_lockout_count, 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_pin_lockout(
  p_user_id TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.app_security_settings
  SET
    failed_pin_attempts = 0,
    pin_locked_until = NULL,
    pin_lockout_count = 0,
    last_failed_pin_at = NULL,
    updated_at = NOW()
  WHERE user_id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_failed_pin_attempt(TEXT, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_failed_pin_attempt(TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.reset_pin_lockout(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reset_pin_lockout(TEXT) TO service_role;
