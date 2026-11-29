-- =============================================================================
-- Migration 035: Banking-Grade Escalating PIN Lockout, Hard Lockout & Intrusion Alerts
-- =============================================================================
-- Upgrades PIN brute-force protection from simple fixed-cooldown (024) to a
-- 3-layer defense system:
--   1. Cumulative Exponential Backoff (anti slow brute-force):
--        Attempts 1-4   -> HTTP 401 (warning + remaining attempts)
--        Attempt  5     -> Level 1 Lockout:  5 minutes  (300s)  + Alert Level 1
--        Attempt 10     -> Level 2 Lockout: 15 minutes  (900s)  + Alert Level 2
--        Attempt 15     -> Level 3 Lockout: 60 minutes (3600s)  + Alert Level 3
--        Attempt 20     -> Level 4 HARD LOCKOUT (permanent PIN freeze until
--                          recovered via verified Passkey/WebAuthn or Email OTP)
--                          + Alert Level 4 (Critical)
--   2. Cumulative failed_pin_attempts is NEVER reset when temporary cooldown
--      expires; ONLY reset on valid PIN login, verified Passkey login, or
--      completed Reset PIN via Email OTP (`reset_pin_lockout_atomic`).
--   3. Anti-spam alert gating (`last_alert_level` + `should_send_alert`) and
--      row-level concurrency locking (`SELECT ... FOR UPDATE`).
-- =============================================================================

ALTER TABLE public.app_security_settings
  ADD COLUMN IF NOT EXISTS failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS pin_lockout_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_failed_pin_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS lockout_level INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_hard_locked BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hard_locked_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS last_failed_ip TEXT NULL,
  ADD COLUMN IF NOT EXISTS last_failed_user_agent TEXT NULL,
  ADD COLUMN IF NOT EXISTS last_alert_level INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_alert_sent_at TIMESTAMPTZ NULL;

-- Backfill lockout_level from legacy pin_lockout_count for existing rows if needed
UPDATE public.app_security_settings
SET lockout_level = LEAST(3, GREATEST(0, COALESCE(pin_lockout_count, 0)))
WHERE lockout_level = 0
  AND COALESCE(pin_lockout_count, 0) > 0
  AND is_hard_locked = false;

-- -----------------------------------------------------------------------------
-- RPC 1: check_pin_lockout_status(p_user_id TEXT)
-- Read-only authoritative check of PIN lockout & hard-lock state.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_pin_lockout_status(
  p_user_id TEXT
)
RETURNS TABLE (
  is_locked BOOLEAN,
  is_hard_locked BOOLEAN,
  lockout_level INTEGER,
  failed_attempts INTEGER,
  locked_until TIMESTAMPTZ,
  retry_after_seconds INTEGER,
  attempts_until_next_lockout INTEGER,
  attempts_until_hard_lock INTEGER,
  hard_locked_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_row public.app_security_settings%ROWTYPE;
  v_failed INTEGER := 0;
  v_level INTEGER := 0;
  v_mod INTEGER := 0;
BEGIN
  SELECT *
  INTO v_row
  FROM public.app_security_settings
  WHERE user_id = p_user_id;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT
      false,
      false,
      0,
      0,
      NULL::TIMESTAMPTZ,
      0,
      5,
      20,
      NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  v_failed := GREATEST(0, COALESCE(v_row.failed_pin_attempts, 0));
  v_level := GREATEST(0, COALESCE(v_row.lockout_level, 0));

  -- Priority 1: Hard Lockout (Level 4)
  IF COALESCE(v_row.is_hard_locked, false) THEN
    RETURN QUERY
    SELECT
      true,
      true,
      GREATEST(v_level, 4),
      v_failed,
      NULL::TIMESTAMPTZ,
      0,
      0,
      0,
      v_row.hard_locked_at;
    RETURN;
  END IF;

  -- Priority 2: Active Temporary Lockout (Level 1..3)
  IF v_row.pin_locked_until IS NOT NULL AND v_row.pin_locked_until > v_now THEN
    RETURN QUERY
    SELECT
      true,
      false,
      GREATEST(v_level, 1),
      v_failed,
      v_row.pin_locked_until,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_row.pin_locked_until - v_now)))::INTEGER),
      0,
      GREATEST(0, 20 - v_failed),
      NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Unlocked (including expired temporary lock: cumulative failed_attempts is preserved!)
  v_mod := v_failed % 5;

  RETURN QUERY
  SELECT
    false,
    false,
    v_level,
    v_failed,
    NULL::TIMESTAMPTZ,
    0,
    CASE WHEN v_failed >= 20 THEN 0 ELSE 5 - v_mod END,
    GREATEST(0, 20 - v_failed),
    NULL::TIMESTAMPTZ;
END;
$$;

-- -----------------------------------------------------------------------------
-- RPC 2: record_pin_failure_atomic(p_user_id TEXT, p_ip TEXT, p_user_agent TEXT)
-- Atomically records a failed PIN verification with SELECT ... FOR UPDATE.
-- - If already hard-locked or in active cooldown: does NOT increment counter
--   and returns should_send_alert = false (anti-spam).
-- - Otherwise increments cumulative failed_pin_attempts and applies exact
--   escalation ladder: 5 -> 5m (L1), 10 -> 15m (L2), 15 -> 60m (L3),
--   20 -> Hard Lockout (L4).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_pin_failure_atomic(
  p_user_id TEXT,
  p_ip TEXT DEFAULT NULL,
  p_user_agent TEXT DEFAULT NULL
)
RETURNS TABLE (
  is_locked BOOLEAN,
  is_hard_locked BOOLEAN,
  lockout_level INTEGER,
  failed_attempts INTEGER,
  locked_until TIMESTAMPTZ,
  retry_after_seconds INTEGER,
  attempts_until_next_lockout INTEGER,
  attempts_until_hard_lock INTEGER,
  should_send_alert BOOLEAN,
  alert_level INTEGER,
  hard_locked_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_row public.app_security_settings%ROWTYPE;
  v_failed INTEGER := 0;
  v_level INTEGER := 0;
  v_locked_until TIMESTAMPTZ := NULL;
  v_is_locked BOOLEAN := false;
  v_is_hard_locked BOOLEAN := false;
  v_hard_locked_at TIMESTAMPTZ := NULL;
  v_retry_seconds INTEGER := 0;
  v_attempts_next INTEGER := 5;
  v_attempts_hard INTEGER := 20;
  v_last_alert_level INTEGER := 0;
  v_should_alert BOOLEAN := false;
  v_alert_level INTEGER := 0;
  v_clean_ip TEXT := NULL;
  v_clean_ua TEXT := NULL;
BEGIN
  IF p_ip IS NOT NULL THEN
    v_clean_ip := LEFT(TRIM(REGEXP_REPLACE(p_ip, E'[\\x00-\\x1F\\x7F]', '', 'g')), 64);
    IF v_clean_ip = '' THEN v_clean_ip := NULL; END IF;
  END IF;

  IF p_user_agent IS NOT NULL THEN
    v_clean_ua := LEFT(TRIM(REGEXP_REPLACE(p_user_agent, E'[\\x00-\\x1F\\x7F]', ' ', 'g')), 160);
    IF v_clean_ua = '' THEN v_clean_ua := NULL; END IF;
  END IF;

  -- Ensure security row exists before taking row-level lock
  INSERT INTO public.app_security_settings (user_id, token_version, updated_at)
  VALUES (p_user_id, 1, v_now)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT *
  INTO v_row
  FROM public.app_security_settings
  WHERE user_id = p_user_id
  FOR UPDATE;

  v_failed := GREATEST(0, COALESCE(v_row.failed_pin_attempts, 0));
  v_level := GREATEST(0, COALESCE(v_row.lockout_level, 0));
  v_last_alert_level := GREATEST(0, COALESCE(v_row.last_alert_level, 0));

  -- Guard 1: Already hard-locked -> reject immediately, no counter increment, no alert spam
  IF COALESCE(v_row.is_hard_locked, false) THEN
    RETURN QUERY
    SELECT
      true,
      true,
      GREATEST(v_level, 4),
      v_failed,
      NULL::TIMESTAMPTZ,
      0,
      0,
      0,
      false,
      0,
      v_row.hard_locked_at;
    RETURN;
  END IF;

  -- Guard 2: Already in active temporary cooldown -> reject immediately, no counter increment, no alert spam
  IF v_row.pin_locked_until IS NOT NULL AND v_row.pin_locked_until > v_now THEN
    RETURN QUERY
    SELECT
      true,
      false,
      GREATEST(v_level, 1),
      v_failed,
      v_row.pin_locked_until,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_row.pin_locked_until - v_now)))::INTEGER),
      0,
      GREATEST(0, 20 - v_failed),
      false,
      0,
      NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Increment cumulative failed attempt counter (NEVER reset on expired cooldown)
  v_failed := v_failed + 1;

  IF v_failed >= 20 THEN
    -- Level 4: Permanent Hard Lockout
    v_level := 4;
    v_is_locked := true;
    v_is_hard_locked := true;
    v_hard_locked_at := v_now;
    v_locked_until := NULL;
    v_retry_seconds := 0;
    v_attempts_next := 0;
    v_attempts_hard := 0;
    IF v_last_alert_level < 4 THEN
      v_should_alert := true;
      v_alert_level := 4;
    END IF;
  ELSIF v_failed = 15 THEN
    -- Level 3: 60 minutes (3600s)
    v_level := 3;
    v_is_locked := true;
    v_is_hard_locked := false;
    v_locked_until := v_now + INTERVAL '60 minutes';
    v_retry_seconds := 3600;
    v_attempts_next := 0;
    v_attempts_hard := 5;
    IF v_last_alert_level < 3 THEN
      v_should_alert := true;
      v_alert_level := 3;
    END IF;
  ELSIF v_failed = 10 THEN
    -- Level 2: 15 minutes (900s)
    v_level := 2;
    v_is_locked := true;
    v_is_hard_locked := false;
    v_locked_until := v_now + INTERVAL '15 minutes';
    v_retry_seconds := 900;
    v_attempts_next := 0;
    v_attempts_hard := 10;
    IF v_last_alert_level < 2 THEN
      v_should_alert := true;
      v_alert_level := 2;
    END IF;
  ELSIF v_failed = 5 THEN
    -- Level 1: 5 minutes (300s)
    v_level := 1;
    v_is_locked := true;
    v_is_hard_locked := false;
    v_locked_until := v_now + INTERVAL '5 minutes';
    v_retry_seconds := 300;
    v_attempts_next := 0;
    v_attempts_hard := 15;
    IF v_last_alert_level < 1 THEN
      v_should_alert := true;
      v_alert_level := 1;
    END IF;
  ELSE
    -- Non-lockout warning attempt (1..4, 6..9, 11..14, 16..19)
    v_is_locked := false;
    v_is_hard_locked := false;
    v_locked_until := NULL;
    v_retry_seconds := 0;
    v_attempts_next := 5 - (v_failed % 5);
    v_attempts_hard := GREATEST(0, 20 - v_failed);
    v_should_alert := false;
    v_alert_level := 0;
  END IF;

  UPDATE public.app_security_settings
  SET
    failed_pin_attempts = v_failed,
    pin_locked_until = v_locked_until,
    pin_lockout_count = v_level,
    lockout_level = v_level,
    is_hard_locked = v_is_hard_locked,
    hard_locked_at = CASE WHEN v_is_hard_locked THEN v_hard_locked_at ELSE NULL END,
    last_failed_pin_at = v_now,
    last_failed_ip = COALESCE(v_clean_ip, last_failed_ip),
    last_failed_user_agent = COALESCE(v_clean_ua, last_failed_user_agent),
    last_alert_level = CASE WHEN v_should_alert THEN v_alert_level ELSE v_last_alert_level END,
    last_alert_sent_at = CASE WHEN v_should_alert THEN v_now ELSE last_alert_sent_at END,
    updated_at = v_now
  WHERE user_id = p_user_id;

  RETURN QUERY
  SELECT
    v_is_locked,
    v_is_hard_locked,
    v_level,
    v_failed,
    v_locked_until,
    v_retry_seconds,
    v_attempts_next,
    v_attempts_hard,
    v_should_alert,
    v_alert_level,
    v_hard_locked_at;
END;
$$;

-- -----------------------------------------------------------------------------
-- RPC 3: reset_pin_lockout_atomic(p_user_id TEXT)
-- Atomically clears all lockout counters, hard-lock flags, and alert state upon
-- valid PIN login, verified Passkey/WebAuthn login, or completed Email OTP PIN
-- reset. Returns whether the account was previously hard-locked so the caller
-- can emit a security recovery notification.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reset_pin_lockout_atomic(
  p_user_id TEXT
)
RETURNS TABLE (
  was_hard_locked BOOLEAN,
  previous_lockout_level INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_row public.app_security_settings%ROWTYPE;
  v_was_hard BOOLEAN := false;
  v_prev_level INTEGER := 0;
BEGIN
  SELECT *
  INTO v_row
  FROM public.app_security_settings
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 0;
    RETURN;
  END IF;

  v_was_hard := COALESCE(v_row.is_hard_locked, false);
  v_prev_level := GREATEST(0, COALESCE(v_row.lockout_level, 0));

  UPDATE public.app_security_settings
  SET
    failed_pin_attempts = 0,
    pin_locked_until = NULL,
    pin_lockout_count = 0,
    lockout_level = 0,
    is_hard_locked = false,
    hard_locked_at = NULL,
    last_failed_pin_at = NULL,
    last_alert_level = 0,
    last_alert_sent_at = NULL,
    updated_at = v_now
  WHERE user_id = p_user_id;

  RETURN QUERY SELECT v_was_hard, v_prev_level;
END;
$$;

-- -----------------------------------------------------------------------------
-- Backward-compatible wrappers for legacy 024 RPC names
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reset_pin_lockout(
  p_user_id TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.reset_pin_lockout_atomic(p_user_id);
END;
$$;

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
SET search_path = public, pg_temp
AS $$
DECLARE
  v_res RECORD;
BEGIN
  SELECT * INTO v_res FROM public.record_pin_failure_atomic(p_user_id, NULL, NULL);
  RETURN QUERY
  SELECT
    v_res.is_locked,
    v_res.failed_attempts,
    v_res.attempts_until_next_lockout,
    v_res.locked_until,
    v_res.retry_after_seconds,
    v_res.lockout_level;
END;
$$;

-- -----------------------------------------------------------------------------
-- Strict Privilege Hardening: service_role ONLY
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.check_pin_lockout_status(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_pin_lockout_status(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.record_pin_failure_atomic(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_pin_failure_atomic(TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.reset_pin_lockout_atomic(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_pin_lockout_atomic(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.reset_pin_lockout(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_pin_lockout(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.record_failed_pin_attempt(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_failed_pin_attempt(TEXT, INTEGER) TO service_role;
