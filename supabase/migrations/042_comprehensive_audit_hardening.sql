-- ============================================================================
-- 042_comprehensive_audit_hardening.sql
-- Comprehensive Phase 5A Database, Concurrency & AppSec Hardening (Idempotent)
--
-- Covers:
--  1. AUD-C1 / CONC-C1: pay_recurring_bill_atomic (expected cycle guard +
--     strict external_message_id idempotency; NEVER silently NULLs ext ID)
--  2. AUD-H1 / SEC-H4 / CONC-H1: restore_user_backup_atomic (restore NOT NULL
--     defaults from 038, strict debt_payments.wallet_id NOT NULL, FOR NO KEY UPDATE
--     on users, pre-lock transactions ORDER BY id ASC before child deletes)
--  3. AUD-H2 / CONC-M6 / AUD-L3: settle_receivable, confirm_pending_receipt,
--     confirm_split_self_only, confirm_split_talangan (fix SQLSTATE 55000
--     unassigned RECORD crash via %ROWTYPE + boolean flags; settle_receivable
--     AND is_archived = false when p_wallet_id IS NULL + <1 Rp dust cleanup)
--  4. AUD-M7 / CONC-M1: undo_transactions_batch (consistent is_archived = false,
--     locked v_tx_ids UUID[], outflows reversed before inflows) &
--     update_transaction_atomic (backfill legacy adjustment signed_delta before
--     description update)
--  5. CONC-H1: archive_wallet_atomic (FOR NO KEY UPDATE on users)
--  6. CONC-H2: reconcile_account_balance_atomic & reconcile_wallet_balance
--     (optional p_expected_recorded_balance BIGINT -> STALE_WALLET_BALANCE)
--  7. CONC-H3: settle_debts_fifo_atomic (single atomic multi-debt FIFO RPC)
--  8. CONC-H4: claim_idempotency_key (prune-race retry loop + claimed_at token)
--  9. SEC-M3: request_pin_otp_atomic & verify_pin_otp_atomic (atomic OTP locks)
-- 10. AUD-L3 / AUD-M8: transfer_between_wallets (LEFT(...,124) || '_fee',
--     NULLIF(TRIM(...),''), prefer 'biaya-admin' -> 'tagihan' -> 'lainnya')
-- ============================================================================

-- ============================================================================
-- 1. pay_recurring_bill_atomic (AUD-C1 / CONC-C1)
-- ============================================================================
DROP FUNCTION IF EXISTS public.pay_recurring_bill_atomic(UUID, UUID, UUID, BIGINT, DATE, TEXT, VARCHAR);

CREATE OR REPLACE FUNCTION public.pay_recurring_bill_atomic(
  p_user_id UUID,
  p_bill_id UUID,
  p_wallet_id UUID,
  p_actual_amount BIGINT DEFAULT NULL,
  p_paid_date DATE DEFAULT NULL,
  p_source TEXT DEFAULT 'web',
  p_external_message_id VARCHAR DEFAULT NULL,
  p_expected_cycle_due_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_today_wib DATE := (v_now AT TIME ZONE 'Asia/Jakarta')::date;
  v_bill public.recurring_bills%ROWTYPE;
  v_wallet public.wallets%ROWTYPE;
  v_existing_tx public.transactions%ROWTYPE;
  v_existing_payment public.recurring_bill_payments%ROWTYPE;
  v_existing_wallet public.wallets%ROWTYPE;
  v_amount BIGINT;
  v_paid_date DATE;
  v_cycle_due_date DATE;
  v_next_due_date DATE;
  v_source TEXT;
  v_category_id UUID;
  v_cat_type TEXT;
  v_tx_date TIMESTAMPTZ;
  v_tx_id UUID;
  v_payment_id UUID;
  v_new_balance BIGINT;
  v_total_balance BIGINT;
  v_shortfall BIGINT;
  v_ext_msg_id VARCHAR(128);
BEGIN
  IF p_user_id IS NULL OR p_bill_id IS NULL OR p_wallet_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_RECURRING_BILL_PAY_PARAMS';
  END IF;

  -- Lock bill row first (canonical order: recurring_bills -> wallets)
  SELECT *
  INTO v_bill
  FROM public.recurring_bills
  WHERE id = p_bill_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECURRING_BILL_NOT_FOUND';
  END IF;

  -- Strict external_message_id idempotency check (NEVER strip v_ext_msg_id to NULL)
  v_ext_msg_id := NULLIF(LEFT(TRIM(COALESCE(p_external_message_id, '')), 128), '')::VARCHAR(128);
  IF v_ext_msg_id IS NOT NULL THEN
    SELECT *
    INTO v_existing_tx
    FROM public.transactions
    WHERE external_message_id = v_ext_msg_id
    LIMIT 1;

    IF FOUND THEN
      IF v_existing_tx.user_id <> p_user_id THEN
        RAISE EXCEPTION 'DUPLICATE_EXTERNAL_MESSAGE_ID';
      END IF;

      SELECT *
      INTO v_existing_payment
      FROM public.recurring_bill_payments
      WHERE transaction_id = v_existing_tx.id
        AND user_id = p_user_id
      LIMIT 1;

      IF NOT FOUND OR v_existing_payment.recurring_bill_id <> p_bill_id THEN
        RAISE EXCEPTION 'DUPLICATE_EXTERNAL_MESSAGE_ID';
      END IF;

      SELECT *
      INTO v_existing_wallet
      FROM public.wallets
      WHERE id = v_existing_payment.wallet_id
        AND user_id = p_user_id;

      SELECT COALESCE(SUM(current_balance), 0)
      INTO v_total_balance
      FROM public.wallets
      WHERE user_id = p_user_id
        AND is_archived = false;

      RETURN jsonb_build_object(
        'payment_id', v_existing_payment.id,
        'transaction_id', v_existing_tx.id,
        'bill_id', v_bill.id,
        'bill_name', v_bill.name,
        'cycle_due_date', v_existing_payment.cycle_due_date,
        'next_due_date', v_bill.next_due_date,
        'paid_date', v_existing_payment.paid_date,
        'amount_paid', v_existing_payment.amount_paid,
        'wallet_id', v_existing_payment.wallet_id,
        'wallet_name', COALESCE(v_existing_wallet.name, 'Dompet'),
        'wallet_balance', COALESCE(v_existing_wallet.current_balance, 0),
        'total_balance', v_total_balance,
        'transaction_date', v_existing_tx.transaction_date,
        'idempotent_replay', true
      );
    END IF;
  END IF;

  -- Optimistic cycle guard: reject stale double-click / multi-device pay against an advanced cycle
  IF p_expected_cycle_due_date IS NOT NULL AND v_bill.next_due_date <> p_expected_cycle_due_date THEN
    RAISE EXCEPTION 'BILL_CYCLE_ALREADY_PAID';
  END IF;

  v_cycle_due_date := v_bill.next_due_date;
  v_amount := COALESCE(p_actual_amount, v_bill.amount);
  v_paid_date := COALESCE(p_paid_date, v_today_wib);

  IF v_amount IS NULL OR v_amount <= 0 OR v_amount > 1000000000000 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  -- Cycle idempotency check (also guarded by UNIQUE constraint)
  IF EXISTS (
    SELECT 1
    FROM public.recurring_bill_payments
    WHERE recurring_bill_id = v_bill.id
      AND cycle_due_date = v_cycle_due_date
  ) THEN
    RAISE EXCEPTION 'BILL_CYCLE_ALREADY_PAID';
  END IF;

  -- Lock target wallet row
  SELECT *
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_wallet_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  IF COALESCE(v_wallet.is_archived, false) = true THEN
    RAISE EXCEPTION 'WALLET_ARCHIVED';
  END IF;

  IF v_wallet.current_balance < v_amount THEN
    v_shortfall := v_amount - v_wallet.current_balance;
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE|wallet=%|current=%|required=%|shortfall=%|op=outflow',
      COALESCE(NULLIF(TRIM(v_wallet.name), ''), 'Dompet'),
      v_wallet.current_balance,
      v_amount,
      v_shortfall;
  END IF;

  -- Validate/resolve expense category
  v_category_id := v_bill.category_id;
  IF v_category_id IS NOT NULL THEN
    SELECT type INTO v_cat_type
    FROM public.categories
    WHERE id = v_category_id
      AND (user_id IS NULL OR user_id = p_user_id);

    IF NOT FOUND OR (v_cat_type IS NOT NULL AND v_cat_type <> 'expense') THEN
      v_category_id := NULL;
    END IF;
  END IF;

  IF v_category_id IS NULL THEN
    SELECT id INTO v_category_id
    FROM public.categories
    WHERE (user_id IS NULL OR user_id = p_user_id)
      AND type = 'expense'
      AND slug IN ('tagihan', 'langganan', 'lainnya', 'other')
    ORDER BY
      CASE slug
        WHEN 'tagihan' THEN 0
        WHEN 'langganan' THEN 1
        WHEN 'lainnya' THEN 2
        ELSE 3
      END,
      created_at ASC
    LIMIT 1;
  END IF;

  IF v_category_id IS NULL THEN
    SELECT id INTO v_category_id
    FROM public.categories
    WHERE (user_id IS NULL OR user_id = p_user_id)
      AND type = 'expense'
    ORDER BY created_at ASC
    LIMIT 1;
  END IF;

  IF v_category_id IS NULL THEN
    RAISE EXCEPTION 'CATEGORY_NOT_FOUND';
  END IF;

  v_source := CASE
    WHEN p_source IN ('whatsapp', 'telegram', 'web', 'mobile') THEN p_source
    ELSE 'web'
  END;

  IF v_paid_date = v_today_wib THEN
    v_tx_date := v_now;
  ELSE
    v_tx_date := (v_paid_date::timestamp + INTERVAL '12 hours') AT TIME ZONE 'Asia/Jakarta';
  END IF;

  v_new_balance := v_wallet.current_balance - v_amount;

  UPDATE public.wallets
  SET current_balance = v_new_balance
  WHERE id = v_wallet.id;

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
  ) VALUES (
    p_user_id,
    v_wallet.id,
    v_category_id,
    'expense',
    v_amount,
    'Bayar tagihan ' || TRIM(v_bill.name),
    v_source,
    v_ext_msg_id,
    v_tx_date
  )
  RETURNING id INTO v_tx_id;

  INSERT INTO public.recurring_bill_payments (
    recurring_bill_id,
    user_id,
    cycle_due_date,
    paid_date,
    amount_paid,
    wallet_id,
    transaction_id
  ) VALUES (
    v_bill.id,
    p_user_id,
    v_cycle_due_date,
    v_paid_date,
    v_amount,
    v_wallet.id,
    v_tx_id
  )
  RETURNING id INTO v_payment_id;

  v_next_due_date := public.compute_next_recurring_due_date(
    v_cycle_due_date,
    v_bill.due_day,
    v_bill.interval_months
  );

  UPDATE public.recurring_bills
  SET next_due_date = v_next_due_date,
      updated_at = v_now
  WHERE id = v_bill.id;

  SELECT COALESCE(SUM(current_balance), 0)
  INTO v_total_balance
  FROM public.wallets
  WHERE user_id = p_user_id
    AND is_archived = false;

  RETURN jsonb_build_object(
    'payment_id', v_payment_id,
    'transaction_id', v_tx_id,
    'bill_id', v_bill.id,
    'bill_name', v_bill.name,
    'cycle_due_date', v_cycle_due_date,
    'next_due_date', v_next_due_date,
    'paid_date', v_paid_date,
    'amount_paid', v_amount,
    'wallet_id', v_wallet.id,
    'wallet_name', v_wallet.name,
    'wallet_balance', v_new_balance,
    'total_balance', v_total_balance,
    'transaction_date', v_tx_date,
    'idempotent_replay', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pay_recurring_bill_atomic(UUID, UUID, UUID, BIGINT, DATE, TEXT, VARCHAR, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pay_recurring_bill_atomic(UUID, UUID, UUID, BIGINT, DATE, TEXT, VARCHAR, DATE) TO service_role;

-- ============================================================================
-- 2. restore_user_backup_atomic (AUD-H1 / SEC-H4 / CONC-H1)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.restore_user_backup_atomic(
  p_user_id UUID,
  p_snapshot JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_max_safe_amount CONSTANT BIGINT := 1000000000000;
  v_schema_version INT;
  v_data JSONB;
  v_sys_refs JSONB;
  v_wallets JSONB;
  v_categories JSONB;
  v_payment_accounts JSONB;
  v_savings_goals JSONB;
  v_budgets JSONB;
  v_receivables JSONB;
  v_debts JSONB;
  v_transactions JSONB;
  v_debt_payments JSONB;
  v_wallet_reconciliations JSONB;
  v_recurring_bills JSONB;
  v_recurring_bill_payments JSONB;
  v_active_wallet_count INT := 0;
  v_item JSONB;
  v_id UUID;
  v_wallet_id UUID;
  v_target_wallet_id UUID;
  v_to_wallet_id UUID;
  v_debt_id UUID;
  v_bill_id UUID;
  v_adj_tx_id UUID;
  v_raw_cat_id UUID;
  v_resolved_cat_id UUID;
  v_ref_slug TEXT;
  v_ref_name TEXT;
  v_ref_type TEXT;
  v_fallback_expense_cat UUID;
  v_fallback_income_cat UUID;
  v_tx_type TEXT;
  v_tx_amount BIGINT;
  v_tx_signed_delta BIGINT;
  v_tx_source TEXT;
  v_ext_msg_id VARCHAR(128);
  v_default_wallet_raw TEXT;
  v_default_wallet_id UUID := NULL;
  v_ef_target_raw TEXT;
  v_ef_target_months INT := 6;
  v_init_bal BIGINT;
  v_curr_bal BIGINT;
  v_total_amt BIGINT;
  v_paid_amt BIGINT;
  v_interval_months INT;
  v_due_day INT;
  v_reminder_days INT[];
  v_drift_row RECORD;
  v_all_wallet_audit RECORD;
  v_restored_wallets INT := 0;
  v_restored_categories INT := 0;
  v_restored_payment_accounts INT := 0;
  v_restored_savings_goals INT := 0;
  v_restored_budgets INT := 0;
  v_restored_receivables INT := 0;
  v_restored_debts INT := 0;
  v_restored_transactions INT := 0;
  v_restored_debt_payments INT := 0;
  v_restored_reconciliations INT := 0;
  v_restored_recurring_bills INT := 0;
  v_restored_recurring_bill_payments INT := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_USER_ID';
  END IF;

  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_SNAPSHOT_FORMAT';
  END IF;

  -- CONC-H1: Use FOR NO KEY UPDATE on users so concurrent FK FOR KEY SHARE locks never deadlock (40P01)
  PERFORM 1
  FROM public.users
  WHERE id = p_user_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  BEGIN
    v_schema_version := (p_snapshot->>'schemaVersion')::INT;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'UNSUPPORTED_SCHEMA_VERSION';
  END;

  IF v_schema_version IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'UNSUPPORTED_SCHEMA_VERSION';
  END IF;

  v_data := p_snapshot->'data';
  IF v_data IS NULL OR jsonb_typeof(v_data) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_SNAPSHOT_DATA';
  END IF;

  v_sys_refs := COALESCE(p_snapshot->'systemCategoryRefs', '[]'::jsonb);
  v_wallets := COALESCE(v_data->'wallets', '[]'::jsonb);
  v_categories := COALESCE(v_data->'categories', '[]'::jsonb);
  v_payment_accounts := COALESCE(v_data->'paymentAccounts', '[]'::jsonb);
  v_savings_goals := COALESCE(v_data->'savingsGoals', '[]'::jsonb);
  v_budgets := COALESCE(v_data->'budgets', '[]'::jsonb);
  v_receivables := COALESCE(v_data->'receivables', '[]'::jsonb);
  v_debts := COALESCE(v_data->'debts', '[]'::jsonb);
  v_transactions := COALESCE(v_data->'transactions', '[]'::jsonb);
  v_debt_payments := COALESCE(v_data->'debtPayments', '[]'::jsonb);
  v_wallet_reconciliations := COALESCE(v_data->'walletReconciliations', '[]'::jsonb);
  v_recurring_bills := COALESCE(v_data->'recurringBills', '[]'::jsonb);
  v_recurring_bill_payments := COALESCE(v_data->'recurringBillPayments', '[]'::jsonb);

  IF jsonb_typeof(v_sys_refs) <> 'array'
     OR jsonb_typeof(v_wallets) <> 'array'
     OR jsonb_typeof(v_categories) <> 'array'
     OR jsonb_typeof(v_payment_accounts) <> 'array'
     OR jsonb_typeof(v_savings_goals) <> 'array'
     OR jsonb_typeof(v_budgets) <> 'array'
     OR jsonb_typeof(v_receivables) <> 'array'
     OR jsonb_typeof(v_debts) <> 'array'
     OR jsonb_typeof(v_transactions) <> 'array'
     OR jsonb_typeof(v_debt_payments) <> 'array'
     OR jsonb_typeof(v_wallet_reconciliations) <> 'array'
     OR jsonb_typeof(v_recurring_bills) <> 'array'
     OR jsonb_typeof(v_recurring_bill_payments) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_SNAPSHOT_ARRAYS';
  END IF;

  SELECT COUNT(*)
  INTO v_active_wallet_count
  FROM jsonb_array_elements(v_wallets) AS elem
  WHERE COALESCE((elem->>'is_archived')::BOOLEAN, false) = false;

  IF v_active_wallet_count < 1 THEN
    RAISE EXCEPTION 'INVALID_BACKUP_NO_ACTIVE_WALLET';
  END IF;

  SELECT id INTO v_fallback_expense_cat
  FROM public.categories
  WHERE user_id IS NULL AND type = 'expense' AND slug IN ('lainnya', 'other', 'lain-lain')
  ORDER BY CASE WHEN slug = 'lainnya' THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  IF v_fallback_expense_cat IS NULL THEN
    SELECT id INTO v_fallback_expense_cat
    FROM public.categories
    WHERE user_id IS NULL AND type = 'expense'
    ORDER BY created_at ASC
    LIMIT 1;
  END IF;

  SELECT id INTO v_fallback_income_cat
  FROM public.categories
  WHERE user_id IS NULL AND type = 'income' AND slug IN ('lainnya-in', 'lainnya', 'other-income')
  ORDER BY CASE WHEN slug = 'lainnya-in' THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  IF v_fallback_income_cat IS NULL THEN
    SELECT id INTO v_fallback_income_cat
    FROM public.categories
    WHERE user_id IS NULL AND type = 'income'
    ORDER BY created_at ASC
    LIMIT 1;
  END IF;

  -- CONC-H1: Lock parent entities in canonical deterministic order BEFORE deleting child tables
  PERFORM 1
  FROM public.recurring_bills
  WHERE user_id = p_user_id
  ORDER BY id ASC
  FOR UPDATE;

  PERFORM 1
  FROM public.debts
  WHERE user_id = p_user_id::text
  ORDER BY id ASC
  FOR UPDATE;

  PERFORM 1
  FROM public.receivables
  WHERE user_id = p_user_id
  ORDER BY id ASC
  FOR UPDATE;

  PERFORM 1
  FROM public.transactions
  WHERE user_id = p_user_id
  ORDER BY id ASC
  FOR UPDATE;

  PERFORM 1
  FROM public.wallets
  WHERE user_id = p_user_id
  ORDER BY id ASC
  FOR UPDATE;

  UPDATE public.users
  SET default_wallet_id = NULL
  WHERE id = p_user_id;

  UPDATE public.pending_receipts
  SET wallet_id = NULL,
      category_id = NULL,
      status = CASE
        WHEN status IN ('pending', 'split_ready', 'awaiting_split') THEN 'cancelled'
        ELSE status
      END,
      updated_at = v_now
  WHERE user_id = p_user_id;

  UPDATE public.pending_balance_adjustments
  SET status = 'cancelled'
  WHERE user_id = p_user_id::text
    AND status = 'pending';

  -- FK-safe reverse delete order: delete child tables BEFORE transactions & wallets
  DELETE FROM public.recurring_bill_reminder_logs
  WHERE recurring_bill_id IN (
    SELECT id FROM public.recurring_bills WHERE user_id = p_user_id
  );
  DELETE FROM public.recurring_bill_payments WHERE user_id = p_user_id;
  DELETE FROM public.recurring_bills WHERE user_id = p_user_id;
  DELETE FROM public.wallet_reconciliations WHERE user_id = p_user_id;
  DELETE FROM public.debt_payments WHERE user_id = p_user_id::text;
  DELETE FROM public.transactions WHERE user_id = p_user_id;
  DELETE FROM public.debts WHERE user_id = p_user_id::text;
  DELETE FROM public.receivables WHERE user_id = p_user_id;
  DELETE FROM public.category_budgets WHERE user_id = p_user_id::text;
  DELETE FROM public.budgets WHERE user_id = p_user_id;
  DELETE FROM public.savings_goals WHERE user_id = p_user_id;
  DELETE FROM public.categories WHERE user_id = p_user_id;
  DELETE FROM public.wallets WHERE user_id = p_user_id;

  -- 1. Restore wallets (backward-compatible is_emergency_fund defaults to false)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_wallets) LOOP
    v_id := (v_item->>'id')::UUID;
    v_init_bal := COALESCE((v_item->>'initial_balance')::BIGINT, 0);
    v_curr_bal := COALESCE((v_item->>'current_balance')::BIGINT, 0);

    IF ABS(v_init_bal) > v_max_safe_amount OR ABS(v_curr_bal) > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    INSERT INTO public.wallets (
      id, user_id, name, slug, type, initial_balance, current_balance,
      is_archived, is_emergency_fund, archived_at, last_reconciled_at, ledger_baseline_synced, created_at
    ) VALUES (
      v_id,
      p_user_id,
      COALESCE(NULLIF(TRIM(v_item->>'name'), ''), 'Dompet'),
      COALESCE(NULLIF(TRIM(v_item->>'slug'), ''), 'dompet-' || left(replace(v_id::text, '-', ''), 8)),
      CASE
        WHEN v_item->>'type' IN ('cash', 'bank', 'ewallet', 'investment') THEN v_item->>'type'
        ELSE 'bank'
      END,
      v_init_bal,
      v_curr_bal,
      COALESCE((v_item->>'is_archived')::BOOLEAN, false),
      COALESCE((v_item->>'is_emergency_fund')::BOOLEAN, false),
      NULLIF(v_item->>'archived_at', '')::TIMESTAMPTZ,
      NULLIF(v_item->>'last_reconciled_at', '')::TIMESTAMPTZ,
      COALESCE((v_item->>'ledger_baseline_synced')::BOOLEAN, true),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_wallets := v_restored_wallets + 1;
  END LOOP;

  -- 2. Restore custom user categories (AUD-H1: restore NOT NULL defaults for icon & color)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_categories) LOOP
    v_id := (v_item->>'id')::UUID;

    INSERT INTO public.categories (
      id, user_id, name, slug, type, icon, color, created_at
    ) VALUES (
      v_id,
      p_user_id,
      COALESCE(NULLIF(TRIM(v_item->>'name'), ''), 'Lainnya'),
      COALESCE(NULLIF(TRIM(v_item->>'slug'), ''), 'cat-' || left(replace(v_id::text, '-', ''), 8)),
      CASE
        WHEN v_item->>'type' IN ('expense', 'income') THEN v_item->>'type'
        ELSE 'expense'
      END,
      COALESCE(NULLIF(TRIM(v_item->>'icon'), ''), '📦'),
      COALESCE(NULLIF(left(TRIM(COALESCE(v_item->>'color', '')), 20), ''), '#64748b'),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_categories := v_restored_categories + 1;
  END LOOP;

  -- 3. Restore savings_goals
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_savings_goals) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := NULLIF(v_item->>'linked_wallet_id', '')::UUID;
    v_total_amt := (v_item->>'target_amount')::BIGINT;
    v_paid_amt := COALESCE((v_item->>'current_amount')::BIGINT, 0);

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount OR v_paid_amt < 0 OR v_paid_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF v_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      v_wallet_id := NULL;
    END IF;

    INSERT INTO public.savings_goals (
      id, user_id, linked_wallet_id, name, target_amount, current_amount, target_date, status, created_at
    ) VALUES (
      v_id,
      p_user_id,
      v_wallet_id,
      COALESCE(NULLIF(TRIM(v_item->>'name'), ''), 'Target Tabungan'),
      v_total_amt,
      v_paid_amt,
      NULLIF(v_item->>'target_date', '')::DATE,
      CASE
        WHEN v_item->>'status' IN ('active', 'completed', 'paused') THEN v_item->>'status'
        ELSE 'active'
      END,
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_savings_goals := v_restored_savings_goals + 1;
  END LOOP;

  -- 4. Restore category_budgets
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_budgets) LOOP
    v_id := (v_item->>'id')::UUID;
    v_total_amt := (v_item->>'monthly_limit')::BIGINT;

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    INSERT INTO public.category_budgets (
      id, user_id, category, monthly_limit, created_at, updated_at
    ) VALUES (
      v_id,
      p_user_id::text,
      TRIM(v_item->>'category'),
      v_total_amt,
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now),
      COALESCE(NULLIF(v_item->>'updated_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_budgets := v_restored_budgets + 1;
  END LOOP;

  -- 5. Restore receivables (AUD-H1: restore NOT NULL default for merchant)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_receivables) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := NULLIF(v_item->>'wallet_id', '')::UUID;

    IF v_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF (v_item->>'total_amount')::NUMERIC <= 0
       OR (v_item->>'total_amount')::NUMERIC > v_max_safe_amount
       OR COALESCE((v_item->>'paid_amount')::NUMERIC, 0) < 0
       OR COALESCE((v_item->>'paid_amount')::NUMERIC, 0) > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    INSERT INTO public.receivables (
      id, user_id, debtor_name, debtor_name_normalized, merchant, items_summary,
      total_amount, paid_amount, status, wallet_id, receipt_draft_id, occurred_at, settled_at, created_at
    ) VALUES (
      v_id,
      p_user_id,
      TRIM(v_item->>'debtor_name'),
      COALESCE(NULLIF(TRIM(v_item->>'debtor_name_normalized'), ''), LOWER(TRIM(v_item->>'debtor_name'))),
      COALESCE(NULLIF(TRIM(v_item->>'merchant'), ''), 'Talangan'),
      NULLIF(v_item->>'items_summary', ''),
      (v_item->>'total_amount')::NUMERIC(15, 2),
      COALESCE((v_item->>'paid_amount')::NUMERIC(15, 2), 0),
      CASE
        WHEN v_item->>'status' IN ('unpaid', 'partial', 'paid', 'cancelled') THEN v_item->>'status'
        ELSE 'unpaid'
      END,
      v_wallet_id,
      NULL,
      COALESCE(NULLIF(v_item->>'occurred_at', '')::TIMESTAMPTZ, v_now),
      NULLIF(v_item->>'settled_at', '')::TIMESTAMPTZ,
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_receivables := v_restored_receivables + 1;
  END LOOP;

  -- 6. Restore debts
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_debts) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := NULLIF(v_item->>'source_wallet_id', '')::UUID;
    v_total_amt := (v_item->>'total_amount')::BIGINT;
    v_paid_amt := COALESCE((v_item->>'paid_amount')::BIGINT, 0);

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount OR v_paid_amt < 0 OR v_paid_amt > v_total_amt THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF v_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    INSERT INTO public.debts (
      id, user_id, direction, counterparty_name, total_amount, paid_amount,
      due_date, last_reminded_date, note, status, source_wallet_id, affects_wallet, created_at, updated_at
    ) VALUES (
      v_id,
      p_user_id::text,
      v_item->>'direction',
      TRIM(v_item->>'counterparty_name'),
      v_total_amt,
      v_paid_amt,
      NULLIF(v_item->>'due_date', '')::DATE,
      NULLIF(v_item->>'last_reminded_date', '')::DATE,
      NULLIF(v_item->>'note', ''),
      CASE
        WHEN v_item->>'status' IN ('unpaid', 'partial', 'paid') THEN v_item->>'status'
        ELSE 'unpaid'
      END,
      v_wallet_id,
      COALESCE((v_item->>'affects_wallet')::BOOLEAN, false),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now),
      COALESCE(NULLIF(v_item->>'updated_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_debts := v_restored_debts + 1;
  END LOOP;

  -- 7. Restore transactions
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_transactions) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := (v_item->>'wallet_id')::UUID;
    v_target_wallet_id := NULLIF(v_item->>'target_wallet_id', '')::UUID;
    v_to_wallet_id := NULLIF(v_item->>'to_wallet_id', '')::UUID;
    v_tx_type := v_item->>'type';
    v_tx_amount := (v_item->>'amount')::BIGINT;
    v_tx_signed_delta := NULLIF(v_item->>'signed_delta', '')::BIGINT;
    v_tx_source := COALESCE(NULLIF(TRIM(v_item->>'source'), ''), 'web');

    IF v_tx_amount <= 0 OR v_tx_amount > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF v_tx_signed_delta IS NOT NULL AND ABS(v_tx_signed_delta) > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF v_tx_source NOT IN ('whatsapp', 'telegram', 'web', 'mobile') THEN
      v_tx_source := 'web';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF v_tx_type = 'transfer' THEN
      v_target_wallet_id := COALESCE(v_target_wallet_id, v_to_wallet_id);
      v_to_wallet_id := COALESCE(v_to_wallet_id, v_target_wallet_id);
    END IF;

    IF v_target_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_target_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF v_to_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_to_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    v_raw_cat_id := NULLIF(v_item->>'category_id', '')::UUID;
    v_resolved_cat_id := NULL;

    IF v_raw_cat_id IS NOT NULL THEN
      SELECT id INTO v_resolved_cat_id
      FROM public.categories
      WHERE id = v_raw_cat_id
        AND (user_id IS NULL OR user_id = p_user_id)
      LIMIT 1;
    END IF;

    IF v_resolved_cat_id IS NULL AND v_raw_cat_id IS NOT NULL THEN
      SELECT ref->>'slug', ref->>'name', ref->>'type'
      INTO v_ref_slug, v_ref_name, v_ref_type
      FROM jsonb_array_elements(v_sys_refs) AS ref
      WHERE (ref->>'id') = v_raw_cat_id::text
      LIMIT 1;

      IF v_ref_slug IS NOT NULL OR v_ref_name IS NOT NULL THEN
        SELECT id INTO v_resolved_cat_id
        FROM public.categories
        WHERE user_id IS NULL
          AND (v_ref_type IS NULL OR type = v_ref_type)
          AND (
            (v_ref_slug IS NOT NULL AND slug = v_ref_slug)
            OR (v_ref_name IS NOT NULL AND LOWER(name) = LOWER(v_ref_name))
          )
        ORDER BY CASE WHEN slug = v_ref_slug THEN 0 ELSE 1 END
        LIMIT 1;
      END IF;
    END IF;

    IF v_resolved_cat_id IS NULL THEN
      IF v_tx_type IN ('income', 'pelunasan') THEN
        v_resolved_cat_id := COALESCE(v_fallback_income_cat, v_fallback_expense_cat);
      ELSE
        v_resolved_cat_id := COALESCE(v_fallback_expense_cat, v_fallback_income_cat);
      END IF;
    END IF;

    IF v_resolved_cat_id IS NULL THEN
      RAISE EXCEPTION 'CATEGORY_RESOLUTION_FAILED';
    END IF;

    v_ext_msg_id := NULLIF(left(TRIM(COALESCE(v_item->>'external_message_id', '')), 128), '');
    IF v_ext_msg_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.transactions
      WHERE external_message_id = v_ext_msg_id
        AND user_id <> p_user_id
    ) THEN
      v_ext_msg_id := NULL;
    END IF;

    INSERT INTO public.transactions (
      id, user_id, wallet_id, target_wallet_id, to_wallet_id, category_id,
      type, amount, signed_delta, description, source, external_message_id,
      transaction_date, created_at, deleted_at
    ) VALUES (
      v_id,
      p_user_id,
      v_wallet_id,
      v_target_wallet_id,
      v_to_wallet_id,
      v_resolved_cat_id,
      v_tx_type,
      v_tx_amount,
      v_tx_signed_delta,
      COALESCE(v_item->>'description', ''),
      v_tx_source,
      v_ext_msg_id,
      COALESCE(NULLIF(v_item->>'transaction_date', '')::TIMESTAMPTZ, v_now),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now),
      NULLIF(v_item->>'deleted_at', '')::TIMESTAMPTZ
    );
    v_restored_transactions := v_restored_transactions + 1;
  END LOOP;

  -- 8. Restore debt_payments (AUD-H1 / SEC-H4: reject NULL wallet_id explicitly)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_debt_payments) LOOP
    v_id := (v_item->>'id')::UUID;
    v_debt_id := (v_item->>'debt_id')::UUID;
    v_wallet_id := NULLIF(v_item->>'wallet_id', '')::UUID;
    v_total_amt := (v_item->>'amount')::BIGINT;

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.debts WHERE id = v_debt_id AND user_id = p_user_id::text
    ) THEN
      RAISE EXCEPTION 'INVALID_DEBT_REFERENCE';
    END IF;

    IF v_wallet_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    INSERT INTO public.debt_payments (
      id, debt_id, user_id, wallet_id, amount, idempotency_key, note, paid_at
    ) VALUES (
      v_id,
      v_debt_id,
      p_user_id::text,
      v_wallet_id,
      v_total_amt,
      NULLIF(v_item->>'idempotency_key', ''),
      NULLIF(v_item->>'note', ''),
      COALESCE(NULLIF(v_item->>'paid_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_debt_payments := v_restored_debt_payments + 1;
  END LOOP;

  -- 9. Restore wallet_reconciliations
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_wallet_reconciliations) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := (v_item->>'account_id')::UUID;
    v_adj_tx_id := NULLIF(v_item->>'adjustment_transaction_id', '')::UUID;

    IF NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF v_adj_tx_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.transactions WHERE id = v_adj_tx_id AND user_id = p_user_id
    ) THEN
      v_adj_tx_id := NULL;
    END IF;

    INSERT INTO public.wallet_reconciliations (
      id, user_id, account_id, recorded_balance, actual_balance, delta,
      resolution_type, adjustment_transaction_id, note, idempotency_key, reconciled_at
    ) VALUES (
      v_id,
      p_user_id,
      v_wallet_id,
      (v_item->>'recorded_balance')::NUMERIC,
      (v_item->>'actual_balance')::NUMERIC,
      (v_item->>'delta')::NUMERIC,
      v_item->>'resolution_type',
      v_adj_tx_id,
      NULLIF(v_item->>'note', ''),
      NULLIF(v_item->>'idempotency_key', ''),
      COALESCE(NULLIF(v_item->>'reconciled_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_reconciliations := v_restored_reconciliations + 1;
  END LOOP;

  -- 10. Restore recurring_bills
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_recurring_bills) LOOP
    v_id := (v_item->>'id')::UUID;
    v_total_amt := (v_item->>'amount')::BIGINT;
    v_interval_months := COALESCE((v_item->>'interval_months')::INT, 1);
    v_due_day := COALESCE((v_item->>'due_day')::INT, 1);
    v_wallet_id := NULLIF(v_item->>'default_wallet_id', '')::UUID;

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;
    IF v_interval_months < 1 OR v_interval_months > 120 OR v_due_day < 1 OR v_due_day > 31 THEN
      RAISE EXCEPTION 'INVALID_BACKUP_RECURRING_BILL';
    END IF;

    IF v_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      v_wallet_id := NULL;
    END IF;

    v_raw_cat_id := NULLIF(v_item->>'category_id', '')::UUID;
    v_resolved_cat_id := NULL;
    IF v_raw_cat_id IS NOT NULL THEN
      SELECT id INTO v_resolved_cat_id
      FROM public.categories
      WHERE id = v_raw_cat_id
        AND (user_id IS NULL OR user_id = p_user_id)
      LIMIT 1;
    END IF;
    IF v_resolved_cat_id IS NULL AND v_raw_cat_id IS NOT NULL THEN
      SELECT ref->>'slug', ref->>'name', ref->>'type'
      INTO v_ref_slug, v_ref_name, v_ref_type
      FROM jsonb_array_elements(v_sys_refs) AS ref
      WHERE (ref->>'id') = v_raw_cat_id::text
      LIMIT 1;
      IF v_ref_slug IS NOT NULL OR v_ref_name IS NOT NULL THEN
        SELECT id INTO v_resolved_cat_id
        FROM public.categories
        WHERE user_id IS NULL
          AND type = 'expense'
          AND (
            (v_ref_slug IS NOT NULL AND slug = v_ref_slug)
            OR (v_ref_name IS NOT NULL AND LOWER(name) = LOWER(v_ref_name))
          )
        LIMIT 1;
      END IF;
    END IF;

    SELECT COALESCE(
      ARRAY(
        SELECT DISTINCT (val)::INT
        FROM jsonb_array_elements_text(COALESCE(v_item->'reminder_days_before', '[]'::jsonb)) AS val
        WHERE (val)::INT >= 0 AND (val)::INT <= 60
        ORDER BY (val)::INT DESC
      ),
      ARRAY[]::INT[]
    ) INTO v_reminder_days;

    IF cardinality(v_reminder_days) = 0 THEN
      v_reminder_days := CASE WHEN v_interval_months >= 2 THEN ARRAY[7, 1, 0] ELSE ARRAY[1, 0] END;
    END IF;

    INSERT INTO public.recurring_bills (
      id, user_id, name, amount, category_id, default_wallet_id,
      interval_months, due_day, next_due_date, reminder_days_before,
      is_active, notes, created_at, updated_at
    ) VALUES (
      v_id,
      p_user_id,
      COALESCE(NULLIF(TRIM(v_item->>'name'), ''), 'Tagihan Rutin'),
      v_total_amt,
      v_resolved_cat_id,
      v_wallet_id,
      v_interval_months,
      v_due_day,
      (v_item->>'next_due_date')::DATE,
      v_reminder_days,
      COALESCE((v_item->>'is_active')::BOOLEAN, true),
      NULLIF(v_item->>'notes', ''),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now),
      COALESCE(NULLIF(v_item->>'updated_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_recurring_bills := v_restored_recurring_bills + 1;
  END LOOP;

  -- 11. Restore recurring_bill_payments
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_recurring_bill_payments) LOOP
    v_id := (v_item->>'id')::UUID;
    v_bill_id := (v_item->>'recurring_bill_id')::UUID;
    v_wallet_id := (v_item->>'wallet_id')::UUID;
    v_adj_tx_id := NULLIF(v_item->>'transaction_id', '')::UUID;
    v_total_amt := (v_item->>'amount_paid')::BIGINT;

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.recurring_bills WHERE id = v_bill_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_BACKUP_RECURRING_BILL_REFERENCE';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF v_adj_tx_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.transactions WHERE id = v_adj_tx_id AND user_id = p_user_id
    ) THEN
      v_adj_tx_id := NULL;
    END IF;

    INSERT INTO public.recurring_bill_payments (
      id, recurring_bill_id, user_id, cycle_due_date, paid_date,
      amount_paid, wallet_id, transaction_id, created_at
    ) VALUES (
      v_id,
      v_bill_id,
      p_user_id,
      (v_item->>'cycle_due_date')::DATE,
      (v_item->>'paid_date')::DATE,
      v_total_amt,
      v_wallet_id,
      v_adj_tx_id,
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_recurring_bill_payments := v_restored_recurring_bill_payments + 1;
  END LOOP;

  -- 12. Restore non-secret user preferences
  v_default_wallet_raw := NULLIF(TRIM(COALESCE(p_snapshot->'userPreferences'->>'defaultWalletId', '')), '');
  IF v_default_wallet_raw IS NOT NULL THEN
    BEGIN
      v_default_wallet_id := v_default_wallet_raw::UUID;
    EXCEPTION WHEN OTHERS THEN
      v_default_wallet_id := NULL;
    END;

    IF v_default_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM public.wallets
      WHERE id = v_default_wallet_id
        AND user_id = p_user_id
        AND is_archived = false
    ) THEN
      v_default_wallet_id := NULL;
    END IF;
  END IF;

  v_ef_target_raw := NULLIF(TRIM(COALESCE(p_snapshot->'userPreferences'->>'emergencyFundTargetMonths', '')), '');
  IF v_ef_target_raw IS NOT NULL THEN
    BEGIN
      v_ef_target_months := v_ef_target_raw::INT;
    EXCEPTION WHEN OTHERS THEN
      v_ef_target_months := 6;
    END;
    IF v_ef_target_months < 1 OR v_ef_target_months > 60 THEN
      v_ef_target_months := 6;
    END IF;
  ELSE
    v_ef_target_months := 6;
  END IF;

  UPDATE public.users
  SET default_wallet_id = v_default_wallet_id,
      payment_accounts = v_payment_accounts,
      emergency_fund_target_months = v_ef_target_months
  WHERE id = p_user_id;

  v_restored_payment_accounts := jsonb_array_length(v_payment_accounts);

  -- 13. Mandatory Post-Restore Self-Audit Ledger Integrity Gate
  SELECT account_id, account_name, stored_balance, computed_balance, drift, is_healthy
  INTO v_drift_row
  FROM public.check_ledger_integrity_for_user(p_user_id)
  WHERE drift <> 0 OR is_healthy = false
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'RESTORE_LEDGER_DRIFT_DETECTED: wallet=% stored=% computed=% drift=%',
      v_drift_row.account_name,
      v_drift_row.stored_balance,
      v_drift_row.computed_balance,
      v_drift_row.drift;
  END IF;

  SELECT
    w.id AS account_id,
    w.name AS account_name,
    w.is_archived,
    w.current_balance AS stored_balance,
    (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id))::BIGINT AS computed_balance,
    (w.current_balance - (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id)))::BIGINT AS drift
  INTO v_all_wallet_audit
  FROM public.wallets w
  WHERE w.user_id = p_user_id
    AND (
      w.current_balance <> (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id))::BIGINT
      OR (w.is_archived = true AND w.current_balance <> 0)
    )
  ORDER BY w.created_at ASC
  LIMIT 1;

  IF FOUND THEN
    IF v_all_wallet_audit.is_archived AND v_all_wallet_audit.stored_balance <> 0 THEN
      RAISE EXCEPTION 'RESTORE_LEDGER_DRIFT_DETECTED: archived_wallet=% non_zero_balance=%',
        v_all_wallet_audit.account_name,
        v_all_wallet_audit.stored_balance;
    END IF;

    RAISE EXCEPTION 'RESTORE_LEDGER_DRIFT_DETECTED: wallet=% archived=% stored=% computed=% drift=%',
      v_all_wallet_audit.account_name,
      v_all_wallet_audit.is_archived,
      v_all_wallet_audit.stored_balance,
      v_all_wallet_audit.computed_balance,
      v_all_wallet_audit.drift;
  END IF;

  RETURN jsonb_build_object(
    'restoredAt', v_now,
    'restoredCounts', jsonb_build_object(
      'wallets', v_restored_wallets,
      'categories', v_restored_categories,
      'paymentAccounts', v_restored_payment_accounts,
      'savingsGoals', v_restored_savings_goals,
      'budgets', v_restored_budgets,
      'receivables', v_restored_receivables,
      'debts', v_restored_debts,
      'transactions', v_restored_transactions,
      'debtPayments', v_restored_debt_payments,
      'walletReconciliations', v_restored_reconciliations,
      'recurringBills', v_restored_recurring_bills,
      'recurringBillPayments', v_restored_recurring_bill_payments
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_user_backup_atomic(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_user_backup_atomic(UUID, JSONB) TO service_role;

-- ============================================================================
-- 3. Fix SQLSTATE 55000 (unassigned RECORD) + CONC-M6 + AUD-L3 in 4 RPCs
-- ============================================================================
CREATE OR REPLACE FUNCTION public.settle_receivable(
    p_user_id UUID,
    p_debtor_query TEXT DEFAULT NULL,
    p_receivable_id UUID DEFAULT NULL,
    p_amount NUMERIC DEFAULT NULL,
    p_wallet_id UUID DEFAULT NULL,
    p_external_message_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing_tx_id UUID;
    v_rcvb RECORD;
    v_wallet public.wallets%ROWTYPE;
    v_wallet_found BOOLEAN := false;
    v_cat_lainnya_id UUID;
    v_remaining_to_apply NUMERIC;
    v_row_owed NUMERIC;
    v_pay_now NUMERIC;
    v_pay_now_bigint BIGINT;
    v_new_paid_numeric NUMERIC;
    v_is_fully_paid BOOLEAN;
    v_total_paid_now BIGINT := 0;
    v_settled_count INT := 0;
    v_debtor_label TEXT := '';
    v_target_wallet_id UUID := p_wallet_id;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_remaining_debt NUMERIC := 0;
    v_tx_id UUID;
    v_ext_id VARCHAR(128) := NULLIF(LEFT(TRIM(COALESCE(p_external_message_id, '')), 128), '')::VARCHAR;
    v_candidate_ids UUID[] := ARRAY[]::UUID[];
BEGIN
    IF v_ext_id IS NOT NULL THEN
        SELECT id INTO v_existing_tx_id
        FROM public.transactions
        WHERE external_message_id = v_ext_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object('duplicate', true, 'transaction_id', v_existing_tx_id);
        END IF;
    END IF;

    IF p_amount IS NOT NULL AND ROUND(p_amount) <= 0 THEN
        RETURN jsonb_build_object('settled', false, 'message', 'Nominal pelunasan harus minimal Rp1.');
    END IF;

    -- Identify candidate receivable IDs and lock in canonical order: 1. debts -> 2. receivables -> 3. wallets
    SELECT COALESCE(array_agg(id ORDER BY id ASC), ARRAY[]::UUID[])
    INTO v_candidate_ids
    FROM public.receivables
    WHERE user_id = p_user_id
      AND status IN ('unpaid', 'partial')
      AND (
          (p_receivable_id IS NOT NULL AND id = p_receivable_id)
          OR (p_receivable_id IS NULL AND p_debtor_query IS NOT NULL AND debtor_name_normalized = LOWER(TRIM(p_debtor_query)))
      );

    IF array_length(v_candidate_ids, 1) IS NULL THEN
        RETURN jsonb_build_object(
            'settled', false,
            'message', 'Tidak ada piutang aktif yang cocok untuk dilunasi.'
        );
    END IF;

    PERFORM 1
    FROM public.debts
    WHERE user_id = p_user_id::text
      AND id = ANY(v_candidate_ids)
    ORDER BY id ASC
    FOR UPDATE;

    PERFORM 1
    FROM public.receivables
    WHERE user_id = p_user_id
      AND id = ANY(v_candidate_ids)
    ORDER BY id ASC
    FOR UPDATE;

    v_remaining_to_apply := CASE WHEN p_amount IS NOT NULL THEN ROUND(p_amount) ELSE NULL END;

    FOR v_rcvb IN
        SELECT *
        FROM public.receivables
        WHERE user_id = p_user_id
          AND id = ANY(v_candidate_ids)
          AND status IN ('unpaid', 'partial')
        ORDER BY occurred_at ASC, created_at ASC, id ASC
    LOOP
        IF v_debtor_label = '' THEN
            v_debtor_label := v_rcvb.debtor_name;
        END IF;

        IF v_target_wallet_id IS NULL THEN
            v_target_wallet_id := v_rcvb.wallet_id;
        END IF;

        v_row_owed := v_rcvb.total_amount - v_rcvb.paid_amount;
        IF v_row_owed <= 0 THEN
            CONTINUE;
        END IF;

        -- AUD-L3: Close sub-rupiah fractional dust (< 1 Rp) cleanly when settling in full
        IF v_row_owed < 1 THEN
            IF v_remaining_to_apply IS NULL THEN
                UPDATE public.receivables
                SET paid_amount = total_amount,
                    status = 'paid',
                    settled_at = COALESCE(settled_at, NOW())
                WHERE id = v_rcvb.id;

                UPDATE public.debts
                SET paid_amount = total_amount,
                    status = 'paid',
                    updated_at = NOW()
                WHERE id = v_rcvb.id
                  AND user_id = p_user_id::text
                  AND status IN ('unpaid', 'partial');

                v_settled_count := v_settled_count + 1;
            END IF;
            CONTINUE;
        END IF;

        IF v_remaining_to_apply IS NULL THEN
            v_pay_now := v_row_owed;
        ELSE
            v_pay_now := LEAST(v_remaining_to_apply, v_row_owed);
            v_remaining_to_apply := v_remaining_to_apply - v_pay_now;
        END IF;

        v_pay_now_bigint := ROUND(v_pay_now)::BIGINT;
        IF v_pay_now_bigint > 0 THEN
            -- Snap remaining sub-rupiah dust (< 1 Rp) to fully paid
            v_is_fully_paid := (v_rcvb.paid_amount + v_pay_now_bigint >= v_rcvb.total_amount)
                OR ((v_rcvb.total_amount - (v_rcvb.paid_amount + v_pay_now_bigint)) < 1);
            v_new_paid_numeric := CASE
                WHEN v_is_fully_paid THEN v_rcvb.total_amount
                ELSE v_rcvb.paid_amount + v_pay_now_bigint
            END;

            UPDATE public.receivables
            SET paid_amount = v_new_paid_numeric,
                status = CASE WHEN v_is_fully_paid THEN 'paid' ELSE 'partial' END,
                settled_at = CASE WHEN v_is_fully_paid THEN COALESCE(settled_at, NOW()) ELSE settled_at END
            WHERE id = v_rcvb.id;

            UPDATE public.debts
            SET paid_amount = CASE
                    WHEN v_is_fully_paid THEN total_amount
                    ELSE LEAST(total_amount, paid_amount + v_pay_now_bigint)
                END,
                status = CASE
                    WHEN v_is_fully_paid OR LEAST(total_amount, paid_amount + v_pay_now_bigint) >= total_amount THEN 'paid'
                    ELSE 'partial'
                END,
                updated_at = NOW()
            WHERE id = v_rcvb.id
              AND user_id = p_user_id::text
              AND status IN ('unpaid', 'partial');

            v_total_paid_now := v_total_paid_now + v_pay_now_bigint;
            v_settled_count := v_settled_count + 1;
        END IF;

        IF v_remaining_to_apply IS NOT NULL AND v_remaining_to_apply <= 0 THEN
            EXIT;
        END IF;
    END LOOP;

    IF v_settled_count = 0 THEN
        RETURN jsonb_build_object(
            'settled', false,
            'message', 'Tidak ada piutang aktif yang cocok untuk dilunasi.'
        );
    END IF;

    -- AUD-H2 + CONC-M6: Use %ROWTYPE + boolean flag, and filter is_archived = false when p_wallet_id IS NULL
    IF v_target_wallet_id IS NOT NULL THEN
        IF p_wallet_id IS NOT NULL THEN
            SELECT *
            INTO v_wallet
            FROM public.wallets
            WHERE id = v_target_wallet_id AND user_id = p_user_id
            FOR UPDATE;

            IF FOUND THEN
                IF v_wallet.is_archived THEN
                    RAISE EXCEPTION 'WALLET_ARCHIVED';
                END IF;
                v_wallet_found := true;
            END IF;
        ELSE
            SELECT *
            INTO v_wallet
            FROM public.wallets
            WHERE id = v_target_wallet_id
              AND user_id = p_user_id
              AND is_archived = false
            FOR UPDATE;

            IF FOUND THEN
                v_wallet_found := true;
            END IF;
        END IF;
    END IF;

    IF NOT v_wallet_found THEN
        SELECT *
        INTO v_wallet
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false
        ORDER BY created_at ASC, id ASC
        LIMIT 1
        FOR UPDATE;

        IF FOUND THEN
            v_wallet_found := true;
        END IF;
    END IF;

    IF NOT v_wallet_found THEN
        RAISE EXCEPTION 'Wallet not found';
    END IF;

    v_new_balance := v_wallet.current_balance + v_total_paid_now;
    IF v_total_paid_now > 0 THEN
        UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

        SELECT id INTO v_cat_lainnya_id
        FROM public.categories
        WHERE user_id IS NULL AND type = 'income' AND slug = 'lainnya-in'
        LIMIT 1;

        INSERT INTO public.transactions (
            user_id, wallet_id, category_id, type, amount, description, source, external_message_id
        )
        VALUES (
            p_user_id, v_wallet.id, v_cat_lainnya_id, 'pelunasan', v_total_paid_now,
            'Pelunasan piutang ' || v_debtor_label, 'telegram', v_ext_id
        )
        RETURNING id INTO v_tx_id;
    END IF;

    SELECT COALESCE(SUM(total_amount - paid_amount), 0) INTO v_remaining_debt
    FROM public.receivables
    WHERE user_id = p_user_id
      AND status IN ('unpaid', 'partial')
      AND debtor_name_normalized = LOWER(TRIM(v_debtor_label));

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'settled', true,
        'transaction_id', v_tx_id,
        'debtor_name', v_debtor_label,
        'paid_amount', v_total_paid_now,
        'settled_count', v_settled_count,
        'remaining_debt', v_remaining_debt,
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_pending_receipt(
    p_user_id UUID,
    p_draft_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_draft RECORD;
    v_wallet public.wallets%ROWTYPE;
    v_wallet_found BOOLEAN := false;
    v_category public.categories%ROWTYPE;
    v_category_found BOOLEAN := false;
    v_amount BIGINT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_tx_id UUID;
    v_ext_id VARCHAR(128);
BEGIN
    SELECT id, user_id, merchant, description, amount, type, category_id, wallet_id, occurred_at, status, expires_at
    INTO v_draft
    FROM public.pending_receipts
    WHERE id = p_draft_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('confirmed', false, 'code', 'NOT_FOUND', 'message', 'Draft struk tidak ditemukan.');
    END IF;

    IF v_draft.status <> 'pending' THEN
        RETURN jsonb_build_object(
            'confirmed', false,
            'code', 'ALREADY_PROCESSED',
            'status', v_draft.status,
            'message', CASE
                WHEN v_draft.status = 'confirmed' THEN 'Struk ini sudah dikonfirmasi sebelumnya.'
                ELSE 'Struk ini sudah dibatalkan sebelumnya.'
            END
        );
    END IF;

    IF v_draft.expires_at IS NOT NULL AND v_draft.expires_at <= NOW() THEN
        UPDATE public.pending_receipts SET status = 'cancelled', updated_at = NOW() WHERE id = p_draft_id;
        RETURN jsonb_build_object(
            'confirmed', false,
            'code', 'EXPIRED',
            'message', 'Draft struk sudah kedaluwarsa. Silakan kirim ulang foto struk.'
        );
    END IF;

    v_amount := ROUND(v_draft.amount)::BIGINT;
    IF v_amount <= 0 THEN
        RETURN jsonb_build_object('confirmed', false, 'code', 'INVALID_AMOUNT', 'message', 'Nominal struk harus lebih dari 0.');
    END IF;

    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT *
        INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id AND user_id = p_user_id
        FOR UPDATE;

        IF FOUND THEN
            IF v_wallet.is_archived THEN
                RAISE EXCEPTION 'WALLET_ARCHIVED';
            END IF;
            v_wallet_found := true;
        END IF;
    END IF;

    IF NOT v_wallet_found THEN
        SELECT *
        INTO v_wallet
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false
        ORDER BY created_at ASC, id ASC
        LIMIT 1
        FOR UPDATE;

        IF FOUND THEN
            v_wallet_found := true;
        END IF;
    END IF;

    IF NOT v_wallet_found THEN
        RETURN jsonb_build_object('confirmed', false, 'code', 'WALLET_NOT_FOUND', 'message', 'Dompet aktif tidak ditemukan.');
    END IF;

    IF v_draft.category_id IS NOT NULL THEN
        SELECT * INTO v_category FROM public.categories WHERE id = v_draft.category_id;
        IF FOUND THEN
            v_category_found := true;
        END IF;
    END IF;

    IF NOT v_category_found THEN
        SELECT * INTO v_category
        FROM public.categories
        WHERE user_id IS NULL
          AND type = v_draft.type
          AND slug = CASE WHEN v_draft.type = 'income' THEN 'lainnya-in' ELSE 'lainnya' END
        LIMIT 1;
        IF FOUND THEN
            v_category_found := true;
        END IF;
    END IF;

    IF v_draft.type = 'expense' THEN
        v_new_balance := v_wallet.current_balance - v_amount;
    ELSE
        v_new_balance := v_wallet.current_balance + v_amount;
    END IF;

    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    v_ext_id := 'tg_rcpt_' || p_draft_id::text;

    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
    )
    VALUES (
        p_user_id, v_wallet.id, v_category.id, v_draft.type, v_amount,
        TRIM(v_draft.description), 'telegram', v_ext_id, v_draft.occurred_at
    )
    RETURNING id INTO v_tx_id;

    UPDATE public.pending_receipts SET status = 'confirmed', updated_at = NOW() WHERE id = p_draft_id;

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'confirmed', true,
        'transaction_id', v_tx_id,
        'type', v_draft.type,
        'amount', v_amount,
        'description', v_draft.description,
        'transaction_date', v_draft.occurred_at,
        'category_name', COALESCE(v_category.name, 'Lainnya'),
        'category_icon', COALESCE(v_category.icon, '📌'),
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_split_self_only(
    p_user_id UUID,
    p_draft_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_draft RECORD;
    v_wallet public.wallets%ROWTYPE;
    v_wallet_found BOOLEAN := false;
    v_category public.categories%ROWTYPE;
    v_category_found BOOLEAN := false;
    v_my_amount BIGINT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_tx_id UUID;
    v_desc TEXT;
BEGIN
    SELECT id, user_id, merchant, description, category_id, wallet_id, occurred_at, status, split_json, expires_at
    INTO v_draft
    FROM public.pending_receipts
    WHERE id = p_draft_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk tidak ditemukan.');
    END IF;

    IF v_draft.status NOT IN ('split_ready', 'pending') THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk ini sudah dikonfirmasi atau dibatalkan.');
    END IF;

    IF v_draft.expires_at IS NOT NULL AND v_draft.expires_at <= NOW() THEN
        UPDATE public.pending_receipts SET status = 'cancelled', updated_at = NOW() WHERE id = p_draft_id;
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk sudah kedaluwarsa. Silakan kirim ulang foto struk.');
    END IF;

    v_my_amount := ROUND(COALESCE((v_draft.split_json->>'my_total')::NUMERIC, 0))::BIGINT;
    IF v_my_amount <= 0 THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Porsi Saya bernilai Rp0, tidak ada pengeluaran untuk dicatat.');
    END IF;

    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT * INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id AND user_id = p_user_id
        FOR UPDATE;

        IF FOUND THEN
            IF v_wallet.is_archived THEN
                RAISE EXCEPTION 'WALLET_ARCHIVED';
            END IF;
            v_wallet_found := true;
        END IF;
    END IF;

    IF NOT v_wallet_found THEN
        SELECT * INTO v_wallet
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false
        ORDER BY created_at ASC, id ASC
        LIMIT 1
        FOR UPDATE;

        IF FOUND THEN
            v_wallet_found := true;
        END IF;
    END IF;

    IF NOT v_wallet_found THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Dompet aktif tidak ditemukan.');
    END IF;

    IF v_draft.category_id IS NOT NULL THEN
        SELECT * INTO v_category FROM public.categories WHERE id = v_draft.category_id;
        IF FOUND THEN
            v_category_found := true;
        END IF;
    END IF;

    IF NOT v_category_found THEN
        SELECT * INTO v_category
        FROM public.categories
        WHERE user_id IS NULL AND type = 'expense' AND slug = 'lainnya'
        LIMIT 1;
        IF FOUND THEN
            v_category_found := true;
        END IF;
    END IF;

    v_new_balance := v_wallet.current_balance - v_my_amount;
    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    v_desc := v_draft.merchant || ' (Porsi Saya - Split Bill)';

    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
    )
    VALUES (
        p_user_id, v_wallet.id, v_category.id, 'expense', v_my_amount, v_desc, 'telegram', 'tg_rcpt_self_' || p_draft_id::text, v_draft.occurred_at
    )
    RETURNING id INTO v_tx_id;

    UPDATE public.pending_receipts SET status = 'confirmed', updated_at = NOW() WHERE id = p_draft_id;

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'confirmed', true,
        'transaction_id', v_tx_id,
        'amount', v_my_amount,
        'description', v_desc,
        'transaction_date', v_draft.occurred_at,
        'category_name', COALESCE(v_category.name, 'Lainnya'),
        'category_icon', COALESCE(v_category.icon, '📌'),
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_split_talangan(
    p_user_id UUID,
    p_draft_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_draft RECORD;
    v_wallet public.wallets%ROWTYPE;
    v_wallet_found BOOLEAN := false;
    v_category public.categories%ROWTYPE;
    v_cat_lainnya_id UUID;
    v_grand_total BIGINT;
    v_my_amount BIGINT;
    v_others_total BIGINT;
    v_friends_sum BIGINT := 0;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_my_tx_id UUID;
    v_tal_tx_id UUID;
    v_rcvb_id UUID;
    v_friend JSONB;
    v_friend_amount BIGINT;
    v_friend_names TEXT := '';
    v_rcvb_count INT := 0;
BEGIN
    SELECT id, user_id, merchant, amount, category_id, wallet_id, occurred_at, status, split_json, expires_at
    INTO v_draft
    FROM public.pending_receipts
    WHERE id = p_draft_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk tidak ditemukan.');
    END IF;

    IF v_draft.status <> 'split_ready' THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk ini sudah dikonfirmasi atau belum di-split.');
    END IF;

    IF v_draft.expires_at IS NOT NULL AND v_draft.expires_at <= NOW() THEN
        UPDATE public.pending_receipts SET status = 'cancelled', updated_at = NOW() WHERE id = p_draft_id;
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk sudah kedaluwarsa. Silakan kirim ulang foto struk.');
    END IF;

    v_grand_total := ROUND(v_draft.amount)::BIGINT;
    v_my_amount := ROUND(COALESCE((v_draft.split_json->>'my_total')::NUMERIC, 0))::BIGINT;

    IF v_grand_total <= 0 OR v_my_amount < 0 OR v_my_amount > v_grand_total THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Rincian split bill tidak valid (porsi tidak cocok dengan total struk).');
    END IF;

    v_others_total := v_grand_total - v_my_amount;

    FOR v_friend IN SELECT * FROM jsonb_array_elements(COALESCE(v_draft.split_json->'friends', '[]'::jsonb))
    LOOP
        v_friend_amount := ROUND(COALESCE((v_friend->>'final_amount')::NUMERIC, 0))::BIGINT;
        IF v_friend_amount <= 0 THEN
            RETURN jsonb_build_object('confirmed', false, 'message', 'Nominal porsi teman pada split bill harus lebih dari Rp0.');
        END IF;
        v_friends_sum := v_friends_sum + v_friend_amount;
    END LOOP;

    IF v_friends_sum <> v_others_total THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Total porsi teman tidak sesuai dengan selisih total struk. Ulangi perhitungan split bill.');
    END IF;

    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT * INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id AND user_id = p_user_id
        FOR UPDATE;

        IF FOUND THEN
            IF v_wallet.is_archived THEN
                RAISE EXCEPTION 'WALLET_ARCHIVED';
            END IF;
            v_wallet_found := true;
        END IF;
    END IF;

    IF NOT v_wallet_found THEN
        SELECT * INTO v_wallet
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false
        ORDER BY created_at ASC, id ASC
        LIMIT 1
        FOR UPDATE;

        IF FOUND THEN
            v_wallet_found := true;
        END IF;
    END IF;

    IF NOT v_wallet_found THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Dompet aktif tidak ditemukan.');
    END IF;

    IF v_draft.category_id IS NOT NULL THEN
        SELECT * INTO v_category FROM public.categories WHERE id = v_draft.category_id;
    END IF;

    SELECT id INTO v_cat_lainnya_id
    FROM public.categories
    WHERE user_id IS NULL AND type = 'expense' AND slug = 'lainnya'
    LIMIT 1;

    v_new_balance := v_wallet.current_balance - v_grand_total;
    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    IF v_my_amount > 0 THEN
        INSERT INTO public.transactions (
            user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
        )
        VALUES (
            p_user_id, v_wallet.id, COALESCE(v_category.id, v_cat_lainnya_id), 'expense', v_my_amount,
            v_draft.merchant || ' (Porsi Saya)', 'telegram', 'tg_rcpt_my_' || p_draft_id::text, v_draft.occurred_at
        )
        RETURNING id INTO v_my_tx_id;
    END IF;

    FOR v_friend IN SELECT * FROM jsonb_array_elements(COALESCE(v_draft.split_json->'friends', '[]'::jsonb))
    LOOP
        v_friend_amount := ROUND((v_friend->>'final_amount')::NUMERIC)::BIGINT;
        INSERT INTO public.receivables (
            user_id, debtor_name, debtor_name_normalized, merchant, items_summary,
            total_amount, paid_amount, status, wallet_id, receipt_draft_id, occurred_at
        )
        VALUES (
            p_user_id,
            TRIM(v_friend->>'name'),
            LOWER(TRIM(v_friend->>'name')),
            v_draft.merchant,
            v_friend->>'items_summary',
            v_friend_amount,
            0,
            'unpaid',
            v_wallet.id,
            p_draft_id,
            v_draft.occurred_at
        )
        RETURNING id INTO v_rcvb_id;

        INSERT INTO public.debts (
            id, user_id, direction, counterparty_name, total_amount, paid_amount,
            note, status, source_wallet_id, affects_wallet
        )
        VALUES (
            v_rcvb_id,
            p_user_id::text,
            'receivable',
            TRIM(v_friend->>'name'),
            v_friend_amount,
            0,
            NULLIF(TRIM(CONCAT_WS(' - ', NULLIF(v_draft.merchant, ''), NULLIF(v_friend->>'items_summary', ''))), ''),
            'unpaid',
            v_wallet.id,
            false
        )
        ON CONFLICT (id) DO NOTHING;

        IF v_friend_names <> '' THEN
            v_friend_names := v_friend_names || ', ';
        END IF;
        v_friend_names := v_friend_names || TRIM(v_friend->>'name');
        v_rcvb_count := v_rcvb_count + 1;
    END LOOP;

    IF v_others_total > 0 THEN
        INSERT INTO public.transactions (
            user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
        )
        VALUES (
            p_user_id, v_wallet.id, COALESCE(v_cat_lainnya_id, v_category.id), 'talangan', v_others_total,
            'Talangan ' || v_draft.merchant || CASE WHEN v_friend_names <> '' THEN ' (' || v_friend_names || ')' ELSE '' END,
            'telegram', 'tg_rcpt_tal_' || p_draft_id::text, v_draft.occurred_at
        )
        RETURNING id INTO v_tal_tx_id;
    END IF;

    UPDATE public.pending_receipts SET status = 'confirmed', updated_at = NOW() WHERE id = p_draft_id;

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'confirmed', true,
        'my_tx_id', v_my_tx_id,
        'talangan_tx_id', v_tal_tx_id,
        'grand_total', v_grand_total,
        'my_amount', v_my_amount,
        'others_total', v_others_total,
        'receivables_count', v_rcvb_count,
        'friend_names', v_friend_names,
        'merchant', v_draft.merchant,
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_receivable(UUID, TEXT, UUID, NUMERIC, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_receivable(UUID, TEXT, UUID, NUMERIC, UUID, TEXT) TO service_role;
REVOKE ALL ON FUNCTION public.confirm_pending_receipt(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_pending_receipt(UUID, UUID) TO service_role;
REVOKE ALL ON FUNCTION public.confirm_split_self_only(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_split_self_only(UUID, UUID) TO service_role;
REVOKE ALL ON FUNCTION public.confirm_split_talangan(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_split_talangan(UUID, UUID) TO service_role;

-- ============================================================================
-- 4. undo_transactions_batch & update_transaction_atomic (AUD-M7 / CONC-M1 / CONC-H6)
-- ============================================================================
ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE OR REPLACE FUNCTION public.undo_transactions_batch(
    p_user_id UUID,
    p_external_id_prefix VARCHAR
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_prefix TEXT := NULLIF(TRIM(COALESCE(p_external_id_prefix, '')), '');
    v_tx RECORD;
    v_to_wallet_id UUID;
    v_target_name TEXT;
    v_signed_delta BIGINT;
    v_undone_count INT := 0;
    v_skipped_protected_count INT := 0;
    v_total_balance BIGINT;
    v_wallet_ids UUID[] := ARRAY[]::UUID[];
    v_tx_ids UUID[] := ARRAY[]::UUID[];
BEGIN
    IF v_prefix IS NULL OR LENGTH(v_prefix) < 4 THEN
        RETURN jsonb_build_object(
            'undone', false,
            'undone_count', 0,
            'message', 'Prefix transaksi tidak valid.'
        );
    END IF;

    -- 1. Lock matching transactions deterministically & capture exact locked v_tx_ids
    FOR v_tx IN
        SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, description
        FROM public.transactions
        WHERE user_id = p_user_id
          AND deleted_at IS NULL
          AND external_message_id IS NOT NULL
          AND LEFT(external_message_id, LENGTH(v_prefix)) = v_prefix
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        v_tx_ids := array_append(v_tx_ids, v_tx.id);

        IF v_tx.type IN ('talangan', 'pelunasan') THEN
            CONTINUE;
        END IF;

        IF v_tx.wallet_id IS NOT NULL THEN
            v_wallet_ids := array_append(v_wallet_ids, v_tx.wallet_id);
        END IF;

        IF v_tx.type = 'transfer' THEN
            v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);
            IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
                v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
                SELECT id INTO v_to_wallet_id
                FROM public.wallets
                WHERE user_id = p_user_id
                  AND LOWER(name) = LOWER(v_target_name)
                  AND is_archived = false
                LIMIT 1;
            END IF;
            IF v_to_wallet_id IS NOT NULL THEN
                v_wallet_ids := array_append(v_wallet_ids, v_to_wallet_id);
            END IF;
        END IF;
    END LOOP;

    IF array_length(v_tx_ids, 1) IS NULL THEN
        RETURN jsonb_build_object(
            'undone', false,
            'undone_count', 0,
            'message', 'Tidak ada transaksi yang dapat dibatalkan.'
        );
    END IF;

    -- 2. Pre-lock ALL distinct involved wallets in deterministic ORDER BY id ASC
    IF array_length(v_wallet_ids, 1) IS NOT NULL THEN
        PERFORM 1
        FROM public.wallets
        WHERE user_id = p_user_id
          AND id = ANY(v_wallet_ids)
        ORDER BY id ASC
        FOR UPDATE;
    END IF;

    -- 3. Roll back ONLY locked v_tx_ids, reversing outflows (expense/transfer/talangan/neg-adj) BEFORE inflows (income/pelunasan/pos-adj)
    FOR v_tx IN
        SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description
        FROM public.transactions
        WHERE user_id = p_user_id
          AND deleted_at IS NULL
          AND id = ANY(v_tx_ids)
        ORDER BY
          CASE
            WHEN type IN ('expense', 'talangan') THEN 0
            WHEN type = 'adjustment' AND COALESCE(signed_delta, CASE WHEN description LIKE '%(+%' THEN amount ELSE -amount END) < 0 THEN 1
            WHEN type = 'transfer' THEN 2
            ELSE 3
          END ASC,
          created_at DESC,
          id DESC
    LOOP
        IF v_tx.type IN ('talangan', 'pelunasan') THEN
            v_skipped_protected_count := v_skipped_protected_count + 1;
            CONTINUE;
        END IF;

        IF v_tx.type = 'transfer' THEN
            v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);

            IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
                v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
                SELECT id INTO v_to_wallet_id
                FROM public.wallets
                WHERE user_id = p_user_id
                  AND LOWER(name) = LOWER(v_target_name)
                  AND is_archived = false
                LIMIT 1;
            END IF;

            IF v_to_wallet_id IS NULL OR v_to_wallet_id = v_tx.wallet_id THEN
                RAISE EXCEPTION 'TRANSFER_DESTINATION_UNRESOLVABLE: Dompet tujuan transfer tidak ditemukan sehingga pembatalan ditolak demi integritas saldo.';
            END IF;

            UPDATE public.wallets
            SET current_balance = current_balance + v_tx.amount
            WHERE id = v_tx.wallet_id AND user_id = p_user_id;

            UPDATE public.wallets
            SET current_balance = current_balance - v_tx.amount
            WHERE id = v_to_wallet_id AND user_id = p_user_id;
        ELSE
            IF v_tx.type = 'expense' THEN
                UPDATE public.wallets
                SET current_balance = current_balance + v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            ELSIF v_tx.type = 'income' THEN
                UPDATE public.wallets
                SET current_balance = current_balance - v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            ELSIF v_tx.type = 'adjustment' THEN
                v_signed_delta := COALESCE(
                    v_tx.signed_delta,
                    CASE
                        WHEN v_tx.description LIKE '%(+%' THEN v_tx.amount
                        ELSE -v_tx.amount
                    END
                );
                UPDATE public.wallets
                SET current_balance = current_balance - v_signed_delta
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            END IF;
        END IF;

        UPDATE public.transactions
        SET deleted_at = now()
        WHERE id = v_tx.id;

        v_undone_count := v_undone_count + 1;
    END LOOP;

    IF v_undone_count = 0 THEN
        RETURN jsonb_build_object(
            'undone', false,
            'undone_count', 0,
            'message', CASE
                WHEN v_skipped_protected_count > 0 THEN 'Transaksi talangan/pelunasan tidak dapat dibatalkan melalui undo cepat. Kelola melalui menu Piutang/Utang.'
                ELSE 'Tidak ada transaksi yang dapat dibatalkan.'
            END
        );
    END IF;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'undone', true,
        'undone_count', v_undone_count,
        'skipped_protected_count', v_skipped_protected_count,
        'total_balance', v_total_balance
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.update_transaction_atomic(
    p_user_id UUID,
    p_tx_id UUID,
    p_description TEXT,
    p_amount BIGINT,
    p_type TEXT,
    p_category_id UUID,
    p_wallet_id UUID,
    p_tx_date TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tx RECORD;
    v_updated_tx RECORD;
    v_clean_desc TEXT;
    v_target_category_id UUID;
    v_cat_type TEXT;
    v_old_delta BIGINT;
    v_new_delta BIGINT;
    v_backfilled_signed_delta BIGINT;
    v_wallet RECORD;
    v_updated_wallets JSONB;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'INVALID_AMOUNT';
    END IF;

    IF p_type NOT IN ('expense', 'income', 'transfer', 'adjustment', 'talangan', 'pelunasan') THEN
        RAISE EXCEPTION 'INVALID_TYPE';
    END IF;

    v_clean_desc := TRIM(COALESCE(p_description, ''));
    IF v_clean_desc = '' THEN
        RAISE EXCEPTION 'Deskripsi transaksi wajib diisi';
    END IF;

    -- Lock target transaction row (include signed_delta for legacy adjustment backfill)
    SELECT id, user_id, wallet_id, category_id, type, amount, signed_delta, description, transaction_date
    INTO v_tx
    FROM public.transactions
    WHERE id = p_tx_id
      AND user_id = p_user_id
      AND deleted_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'TX_NOT_FOUND';
    END IF;

    v_target_category_id := COALESCE(p_category_id, v_tx.category_id);
    IF v_target_category_id IS NOT NULL THEN
        SELECT type
        INTO v_cat_type
        FROM public.categories
        WHERE id = v_target_category_id
          AND (user_id IS NULL OR user_id = p_user_id);

        IF NOT FOUND THEN
            RAISE EXCEPTION 'CATEGORY_NOT_FOUND';
        END IF;

        IF p_type IN ('expense', 'income') AND v_cat_type IS NOT NULL AND v_cat_type <> p_type THEN
            RAISE EXCEPTION 'CATEGORY_TYPE_MISMATCH';
        END IF;
    END IF;

    -- Accounting protection for transfer, adjustment, talangan, and pelunasan
    IF v_tx.type IN ('transfer', 'adjustment', 'talangan', 'pelunasan') THEN
        IF p_amount <> v_tx.amount
           OR p_wallet_id <> v_tx.wallet_id
           OR p_type <> v_tx.type THEN
            RAISE EXCEPTION 'TRANSFER_EDIT_UNSUPPORTED';
        END IF;

        SELECT id, is_archived
        INTO v_wallet
        FROM public.wallets
        WHERE id = p_wallet_id
          AND user_id = p_user_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'WALLET_NOT_FOUND';
        END IF;

        IF v_wallet.is_archived THEN
            RAISE EXCEPTION 'WALLET_ARCHIVED';
        END IF;

        -- AUD-M7: Backfill signed_delta from original description BEFORE overwriting description
        v_backfilled_signed_delta := CASE
            WHEN v_tx.type = 'adjustment' AND v_tx.signed_delta IS NULL THEN
                CASE WHEN v_tx.description LIKE '%(+%' THEN v_tx.amount ELSE -v_tx.amount END
            ELSE v_tx.signed_delta
        END;

        UPDATE public.transactions
        SET description = v_clean_desc,
            signed_delta = v_backfilled_signed_delta,
            category_id = v_target_category_id,
            transaction_date = COALESCE(p_tx_date, transaction_date),
            updated_at = now()
        WHERE id = v_tx.id
          AND user_id = p_user_id
        RETURNING * INTO v_updated_tx;

        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', id,
                    'name', name,
                    'slug', slug,
                    'current_balance', current_balance
                ) ORDER BY created_at ASC
            ),
            '[]'::jsonb
        )
        INTO v_updated_wallets
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false;

        RETURN jsonb_build_object(
            'transaction', to_jsonb(v_updated_tx),
            'updatedWallets', v_updated_wallets
        );
    END IF;

    IF p_type NOT IN ('expense', 'income') THEN
        RAISE EXCEPTION 'INVALID_TYPE';
    END IF;

    FOR v_wallet IN
        SELECT id, is_archived
        FROM public.wallets
        WHERE id IN (v_tx.wallet_id, p_wallet_id)
          AND user_id = p_user_id
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        IF v_wallet.is_archived THEN
            RAISE EXCEPTION 'WALLET_ARCHIVED';
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
        FROM public.wallets
        WHERE id = p_wallet_id
          AND user_id = p_user_id
          AND is_archived = false
    ) THEN
        RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    v_old_delta := CASE
        WHEN v_tx.type = 'expense' THEN v_tx.amount
        WHEN v_tx.type = 'income' THEN -v_tx.amount
        ELSE 0
    END;

    v_new_delta := CASE
        WHEN p_type = 'expense' THEN -p_amount
        WHEN p_type = 'income' THEN p_amount
        ELSE 0
    END;

    IF v_tx.wallet_id = p_wallet_id THEN
        UPDATE public.wallets
        SET current_balance = current_balance + v_old_delta + v_new_delta
        WHERE id = p_wallet_id AND user_id = p_user_id;
    ELSE
        UPDATE public.wallets
        SET current_balance = current_balance + v_old_delta
        WHERE id = v_tx.wallet_id AND user_id = p_user_id;

        UPDATE public.wallets
        SET current_balance = current_balance + v_new_delta
        WHERE id = p_wallet_id AND user_id = p_user_id;
    END IF;

    UPDATE public.transactions
    SET description = v_clean_desc,
        amount = p_amount,
        type = p_type,
        category_id = v_target_category_id,
        wallet_id = p_wallet_id,
        transaction_date = COALESCE(p_tx_date, transaction_date),
        updated_at = now()
    WHERE id = v_tx.id
      AND user_id = p_user_id
    RETURNING * INTO v_updated_tx;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', id,
                'name', name,
                'slug', slug,
                'current_balance', current_balance
            ) ORDER BY created_at ASC
        ),
        '[]'::jsonb
    )
    INTO v_updated_wallets
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'transaction', to_jsonb(v_updated_tx),
        'updatedWallets', v_updated_wallets
    );
END;
$$;

REVOKE ALL ON FUNCTION public.undo_transactions_batch(UUID, VARCHAR) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.undo_transactions_batch(UUID, VARCHAR) TO service_role;
REVOKE ALL ON FUNCTION public.update_transaction_atomic(UUID, UUID, TEXT, BIGINT, TEXT, UUID, UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_transaction_atomic(UUID, UUID, TEXT, BIGINT, TEXT, UUID, UUID, TIMESTAMPTZ) TO service_role;

-- ============================================================================
-- 5. archive_wallet_atomic (CONC-H1: FOR NO KEY UPDATE on users)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.archive_wallet_atomic(
    p_user_id UUID,
    p_wallet_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_target RECORD;
    v_active_count INT := 0;
    v_current_default UUID;
    v_new_default_id UUID := NULL;
BEGIN
    SELECT default_wallet_id
    INTO v_current_default
    FROM public.users
    WHERE id = p_user_id
    FOR NO KEY UPDATE;

    PERFORM 1
    FROM public.wallets
    WHERE user_id = p_user_id
      AND (is_archived = false OR id = p_wallet_id)
    ORDER BY id ASC
    FOR UPDATE;

    SELECT id, name, current_balance, is_archived
    INTO v_target
    FROM public.wallets
    WHERE id = p_wallet_id
      AND user_id = p_user_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    IF v_target.is_archived THEN
        RETURN jsonb_build_object(
            'archivedWalletId', p_wallet_id,
            'newDefaultWalletId', v_current_default,
            'alreadyArchived', true
        );
    END IF;

    IF COALESCE(v_target.current_balance, 0) <> 0 THEN
        RAISE EXCEPTION 'WALLET_BALANCE_NOT_ZERO';
    END IF;

    SELECT COUNT(*)::INT
    INTO v_active_count
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    IF v_active_count <= 1 THEN
        RAISE EXCEPTION 'LAST_ACTIVE_WALLET';
    END IF;

    UPDATE public.wallets
    SET is_archived = true,
        archived_at = now()
    WHERE id = p_wallet_id
      AND user_id = p_user_id;

    IF v_current_default = p_wallet_id THEN
        SELECT id
        INTO v_new_default_id
        FROM public.wallets
        WHERE user_id = p_user_id
          AND is_archived = false
          AND id <> p_wallet_id
        ORDER BY created_at ASC, id ASC
        LIMIT 1;

        UPDATE public.users
        SET default_wallet_id = v_new_default_id
        WHERE id = p_user_id;
    ELSE
        v_new_default_id := v_current_default;
    END IF;

    RETURN jsonb_build_object(
        'archivedWalletId', p_wallet_id,
        'newDefaultWalletId', v_new_default_id,
        'alreadyArchived', false
    );
END;
$$;

REVOKE ALL ON FUNCTION public.archive_wallet_atomic(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_wallet_atomic(UUID, UUID) TO service_role;

-- ============================================================================
-- 6. reconcile_account_balance_atomic & reconcile_wallet_balance (CONC-H2)
-- ============================================================================
DROP FUNCTION IF EXISTS public.reconcile_account_balance_atomic(UUID, UUID, BIGINT, TEXT, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.reconcile_wallet_balance(UUID, UUID, BIGINT, VARCHAR);

CREATE OR REPLACE FUNCTION public.reconcile_account_balance_atomic(
  p_user_id UUID,
  p_account_id UUID,
  p_actual_balance BIGINT,
  p_resolution_type TEXT DEFAULT 'adjustment',
  p_category_id UUID DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_expected_recorded_balance BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_clean_key TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
  v_ext_msg_id VARCHAR(128) := CASE
    WHEN NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '') IS NOT NULL
      THEN LEFT('reconcile_' || TRIM(p_idempotency_key), 128)::VARCHAR(128)
    ELSE NULL
  END;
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

  IF p_actual_balance < 0 THEN
    RAISE EXCEPTION 'NEGATIVE_TARGET_BALANCE';
  END IF;

  IF p_resolution_type NOT IN ('matched', 'adjustment', 'recorded_mutation') THEN
    RAISE EXCEPTION 'INVALID_RESOLUTION_TYPE';
  END IF;

  SELECT id, name, current_balance, is_archived
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_account_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  IF v_wallet.is_archived THEN
    RAISE EXCEPTION 'WALLET_ARCHIVED';
  END IF;

  IF v_clean_key IS NOT NULL THEN
    SELECT r.*, w.name AS wallet_name
    INTO v_existing
    FROM public.wallet_reconciliations r
    JOIN public.wallets w ON w.id = r.account_id
    WHERE r.user_id = p_user_id
      AND r.idempotency_key = v_clean_key
    LIMIT 1;

    IF FOUND THEN
      IF v_existing.account_id <> p_account_id OR v_existing.actual_balance::BIGINT <> p_actual_balance THEN
        RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT';
      END IF;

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

  -- CONC-H2: Reject stale reconciliation if wallet balance moved since preview
  IF p_expected_recorded_balance IS NOT NULL AND v_wallet.current_balance <> p_expected_recorded_balance THEN
    RAISE EXCEPTION 'STALE_WALLET_BALANCE|wallet=%|expected=%|actual=%',
      COALESCE(NULLIF(TRIM(v_wallet.name), ''), 'Dompet'),
      p_expected_recorded_balance,
      v_wallet.current_balance;
  END IF;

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
        user_id, wallet_id, category_id, type, amount, signed_delta,
        description, source, external_message_id, transaction_date
      )
      VALUES (
        p_user_id, v_wallet.id, v_cat_id, 'adjustment', ABS(v_delta), v_delta,
        v_desc, 'web', v_ext_msg_id, v_now
      )
      RETURNING id INTO v_tx_id;
    ELSE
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
          AND slug IN ('lainnya-in', 'lainnya', 'lainnya-masuk')
        ORDER BY user_id NULLS LAST, CASE WHEN slug = 'lainnya-in' THEN 0 ELSE 1 END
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
        user_id, wallet_id, category_id, type, amount,
        description, source, external_message_id, transaction_date
      )
      VALUES (
        p_user_id, v_wallet.id, v_cat_id, v_tx_type, ABS(v_delta),
        v_desc, 'web', v_ext_msg_id, v_now
      )
      RETURNING id INTO v_tx_id;
    END IF;

    UPDATE public.wallets
    SET current_balance = p_actual_balance,
        last_reconciled_at = v_now
    WHERE id = v_wallet.id;
  END IF;

  INSERT INTO public.wallet_reconciliations (
    user_id, account_id, recorded_balance, actual_balance, delta,
    resolution_type, adjustment_transaction_id, note, idempotency_key, reconciled_at
  )
  VALUES (
    p_user_id, v_wallet.id, v_wallet.current_balance, p_actual_balance, v_delta,
    v_effective_resolution, v_tx_id, v_clean_note, v_clean_key, v_now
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

CREATE OR REPLACE FUNCTION public.reconcile_wallet_balance(
    p_user_id UUID,
    p_wallet_id UUID,
    p_target_balance BIGINT,
    p_external_message_id VARCHAR DEFAULT NULL,
    p_expected_recorded_balance BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := now();
    v_existing_id UUID;
    v_wallet RECORD;
    v_diff BIGINT;
    v_cat_id UUID;
    v_tx_id UUID := NULL;
    v_total_balance BIGINT;
    v_desc TEXT;
    v_ext_id VARCHAR(128) := NULLIF(LEFT(TRIM(COALESCE(p_external_message_id, '')), 128), '')::VARCHAR;
    v_idem_key TEXT := CASE
      WHEN NULLIF(TRIM(COALESCE(p_external_message_id, '')), '') IS NOT NULL
      THEN LEFT('legacy_' || TRIM(p_external_message_id), 128)
      ELSE NULL
    END;
BEGIN
    IF p_target_balance IS NULL OR p_target_balance < 0 THEN
        RAISE EXCEPTION 'NEGATIVE_TARGET_BALANCE';
    END IF;

    IF v_ext_id IS NOT NULL THEN
        SELECT id INTO v_existing_id
        FROM public.transactions
        WHERE external_message_id = v_ext_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'duplicate', true,
                'transaction_id', v_existing_id
            );
        END IF;
    END IF;

    SELECT id, name, current_balance, is_archived
    INTO v_wallet
    FROM public.wallets
    WHERE id = p_wallet_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Wallet not found or archived';
    END IF;

    IF v_wallet.is_archived THEN
        RAISE EXCEPTION 'WALLET_ARCHIVED';
    END IF;

    IF p_expected_recorded_balance IS NOT NULL AND v_wallet.current_balance <> p_expected_recorded_balance THEN
        RAISE EXCEPTION 'STALE_WALLET_BALANCE|wallet=%|expected=%|actual=%',
            COALESCE(NULLIF(TRIM(v_wallet.name), ''), 'Dompet'),
            p_expected_recorded_balance,
            v_wallet.current_balance;
    END IF;

    v_diff := p_target_balance - v_wallet.current_balance;

    IF v_diff = 0 THEN
        UPDATE public.wallets
        SET last_reconciled_at = v_now
        WHERE id = v_wallet.id;

        INSERT INTO public.wallet_reconciliations (
            user_id, account_id, recorded_balance, actual_balance, delta,
            resolution_type, adjustment_transaction_id, note, idempotency_key, reconciled_at
        )
        VALUES (
            p_user_id, v_wallet.id, v_wallet.current_balance, p_target_balance, 0,
            'matched', NULL, 'Rekonsiliasi saldo ' || v_wallet.name, v_idem_key, v_now
        )
        ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

        SELECT COALESCE(SUM(current_balance), 0)
        INTO v_total_balance
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false;

        RETURN jsonb_build_object(
            'duplicate', false,
            'changed', false,
            'wallet_name', v_wallet.name,
            'previous_balance', v_wallet.current_balance,
            'new_balance', p_target_balance,
            'diff', 0,
            'total_balance', v_total_balance
        );
    END IF;

    UPDATE public.wallets
    SET current_balance = p_target_balance,
        last_reconciled_at = v_now
    WHERE id = v_wallet.id;

    SELECT id INTO v_cat_id
    FROM public.categories
    WHERE user_id IS NULL AND slug = 'lainnya' AND type = 'expense'
    LIMIT 1;

    v_desc := 'Rekonsiliasi saldo ' || v_wallet.name || ' (' ||
              CASE WHEN v_diff > 0 THEN '+' ELSE '-' END ||
              'Rp' || ABS(v_diff)::TEXT || ')';

    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, signed_delta,
        description, source, external_message_id, transaction_date
    )
    VALUES (
        p_user_id, v_wallet.id, v_cat_id, 'adjustment', ABS(v_diff), v_diff,
        v_desc, 'telegram', v_ext_id, v_now
    )
    RETURNING id INTO v_tx_id;

    INSERT INTO public.wallet_reconciliations (
        user_id, account_id, recorded_balance, actual_balance, delta,
        resolution_type, adjustment_transaction_id, note, idempotency_key, reconciled_at
    )
    VALUES (
        p_user_id, v_wallet.id, v_wallet.current_balance, p_target_balance, v_diff,
        'adjustment', v_tx_id, v_desc, v_idem_key, v_now
    )
    ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'changed', true,
        'transaction_id', v_tx_id,
        'wallet_name', v_wallet.name,
        'previous_balance', v_wallet.current_balance,
        'new_balance', p_target_balance,
        'diff', v_diff,
        'total_balance', v_total_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_account_balance_atomic(UUID, UUID, BIGINT, TEXT, UUID, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_account_balance_atomic(UUID, UUID, BIGINT, TEXT, UUID, TEXT, TEXT, BIGINT) TO service_role;
REVOKE ALL ON FUNCTION public.reconcile_wallet_balance(UUID, UUID, BIGINT, VARCHAR, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_wallet_balance(UUID, UUID, BIGINT, VARCHAR, BIGINT) TO service_role;

-- ============================================================================
-- 7. settle_debts_fifo_atomic (CONC-H3: Single Atomic Multi-Debt FIFO RPC)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.settle_debts_fifo_atomic(
  p_user_id TEXT,
  p_debt_ids UUID[],
  p_wallet_id UUID,
  p_total_amount BIGINT,
  p_note TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean_key TEXT := NULLIF(LEFT(TRIM(COALESCE(p_idempotency_key, '')), 116), '');
  v_clean_note TEXT := NULLIF(TRIM(COALESCE(p_note, '')), '');
  v_wallet public.wallets%ROWTYPE;
  v_debt RECORD;
  v_direction TEXT := NULL;
  v_total_remaining BIGINT := 0;
  v_left BIGINT;
  v_chunk BIGINT;
  v_new_paid BIGINT;
  v_new_status TEXT;
  v_rem_after BIGINT;
  v_new_balance BIGINT;
  v_shortfall BIGINT;
  v_idx INT := 0;
  v_item_key TEXT;
  v_allocations JSONB := '[]'::jsonb;
  v_existing_count INT := 0;
  v_existing_paid BIGINT := 0;
  v_existing_wallet_id UUID;
BEGIN
  IF p_user_id IS NULL OR TRIM(p_user_id) = '' OR p_wallet_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_PARAMS';
  END IF;

  IF p_debt_ids IS NULL OR array_length(p_debt_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'DEBT_NOT_FOUND';
  END IF;

  IF p_total_amount IS NULL OR p_total_amount <= 0 OR p_total_amount > 1000000000000 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  -- Canonical lock order: 1. debts (ORDER BY id ASC) -> 2. receivables (ORDER BY id ASC) -> 3. wallet
  PERFORM 1
  FROM public.debts
  WHERE user_id = p_user_id
    AND id = ANY(p_debt_ids)
  ORDER BY id ASC
  FOR UPDATE;

  PERFORM 1
  FROM public.receivables
  WHERE user_id::text = p_user_id
    AND id = ANY(p_debt_ids)
  ORDER BY id ASC
  FOR UPDATE;

  SELECT *
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_wallet_id
    AND user_id::text = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  IF v_wallet.is_archived THEN
    RAISE EXCEPTION 'WALLET_ARCHIVED';
  END IF;

  -- Idempotency check (matches single key or _d1.._dN batch keys)
  IF v_clean_key IS NOT NULL THEN
    SELECT
      COUNT(*)::INT,
      COALESCE(SUM(dp.amount), 0)::BIGINT,
      MIN(dp.wallet_id::text)::UUID,
      COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'debtId', dp.debt_id,
            'counterpartyName', d.counterparty_name,
            'paidAmount', dp.amount,
            'remainingAfter', GREATEST(0, d.total_amount - d.paid_amount),
            'statusAfter', d.status
          ) ORDER BY dp.paid_at ASC, dp.id ASC
        ),
        '[]'::jsonb
      )
    INTO v_existing_count, v_existing_paid, v_existing_wallet_id, v_allocations
    FROM public.debt_payments dp
    JOIN public.debts d ON d.id = dp.debt_id
    WHERE dp.user_id = p_user_id
      AND (
        dp.idempotency_key = v_clean_key
        OR LEFT(dp.idempotency_key, LENGTH(v_clean_key) + 2) = v_clean_key || '_d'
      );

    IF v_existing_count > 0 THEN
      SELECT COALESCE(SUM(GREATEST(0, total_amount - paid_amount)), 0)::BIGINT
      INTO v_total_remaining
      FROM public.debts
      WHERE user_id = p_user_id
        AND id = ANY(p_debt_ids);

      RETURN jsonb_build_object(
        'paidAmount', v_existing_paid,
        'walletId', COALESCE(v_existing_wallet_id, v_wallet.id),
        'walletName', v_wallet.name,
        'updatedWalletBalance', v_wallet.current_balance,
        'remainingTotalAfter', v_total_remaining,
        'isFullyPaid', v_total_remaining = 0,
        'allocations', v_allocations,
        'idempotentHit', true
      );
    END IF;
  END IF;

  -- Validate locked debts & compute total remaining
  FOR v_debt IN
    SELECT *
    FROM public.debts
    WHERE user_id = p_user_id
      AND id = ANY(p_debt_ids)
      AND status <> 'paid'
      AND paid_amount < total_amount
    ORDER BY array_position(p_debt_ids, id) ASC, created_at ASC, id ASC
  LOOP
    IF v_direction IS NULL THEN
      v_direction := v_debt.direction;
    ELSIF v_direction <> v_debt.direction THEN
      RAISE EXCEPTION 'MIXED_DEBT_DIRECTIONS';
    END IF;
    v_total_remaining := v_total_remaining + (v_debt.total_amount - v_debt.paid_amount);
  END LOOP;

  IF v_direction IS NULL OR v_total_remaining <= 0 THEN
    RAISE EXCEPTION 'DEBT_ALREADY_PAID';
  END IF;

  IF p_total_amount > v_total_remaining THEN
    RAISE EXCEPTION 'PAYMENT_EXCEEDS_REMAINING';
  END IF;

  IF v_direction = 'payable' AND v_wallet.current_balance < p_total_amount THEN
    v_shortfall := p_total_amount - v_wallet.current_balance;
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE|wallet=%|current=%|required=%|shortfall=%|op=debt',
      COALESCE(NULLIF(TRIM(v_wallet.name), ''), 'Dompet'),
      v_wallet.current_balance,
      p_total_amount,
      v_shortfall;
  END IF;

  -- Allocate FIFO across locked debts atomically
  v_left := p_total_amount;
  v_allocations := '[]'::jsonb;

  FOR v_debt IN
    SELECT *
    FROM public.debts
    WHERE user_id = p_user_id
      AND id = ANY(p_debt_ids)
      AND status <> 'paid'
      AND paid_amount < total_amount
    ORDER BY array_position(p_debt_ids, id) ASC, created_at ASC, id ASC
  LOOP
    EXIT WHEN v_left <= 0;
    v_idx := v_idx + 1;
    v_chunk := LEAST(v_left, v_debt.total_amount - v_debt.paid_amount);

    v_item_key := CASE
      WHEN v_clean_key IS NULL THEN NULL
      WHEN array_length(p_debt_ids, 1) > 1 THEN v_clean_key || '_d' || v_idx::text
      ELSE v_clean_key
    END;

    INSERT INTO public.debt_payments (
      debt_id, user_id, wallet_id, amount, idempotency_key, note
    ) VALUES (
      v_debt.id, p_user_id, v_wallet.id, v_chunk, v_item_key, v_clean_note
    );

    v_new_paid := v_debt.paid_amount + v_chunk;
    v_rem_after := GREATEST(0, v_debt.total_amount - v_new_paid);
    v_new_status := CASE WHEN v_rem_after = 0 THEN 'paid' ELSE 'partial' END;

    UPDATE public.debts
    SET paid_amount = v_new_paid,
        status = v_new_status,
        updated_at = now()
    WHERE id = v_debt.id
      AND user_id = p_user_id;

    IF v_direction = 'receivable' THEN
      UPDATE public.receivables
      SET paid_amount = LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)),
          status = CASE
            WHEN v_new_status = 'paid'
              OR LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) >= total_amount
            THEN 'paid'
            WHEN LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) > 0
            THEN 'partial'
            ELSE status
          END,
          settled_at = CASE
            WHEN v_new_status = 'paid'
              OR LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) >= total_amount
            THEN COALESCE(settled_at, now())
            ELSE settled_at
          END
      WHERE id = v_debt.id
        AND user_id::text = p_user_id
        AND status IN ('unpaid', 'partial');
    END IF;

    v_allocations := v_allocations || jsonb_build_object(
      'debtId', v_debt.id,
      'counterpartyName', v_debt.counterparty_name,
      'paidAmount', v_chunk,
      'remainingAfter', v_rem_after,
      'statusAfter', v_new_status
    );

    v_left := v_left - v_chunk;
  END LOOP;

  IF v_direction = 'payable' THEN
    v_new_balance := v_wallet.current_balance - p_total_amount;
  ELSE
    v_new_balance := v_wallet.current_balance + p_total_amount;
  END IF;

  UPDATE public.wallets
  SET current_balance = v_new_balance
  WHERE id = v_wallet.id
    AND user_id::text = p_user_id;

  RETURN jsonb_build_object(
    'paidAmount', p_total_amount,
    'walletId', v_wallet.id,
    'walletName', v_wallet.name,
    'updatedWalletBalance', v_new_balance,
    'remainingTotalAfter', GREATEST(0, v_total_remaining - p_total_amount),
    'isFullyPaid', (v_total_remaining - p_total_amount) <= 0,
    'allocations', v_allocations,
    'idempotentHit', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_debts_fifo_atomic(TEXT, UUID[], UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_debts_fifo_atomic(TEXT, UUID[], UUID, BIGINT, TEXT, TEXT) TO service_role;

-- ============================================================================
-- 8. claim_idempotency_key (CONC-H4: Prune-Race Retry Loop + Fencing Token)
-- ============================================================================
DROP FUNCTION IF EXISTS public.claim_idempotency_key(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.claim_idempotency_key(
  p_user_id UUID,
  p_key TEXT,
  p_endpoint TEXT,
  p_request_hash TEXT,
  p_stale_seconds INTEGER DEFAULT 60,
  p_ttl_hours INTEGER DEFAULT 24
)
RETURNS TABLE (
  outcome TEXT,
  response_status INTEGER,
  response_body JSONB,
  claimed_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_expires TIMESTAMPTZ := v_now + make_interval(hours => GREATEST(1, COALESCE(p_ttl_hours, 24)));
  v_stale_cutoff TIMESTAMPTZ := v_now - make_interval(secs => GREATEST(5, COALESCE(p_stale_seconds, 60)));
  v_existing public.idempotency_keys%ROWTYPE;
  v_retry INT := 0;
BEGIN
  IF p_user_id IS NULL OR p_key IS NULL OR LENGTH(TRIM(p_key)) < 8 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY';
  END IF;

  LOOP
    v_retry := v_retry + 1;
    v_now := clock_timestamp();
    v_expires := v_now + make_interval(hours => GREATEST(1, COALESCE(p_ttl_hours, 24)));
    v_stale_cutoff := v_now - make_interval(secs => GREATEST(5, COALESCE(p_stale_seconds, 60)));

    INSERT INTO public.idempotency_keys (
      user_id,
      idempotency_key,
      endpoint,
      request_hash,
      status,
      created_at,
      updated_at,
      expires_at
    )
    VALUES (
      p_user_id,
      p_key,
      p_endpoint,
      p_request_hash,
      'processing',
      v_now,
      v_now,
      v_expires
    )
    ON CONFLICT (user_id, idempotency_key) DO NOTHING;

    IF FOUND THEN
      RETURN QUERY SELECT 'claimed'::TEXT, NULL::INTEGER, NULL::JSONB, v_now;
      RETURN;
    END IF;

    SELECT *
    INTO v_existing
    FROM public.idempotency_keys
    WHERE user_id = p_user_id
      AND idempotency_key = p_key
    FOR UPDATE;

    -- Prune-race guard: row disappeared between ON CONFLICT and SELECT FOR UPDATE -> retry INSERT
    IF NOT FOUND THEN
      IF v_retry < 5 THEN
        CONTINUE;
      END IF;
      RETURN QUERY SELECT 'in_progress'::TEXT, NULL::INTEGER, NULL::JSONB, NULL::TIMESTAMPTZ;
      RETURN;
    END IF;

    IF v_existing.expires_at <= v_now OR v_existing.status = 'failed' THEN
      UPDATE public.idempotency_keys
      SET
        endpoint = p_endpoint,
        request_hash = p_request_hash,
        status = 'processing',
        response_status = NULL,
        response_body = NULL,
        updated_at = v_now,
        expires_at = v_expires
      WHERE user_id = p_user_id
        AND idempotency_key = p_key;

      RETURN QUERY SELECT 'claimed'::TEXT, NULL::INTEGER, NULL::JSONB, v_now;
      RETURN;
    END IF;

    IF v_existing.endpoint <> p_endpoint OR v_existing.request_hash <> p_request_hash THEN
      RETURN QUERY SELECT 'conflict'::TEXT, NULL::INTEGER, NULL::JSONB, NULL::TIMESTAMPTZ;
      RETURN;
    END IF;

    IF v_existing.status = 'completed' THEN
      RETURN QUERY SELECT 'replayed'::TEXT, v_existing.response_status, v_existing.response_body, v_existing.updated_at;
      RETURN;
    END IF;

    IF v_existing.status = 'processing' AND v_existing.updated_at <= v_stale_cutoff THEN
      UPDATE public.idempotency_keys
      SET
        status = 'processing',
        response_status = NULL,
        response_body = NULL,
        updated_at = v_now,
        expires_at = v_expires
      WHERE user_id = p_user_id
        AND idempotency_key = p_key;

      RETURN QUERY SELECT 'claimed'::TEXT, NULL::INTEGER, NULL::JSONB, v_now;
      RETURN;
    END IF;

    RETURN QUERY SELECT 'in_progress'::TEXT, NULL::INTEGER, NULL::JSONB, v_existing.updated_at;
    RETURN;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_idempotency_key(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_idempotency_key(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO service_role;

-- ============================================================================
-- 9. Atomic OTP Request & Verification RPCs (SEC-M3)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.request_pin_otp_atomic(
  p_user_id TEXT,
  p_purpose TEXT,
  p_code_hash TEXT,
  p_target_email TEXT DEFAULT NULL,
  p_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_cooldown_seconds INTEGER DEFAULT 60,
  p_max_per_hour INTEGER DEFAULT 5,
  p_max_attempts INTEGER DEFAULT 5,
  p_now TIMESTAMPTZ DEFAULT NULL,
  p_scope_by_purpose BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := COALESCE(p_now, now());
  v_one_hour_ago TIMESTAMPTZ := v_now - INTERVAL '1 hour';
  v_cooldown INT := GREATEST(1, COALESCE(p_cooldown_seconds, 60));
  v_max_hour INT := GREATEST(1, COALESCE(p_max_per_hour, 5));
  v_max_att INT := GREATEST(1, COALESCE(p_max_attempts, 5));
  v_expires TIMESTAMPTZ := COALESCE(p_expires_at, v_now + INTERVAL '10 minutes');
  v_recent_count INT := 0;
  v_latest_created TIMESTAMPTZ;
  v_oldest_created TIMESTAMPTZ;
  v_unlock_at TIMESTAMPTZ;
  v_retry_after INT;
  v_otp_id UUID;
BEGIN
  IF p_user_id IS NULL OR TRIM(p_user_id) = '' OR p_purpose IS NULL OR p_code_hash IS NULL THEN
    RAISE EXCEPTION 'INVALID_OTP_PARAMS';
  END IF;

  -- Serialize concurrent OTP requests for this user (prevents burst bypass of cooldown/hourly cap)
  PERFORM pg_advisory_xact_lock(hashtext('pin_otp_req:' || p_user_id));

  -- Lock existing recent rows for this user
  PERFORM 1
  FROM public.pin_otp_codes
  WHERE user_id = p_user_id
    AND created_at >= v_one_hour_ago
    AND (NOT p_scope_by_purpose OR purpose = p_purpose)
  ORDER BY created_at DESC, id ASC
  FOR UPDATE;

  SELECT
    COUNT(*)::INT,
    MAX(created_at),
    MIN(created_at)
  INTO v_recent_count, v_latest_created, v_oldest_created
  FROM public.pin_otp_codes
  WHERE user_id = p_user_id
    AND created_at >= v_one_hour_ago
    AND (NOT p_scope_by_purpose OR purpose = p_purpose);

  IF v_recent_count > 0 AND v_latest_created IS NOT NULL THEN
    v_unlock_at := v_latest_created + make_interval(secs => v_cooldown);
    IF v_unlock_at > v_now THEN
      v_retry_after := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_unlock_at - v_now)))::INT);
      RETURN jsonb_build_object(
        'ok', false,
        'status', 'cooldown',
        'retry_after_seconds', v_retry_after,
        'retry_at', v_unlock_at
      );
    END IF;

    IF v_recent_count >= v_max_hour AND v_oldest_created IS NOT NULL THEN
      v_unlock_at := v_oldest_created + INTERVAL '1 hour';
      v_retry_after := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_unlock_at - v_now)))::INT);
      RETURN jsonb_build_object(
        'ok', false,
        'status', 'hourly_limit',
        'retry_after_seconds', v_retry_after,
        'retry_at', v_unlock_at
      );
    END IF;
  END IF;

  UPDATE public.pin_otp_codes
  SET consumed_at = v_now
  WHERE user_id = p_user_id
    AND purpose = p_purpose
    AND consumed_at IS NULL;

  INSERT INTO public.pin_otp_codes (
    user_id,
    purpose,
    target_email,
    code_hash,
    attempts,
    max_attempts,
    expires_at,
    created_at
  ) VALUES (
    p_user_id,
    p_purpose,
    NULLIF(LOWER(TRIM(COALESCE(p_target_email, ''))), ''),
    p_code_hash,
    0,
    v_max_att,
    v_expires,
    v_now
  )
  RETURNING id INTO v_otp_id;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'created',
    'otp_id', v_otp_id,
    'retry_at', v_now + make_interval(secs => v_cooldown)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_pin_otp_atomic(
  p_user_id TEXT,
  p_purpose TEXT,
  p_provided_hash TEXT,
  p_now TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := COALESCE(p_now, now());
  v_row public.pin_otp_codes%ROWTYPE;
  v_next_attempts INT;
  v_remaining INT;
BEGIN
  IF p_user_id IS NULL OR TRIM(p_user_id) = '' OR p_purpose IS NULL OR p_provided_hash IS NULL THEN
    RAISE EXCEPTION 'INVALID_OTP_PARAMS';
  END IF;

  -- Serialize concurrent verification guesses against this user's active OTP
  PERFORM pg_advisory_xact_lock(hashtext('pin_otp_verify:' || p_user_id || ':' || p_purpose));

  SELECT *
  INTO v_row
  FROM public.pin_otp_codes
  WHERE user_id = p_user_id
    AND purpose = p_purpose
    AND consumed_at IS NULL
    AND verified_at IS NULL
  ORDER BY created_at DESC, id DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'status', 'not_found');
  END IF;

  IF v_row.expires_at IS NULL OR v_row.expires_at <= v_now THEN
    RETURN jsonb_build_object('ok', false, 'status', 'expired', 'otp_id', v_row.id);
  END IF;

  IF COALESCE(v_row.attempts, 0) >= COALESCE(v_row.max_attempts, 5) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 'max_attempts',
      'otp_id', v_row.id,
      'remaining_attempts', 0
    );
  END IF;

  IF v_row.code_hash IS DISTINCT FROM p_provided_hash THEN
    v_next_attempts := COALESCE(v_row.attempts, 0) + 1;
    v_remaining := GREATEST(0, COALESCE(v_row.max_attempts, 5) - v_next_attempts);

    UPDATE public.pin_otp_codes
    SET attempts = v_next_attempts
    WHERE id = v_row.id;

    RETURN jsonb_build_object(
      'ok', false,
      'status', 'invalid_code',
      'otp_id', v_row.id,
      'remaining_attempts', v_remaining
    );
  END IF;

  UPDATE public.pin_otp_codes
  SET verified_at = v_now
  WHERE id = v_row.id;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'verified',
    'otp_id', v_row.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.request_pin_otp_atomic(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_pin_otp_atomic(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, TIMESTAMPTZ, BOOLEAN) TO service_role;
REVOKE ALL ON FUNCTION public.verify_pin_otp_atomic(TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_pin_otp_atomic(TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;

-- ============================================================================
-- 10. transfer_between_wallets (AUD-L3 & AUD-M8: safe _fee ext_id + biaya-admin)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.transfer_between_wallets(
    p_user_id UUID,
    p_from_wallet_id UUID,
    p_to_wallet_id UUID,
    p_amount BIGINT,
    p_admin_fee BIGINT DEFAULT 0,
    p_description TEXT DEFAULT 'Transfer antar dompet',
    p_source TEXT DEFAULT 'whatsapp',
    p_external_message_id VARCHAR DEFAULT NULL,
    p_transaction_date TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing_id UUID;
    v_from_wallet RECORD;
    v_to_wallet RECORD;
    v_cat_lainnya_id UUID;
    v_cat_fee_id UUID;
    v_tx_id UUID;
    v_from_new_balance BIGINT;
    v_to_new_balance BIGINT;
    v_total_balance BIGINT;
    v_source TEXT;
    v_fee BIGINT;
    v_tx_date TIMESTAMPTZ;
    v_ext_msg_id VARCHAR(128);
    v_fee_ext_msg_id VARCHAR(128);
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Transfer amount must be greater than 0';
    END IF;

    v_fee := COALESCE(p_admin_fee, 0);
    IF v_fee < 0 THEN
        RAISE EXCEPTION 'Admin fee cannot be negative';
    END IF;

    IF p_from_wallet_id = p_to_wallet_id THEN
        RAISE EXCEPTION 'Source and destination wallets must be different';
    END IF;

    v_source := COALESCE(p_source, 'whatsapp');
    IF v_source NOT IN ('whatsapp', 'telegram', 'web', 'mobile') THEN
        RAISE EXCEPTION 'Invalid transaction source: %', v_source;
    END IF;

    v_tx_date := COALESCE(p_transaction_date, now());
    v_ext_msg_id := NULLIF(LEFT(TRIM(COALESCE(p_external_message_id, '')), 128), '')::VARCHAR(128);

    IF v_ext_msg_id IS NOT NULL THEN
        SELECT id INTO v_existing_id
        FROM public.transactions
        WHERE external_message_id = v_ext_msg_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'duplicate', true,
                'transaction_id', v_existing_id
            );
        END IF;
    END IF;

    PERFORM 1 FROM public.wallets
    WHERE id IN (p_from_wallet_id, p_to_wallet_id)
      AND user_id = p_user_id
      AND is_archived = false
    ORDER BY id ASC
    FOR UPDATE;

    SELECT id, name, current_balance INTO v_from_wallet
    FROM public.wallets
    WHERE id = p_from_wallet_id AND user_id = p_user_id AND is_archived = false;

    SELECT id, name, current_balance INTO v_to_wallet
    FROM public.wallets
    WHERE id = p_to_wallet_id AND user_id = p_user_id AND is_archived = false;

    IF v_from_wallet.id IS NULL OR v_to_wallet.id IS NULL THEN
        RAISE EXCEPTION 'Source or destination wallet not found or archived';
    END IF;

    v_from_new_balance := v_from_wallet.current_balance - p_amount - v_fee;
    v_to_new_balance := v_to_wallet.current_balance + p_amount;

    UPDATE public.wallets SET current_balance = v_from_new_balance WHERE id = v_from_wallet.id;
    UPDATE public.wallets SET current_balance = v_to_new_balance WHERE id = v_to_wallet.id;

    SELECT id INTO v_cat_lainnya_id
    FROM public.categories
    WHERE user_id IS NULL AND slug = 'lainnya' AND type = 'expense'
    LIMIT 1;

    INSERT INTO public.transactions (
        user_id,
        wallet_id,
        target_wallet_id,
        to_wallet_id,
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
        v_from_wallet.id,
        v_to_wallet.id,
        v_to_wallet.id,
        v_cat_lainnya_id,
        'transfer',
        p_amount,
        COALESCE(NULLIF(TRIM(p_description), ''), 'Transfer ' || v_from_wallet.name || ' -> ' || v_to_wallet.name),
        v_source,
        v_ext_msg_id,
        v_tx_date
    )
    RETURNING id INTO v_tx_id;

    IF v_fee > 0 THEN
        -- AUD-M8: Prefer 'biaya-admin' -> 'tagihan' -> 'lainnya'
        SELECT id INTO v_cat_fee_id
        FROM public.categories
        WHERE (user_id IS NULL OR user_id = p_user_id)
          AND type = 'expense'
          AND slug IN ('biaya-admin', 'tagihan', 'lainnya')
        ORDER BY
          CASE slug
            WHEN 'biaya-admin' THEN 0
            WHEN 'tagihan' THEN 1
            ELSE 2
          END,
          user_id NULLS LAST
        LIMIT 1;

        v_fee_ext_msg_id := CASE
            WHEN v_ext_msg_id IS NOT NULL THEN (LEFT(v_ext_msg_id, 124) || '_fee')::VARCHAR(128)
            ELSE NULL
        END;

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
            v_from_wallet.id,
            COALESCE(v_cat_fee_id, v_cat_lainnya_id),
            'expense',
            v_fee,
            'Biaya admin transfer ' || v_from_wallet.name || ' -> ' || v_to_wallet.name,
            v_source,
            v_fee_ext_msg_id,
            v_tx_date
        );
    END IF;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'transaction_id', v_tx_id,
        'from_wallet_name', v_from_wallet.name,
        'from_wallet_balance', v_from_new_balance,
        'to_wallet_name', v_to_wallet.name,
        'to_wallet_balance', v_to_new_balance,
        'amount', p_amount,
        'admin_fee', v_fee,
        'total_balance', v_total_balance,
        'transaction_date', v_tx_date
    );
END;
$$;

REVOKE ALL ON FUNCTION public.transfer_between_wallets(UUID, UUID, UUID, BIGINT, BIGINT, TEXT, TEXT, VARCHAR, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.transfer_between_wallets(UUID, UUID, UUID, BIGINT, BIGINT, TEXT, TEXT, VARCHAR, TIMESTAMPTZ) TO service_role;
