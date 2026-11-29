-- 016_pin_security_and_otp.sql
-- App security settings (PBKDF2 PIN hash + token_version revocation) and email OTP codes

CREATE TABLE IF NOT EXISTS public.app_security_settings (
  user_id TEXT PRIMARY KEY,
  pin_hash TEXT,
  token_version INTEGER NOT NULL DEFAULT 1,
  pin_updated_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.app_security_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.pin_otp_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('reset_pin', 'change_pin')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pin_otp_codes_user_purpose_created
  ON public.pin_otp_codes (user_id, purpose, created_at DESC);

ALTER TABLE public.pin_otp_codes ENABLE ROW LEVEL SECURITY;
