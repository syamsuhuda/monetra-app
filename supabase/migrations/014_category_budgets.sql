-- 014_category_budgets.sql
-- Monthly category budget limits per user (Tahap 2)

CREATE TABLE IF NOT EXISTS public.category_budgets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  category TEXT NOT NULL,
  monthly_limit BIGINT NOT NULL CHECK (monthly_limit > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_category_budgets_user_category UNIQUE (user_id, category)
);

CREATE INDEX IF NOT EXISTS idx_category_budgets_user_category
  ON public.category_budgets (user_id, category);

ALTER TABLE public.category_budgets ENABLE ROW LEVEL SECURITY;
