-- 033_encrypted_backup_and_atomic_restore.sql
-- Production-grade End-to-End Encrypted Backup Snapshot Export & Atomic Restore RPCs
-- Enforces strict multi-tenant user_id isolation, excludes auth/security/ephemeral tables,
-- and runs a mandatory post-restore ledger integrity gate (check_ledger_integrity_for_user).
-- Idempotent migration: safe to run on production databases with live transaction histories.

DROP FUNCTION IF EXISTS public.export_user_backup_snapshot(UUID);
DROP FUNCTION IF EXISTS public.restore_user_backup_atomic(UUID, JSONB);

-- 1. Atomic Snapshot Export RPC (single consistent transaction snapshot)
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
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_USER_ID';
  END IF;

  -- Lock-free consistent read of canonical user preferences (never includes secrets/auth)
  SELECT id, default_wallet_id, payment_accounts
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

  -- Export ONLY custom user categories (never system categories where user_id IS NULL)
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

  -- Export system category reference map so restores across freshly seeded databases
  -- can deterministically remap system category UUIDs by (slug, type) or (LOWER(name), type)
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'name', c.name,
        'slug', c.slug,
        'type', c.type
      )
      ORDER BY c.type ASC, c.slug ASC, c.id ASC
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

  -- receipt_draft_id is intentionally set to NULL because pending_receipts is ephemeral/excluded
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

  RETURN jsonb_build_object(
    'schemaVersion', 1,
    'exportedAt', v_now,
    'userPreferences', jsonb_build_object(
      'defaultWalletId', v_user.default_wallet_id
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
      'walletReconciliations', jsonb_array_length(v_wallet_reconciliations)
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
      'walletReconciliations', v_wallet_reconciliations
    )
  );
END;
$$;

-- 2. Atomic All-or-Nothing Restore RPC with Mandatory Ledger Integrity Gate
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
  v_active_wallet_count INT := 0;
  v_item JSONB;
  v_id UUID;
  v_wallet_id UUID;
  v_target_wallet_id UUID;
  v_to_wallet_id UUID;
  v_debt_id UUID;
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
  v_init_bal BIGINT;
  v_curr_bal BIGINT;
  v_total_amt BIGINT;
  v_paid_amt BIGINT;
  v_drift_row RECORD;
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
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_USER_ID';
  END IF;

  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_SNAPSHOT_FORMAT';
  END IF;

  -- Lock canonical user row exclusively to prevent concurrent mutations during restore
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
     OR jsonb_typeof(v_wallet_reconciliations) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_SNAPSHOT_ARRAYS';
  END IF;

  -- Require at least 1 active (non-archived) wallet
  SELECT COUNT(*)
  INTO v_active_wallet_count
  FROM jsonb_array_elements(v_wallets) AS elem
  WHERE COALESCE((elem->>'is_archived')::BOOLEAN, false) = false;

  IF v_active_wallet_count < 1 THEN
    RAISE EXCEPTION 'INVALID_BACKUP_NO_ACTIVE_WALLET';
  END IF;

  -- Resolve system fallback categories before mutating anything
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

  -- Detach non-exported references for p_user_id ONLY so FK constraints remain clean
  UPDATE public.users
  SET default_wallet_id = NULL
  WHERE id = p_user_id;

  UPDATE public.pending_receipts
  SET wallet_id = NULL,
      category_id = NULL
  WHERE user_id = p_user_id;

  -- Delete existing financial data strictly scoped to p_user_id in reverse FK order
  -- NEVER touches auth/security/ephemeral tables or any other user's data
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

  -- 1. Restore wallets (forced user_id = p_user_id)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_wallets) LOOP
    v_id := (v_item->>'id')::UUID;
    v_init_bal := COALESCE((v_item->>'initial_balance')::BIGINT, 0);
    v_curr_bal := COALESCE((v_item->>'current_balance')::BIGINT, 0);

    IF ABS(v_init_bal) > v_max_safe_amount OR ABS(v_curr_bal) > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    INSERT INTO public.wallets (
      id,
      user_id,
      name,
      slug,
      type,
      initial_balance,
      current_balance,
      is_archived,
      archived_at,
      last_reconciled_at,
      ledger_baseline_synced,
      created_at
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
      NULLIF(v_item->>'archived_at', '')::TIMESTAMPTZ,
      NULLIF(v_item->>'last_reconciled_at', '')::TIMESTAMPTZ,
      COALESCE((v_item->>'ledger_baseline_synced')::BOOLEAN, true),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_wallets := v_restored_wallets + 1;
  END LOOP;

  -- 2. Restore custom user categories (forced user_id = p_user_id)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_categories) LOOP
    v_id := (v_item->>'id')::UUID;

    INSERT INTO public.categories (
      id,
      user_id,
      name,
      slug,
      type,
      icon,
      color,
      created_at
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

  -- 3. Restore savings_goals (forced user_id = p_user_id)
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
      id,
      user_id,
      linked_wallet_id,
      name,
      target_amount,
      current_amount,
      target_date,
      status,
      created_at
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

  -- 4. Restore category_budgets (forced user_id = p_user_id::text)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_budgets) LOOP
    v_id := (v_item->>'id')::UUID;
    v_total_amt := (v_item->>'monthly_limit')::BIGINT;

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    INSERT INTO public.category_budgets (
      id,
      user_id,
      category,
      monthly_limit,
      created_at,
      updated_at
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

  -- 5. Restore receivables (forced user_id = p_user_id, receipt_draft_id = NULL)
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
      id,
      user_id,
      debtor_name,
      debtor_name_normalized,
      merchant,
      items_summary,
      total_amount,
      paid_amount,
      status,
      wallet_id,
      receipt_draft_id,
      occurred_at,
      settled_at,
      created_at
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

  -- 6. Restore debts (forced user_id = p_user_id::text)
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
      id,
      user_id,
      direction,
      counterparty_name,
      total_amount,
      paid_amount,
      due_date,
      last_reminded_date,
      note,
      status,
      source_wallet_id,
      affects_wallet,
      created_at,
      updated_at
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

  -- 7. Restore transactions (forced user_id = p_user_id, safe category_id resolution)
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

    -- Keep transfer destination columns synchronized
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

    -- Resolve category_id safely (custom user category, existing system category, remapped system ref, or fallback)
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
      SELECT
        ref->>'slug',
        ref->>'name',
        ref->>'type'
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

    -- Avoid cross-tenant UNIQUE collision on external_message_id
    v_ext_msg_id := NULLIF(left(COALESCE(v_item->>'external_message_id', ''), 128), '');
    IF v_ext_msg_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.transactions
      WHERE external_message_id = v_ext_msg_id
        AND user_id <> p_user_id
    ) THEN
      v_ext_msg_id := NULL;
    END IF;

    INSERT INTO public.transactions (
      id,
      user_id,
      wallet_id,
      target_wallet_id,
      to_wallet_id,
      category_id,
      type,
      amount,
      signed_delta,
      description,
      source,
      external_message_id,
      transaction_date,
      created_at,
      deleted_at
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

  -- 8. Restore debt_payments (forced user_id = p_user_id::text)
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
      id,
      debt_id,
      user_id,
      wallet_id,
      amount,
      idempotency_key,
      note,
      paid_at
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

  -- 9. Restore wallet_reconciliations (forced user_id = p_user_id)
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
      id,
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

  -- 10. Restore non-secret user preferences (default_wallet_id & payment_accounts)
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

  UPDATE public.users
  SET default_wallet_id = v_default_wallet_id,
      payment_accounts = v_payment_accounts
  WHERE id = p_user_id;

  v_restored_payment_accounts := jsonb_array_length(v_payment_accounts);

  -- 11. MANDATORY POST-RESTORE SELF-AUDIT LEDGER INTEGRITY GATE
  -- If ANY active wallet has drift <> 0 or is_healthy = false, abort and roll back everything!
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
      'walletReconciliations', v_restored_reconciliations
    )
  );
END;
$$;

-- 3. Principle of Least Privilege (matching migrations 030, 031, 032)
REVOKE ALL ON FUNCTION public.export_user_backup_snapshot(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.export_user_backup_snapshot(UUID) TO service_role;

REVOKE ALL ON FUNCTION public.restore_user_backup_atomic(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_user_backup_atomic(UUID, JSONB) TO service_role;
