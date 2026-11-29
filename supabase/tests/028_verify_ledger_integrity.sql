-- 028_verify_ledger_integrity.sql
-- Non-destructive end-to-end PostgreSQL verification script for Migration 028.
-- Safe to run directly in Supabase SQL Editor or psql: wrapped in BEGIN ... ROLLBACK
-- so zero test data is left behind. Raises an exception immediately if any assertion fails.

BEGIN;

DO $$
DECLARE
  v_user_id UUID := gen_random_uuid();
  v_wallet_a UUID := gen_random_uuid();
  v_wallet_b UUID := gen_random_uuid();
  v_cat_expense UUID;
  v_cat_income UUID;
  v_draft_id UUID := gen_random_uuid();
  v_res JSONB;
  v_transfer_tx_id UUID;
  v_transfer_target UUID;
  v_transfer_to UUID;
  v_pos_adj_tx_id UUID;
  v_neg_adj_tx_id UUID;
  v_signed_delta BIGINT;
  v_last_rec TIMESTAMPTZ;
  v_bal_a BIGINT;
  v_bal_b BIGINT;
  v_drift_count INT;
  v_tx_count_before INT;
  v_tx_count_after INT;
BEGIN
  -- Resolve canonical system categories (or create temporary fallback categories if empty DB)
  SELECT id INTO v_cat_expense
  FROM public.categories
  WHERE user_id IS NULL AND type = 'expense'
  LIMIT 1;

  IF v_cat_expense IS NULL THEN
    v_cat_expense := gen_random_uuid();
    INSERT INTO public.categories (id, user_id, name, slug, type, icon, color)
    VALUES (v_cat_expense, NULL, 'Lainnya', 'lainnya', 'expense', '📌', '#64748B');
  END IF;

  SELECT id INTO v_cat_income
  FROM public.categories
  WHERE user_id IS NULL AND type = 'income'
  LIMIT 1;

  IF v_cat_income IS NULL THEN
    v_cat_income := gen_random_uuid();
    INSERT INTO public.categories (id, user_id, name, slug, type, icon, color)
    VALUES (v_cat_income, NULL, 'Gaji', 'gaji', 'income', '💼', '#10B981');
  END IF;

  -- Create isolated test user + 2 wallets (Dompet A = Rp1.000.000, Dompet B = Rp500.000)
  INSERT INTO public.users (id, phone_number, full_name, currency, timezone)
  VALUES (v_user_id, 't028_' || left(replace(v_user_id::text, '-', ''), 12), 'Test User 028', 'IDR', 'Asia/Jakarta');

  INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived, ledger_baseline_synced)
  VALUES
    (v_wallet_a, v_user_id, 'BCA Test 028', 'bca-test-028', 'bank', 1000000, 1000000, false, true),
    (v_wallet_b, v_user_id, 'GoPay Test 028', 'gopay-test-028', 'ewallet', 500000, 500000, false, true);

  -- =========================================================================
  -- 1. Record income (+2.000.000 on A) and expense (-300.000 on A) -> drift = 0
  -- =========================================================================
  PERFORM public.record_transaction(
    v_user_id, v_wallet_a, v_cat_income, 'income', 2000000, 'Gaji test', 'web', 'test028_inc_1', now()
  );
  PERFORM public.record_transaction(
    v_user_id, v_wallet_a, v_cat_expense, 'expense', 300000, 'Makan test', 'web', 'test028_exp_1', now()
  );
  -- Expected: A = 2.700.000, B = 500.000

  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'Step 1 failed: unexpected drift after income/expense (drift_count=%)', v_drift_count;
  END IF;

  -- =========================================================================
  -- 2. Transfer A -> B (Rp500.000 + admin fee Rp2.500) -> target_wallet_id filled & drift = 0
  -- =========================================================================
  v_res := public.transfer_between_wallets(
    v_user_id, v_wallet_a, v_wallet_b, 500000, 2500, 'Topup GoPay', 'web', 'test028_trf_1', now()
  );
  v_transfer_tx_id := (v_res->>'transaction_id')::UUID;
  -- Expected: A = 2.197.500, B = 1.000.000

  SELECT target_wallet_id, to_wallet_id
  INTO v_transfer_target, v_transfer_to
  FROM public.transactions
  WHERE id = v_transfer_tx_id;

  IF v_transfer_target IS DISTINCT FROM v_wallet_b OR v_transfer_to IS DISTINCT FROM v_wallet_b THEN
    RAISE EXCEPTION 'Step 2 failed: transfer destination columns mismatch (target=%, to=%, expected=%)',
      v_transfer_target, v_transfer_to, v_wallet_b;
  END IF;

  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'Step 2 failed: unexpected drift after transfer_between_wallets (drift_count=%)', v_drift_count;
  END IF;

  -- =========================================================================
  -- 3. Split bill talangan (confirm_split_talangan) & pelunasan (settle_receivable) -> drift = 0
  -- =========================================================================
  INSERT INTO public.pending_receipts (
    id, user_id, external_message_id, merchant, description, amount, type,
    category_id, wallet_id, occurred_at, items_json, status, split_json, expires_at
  )
  VALUES (
    v_draft_id, v_user_id, 'test028_rcpt_1', 'Warung Test', 'Makan bareng', 200000, 'expense',
    v_cat_expense, v_wallet_a, now(), '[]'::jsonb, 'split_ready',
    jsonb_build_object(
      'my_total', 80000,
      'friends', jsonb_build_array(
        jsonb_build_object('name', 'Budi Test', 'final_amount', 120000, 'items_summary', 'Nasi + Es')
      )
    ),
    now() + interval '1 day'
  );

  v_res := public.confirm_split_talangan(v_user_id, v_draft_id);
  IF COALESCE((v_res->>'confirmed')::BOOLEAN, false) = false THEN
    RAISE EXCEPTION 'Step 3 failed: confirm_split_talangan returned %', v_res;
  END IF;
  -- Expected: A = 2.197.500 - 200.000 = 1.997.500 (80.000 expense + 120.000 talangan)

  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'Step 3a failed: unexpected drift after confirm_split_talangan (drift_count=%)', v_drift_count;
  END IF;

  -- Settle receivable via legacy settle_receivable -> inserts 'pelunasan' (+120.000 into B)
  v_res := public.settle_receivable(
    v_user_id, 'Budi Test', NULL, 120000, v_wallet_b, 'test028_pelunasan_1'
  );
  IF COALESCE((v_res->>'settled')::BOOLEAN, false) = false THEN
    RAISE EXCEPTION 'Step 3b failed: settle_receivable returned %', v_res;
  END IF;
  -- Expected: B = 1.000.000 + 120.000 = 1.120.000

  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'Step 3b failed: unexpected drift after settle_receivable pelunasan (drift_count=%)', v_drift_count;
  END IF;

  -- =========================================================================
  -- 4. Positive reconciliation adjustment (+450.000 on A) -> check balance, last_reconciled_at, signed_delta, drift = 0
  -- =========================================================================
  SELECT current_balance INTO v_bal_a FROM public.wallets WHERE id = v_wallet_a;
  IF v_bal_a <> 1997500 THEN
    RAISE EXCEPTION 'Step 4 precondition failed: expected wallet A = 1997500, got %', v_bal_a;
  END IF;

  v_res := public.reconcile_account_balance_atomic(
    v_user_id, v_wallet_a, v_bal_a + 450000, 'adjustment', NULL, NULL, 'test028-idem-pos-1'
  );
  v_pos_adj_tx_id := (v_res->>'transactionId')::UUID;

  SELECT current_balance, last_reconciled_at
  INTO v_bal_a, v_last_rec
  FROM public.wallets
  WHERE id = v_wallet_a;

  IF v_bal_a <> 2447500 THEN
    RAISE EXCEPTION 'Step 4 failed: expected wallet A = 2447500 after +450000 reconcile, got %', v_bal_a;
  END IF;

  IF v_last_rec IS NULL THEN
    RAISE EXCEPTION 'Step 4 failed: wallets.last_reconciled_at was not updated';
  END IF;

  SELECT signed_delta INTO v_signed_delta FROM public.transactions WHERE id = v_pos_adj_tx_id;
  IF v_signed_delta <> 450000 THEN
    RAISE EXCEPTION 'Step 4 failed: expected signed_delta = 450000, got %', v_signed_delta;
  END IF;

  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'Step 4 failed: unexpected drift after positive reconcile (drift_count=%)', v_drift_count;
  END IF;

  -- =========================================================================
  -- 5. Idempotent replay with same idempotency_key -> zero duplicate mutation
  -- =========================================================================
  SELECT COUNT(*) INTO v_tx_count_before FROM public.transactions WHERE user_id = v_user_id;

  v_res := public.reconcile_account_balance_atomic(
    v_user_id, v_wallet_a, 2447500, 'adjustment', NULL, NULL, 'test028-idem-pos-1'
  );

  SELECT COUNT(*) INTO v_tx_count_after FROM public.transactions WHERE user_id = v_user_id;
  SELECT current_balance INTO v_bal_a FROM public.wallets WHERE id = v_wallet_a;

  IF COALESCE((v_res->>'idempotentReplay')::BOOLEAN, false) <> true
     OR v_tx_count_after <> v_tx_count_before
     OR v_bal_a <> 2447500 THEN
    RAISE EXCEPTION 'Step 5 failed: idempotent replay mutated state (replay=%, txBefore=%, txAfter=%, balA=%)',
      v_res->>'idempotentReplay', v_tx_count_before, v_tx_count_after, v_bal_a;
  END IF;

  -- =========================================================================
  -- 6. Delete positive adjustment (+450.000) via delete_transaction_atomic
  --    MUST roll back to 1.997.500 (NOT 2.897.500 / 2x corruption!) & drift = 0
  -- =========================================================================
  v_res := public.delete_transaction_atomic(v_user_id, v_pos_adj_tx_id);
  IF COALESCE((v_res->>'deleted')::BOOLEAN, false) <> true THEN
    RAISE EXCEPTION 'Step 6 failed: delete_transaction_atomic did not delete %', v_pos_adj_tx_id;
  END IF;

  SELECT current_balance INTO v_bal_a FROM public.wallets WHERE id = v_wallet_a;
  IF v_bal_a <> 1997500 THEN
    RAISE EXCEPTION 'Step 6 failed: expected wallet A rolled back to 1997500, got % (2x rollback bug?)', v_bal_a;
  END IF;

  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'Step 6 failed: unexpected drift after deleting positive adjustment (drift_count=%)', v_drift_count;
  END IF;

  -- =========================================================================
  -- 7. Negative reconciliation adjustment (-125.000 on B) then undo_transaction_by_id
  --    MUST roll back cleanly to 1.120.000 & drift = 0
  -- =========================================================================
  SELECT current_balance INTO v_bal_b FROM public.wallets WHERE id = v_wallet_b;
  IF v_bal_b <> 1120000 THEN
    RAISE EXCEPTION 'Step 7 precondition failed: expected wallet B = 1120000, got %', v_bal_b;
  END IF;

  v_res := public.reconcile_account_balance_atomic(
    v_user_id, v_wallet_b, v_bal_b - 125000, 'adjustment', NULL, 'Selisih minus test', 'test028-idem-neg-1'
  );
  v_neg_adj_tx_id := (v_res->>'transactionId')::UUID;

  SELECT current_balance INTO v_bal_b FROM public.wallets WHERE id = v_wallet_b;
  IF v_bal_b <> 995000 THEN
    RAISE EXCEPTION 'Step 7 failed: expected wallet B = 995000 after -125000 reconcile, got %', v_bal_b;
  END IF;

  v_res := public.undo_transaction_by_id(v_user_id, v_neg_adj_tx_id);
  IF COALESCE((v_res->>'undone')::BOOLEAN, false) <> true THEN
    RAISE EXCEPTION 'Step 7 failed: undo_transaction_by_id returned %', v_res;
  END IF;

  SELECT current_balance INTO v_bal_b FROM public.wallets WHERE id = v_wallet_b;
  IF v_bal_b <> 1120000 THEN
    RAISE EXCEPTION 'Step 7 failed: expected wallet B rolled back to 1120000, got %', v_bal_b;
  END IF;

  SELECT COUNT(*) INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count <> 0 THEN
    RAISE EXCEPTION 'Step 7 failed: unexpected drift after undoing negative adjustment (drift_count=%)', v_drift_count;
  END IF;

  RAISE NOTICE 'ALL LEDGER INTEGRITY ASSERTIONS PASSED';
END $$;

ROLLBACK;
