-- 029_wave2_wallet_management_and_search_index.sql
-- Gelombang 2: Wallet Management (archive, default_wallet_id, partial unique indexes)
-- and Global Search acceleration (pg_trgm GIN index on transactions.description).
-- Idempotent migration: safe to run on production databases with live data.

-- 1. Ensure wallets archive & baseline columns exist
ALTER TABLE public.wallets
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ NULL;

-- Ensure users.default_wallet_id exists with safe ON DELETE SET NULL FK
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS default_wallet_id UUID NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_users_default_wallet'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT fk_users_default_wallet
      FOREIGN KEY (default_wallet_id)
      REFERENCES public.wallets(id)
      ON DELETE SET NULL;
  END IF;
END $$;

-- 2. Replace global (user_id, slug) unique constraint with partial unique indexes
--    so archived wallets never block creating or renaming active wallets with the same name/slug.
ALTER TABLE public.wallets
  DROP CONSTRAINT IF EXISTS uq_wallets_user_slug;

DROP INDEX IF EXISTS uq_wallets_user_slug;

CREATE UNIQUE INDEX IF NOT EXISTS uq_wallets_active_user_slug
  ON public.wallets (user_id, slug)
  WHERE is_archived = false;

CREATE UNIQUE INDEX IF NOT EXISTS uq_wallets_active_user_lower_name
  ON public.wallets (user_id, LOWER(TRIM(name)))
  WHERE is_archived = false;

-- 3. Enable pg_trgm and add partial GIN index for fast cross-month ILIKE '%keyword%' search
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_transactions_description_trgm
  ON public.transactions
  USING gin (description gin_trgm_ops)
  WHERE deleted_at IS NULL;
