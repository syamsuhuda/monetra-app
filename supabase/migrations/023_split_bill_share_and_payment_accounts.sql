-- 023_split_bill_share_and_payment_accounts.sql
-- Idempotently adds:
-- 1. `split_bill_payload` JSONB on `public.chat_messages` so WhatsApp Split Bill share
--    buttons persist across app reloads/re-opens.
-- 2. `payment_accounts` JSONB on `public.users` to store up to 5 payment/e-wallet
--    accounts for automatic inclusion in WhatsApp billing footers.

ALTER TABLE public.chat_messages
    ADD COLUMN IF NOT EXISTS split_bill_payload JSONB NULL;

ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS payment_accounts JSONB NOT NULL DEFAULT '[]'::jsonb;
