-- 019_recovery_email_change.sql
-- Adds persisted recovery_email on app_security_settings and 2-stage change-email OTP support on pin_otp_codes

ALTER TABLE public.app_security_settings
  ADD COLUMN IF NOT EXISTS recovery_email TEXT,
  ADD COLUMN IF NOT EXISTS recovery_email_updated_at TIMESTAMPTZ;

ALTER TABLE public.pin_otp_codes
  ADD COLUMN IF NOT EXISTS target_email TEXT;

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  SELECT c.conname INTO v_conname
  FROM pg_constraint c
  JOIN pg_class t ON c.conrelid = t.oid
  JOIN pg_namespace n ON t.relnamespace = n.oid
  WHERE n.nspname = 'public'
    AND t.relname = 'pin_otp_codes'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%purpose%';

  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.pin_otp_codes DROP CONSTRAINT %I', v_conname);
  END IF;

  ALTER TABLE public.pin_otp_codes
    ADD CONSTRAINT pin_otp_codes_purpose_check
    CHECK (purpose IN ('reset_pin', 'change_pin', 'change_email_old', 'change_email_new'));
END $$;
