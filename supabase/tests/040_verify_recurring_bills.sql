-- ============================================================================
-- Non-Destructive SQL Verification for Migration 040 (Recurring Bills)
-- Runs inside BEGIN ... ROLLBACK so production data is never mutated.
-- ============================================================================
BEGIN;

DO $$
DECLARE
  v_user_id UUID := gen_random_uuid();
  v_wallet_id UUID := gen_random_uuid();
  v_archived_wallet_id UUID := gen_random_uuid();
  v_bill_id UUID := gen_random_uuid();
  v_pay_res JSONB;
  v_next_1 DATE;
  v_next_2 DATE;
  v_next_leap DATE;
  v_wallet_bal BIGINT;
  v_tx_count INT;
  v_payment_count INT;
  v_err TEXT;
BEGIN
  -- 1. Verify anchor-day calendar math (Jan 31 -> Feb 28 -> Mar 31 & leap year)
  v_next_1 := public.compute_next_recurring_due_date(DATE '2026-01-31', 31, 1);
  IF v_next_1 <> DATE '2026-02-28' THEN
    RAISE EXCEPTION 'Anchor test 1 failed: expected 2026-02-28, got %', v_next_1;
  END IF;

  v_next_2 := public.compute_next_recurring_due_date(v_next_1, 31, 1);
  IF v_next_2 <> DATE '2026-03-31' THEN
    RAISE EXCEPTION 'Anchor test 2 failed: expected 2026-03-31, got %', v_next_2;
  END IF;

  v_next_leap := public.compute_next_recurring_due_date(DATE '2028-01-31', 31, 1);
  IF v_next_leap <> DATE '2028-02-29' THEN
    RAISE EXCEPTION 'Leap anchor test failed: expected 2028-02-29, got %', v_next_leap;
  END IF;

  -- 2. Seed isolated test user & wallets
  INSERT INTO public.users (id, phone_number, full_name, currency, timezone)
  VALUES (v_user_id, '6289990004040', 'Test Recurring User', 'IDR', 'Asia/Jakarta');

  INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived)
  VALUES
    (v_wallet_id, v_user_id, 'BCA Test', 'bca-test', 'bank', 100000, 100000, false),
    (v_archived_wallet_id, v_user_id, 'Old Wallet', 'old-wallet', 'cash', 0, 0, true);

  -- 3. Cash-basis purity: creating recurring bill must NOT alter wallet balance or create tx
  INSERT INTO public.recurring_bills (
    id, user_id, name, amount, default_wallet_id, interval_months, due_day, next_due_date, reminder_days_before
  ) VALUES (
    v_bill_id, v_user_id, 'Sewa VPS', 150000, v_wallet_id, 3, 31, DATE '2026-01-31', ARRAY[7, 1, 0]
  );

  SELECT current_balance INTO v_wallet_bal FROM public.wallets WHERE id = v_wallet_id;
  SELECT COUNT(*) INTO v_tx_count FROM public.transactions WHERE user_id = v_user_id;
  IF v_wallet_bal <> 100000 OR v_tx_count <> 0 THEN
    RAISE EXCEPTION 'Cash-basis purity violated on bill creation';
  END IF;

  -- 4. INSUFFICIENT_BALANCE rollback check (balance 100k < bill 150k -> 0 tx, 0 payment, next_due_date unchanged)
  BEGIN
    PERFORM public.pay_recurring_bill_atomic(v_user_id, v_bill_id, v_wallet_id, 150000, DATE '2026-01-31', 'web', NULL);
    RAISE EXCEPTION 'Expected INSUFFICIENT_BALANCE error but succeeded';
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLERRM;
    IF v_err NOT LIKE 'INSUFFICIENT_BALANCE|%' THEN
      RAISE EXCEPTION 'Unexpected error for shortfall: %', v_err;
    END IF;
  END;

  SELECT COUNT(*) INTO v_payment_count FROM public.recurring_bill_payments WHERE recurring_bill_id = v_bill_id;
  IF v_payment_count <> 0 THEN
    RAISE EXCEPTION 'Shortfall payment was not rolled back';
  END IF;

  -- 5. Archived wallet check
  BEGIN
    PERFORM public.pay_recurring_bill_atomic(v_user_id, v_bill_id, v_archived_wallet_id, 50000, DATE '2026-01-31', 'web', NULL);
    RAISE EXCEPTION 'Expected WALLET_ARCHIVED error';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'WALLET_ARCHIVED' THEN
      RAISE EXCEPTION 'Unexpected error for archived wallet: %', SQLERRM;
    END IF;
  END;

  -- 6. Successful payment with actual amount variance (90k vs 150k estimate)
  v_pay_res := public.pay_recurring_bill_atomic(
    v_user_id, v_bill_id, v_wallet_id, 90000, DATE '2026-01-31', 'whatsapp', 'wa_bill_040_test'
  );

  IF (v_pay_res->>'wallet_balance')::BIGINT <> 10000 THEN
    RAISE EXCEPTION 'Expected wallet_balance 10000, got %', v_pay_res->>'wallet_balance';
  END IF;
  IF (v_pay_res->>'next_due_date')::DATE <> DATE '2026-04-30' THEN
    RAISE EXCEPTION 'Expected next_due_date 2026-04-30, got %', v_pay_res->>'next_due_date';
  END IF;

  -- 7. Cycle idempotency check (rewinding next_due_date to already-paid cycle must fail)
  UPDATE public.recurring_bills SET next_due_date = DATE '2026-01-31' WHERE id = v_bill_id;
  BEGIN
    PERFORM public.pay_recurring_bill_atomic(v_user_id, v_bill_id, v_wallet_id, 5000, DATE '2026-01-31', 'web', NULL);
    RAISE EXCEPTION 'Expected BILL_CYCLE_ALREADY_PAID';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'BILL_CYCLE_ALREADY_PAID' THEN
      RAISE EXCEPTION 'Unexpected error for duplicate cycle: %', SQLERRM;
    END IF;
  END;

  -- 8. Deleting linked transaction must preserve payment row via ON DELETE SET NULL
  DELETE FROM public.transactions WHERE id = (v_pay_res->>'transaction_id')::UUID;
  SELECT COUNT(*) INTO v_payment_count
  FROM public.recurring_bill_payments
  WHERE id = (v_pay_res->>'payment_id')::UUID AND transaction_id IS NULL;
  IF v_payment_count <> 1 THEN
    RAISE EXCEPTION 'ON DELETE SET NULL on transaction_id did not preserve payment log';
  END IF;

  RAISE NOTICE '040_verify_recurring_bills: ALL ASSERTIONS PASSED';
END $$;

ROLLBACK;
