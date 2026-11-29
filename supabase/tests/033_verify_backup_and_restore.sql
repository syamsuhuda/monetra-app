-- 033_verify_backup_and_restore.sql
-- Non-destructive verification script for migration 033 (Encrypted Backup & Atomic Restore).
-- Runs entirely inside BEGIN ... ROLLBACK so production data is never mutated.

BEGIN;

DO $$
DECLARE
  v_user_a UUID := gen_random_uuid();
  v_user_b UUID := gen_random_uuid();
  v_wallet_a1 UUID := gen_random_uuid();
  v_wallet_a2 UUID := gen_random_uuid();
  v_wallet_b1 UUID := gen_random_uuid();
  v_cat_custom_a UUID := gen_random_uuid();
  v_cat_sys_exp UUID;
  v_cat_sys_inc UUID;
  v_tx_exp UUID := gen_random_uuid();
  v_tx_trf UUID := gen_random_uuid();
  v_debt_a UUID := gen_random_uuid();
  v_dp_a UUID := gen_random_uuid();
  v_budget_a UUID := gen_random_uuid();
  v_goal_a UUID := gen_random_uuid();
  v_rec_a UUID := gen_random_uuid();
  v_recon_a UUID := gen_random_uuid();
  v_snapshot_a JSONB;
  v_snapshot_corrupt JSONB;
  v_restore_result JSONB;
  v_drift_count INT;
  v_user_b_bal BIGINT;
  v_user_a_bal1 BIGINT;
  v_user_a_bal2 BIGINT;
  v_user_a_default UUID;
  v_user_a_tx_count INT;
  v_user_a_debt_count INT;
  v_user_a_dp_count INT;
  v_user_a_budget_count INT;
  v_user_a_goal_count INT;
  v_user_a_rec_count INT;
  v_user_a_recon_count INT;
  v_caught_drift BOOLEAN := false;
  v_bad_sp_count INT;
  v_priv_leak BOOLEAN;
BEGIN
  -- Resolve existing system categories
  SELECT id INTO v_cat_sys_exp
  FROM public.categories
  WHERE user_id IS NULL AND type = 'expense'
  ORDER BY created_at ASC
  LIMIT 1;

  SELECT id INTO v_cat_sys_inc
  FROM public.categories
  WHERE user_id IS NULL AND type = 'income'
  ORDER BY created_at ASC
  LIMIT 1;

  IF v_cat_sys_exp IS NULL OR v_cat_sys_inc IS NULL THEN
    RAISE EXCEPTION 'Missing seeded system categories';
  END IF;

  -- 1. Create two isolated users (phone_number <= 20 chars)
  INSERT INTO public.users (id, phone_number, full_name, currency, timezone, payment_accounts)
  VALUES (
    v_user_a,
    't33a-' || left(replace(v_user_a::text, '-', ''), 12),
    'Test Backup User A',
    'IDR',
    'Asia/Jakarta',
    '[{"id":"acc-1","label":"BCA","accountNumber":"1234567890","accountName":"User A","isDefault":true}]'::jsonb
  );

  INSERT INTO public.users (id, phone_number, full_name, currency, timezone)
  VALUES (
    v_user_b,
    't33b-' || left(replace(v_user_b::text, '-', ''), 12),
    'Test Backup User B',
    'IDR',
    'Asia/Jakarta'
  );

  -- Populate User A with wallets, custom category, transactions, transfer, debt + payment, budget, savings goal, receivable, reconciliation
  -- Wallet A1: initial 2,000,000 - 150,000 (expense) - 300,000 (transfer out) - 500,000 (receivable debt affects_wallet) + 200,000 (debt_payment) = 1,250,000
  -- Wallet A2: initial 500,000 + 300,000 (transfer in) = 800,000
  INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived, ledger_baseline_synced)
  VALUES
    (v_wallet_a1, v_user_a, 'BCA Utama', 'bca-utama', 'bank', 2000000, 1250000, false, true),
    (v_wallet_a2, v_user_a, 'GoPay', 'gopay', 'ewallet', 500000, 800000, false, true),
    (v_wallet_b1, v_user_b, 'BRI User B', 'bri-b', 'bank', 9999000, 9999000, false, true);

  UPDATE public.users SET default_wallet_id = v_wallet_a1 WHERE id = v_user_a;

  INSERT INTO public.categories (id, user_id, name, slug, type, icon, color)
  VALUES (v_cat_custom_a, v_user_a, 'Kopi Spesial', 'kopi-spesial', 'expense', 'coffee', '#10b981');

  INSERT INTO public.transactions (id, user_id, wallet_id, category_id, type, amount, description, source, transaction_date)
  VALUES (v_tx_exp, v_user_a, v_wallet_a1, v_cat_custom_a, 'expense', 150000, 'Ngopi kerja', 'web', now() - interval '2 days');

  INSERT INTO public.transactions (id, user_id, wallet_id, target_wallet_id, to_wallet_id, category_id, type, amount, description, source, transaction_date)
  VALUES (v_tx_trf, v_user_a, v_wallet_a1, v_wallet_a2, v_wallet_a2, v_cat_sys_exp, 'transfer', 300000, 'BCA Utama -> GoPay', 'web', now() - interval '1 day');

  INSERT INTO public.debts (id, user_id, direction, counterparty_name, total_amount, paid_amount, status, source_wallet_id, affects_wallet, note)
  VALUES (v_debt_a, v_user_a::text, 'receivable', 'Budi', 500000, 200000, 'partial', v_wallet_a1, true, 'Talangan makan');

  INSERT INTO public.debt_payments (id, debt_id, user_id, wallet_id, amount, note)
  VALUES (v_dp_a, v_debt_a, v_user_a::text, v_wallet_a1, 200000, 'Cicilan 1');

  INSERT INTO public.category_budgets (id, user_id, category, monthly_limit)
  VALUES (v_budget_a, v_user_a::text, 'Makanan & Minuman', 1500000);

  INSERT INTO public.savings_goals (id, user_id, linked_wallet_id, name, target_amount, current_amount, status)
  VALUES (v_goal_a, v_user_a, v_wallet_a1, 'Dana Darurat', 10000000, 2000000, 'active');

  INSERT INTO public.receivables (id, user_id, debtor_name, debtor_name_normalized, merchant, total_amount, paid_amount, status, wallet_id)
  VALUES (v_rec_a, v_user_a, 'Budi', 'budi', 'Sate Khas', 500000, 200000, 'partial', v_wallet_a1);

  INSERT INTO public.wallet_reconciliations (id, user_id, account_id, recorded_balance, actual_balance, delta, resolution_type, note)
  VALUES (v_recon_a, v_user_a, v_wallet_a1, 1250000, 1250000, 0, 'matched', 'Cek saldo cocok');

  -- Baseline ledger check for User A must be healthy (drift = 0)
  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_a)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'TEST_SETUP_FAILED: User A baseline has drift';
  END IF;

  -- 2. Export snapshot for User A and verify no auth/secret keys exist
  v_snapshot_a := public.export_user_backup_snapshot(v_user_a);

  IF (v_snapshot_a->>'schemaVersion')::INT <> 1 THEN
    RAISE EXCEPTION 'ASSERT_FAILED: schemaVersion must be 1';
  END IF;

  IF v_snapshot_a::text ILIKE '%pin_hash%' OR v_snapshot_a::text ILIKE '%token_version%' THEN
    RAISE EXCEPTION 'ASSERT_FAILED: backup snapshot must never contain auth secrets';
  END IF;

  IF (v_snapshot_a->'counts'->>'wallets')::INT <> 2
     OR (v_snapshot_a->'counts'->>'transactions')::INT <> 2
     OR (v_snapshot_a->'counts'->>'debts')::INT <> 1
     OR (v_snapshot_a->'counts'->>'debtPayments')::INT <> 1
     OR (v_snapshot_a->'counts'->>'budgets')::INT <> 1
     OR (v_snapshot_a->'counts'->>'savingsGoals')::INT <> 1
     OR (v_snapshot_a->'counts'->>'receivables')::INT <> 1
     OR (v_snapshot_a->'counts'->>'walletReconciliations')::INT <> 1
     OR (v_snapshot_a->'counts'->>'paymentAccounts')::INT <> 1 THEN
    RAISE EXCEPTION 'ASSERT_FAILED: unexpected export counts: %', v_snapshot_a->'counts';
  END IF;

  -- 3. Damage User A's live state (delete transactions & debts, alter wallet balance)
  DELETE FROM public.debt_payments WHERE user_id = v_user_a::text;
  DELETE FROM public.debts WHERE user_id = v_user_a::text;
  DELETE FROM public.transactions WHERE user_id = v_user_a;
  DELETE FROM public.category_budgets WHERE user_id = v_user_a::text;
  UPDATE public.wallets SET current_balance = 999 WHERE id = v_wallet_a1;

  -- 4. Restore User A from snapshot and verify 100% restoration + drift = 0 + User B untouched
  v_restore_result := public.restore_user_backup_atomic(v_user_a, v_snapshot_a);

  SELECT current_balance INTO v_user_a_bal1 FROM public.wallets WHERE id = v_wallet_a1 AND user_id = v_user_a;
  SELECT current_balance INTO v_user_a_bal2 FROM public.wallets WHERE id = v_wallet_a2 AND user_id = v_user_a;
  SELECT default_wallet_id INTO v_user_a_default FROM public.users WHERE id = v_user_a;
  SELECT COUNT(*) INTO v_user_a_tx_count FROM public.transactions WHERE user_id = v_user_a;
  SELECT COUNT(*) INTO v_user_a_debt_count FROM public.debts WHERE user_id = v_user_a::text;
  SELECT COUNT(*) INTO v_user_a_dp_count FROM public.debt_payments WHERE user_id = v_user_a::text;
  SELECT COUNT(*) INTO v_user_a_budget_count FROM public.category_budgets WHERE user_id = v_user_a::text;
  SELECT COUNT(*) INTO v_user_a_goal_count FROM public.savings_goals WHERE user_id = v_user_a;
  SELECT COUNT(*) INTO v_user_a_rec_count FROM public.receivables WHERE user_id = v_user_a;
  SELECT COUNT(*) INTO v_user_a_recon_count FROM public.wallet_reconciliations WHERE user_id = v_user_a;
  SELECT current_balance INTO v_user_b_bal FROM public.wallets WHERE id = v_wallet_b1 AND user_id = v_user_b;

  IF v_user_a_bal1 <> 1250000 OR v_user_a_bal2 <> 800000 OR v_user_a_default <> v_wallet_a1 THEN
    RAISE EXCEPTION 'ASSERT_FAILED: User A balances/default wallet mismatch after restore';
  END IF;

  IF v_user_a_tx_count <> 2 OR v_user_a_debt_count <> 1 OR v_user_a_dp_count <> 1
     OR v_user_a_budget_count <> 1 OR v_user_a_goal_count <> 1
     OR v_user_a_rec_count <> 1 OR v_user_a_recon_count <> 1 THEN
    RAISE EXCEPTION 'ASSERT_FAILED: User A row counts mismatch after restore';
  END IF;

  IF v_user_b_bal <> 9999000 THEN
    RAISE EXCEPTION 'ASSERT_FAILED: User B isolation breached!';
  END IF;

  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_a)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'ASSERT_FAILED: Restored User A ledger has drift';
  END IF;

  -- 5. Corrupt snapshot (tamper wallet current_balance to induce drift) -> MUST abort & rollback
  v_snapshot_corrupt := jsonb_set(
    v_snapshot_a,
    '{data,wallets,0,current_balance}',
    to_jsonb(987654321::BIGINT)
  );

  BEGIN
    PERFORM public.restore_user_backup_atomic(v_user_a, v_snapshot_corrupt);
    RAISE EXCEPTION 'ASSERT_FAILED: Corrupted snapshot should have raised RESTORE_LEDGER_DRIFT_DETECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%RESTORE_LEDGER_DRIFT_DETECTED%' THEN
      v_caught_drift := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_caught_drift THEN
    RAISE EXCEPTION 'ASSERT_FAILED: Drift exception not caught';
  END IF;

  -- Verify User A's prior healthy state is still completely intact after failed restore rollback
  SELECT current_balance INTO v_user_a_bal1 FROM public.wallets WHERE id = v_wallet_a1 AND user_id = v_user_a;
  IF v_user_a_bal1 <> 1250000 THEN
    RAISE EXCEPTION 'ASSERT_FAILED: User A state was mutated despite drift rollback';
  END IF;

  -- 6. Verify SECURITY DEFINER search_path = public, pg_temp and privilege revocation for anon/authenticated
  SELECT COUNT(*) INTO v_bad_sp_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN ('export_user_backup_snapshot', 'restore_user_backup_atomic')
    AND (
      NOT p.prosecdef
      OR NOT ('search_path=public, pg_temp' = ANY(COALESCE(p.proconfig, ARRAY[]::TEXT[])))
    );

  IF v_bad_sp_count <> 0 THEN
    RAISE EXCEPTION 'ASSERT_FAILED: Migration 033 RPCs missing SECURITY DEFINER or search_path = public, pg_temp';
  END IF;

  SELECT (
    has_function_privilege('anon', 'public.export_user_backup_snapshot(uuid)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.export_user_backup_snapshot(uuid)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.restore_user_backup_atomic(uuid, jsonb)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.restore_user_backup_atomic(uuid, jsonb)', 'EXECUTE')
  ) INTO v_priv_leak;

  IF v_priv_leak THEN
    RAISE EXCEPTION 'ASSERT_FAILED: Migration 033 RPCs executable by anon or authenticated';
  END IF;

  RAISE NOTICE 'ALL 033 BACKUP & ATOMIC RESTORE ASSERTIONS PASSED (100%%)';
END $$;

ROLLBACK;
