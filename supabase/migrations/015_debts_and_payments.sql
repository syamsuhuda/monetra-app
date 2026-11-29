-- 015_debts_and_payments.sql
-- Two-way debts & receivables, atomic partial payments, and daily reminder tracking (Tahap 3)

-- 1. Debts table (payable = utang Bos, receivable = piutang ke Bos)
CREATE TABLE IF NOT EXISTS public.debts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'receivable' CHECK (direction IN ('payable', 'receivable')),
  counterparty_name TEXT NOT NULL,
  total_amount BIGINT NOT NULL CHECK (total_amount > 0),
  paid_amount BIGINT NOT NULL DEFAULT 0 CHECK (paid_amount >= 0 AND paid_amount <= total_amount),
  due_date DATE,
  last_reminded_date DATE,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'partial', 'paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_debts_user_direction_status_due
  ON public.debts (user_id, direction, status, due_date);

ALTER TABLE public.debts ENABLE ROW LEVEL SECURITY;

-- Backfill existing receivables idempotently so no prior split-bill data is lost
INSERT INTO public.debts (
  id,
  user_id,
  direction,
  counterparty_name,
  total_amount,
  paid_amount,
  note,
  status,
  created_at,
  updated_at
)
SELECT
  r.id,
  r.user_id::text,
  'receivable',
  r.debtor_name,
  GREATEST(ROUND(r.total_amount)::bigint, 1),
  LEAST(GREATEST(ROUND(r.paid_amount)::bigint, 0), GREATEST(ROUND(r.total_amount)::bigint, 1)),
  NULLIF(TRIM(CONCAT_WS(' - ', NULLIF(r.merchant, ''), NULLIF(r.items_summary, ''))), ''),
  CASE
    WHEN r.status = 'paid' OR ROUND(r.paid_amount)::bigint >= ROUND(r.total_amount)::bigint THEN 'paid'
    WHEN ROUND(r.paid_amount)::bigint > 0 THEN 'partial'
    ELSE 'unpaid'
  END,
  r.created_at,
  COALESCE(r.settled_at, r.created_at)
FROM public.receivables r
WHERE r.status IN ('unpaid', 'partial', 'paid')
ON CONFLICT (id) DO NOTHING;

-- 2. Debt payments table (installment history)
CREATE TABLE IF NOT EXISTS public.debt_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  debt_id UUID NOT NULL REFERENCES public.debts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  wallet_id UUID NOT NULL REFERENCES public.wallets(id) ON DELETE RESTRICT,
  amount BIGINT NOT NULL CHECK (amount > 0),
  idempotency_key TEXT,
  note TEXT,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_debt_payments_debt_paid_at
  ON public.debt_payments (debt_id, paid_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_debt_payments_user_idempotency
  ON public.debt_payments (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.debt_payments ENABLE ROW LEVEL SECURITY;

-- 3. Atomic RPC for partial/full debt payment (no double-counting into transactions/budgets)
CREATE OR REPLACE FUNCTION public.record_debt_payment_atomic(
  p_user_id TEXT,
  p_debt_id UUID,
  p_wallet_id UUID,
  p_amount BIGINT,
  p_note TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_key TEXT;
  v_existing_payment RECORD;
  v_debt RECORD;
  v_wallet RECORD;
  v_payment RECORD;
  v_updated_debt RECORD;
  v_new_balance BIGINT;
  v_remaining BIGINT;
  v_new_paid BIGINT;
  v_new_status TEXT;
BEGIN
  v_clean_key := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');

  -- Idempotency check
  IF v_clean_key IS NOT NULL THEN
    SELECT *
    INTO v_existing_payment
    FROM public.debt_payments
    WHERE user_id = p_user_id
      AND idempotency_key = v_clean_key
    LIMIT 1;

    IF FOUND THEN
      SELECT * INTO v_debt FROM public.debts WHERE id = v_existing_payment.debt_id;
      SELECT id, name, current_balance INTO v_wallet FROM public.wallets WHERE id = v_existing_payment.wallet_id;
      RETURN jsonb_build_object(
        'payment', to_jsonb(v_existing_payment),
        'debt', to_jsonb(v_debt),
        'walletId', v_existing_payment.wallet_id,
        'walletName', COALESCE(v_wallet.name, 'Dompet'),
        'updatedWalletBalance', COALESCE(v_wallet.current_balance, 0),
        'idempotentHit', true
      );
    END IF;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  -- Lock debt row
  SELECT *
  INTO v_debt
  FROM public.debts
  WHERE id = p_debt_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEBT_NOT_FOUND';
  END IF;

  IF v_debt.status = 'paid' OR v_debt.paid_amount >= v_debt.total_amount THEN
    RAISE EXCEPTION 'DEBT_ALREADY_PAID';
  END IF;

  v_remaining := v_debt.total_amount - v_debt.paid_amount;
  IF p_amount > v_remaining THEN
    RAISE EXCEPTION 'PAYMENT_EXCEEDS_REMAINING';
  END IF;

  -- Lock wallet row
  SELECT id, name, current_balance
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_wallet_id
    AND user_id::text = p_user_id
    AND is_archived = false
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  INSERT INTO public.debt_payments (
    debt_id,
    user_id,
    wallet_id,
    amount,
    idempotency_key,
    note
  )
  VALUES (
    p_debt_id,
    p_user_id,
    p_wallet_id,
    p_amount,
    v_clean_key,
    NULLIF(TRIM(COALESCE(p_note, '')), '')
  )
  RETURNING * INTO v_payment;

  v_new_paid := v_debt.paid_amount + p_amount;
  v_new_status := CASE
    WHEN v_new_paid >= v_debt.total_amount THEN 'paid'
    ELSE 'partial'
  END;

  UPDATE public.debts
  SET paid_amount = v_new_paid,
      status = v_new_status,
      updated_at = now()
  WHERE id = p_debt_id
    AND user_id = p_user_id
  RETURNING * INTO v_updated_debt;

  IF v_debt.direction = 'payable' THEN
    v_new_balance := v_wallet.current_balance - p_amount;
  ELSE
    v_new_balance := v_wallet.current_balance + p_amount;
  END IF;

  UPDATE public.wallets
  SET current_balance = v_new_balance
  WHERE id = p_wallet_id
    AND user_id::text = p_user_id;

  RETURN jsonb_build_object(
    'payment', to_jsonb(v_payment),
    'debt', to_jsonb(v_updated_debt),
    'walletId', v_wallet.id,
    'walletName', v_wallet.name,
    'updatedWalletBalance', v_new_balance,
    'idempotentHit', false
  );
END;
$$;
