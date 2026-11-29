-- 012_pending_balance_adjustments.sql
-- Stores mandatory user confirmation sessions before applying direct wallet balance changes

CREATE TABLE IF NOT EXISTS public.pending_balance_adjustments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL,
    changes JSONB NOT NULL,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pending_balance_adj_user_status
    ON public.pending_balance_adjustments (user_id, status, created_at DESC);

ALTER TABLE public.pending_balance_adjustments ENABLE ROW LEVEL SECURITY;
