-- ============================================================================
-- Migration 036: Non-Negative Wallet Balances & Accounting Invariants
-- ============================================================================
-- 1. Enforce non-negative wallet balance invariant (wallets.current_balance >= 0)
--    across DB constraints, row-level triggers, and atomic batch RPCs.
-- 2. Enforce archived wallet invariant (is_archived = true => current_balance = 0)
--    and block reversals/mutations on already-archived wallets (WALLET_ARCHIVED).
-- 3. Enforce distinct wallets on transfers and valid bounds on debts.
-- 4. Provide atomic `record_transactions_batch` RPC so multi-item batches lock
--    involved wallets in deterministic order and roll back 100% on shortfall.
--
-- SAFETY FOR EXISTING PRODUCTION DATABASES:
-- - All CHECK constraints use `NOT VALID` so existing rows do not block deployment.
-- - Run the diagnostic query below in Supabase SQL Editor and validate once clean:
--     SELECT id, name, current_balance FROM public.wallets WHERE current_balance < 0;
--     ALTER TABLE public.wallets VALIDATE CONSTRAINT wallets_current_balance_non_negative;
--     ALTER TABLE public.wallets VALIDATE CONSTRAINT wallets_archived_zero_balance;
--     ALTER TABLE public.debts VALIDATE CONSTRAINT debts_amounts_valid_check;
--     ALTER TABLE public.transactions VALIDATE CONSTRAINT transactions_distinct_transfer_wallet_check;
-- ============================================================================

-- 1. Guardrail Constraints (NOT VALID for zero-downtime rollout on live data)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'wallets_current_balance_non_negative'
      AND conrelid = 'public.wallets'::regclass
  ) THEN
    ALTER TABLE public.wallets
      ADD CONSTRAINT wallets_current_balance_non_negative
      CHECK (current_balance >= 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'wallets_archived_zero_balance'
      AND conrelid = 'public.wallets'::regclass
  ) THEN
    ALTER TABLE public.wallets
      ADD CONSTRAINT wallets_archived_zero_balance
      CHECK (NOT is_archived OR current_balance = 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'debts_amounts_valid_check'
      AND conrelid = 'public.debts'::regclass
  ) THEN
    ALTER TABLE public.debts
      ADD CONSTRAINT debts_amounts_valid_check
      CHECK (total_amount > 0 AND paid_amount >= 0 AND paid_amount <= total_amount) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'transactions_distinct_transfer_wallet_check'
      AND conrelid = 'public.transactions'::regclass
  ) THEN
    ALTER TABLE public.transactions
      ADD CONSTRAINT transactions_distinct_transfer_wallet_check
      CHECK (
        type <> 'transfer'
        OR wallet_id IS DISTINCT FROM COALESCE(target_wallet_id, to_wallet_id)
      ) NOT VALID;
  END IF;
END $$;

-- 2. Trigger Function: Absolute Invariant on public.wallets Mutations
--    Fires on ALL INSERT/UPDATE (record, edit, delete, undo, transfer, debt,
--    split-bill, receipt confirm, reconciliation, backup restore, direct SQL).
CREATE OR REPLACE FUNCTION public.enforce_wallet_accounting_invariants()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current BIGINT;
  v_shortfall BIGINT;
  v_required BIGINT;
BEGIN
  -- Archived wallets cannot change balance via undo/delete/edit/reconcile
  IF TG_OP = 'UPDATE'
     AND OLD.is_archived = true
     AND NEW.is_archived = true
     AND NEW.current_balance IS DISTINCT FROM OLD.current_balance THEN
    RAISE EXCEPTION 'WALLET_ARCHIVED';
  END IF;

  -- Archived wallets must have exactly Rp0 balance
  IF COALESCE(NEW.is_archived, false) = true AND COALESCE(NEW.current_balance, 0) <> 0 THEN
    RAISE EXCEPTION 'ARCHIVE_NONZERO_BALANCE';
  END IF;

  -- Non-negative liquid balance invariant
  IF NEW.current_balance < 0 THEN
    v_current := CASE
      WHEN TG_OP = 'UPDATE' THEN GREATEST(0, COALESCE(OLD.current_balance, 0))
      ELSE 0
    END;
    v_shortfall := ABS(NEW.current_balance);
    v_required := v_current + v_shortfall;

    RAISE EXCEPTION 'INSUFFICIENT_BALANCE|wallet=%|current=%|required=%|shortfall=%',
      COALESCE(NULLIF(TRIM(NEW.name), ''), 'Dompet'),
      v_current,
      v_required,
      v_shortfall;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_wallet_accounting_invariants ON public.wallets;
CREATE TRIGGER trg_enforce_wallet_accounting_invariants
  BEFORE INSERT OR UPDATE OF current_balance, is_archived
  ON public.wallets
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_wallet_accounting_invariants();

-- 3. Atomic Multi-Item Batch Recorder RPC (All-or-Nothing)
CREATE OR REPLACE FUNCTION public.record_transactions_batch(
  p_user_id UUID,
  p_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item JSONB;
  v_wallet_row RECORD;
  v_wallet_id UUID;
  v_type TEXT;
  v_amount BIGINT;
  v_ext_id VARCHAR;
  v_init_balances JSONB := '{}'::jsonb;
  v_running_balances JSONB := '{}'::jsonb;
  v_min_running_balances JSONB := '{}'::jsonb;
  v_failed_order TEXT[] := ARRAY[]::TEXT[];
  v_wallet_names JSONB := '{}'::jsonb;
  v_curr BIGINT;
  v_init BIGINT;
  v_min_running BIGINT;
  v_next BIGINT;
  v_shortfall BIGINT;
  v_required BIGINT;
  v_failed_wallet_id TEXT;
  v_res JSONB;
  v_results JSONB := '[]'::jsonb;
  v_total_balance BIGINT := 0;
  v_item_count INT;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'USER_ID_REQUIRED';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_BATCH_ITEMS';
  END IF;

  v_item_count := jsonb_array_length(p_items);
  IF v_item_count < 1 OR v_item_count > 50 THEN
    RAISE EXCEPTION 'INVALID_BATCH_SIZE';
  END IF;

  -- Step A: Lock all distinct referenced wallets in ascending ID order (deadlock-safe)
  FOR v_wallet_row IN
    SELECT w.id, w.name, w.current_balance, w.is_archived
    FROM public.wallets w
    WHERE w.user_id = p_user_id
      AND w.id IN (
        SELECT DISTINCT (elem->>'wallet_id')::UUID
        FROM jsonb_array_elements(p_items) AS elem
        WHERE NULLIF(elem->>'wallet_id', '') IS NOT NULL
      )
    ORDER BY w.id ASC
    FOR UPDATE
  LOOP
    IF v_wallet_row.is_archived THEN
      RAISE EXCEPTION 'WALLET_ARCHIVED';
    END IF;

    v_init_balances := jsonb_set(
      v_init_balances,
      ARRAY[v_wallet_row.id::TEXT],
      to_jsonb(v_wallet_row.current_balance),
      true
    );
    v_running_balances := jsonb_set(
      v_running_balances,
      ARRAY[v_wallet_row.id::TEXT],
      to_jsonb(v_wallet_row.current_balance),
      true
    );
    v_wallet_names := jsonb_set(
      v_wallet_names,
      ARRAY[v_wallet_row.id::TEXT],
      to_jsonb(v_wallet_row.name),
      true
    );
  END LOOP;

  -- Step B: Pre-validate running balances across the whole batch before inserting any row
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_wallet_id := NULLIF(v_item->>'wallet_id', '')::UUID;
    v_type := v_item->>'type';
    v_amount := (v_item->>'amount')::BIGINT;
    v_ext_id := NULLIF(v_item->>'external_message_id', '')::VARCHAR;

    IF v_wallet_id IS NULL OR NOT (v_running_balances ? v_wallet_id::TEXT) THEN
      RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    IF v_amount IS NULL OR v_amount <= 0 THEN
      RAISE EXCEPTION 'INVALID_AMOUNT';
    END IF;

    IF v_type NOT IN ('expense', 'income') THEN
      RAISE EXCEPTION 'INVALID_TYPE';
    END IF;

    -- Skip balance delta simulation for already-processed idempotent message IDs
    IF v_ext_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.transactions
      WHERE user_id = p_user_id
        AND external_message_id = v_ext_id
        AND deleted_at IS NULL
    ) THEN
      CONTINUE;
    END IF;

    v_curr := (v_running_balances->>v_wallet_id::TEXT)::BIGINT;
    IF v_type = 'expense' THEN
      v_next := v_curr - v_amount;
    ELSE
      v_next := v_curr + v_amount;
    END IF;

    v_running_balances := jsonb_set(
      v_running_balances,
      ARRAY[v_wallet_id::TEXT],
      to_jsonb(v_next),
      true
    );

    IF v_next < 0 THEN
      IF NOT (v_min_running_balances ? v_wallet_id::TEXT) THEN
        v_min_running_balances := jsonb_set(
          v_min_running_balances,
          ARRAY[v_wallet_id::TEXT],
          to_jsonb(v_next),
          true
        );
        v_failed_order := array_append(v_failed_order, v_wallet_id::TEXT);
      ELSE
        v_min_running := (v_min_running_balances->>v_wallet_id::TEXT)::BIGINT;
        IF v_next < v_min_running THEN
          v_min_running_balances := jsonb_set(
            v_min_running_balances,
            ARRAY[v_wallet_id::TEXT],
            to_jsonb(v_next),
            true
          );
        END IF;
      END IF;
    END IF;
  END LOOP;

  IF array_length(v_failed_order, 1) IS NOT NULL THEN
    v_failed_wallet_id := v_failed_order[1];
    v_init := (v_init_balances->>v_failed_wallet_id)::BIGINT;
    v_min_running := (v_min_running_balances->>v_failed_wallet_id)::BIGINT;
    v_shortfall := ABS(v_min_running);
    v_required := GREATEST(0, v_init) + v_shortfall;
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE|wallet=%|current=%|required=%|shortfall=%|op=batch',
      COALESCE(v_wallet_names->>v_failed_wallet_id, 'Dompet'),
      v_init,
      v_required,
      v_shortfall;
  END IF;

  -- Step C: Execute each item atomically inside this single transaction
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_res := public.record_transaction(
      p_user_id,
      (v_item->>'wallet_id')::UUID,
      (v_item->>'category_id')::UUID,
      v_item->>'type',
      (v_item->>'amount')::BIGINT,
      v_item->>'description',
      COALESCE(NULLIF(v_item->>'source', ''), 'whatsapp'),
      NULLIF(v_item->>'external_message_id', '')::VARCHAR,
      CASE
        WHEN NULLIF(v_item->>'transaction_date', '') IS NOT NULL
          THEN (v_item->>'transaction_date')::TIMESTAMPTZ
        ELSE NULL
      END
    );
    v_results := v_results || jsonb_build_array(v_res);
  END LOOP;

  SELECT COALESCE(SUM(current_balance), 0)
  INTO v_total_balance
  FROM public.wallets
  WHERE user_id = p_user_id AND is_archived = false;

  RETURN jsonb_build_object(
    'recorded_count', jsonb_array_length(v_results),
    'items', v_results,
    'total_balance', v_total_balance
  );
END;
$$;

-- Security Parity (030/034/035): REVOKE PUBLIC/anon/authenticated, GRANT service_role
REVOKE ALL ON FUNCTION public.enforce_wallet_accounting_invariants() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_transactions_batch(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_transactions_batch(UUID, JSONB) TO service_role;
