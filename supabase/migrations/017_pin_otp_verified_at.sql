-- 017_pin_otp_verified_at.sql
-- Adds verified_at timestamp column to pin_otp_codes for 3-step OTP verification flow

ALTER TABLE public.pin_otp_codes
  ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
