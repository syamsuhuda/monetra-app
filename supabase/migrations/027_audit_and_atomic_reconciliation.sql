-- 027_audit_and_atomic_reconciliation.sql
-- 4-Layer Fast Audit & Ledger-First Atomic Reconciliation System
-- Idempotent migration: safe to re-run without damaging existing data.

-- 1. Reinforce transactions.type CHECK constraint to guarantee 'adjustment' support
DO $$
DECLARE
  v_constraint_name TEXT;
BEGIN
  FOR v_constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.transactions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%type%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.transactions DROP CONSTRAINT IF EXISTS %I',
      v_constraint_name
    );
  END LOOP;

  ALTER TABLE public.transactions
    ADD CONSTRAINT transactions_type_check
    CHECK (type IN ('expense', 'income', 'transfer', 'adjustment'));
END $$;

-- 2. Add signed_delta (exact signed effect for 'adjustment') & optional target_wallet_id on transactions
ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS signed_delta BIGINT NULL,
  ADD COLUMN IF NOT EXISTS target_wallet_id UUID NULL REFERENCES public.wallets(id) ON DELETE SET NULL;

-- 3. Add last_reconciled_at & one-time ledger baseline marker on wallets
ALTER TABLE public.wallets
  ADD COLUMN IF NOT EXISTS last_reconciled_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS ledger_baseline_synced BOOLEAN NOT NULL DEFAULT false;

-- 4. Create wallet_reconciliations audit & checkpoint table
CREATE TABLE IF NOT EXISTS public.wallet_reconciliations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.wallets(id) ON DELETE CASCADE,
  recorded_balance NUMERIC NOT NULL,
  actual_balance NUMERIC NOT NULL,
  delta NUMERIC NOT NULL,
  resolution_type TEXT NOT NULL CHECK (
    resolution_type IN ('matched', 'adjustment', 'recorded_mutation', 'cache_repair')
  ),
  adjustment_transaction_id UUID NULL REFERENCES public.transactions(id) ON DELETE SET NULL,
  note TEXT NULL,
  idempotency_key TEXT NULL,
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wallet_reconciliations_user_account_time
  ON public.wallet_reconciliations (user_id, account_id, reconciled_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_reconciliations_user_time
  ON public.wallet_reconciliations (user_id, reconciled_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_reconciliations_user_idempotency
  ON public.wallet_reconciliations (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.wallet_reconciliations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "wallet_reconciliations_own" ON public.wallet_reconciliations;
CREATE POLICY "wallet_reconciliations_own" ON public.wallet_reconciliations
  FOR ALL USING (auth.uid() = user_id);

-- 5. Helper function: deterministic net ledger delta for a single wallet
CREATE OR REPLACE FUNCTION public.compute_wallet_ledger_net(
  p_user_id UUID,
  p_wallet_id UUID
)
RETURNS BIGINT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    COALESCE((
      SELECT SUM(
        CASE
          WHEN t.type = 'income' AND t.wallet_id = p_wallet_id THEN t.amount
          WHEN t.type = 'expense' AND t.wallet_id = p_wallet_id THEN -t.amount
          WHEN t.type = 'transfer' AND t.wallet_id = p_wallet_id THEN -t.amount
          WHEN t.type = 'transfer' AND t.target_wallet_id = p_wallet_id THEN t.amount
          WHEN t.type = 'adjustment' AND t.wallet_id = p_wallet_id THEN
            COALESCE(
              t.signed_delta,
              CASE
                WHEN t.description LIKE '%(+Rp%' THEN t.amount
                WHEN t.description LIKE '%(-Rp%' THEN -t.amount
                ELSE 0
              END
            )
          ELSE 0
        END
      )::BIGINT
      FROM public.transactions t
      WHERE t.user_id = p_user_id
        AND t.deleted_at IS NULL
        AND (t.wallet_id = p_wallet_id OR t.target_wallet_id = p_wallet_id)
    ), 0)
    + COALESCE((
      SELECT SUM(
        CASE
          WHEN d.direction = 'payable' THEN d.total_amount
          WHEN d.direction = 'receivable' THEN -d.total_amount
          ELSE 0
        END
      )::BIGINT
      FROM public.debts d
      WHERE d.user_id = p_user_id::text
        AND d.affects_wallet = true
        AND d.source_wallet_id = p_wallet_id
    ), 0)
    + COALESCE((
      SELECT SUM(
        CASE
          WHEN d.direction = 'payable' THEN -dp.amount
          WHEN d.direction = 'receivable' THEN dp.amount
          ELSE 0
        END
      )::BIGINT
      FROM public.debt_payments dp
      JOIN public.debts d ON d.id = dp.debt_id
      WHERE dp.user_id = p_user_id::text
        AND dp.wallet_id = p_wallet_id
    ), 0);
$$;

-- 6. Safe one-time backfill for existing wallets so legacy histories never trigger false-positive drift
DO $$
DECLARE
  v_wallet RECORD;
  v_net BIGINT;
BEGIN
  FOR v_wallet IN
    SELECT id, user_id, current_balance
    FROM public.wallets
    WHERE ledger_baseline_synced = false
  LOOP
    v_net := public.compute_wallet_ledger_net(v_wallet.user_id, v_wallet.id);
    UPDATE public.wallets
    SET initial_balance = v_wallet.current_balance - v_net,
        ledger_baseline_synced = true
    WHERE id = v_wallet.id;
  END LOOP;
END $$;

-- 7. Atomic RPC: reconcile_account_balance_atomic
CREATE OR REPLACE FUNCTION public.reconcile_account_balance_atomic(
  p_user_id UUID,
  p_account_id UUID,
  p_actual_balance BIGINT,
  p_resolution_type TEXT DEFAULT 'adjustment',
  p_category_id UUID DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_clean_key TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
  v_clean_note TEXT := NULLIF(TRIM(COALESCE(p_note, '')), '');
  v_existing RECORD;
  v_wallet RECORD;
  v_delta BIGINT;
  v_effective_resolution TEXT;
  v_tx_type TEXT;
  v_cat_id UUID;
  v_tx_id UUID := NULL;
  v_desc TEXT;
  v_reconcile_id UUID;
BEGIN
  IF p_actual_balance IS NULL THEN
    RAISE EXCEPTION 'INVALID_ACTUAL_BALANCE';
  END IF;

  IF p_resolution_type NOT IN ('matched', 'adjustment', 'recorded_mutation') THEN
    RAISE EXCEPTION 'INVALID_RESOLUTION_TYPE';
  END IF;

  -- Lock target wallet row exclusively first (also prevents concurrent idempotency races per wallet)
  SELECT id, name, current_balance
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_account_id
    AND user_id = p_user_id
    AND is_archived = false
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  -- Idempotency check: if this key already succeeded for this user, replay cleanly without double mutation
  IF v_clean_key IS NOT NULL THEN
    SELECT r.*, w.name AS wallet_name
    INTO v_existing
    FROM public.wallet_reconciliations r
    JOIN public.wallets w ON w.id = r.account_id
    WHERE r.user_id = p_user_id
      AND r.idempotency_key = v_clean_key
    LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'reconciliationId', v_existing.id,
        'accountId', v_existing.account_id,
        'accountName', v_existing.wallet_name,
        'recordedBalance', v_existing.recorded_balance::BIGINT,
        'actualBalance', v_existing.actual_balance::BIGINT,
        'delta', v_existing.delta::BIGINT,
        'resolutionType', v_existing.resolution_type,
        'transactionId', v_existing.adjustment_transaction_id,
        'reconciledAt', v_existing.reconciled_at,
        'idempotentReplay', true
      );
    END IF;
  END IF;

  -- Authoritative delta computed directly from locked DB balance
  v_delta := p_actual_balance - v_wallet.current_balance;

  IF v_delta = 0 THEN
    v_effective_resolution := 'matched';

    UPDATE public.wallets
    SET last_reconciled_at = v_now
    WHERE id = v_wallet.id;
  ELSE
    IF p_resolution_type = 'matched' THEN
      v_effective_resolution := 'adjustment';
    ELSE
      v_effective_resolution := p_resolution_type;
    END IF;

    IF v_effective_resolution = 'adjustment' THEN
      SELECT id INTO v_cat_id
      FROM public.categories
      WHERE (user_id IS NULL OR user_id = p_user_id)
        AND slug = 'lainnya'
        AND type = 'expense'
      ORDER BY user_id NULLS LAST
      LIMIT 1;

      IF v_cat_id IS NULL THEN
        SELECT id INTO v_cat_id
        FROM public.categories
        WHERE user_id IS NULL OR user_id = p_user_id
        LIMIT 1;
      END IF;

      v_desc := COALESCE(v_clean_note, 'Penyesuaian saldo (rekonsiliasi)');

      INSERT INTO public.transactions (
        user_id,
        wallet_id,
        category_id,
        type,
        amount,
        signed_delta,
        description,
        source,
        external_message_id,
        transaction_date
      )
      VALUES (
        p_user_id,
        v_wallet.id,
        v_cat_id,
        'adjustment',
        ABS(v_delta),
        v_delta,
        v_desc,
        'web',
        CASE WHEN v_clean_key IS NOT NULL THEN 'reconcile_' || v_clean_key ELSE NULL END,
        v_now
      )
      RETURNING id INTO v_tx_id;
    ELSE
      -- recorded_mutation: real income (delta > 0) or expense (delta < 0) counted in KPIs & charts
      v_tx_type := CASE WHEN v_delta > 0 THEN 'income' ELSE 'expense' END;

      IF p_category_id IS NOT NULL THEN
        SELECT id INTO v_cat_id
        FROM public.categories
        WHERE id = p_category_id
          AND (user_id IS NULL OR user_id = p_user_id)
          AND type = v_tx_type
        LIMIT 1;
      END IF;

      IF v_cat_id IS NULL THEN
        SELECT id INTO v_cat_id
        FROM public.categories
        WHERE (user_id IS NULL OR user_id = p_user_id)
          AND type = v_tx_type
          AND slug IN ('lainnya', 'lainnya-masuk')
        ORDER BY user_id NULLS LAST
        LIMIT 1;
      END IF;

      IF v_cat_id IS NULL THEN
        SELECT id INTO v_cat_id
        FROM public.categories
        WHERE (user_id IS NULL OR user_id = p_user_id)
          AND type = v_tx_type
        ORDER BY user_id NULLS LAST
        LIMIT 1;
      END IF;

      v_desc := COALESCE(
        v_clean_note,
        CASE
          WHEN v_delta > 0 THEN 'Pemasukan selisih rekonsiliasi ' || v_wallet.name
          ELSE 'Pengeluaran selisih rekonsiliasi ' || v_wallet.name
        END
      );

      INSERT INTO public.transactions (
        user_id,
        wallet_id,
        category_id,
        type,
        amount,
        description,
        source,
        external_message_id,
        transaction_date
      )
      VALUES (
        p_user_id,
        v_wallet.id,
        v_cat_id,
        v_tx_type,
        ABS(v_delta),
        v_desc,
        'web',
        CASE WHEN v_clean_key IS NOT NULL THEN 'reconcile_' || v_clean_key ELSE NULL END,
        v_now
      )
      RETURNING id INTO v_tx_id;
    END IF;

    UPDATE public.wallets
    SET current_balance = p_actual_balance,
        last_reconciled_at = v_now
    WHERE id = v_wallet.id;
  END IF;

  INSERT INTO public.wallet_reconciliations (
    user_id,
    account_id,
    recorded_balance,
    actual_balance,
    delta,
    resolution_type,
    adjustment_transaction_id,
    note,
    idempotency_key,
    reconciled_at
  )
  VALUES (
    p_user_id,
    v_wallet.id,
    v_wallet.current_balance,
    p_actual_balance,
    v_delta,
    v_effective_resolution,
    v_tx_id,
    v_clean_note,
    v_clean_key,
    v_now
  )
  RETURNING id INTO v_reconcile_id;

  RETURN jsonb_build_object(
    'reconciliationId', v_reconcile_id,
    'accountId', v_wallet.id,
    'accountName', v_wallet.name,
    'recordedBalance', v_wallet.current_balance,
    'actualBalance', p_actual_balance,
    'delta', v_delta,
    'resolutionType', v_effective_resolution,
    'transactionId', v_tx_id,
    'reconciledAt', v_now,
    'idempotentReplay', false
  );
END;
$$;

-- 8. Ledger Health Check RPC: compares stored current_balance vs initial_balance + net ledger
CREATE OR REPLACE FUNCTION public.check_ledger_integrity_for_user(
  p_user_id UUID
)
RETURNS TABLE (
  account_id UUID,
  account_name TEXT,
  stored_balance BIGINT,
  computed_balance BIGINT,
  drift BIGINT,
  is_healthy BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    w.id AS account_id,
    w.name AS account_name,
    w.current_balance AS stored_balance,
    (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id))::BIGINT AS computed_balance,
    (w.current_balance - (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id)))::BIGINT AS drift,
    (w.current_balance = (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id))) AS is_healthy
  FROM public.wallets w
  WHERE w.user_id = p_user_id
    AND w.is_archived = false
  ORDER BY w.created_at ASC;
$$;

-- 9. Atomic Balance Cache Repair RPC: locks wallet, restores current_balance = computed_balance, writes audit trail
CREATE OR REPLACE FUNCTION public.repair_account_balance_cache_atomic(
  p_user_id UUID,
  p_account_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_wallet RECORD;
  v_computed BIGINT;
  v_drift BIGINT;
  v_reconcile_id UUID := NULL;
BEGIN
  SELECT id, name, initial_balance, current_balance
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_account_id
    AND user_id = p_user_id
    AND is_archived = false
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  v_computed := v_wallet.initial_balance + public.compute_wallet_ledger_net(p_user_id, v_wallet.id);
  v_drift := v_wallet.current_balance - v_computed;

  IF v_drift <> 0 THEN
    UPDATE public.wallets
    SET current_balance = v_computed
    WHERE id = v_wallet.id;

    INSERT INTO public.wallet_reconciliations (
      user_id,
      account_id,
      recorded_balance,
      actual_balance,
      delta,
      resolution_type,
      note,
      reconciled_at
    )
    VALUES (
      p_user_id,
      v_wallet.id,
      v_wallet.current_balance,
      v_computed,
      v_computed - v_wallet.current_balance,
      'cache_repair',
      'Sinkronisasi cache saldo dari ledger transaksi',
      v_now
    )
    RETURNING id INTO v_reconcile_id;
  END IF;

  RETURN jsonb_build_object(
    'reconciliationId', v_reconcile_id,
    'accountId', v_wallet.id,
    'accountName', v_wallet.name,
    'previousBalance', v_wallet.current_balance,
    'repairedBalance', v_computed,
    'driftResolved', v_drift,
    'repairedAt', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.compute_wallet_ledger_net(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_wallet_ledger_net(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.reconcile_account_balance_atomic(UUID, UUID, BIGINT, TEXT, UUID, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reconcile_account_balance_atomic(UUID, UUID, BIGINT, TEXT, UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.check_ledger_integrity_for_user(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_ledger_integrity_for_user(UUID) TO service_role;

REVOKE ALL ON FUNCTION public.repair_account_balance_cache_atomic(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.repair_account_balance_cache_atomic(UUID, UUID) TO service_role;
