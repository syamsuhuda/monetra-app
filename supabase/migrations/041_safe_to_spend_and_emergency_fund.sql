-- ============================================================================
-- Migration 041: Safe-to-Spend Daily Allowance & Emergency Fund Runway
-- - Adds `is_emergency_fund` flag to `public.wallets` (default false)
-- - Adds `emergency_fund_target_months` (1..60, default 6) to `public.users`
-- - Updates `export_user_backup_snapshot` and `restore_user_backup_atomic`
--   with 100% backward compatibility for pre-041 `.monetra-backup` files.
-- ============================================================================

-- 1. Emergency Fund Flag on Wallets (metadata only; Net Worth & balances untouched)
ALTER TABLE public.wallets
  ADD COLUMN IF NOT EXISTS is_emergency_fund BOOLEAN NOT NULL DEFAULT false;

-- 2. Emergency Fund Target Months on Users (1..60, default 6)
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS emergency_fund_target_months INTEGER NOT NULL DEFAULT 6;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'users_emergency_fund_target_months_check'
      AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_emergency_fund_target_months_check
      CHECK (emergency_fund_target_months BETWEEN 1 AND 60);
  END IF;
END;
$$;

-- 3. Update Encrypted Backup Export & Atomic Restore RPCs (100% Backward Compatible)
CREATE OR REPLACE FUNCTION public.export_user_backup_snapshot(
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_user RECORD;
  v_wallets JSONB;
  v_categories JSONB;
  v_system_category_refs JSONB;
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
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_USER_ID';
  END IF;

  SELECT id, default_wallet_id, payment_accounts, emergency_fund_target_months
  INTO v_user
  FROM public.users
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  v_payment_accounts := CASE
    WHEN v_user.payment_accounts IS NOT NULL AND jsonb_typeof(v_user.payment_accounts) = 'array'
    THEN v_user.payment_accounts
    ELSE '[]'::jsonb
  END;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', w.id,
        'name', w.name,
        'slug', w.slug,
        'type', w.type,
        'initial_balance', w.initial_balance,
        'current_balance', w.current_balance,
        'is_archived', w.is_archived,
        'is_emergency_fund', COALESCE(w.is_emergency_fund, false),
        'archived_at', w.archived_at,
        'last_reconciled_at', w.last_reconciled_at,
        'ledger_baseline_synced', w.ledger_baseline_synced,
        'created_at', w.created_at
      )
      ORDER BY w.created_at ASC, w.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_wallets
  FROM public.wallets w
  WHERE w.user_id = p_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'name', c.name,
        'slug', c.slug,
        'type', c.type,
        'icon', c.icon,
        'color', c.color,
        'created_at', c.created_at
      )
      ORDER BY c.created_at ASC, c.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_categories
  FROM public.categories c
  WHERE c.user_id = p_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'name', c.name,
        'slug', c.slug,
        'type', c.type
      )
      ORDER BY c.slug ASC, c.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_system_category_refs
  FROM public.categories c
  WHERE c.user_id IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', sg.id,
        'linked_wallet_id', sg.linked_wallet_id,
        'name', sg.name,
        'target_amount', sg.target_amount,
        'current_amount', sg.current_amount,
        'target_date', sg.target_date,
        'status', sg.status,
        'created_at', sg.created_at
      )
      ORDER BY sg.created_at ASC, sg.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_savings_goals
  FROM public.savings_goals sg
  WHERE sg.user_id = p_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', b.id,
        'category', b.category,
        'monthly_limit', b.monthly_limit,
        'created_at', b.created_at,
        'updated_at', b.updated_at
      )
      ORDER BY b.created_at ASC, b.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_budgets
  FROM public.category_budgets b
  WHERE b.user_id = p_user_id::text;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'debtor_name', r.debtor_name,
        'debtor_name_normalized', r.debtor_name_normalized,
        'merchant', r.merchant,
        'items_summary', r.items_summary,
        'total_amount', r.total_amount,
        'paid_amount', r.paid_amount,
        'status', r.status,
        'wallet_id', r.wallet_id,
        'receipt_draft_id', NULL,
        'occurred_at', r.occurred_at,
        'settled_at', r.settled_at,
        'created_at', r.created_at
      )
      ORDER BY r.created_at ASC, r.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_receivables
  FROM public.receivables r
  WHERE r.user_id = p_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', d.id,
        'direction', d.direction,
        'counterparty_name', d.counterparty_name,
        'total_amount', d.total_amount,
        'paid_amount', d.paid_amount,
        'due_date', d.due_date,
        'last_reminded_date', d.last_reminded_date,
        'note', d.note,
        'status', d.status,
        'source_wallet_id', d.source_wallet_id,
        'affects_wallet', d.affects_wallet,
        'created_at', d.created_at,
        'updated_at', d.updated_at
      )
      ORDER BY d.created_at ASC, d.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_debts
  FROM public.debts d
  WHERE d.user_id = p_user_id::text;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', t.id,
        'wallet_id', t.wallet_id,
        'target_wallet_id', t.target_wallet_id,
        'to_wallet_id', t.to_wallet_id,
        'category_id', t.category_id,
        'type', t.type,
        'amount', t.amount,
        'signed_delta', t.signed_delta,
        'description', t.description,
        'source', t.source,
        'external_message_id', t.external_message_id,
        'transaction_date', t.transaction_date,
        'created_at', t.created_at,
        'deleted_at', t.deleted_at
      )
      ORDER BY t.transaction_date ASC, t.created_at ASC, t.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_transactions
  FROM public.transactions t
  WHERE t.user_id = p_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', dp.id,
        'debt_id', dp.debt_id,
        'wallet_id', dp.wallet_id,
        'amount', dp.amount,
        'idempotency_key', dp.idempotency_key,
        'note', dp.note,
        'paid_at', dp.paid_at
      )
      ORDER BY dp.paid_at ASC, dp.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_debt_payments
  FROM public.debt_payments dp
  WHERE dp.user_id = p_user_id::text;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', wr.id,
        'account_id', wr.account_id,
        'recorded_balance', wr.recorded_balance,
        'actual_balance', wr.actual_balance,
        'delta', wr.delta,
        'resolution_type', wr.resolution_type,
        'adjustment_transaction_id', wr.adjustment_transaction_id,
        'note', wr.note,
        'idempotency_key', wr.idempotency_key,
        'reconciled_at', wr.reconciled_at
      )
      ORDER BY wr.reconciled_at ASC, wr.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_wallet_reconciliations
  FROM public.wallet_reconciliations wr
  WHERE wr.user_id = p_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', rb.id,
        'name', rb.name,
        'amount', rb.amount,
        'category_id', rb.category_id,
        'default_wallet_id', rb.default_wallet_id,
        'interval_months', rb.interval_months,
        'due_day', rb.due_day,
        'next_due_date', rb.next_due_date,
        'reminder_days_before', rb.reminder_days_before,
        'is_active', rb.is_active,
        'notes', rb.notes,
        'created_at', rb.created_at,
        'updated_at', rb.updated_at
      )
      ORDER BY rb.created_at ASC, rb.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_recurring_bills
  FROM public.recurring_bills rb
  WHERE rb.user_id = p_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', rbp.id,
        'recurring_bill_id', rbp.recurring_bill_id,
        'cycle_due_date', rbp.cycle_due_date,
        'paid_date', rbp.paid_date,
        'amount_paid', rbp.amount_paid,
        'wallet_id', rbp.wallet_id,
        'transaction_id', rbp.transaction_id,
        'created_at', rbp.created_at
      )
      ORDER BY rbp.paid_date ASC, rbp.created_at ASC, rbp.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_recurring_bill_payments
  FROM public.recurring_bill_payments rbp
  WHERE rbp.user_id = p_user_id;

  RETURN jsonb_build_object(
    'schemaVersion', 1,
    'exportedAt', v_now,
    'userPreferences', jsonb_build_object(
      'defaultWalletId', v_user.default_wallet_id,
      'emergencyFundTargetMonths', COALESCE(v_user.emergency_fund_target_months, 6)
    ),
    'systemCategoryRefs', v_system_category_refs,
    'counts', jsonb_build_object(
      'wallets', jsonb_array_length(v_wallets),
      'categories', jsonb_array_length(v_categories),
      'paymentAccounts', jsonb_array_length(v_payment_accounts),
      'savingsGoals', jsonb_array_length(v_savings_goals),
      'budgets', jsonb_array_length(v_budgets),
      'receivables', jsonb_array_length(v_receivables),
      'debts', jsonb_array_length(v_debts),
      'transactions', jsonb_array_length(v_transactions),
      'debtPayments', jsonb_array_length(v_debt_payments),
      'walletReconciliations', jsonb_array_length(v_wallet_reconciliations),
      'recurringBills', jsonb_array_length(v_recurring_bills),
      'recurringBillPayments', jsonb_array_length(v_recurring_bill_payments)
    ),
    'data', jsonb_build_object(
      'wallets', v_wallets,
      'categories', v_categories,
      'paymentAccounts', v_payment_accounts,
      'savingsGoals', v_savings_goals,
      'budgets', v_budgets,
      'receivables', v_receivables,
      'debts', v_debts,
      'transactions', v_transactions,
      'debtPayments', v_debt_payments,
      'walletReconciliations', v_wallet_reconciliations,
      'recurringBills', v_recurring_bills,
      'recurringBillPayments', v_recurring_bill_payments
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.export_user_backup_snapshot(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.export_user_backup_snapshot(UUID) TO service_role;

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

  PERFORM 1
  FROM public.users
  WHERE id = p_user_id
  FOR UPDATE;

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

  -- FK-safe reverse delete order: delete recurring bill logs/payments/bills BEFORE transactions & wallets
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

  -- 2. Restore custom user categories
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
      NULLIF(v_item->>'icon', ''),
      NULLIF(left(COALESCE(v_item->>'color', ''), 20), ''),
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

  -- 5. Restore receivables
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
      NULLIF(v_item->>'merchant', ''),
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

    v_ext_msg_id := NULLIF(left(COALESCE(v_item->>'external_message_id', ''), 128), '');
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

  -- 8. Restore debt_payments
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

    IF v_wallet_id IS NOT NULL AND NOT EXISTS (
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

  -- 12. Restore non-secret user preferences (including emergency_fund_target_months)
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

  -- 13. MANDATORY POST-RESTORE SELF-AUDIT LEDGER INTEGRITY GATE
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
