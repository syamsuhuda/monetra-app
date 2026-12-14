-- ============================================================================
-- Non-Destructive SQL Verification for Migration 042 (Comprehensive Hardening)
-- Runs inside BEGIN ... ROLLBACK so production data is never mutated.
-- ============================================================================
BEGIN;

DO $$
DECLARE
  v_user_id UUID := gen_random_uuid();
  v_wallet_a UUID := gen_random_uuid();
  v_wallet_b UUID := gen_random_uuid();
  v_bill_id UUID := gen_random_uuid();
  v_debt_1 UUID := gen_random_uuid();
  v_debt_2 UUID := gen_random_uuid();
  v_draft_id UUID := gen_random_uuid();
  v_draft_split_self UUID := gen_random_uuid();
  v_draft_split_talangan UUID := gen_random_uuid();
  v_rcvb_id UUID := gen_random_uuid();
  v_tx_adj_id UUID := gen_random_uuid();
  v_wallet_c UUID := gen_random_uuid();
  v_restore_wallet UUID := gen_random_uuid();
  v_restore_cat UUID := gen_random_uuid();
  v_restore_rcvb UUID := gen_random_uuid();
  v_restore_debt UUID := gen_random_uuid();
  v_restore_dp UUID := gen_random_uuid();
  v_cat_id UUID;
  v_cat_inc_id UUID;
  v_res JSONB;
  v_res2 JSONB;
  v_bal BIGINT;
  v_signed BIGINT;
  v_claim RECORD;
  v_batch_prefix TEXT := 'b042_' || left(replace(v_user_id::text, '-', ''), 8) || '_';
  v_cat_icon TEXT;
  v_cat_color TEXT;
  v_rcvb_merchant TEXT;
BEGIN
  -- Seed isolated test user & wallets (explicit created_at so v_wallet_a is deterministically oldest)
  INSERT INTO public.users (id, phone_number, full_name, currency, timezone)
  VALUES (
    v_user_id,
    '62899' || left(regexp_replace(v_user_id::text, '[^0-9]', '', 'g') || '0000000000', 10),
    'Verify 042 User',
    'IDR',
    'Asia/Jakarta'
  );

  INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived, created_at)
  VALUES
    (v_wallet_a, v_user_id, 'BCA 042', 'bca-042', 'bank', 500000, 500000, false, now() - INTERVAL '2 minutes'),
    (v_wallet_b, v_user_id, 'GoPay 042', 'gopay-042', 'ewallet', 100000, 100000, false, now() - INTERVAL '1 minute');

  SELECT id INTO v_cat_id FROM public.categories WHERE user_id IS NULL AND type = 'expense' LIMIT 1;
  SELECT id INTO v_cat_inc_id FROM public.categories WHERE user_id IS NULL AND type = 'income' LIMIT 1;

  -- 1. AUD-C1 / CONC-C1: pay_recurring_bill_atomic idempotency & stale cycle rejection
  INSERT INTO public.recurring_bills (
    id, user_id, name, amount, default_wallet_id, interval_months, due_day, next_due_date, reminder_days_before
  ) VALUES (
    v_bill_id, v_user_id, 'Spotify 042', 55000, v_wallet_a, 1, 15, DATE '2026-04-15', ARRAY[1, 0]
  );

  v_res := public.pay_recurring_bill_atomic(
    v_user_id, v_bill_id, v_wallet_a, 55000, DATE '2026-04-15', 'web', 'bill_ext_042_unique', DATE '2026-04-15'
  );
  IF (v_res->>'wallet_balance')::BIGINT <> 445000 OR (v_res->>'idempotent_replay')::BOOLEAN <> false THEN
    RAISE EXCEPTION '042 check 1a failed: %', v_res;
  END IF;

  -- Retry with same external_message_id MUST replay with 0 balance change
  v_res2 := public.pay_recurring_bill_atomic(
    v_user_id, v_bill_id, v_wallet_a, 55000, DATE '2026-04-15', 'web', 'bill_ext_042_unique', DATE '2026-04-15'
  );
  IF (v_res2->>'idempotent_replay')::BOOLEAN <> true OR (v_res2->>'wallet_balance')::BIGINT <> 445000 THEN
    RAISE EXCEPTION '042 check 1b failed (expected idempotent replay): %', v_res2;
  END IF;

  -- Stale p_expected_cycle_due_date with new key MUST raise BILL_CYCLE_ALREADY_PAID
  BEGIN
    PERFORM public.pay_recurring_bill_atomic(
      v_user_id, v_bill_id, v_wallet_a, 55000, DATE '2026-04-15', 'web', 'bill_ext_042_stale', DATE '2026-04-15'
    );
    RAISE EXCEPTION '042 check 1c failed: expected BILL_CYCLE_ALREADY_PAID';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'BILL_CYCLE_ALREADY_PAID' THEN
      RAISE EXCEPTION '042 check 1c unexpected error: %', SQLERRM;
    END IF;
  END;

  -- 2. CONC-H2: reconcile_account_balance_atomic rejects stale expectedRecordedBalance
  BEGIN
    PERFORM public.reconcile_account_balance_atomic(
      v_user_id, v_wallet_a, 450000, 'adjustment', NULL, 'test stale', NULL, 500000
    );
    RAISE EXCEPTION '042 check 2 failed: expected STALE_WALLET_BALANCE';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'STALE_WALLET_BALANCE|%' THEN
      RAISE EXCEPTION '042 check 2 unexpected error: %', SQLERRM;
    END IF;
  END;

  -- 3. AUD-H2: confirm_pending_receipt with NULL wallet_id & NULL category_id must NOT crash SQLSTATE 55000
  INSERT INTO public.pending_receipts (
    id, user_id, external_message_id, merchant, description, amount, type, category_id, wallet_id, status, expires_at
  ) VALUES (
    v_draft_id, v_user_id, 'verify_042_rcpt_' || v_draft_id::text, 'Warung 042', 'Makan siang', 20000, 'expense', NULL, NULL, 'pending', now() + INTERVAL '1 hour'
  );
  v_res := public.confirm_pending_receipt(v_user_id, v_draft_id);
  IF (v_res->>'confirmed')::BOOLEAN <> true THEN
    RAISE EXCEPTION '042 check 3 failed: %', v_res;
  END IF;

  -- 4. AUD-H2 + AUD-L3: settle_receivable with NULL wallet_id and sub-rupiah fractional dust
  INSERT INTO public.receivables (
    id, user_id, debtor_name, debtor_name_normalized, merchant, total_amount, paid_amount, status, wallet_id
  ) VALUES (
    v_rcvb_id, v_user_id, 'Budi 042', 'budi 042', 'Kopi', 10000.40, 0, 'unpaid', NULL
  );
  v_res := public.settle_receivable(v_user_id, 'Budi 042', NULL, 10000, NULL, 'rcvb_042_ext');
  IF (v_res->>'settled')::BOOLEAN <> true OR (v_res->>'remaining_debt')::NUMERIC <> 0 THEN
    RAISE EXCEPTION '042 check 4 failed: %', v_res;
  END IF;

  -- 5. AUD-M7: update_transaction_atomic backfills legacy adjustment signed_delta before description change
  INSERT INTO public.transactions (
    id, user_id, wallet_id, category_id, type, amount, signed_delta, description, source
  ) VALUES (
    v_tx_adj_id, v_user_id, v_wallet_b, v_cat_id, 'adjustment', 5000, NULL, 'Penyesuaian (+Rp5.000)', 'web'
  );
  PERFORM public.update_transaction_atomic(
    v_user_id, v_tx_adj_id, 'Catatan baru tanpa tanda plus', 5000, 'adjustment', v_cat_id, v_wallet_b, now()
  );
  SELECT signed_delta INTO v_signed FROM public.transactions WHERE id = v_tx_adj_id;
  IF v_signed <> 5000 THEN
    RAISE EXCEPTION '042 check 5 failed: expected signed_delta=5000, got %', v_signed;
  END IF;

  -- 6. CONC-H3: settle_debts_fifo_atomic settles multiple debts atomically
  INSERT INTO public.debts (id, user_id, direction, counterparty_name, total_amount, paid_amount, status, affects_wallet)
  VALUES
    (v_debt_1, v_user_id::text, 'payable', 'Andi 042', 30000, 0, 'unpaid', false),
    (v_debt_2, v_user_id::text, 'payable', 'Andi 042', 40000, 0, 'unpaid', false);

  v_res := public.settle_debts_fifo_atomic(
    v_user_id::text, ARRAY[v_debt_1, v_debt_2], v_wallet_b, 50000, 'Cicil FIFO', 'fifo_key_042'
  );
  IF (v_res->>'paidAmount')::BIGINT <> 50000 OR (v_res->>'updatedWalletBalance')::BIGINT <> 50000 THEN
    RAISE EXCEPTION '042 check 6a failed: %', v_res;
  END IF;

  -- Idempotent replay on FIFO key must not double-deduct
  v_res2 := public.settle_debts_fifo_atomic(
    v_user_id::text, ARRAY[v_debt_1, v_debt_2], v_wallet_b, 50000, 'Cicil FIFO', 'fifo_key_042'
  );
  IF (v_res2->>'idempotentHit')::BOOLEAN <> true OR (v_res2->>'updatedWalletBalance')::BIGINT <> 50000 THEN
    RAISE EXCEPTION '042 check 6b failed: %', v_res2;
  END IF;

  -- 7. CONC-H4: claim_idempotency_key returns claimed_at fencing token
  SELECT * INTO v_claim
  FROM public.claim_idempotency_key(v_user_id, 'idem_042_test_key', 'POST /test', 'hash_123', 60, 24);
  IF v_claim.outcome <> 'claimed' OR v_claim.claimed_at IS NULL THEN
    RAISE EXCEPTION '042 check 7 failed: outcome=%, claimed_at=%', v_claim.outcome, v_claim.claimed_at;
  END IF;

  -- 8. SEC-M3: request_pin_otp_atomic & verify_pin_otp_atomic
  v_res := public.request_pin_otp_atomic(
    v_user_id::text, 'reset_pin', 'hash_correct_042', NULL, now() + INTERVAL '10 minutes', 60, 5, 5, now(), false
  );
  IF (v_res->>'ok')::BOOLEAN <> true THEN
    RAISE EXCEPTION '042 check 8a failed: %', v_res;
  END IF;
  -- Immediate second request must hit cooldown
  v_res2 := public.request_pin_otp_atomic(
    v_user_id::text, 'reset_pin', 'hash_second_042', NULL, now() + INTERVAL '10 minutes', 60, 5, 5, now(), false
  );
  IF (v_res2->>'status') <> 'cooldown' THEN
    RAISE EXCEPTION '042 check 8b failed (expected cooldown): %', v_res2;
  END IF;
  -- Wrong OTP increments attempts, right OTP verifies
  v_res := public.verify_pin_otp_atomic(v_user_id::text, 'reset_pin', 'hash_wrong', now());
  IF (v_res->>'status') <> 'invalid_code' OR (v_res->>'remaining_attempts')::INT <> 4 THEN
    RAISE EXCEPTION '042 check 8c failed: %', v_res;
  END IF;
  v_res2 := public.verify_pin_otp_atomic(v_user_id::text, 'reset_pin', 'hash_correct_042', now());
  IF (v_res2->>'ok')::BOOLEAN <> true OR (v_res2->>'status') <> 'verified' THEN
    RAISE EXCEPTION '042 check 8d failed: %', v_res2;
  END IF;

  -- 9. AUD-L3: transfer_between_wallets with 128-char external_message_id + admin fee must not overflow VARCHAR(128)
  v_res := public.transfer_between_wallets(
    v_user_id, v_wallet_a, v_wallet_b, 10000, 2500, 'Transfer panjang', 'web', repeat('x', 128), now()
  );
  IF (v_res->>'duplicate')::BOOLEAN <> false THEN
    RAISE EXCEPTION '042 check 9 failed: %', v_res;
  END IF;

  SELECT current_balance INTO v_bal FROM public.wallets WHERE id = v_wallet_b;
  IF v_bal <> 60000 THEN
    RAISE EXCEPTION '042 check 9 balance mismatch: %', v_bal;
  END IF;

  -- 10. AUD-H2: confirm_split_self_only & confirm_split_talangan with NULL wallet_id/category_id (no SQLSTATE 55000 crash)
  INSERT INTO public.pending_receipts (
    id, user_id, external_message_id, merchant, description, amount, type, category_id, wallet_id, status, expires_at, split_json
  ) VALUES (
    v_draft_split_self, v_user_id, 'verify_042_split_self_' || v_draft_split_self::text,
    'Cafe 042', 'Ngopi bareng', 40000, 'expense', NULL, NULL, 'split_ready', now() + INTERVAL '1 hour',
    jsonb_build_object('my_total', 20000, 'others_total', 20000, 'friends', '[]'::jsonb)
  );
  v_res := public.confirm_split_self_only(v_user_id, v_draft_split_self);
  IF (v_res->>'confirmed')::BOOLEAN <> true THEN
    RAISE EXCEPTION '042 check 10a failed (confirm_split_self_only): %', v_res;
  END IF;

  INSERT INTO public.pending_receipts (
    id, user_id, external_message_id, merchant, description, amount, type, category_id, wallet_id, status, expires_at, split_json
  ) VALUES (
    v_draft_split_talangan, v_user_id, 'verify_042_split_tal_' || v_draft_split_talangan::text,
    'Resto 042', 'Makan tim', 60000, 'expense', NULL, NULL, 'split_ready', now() + INTERVAL '1 hour',
    jsonb_build_object(
      'my_total', 30000,
      'others_total', 30000,
      'friends', jsonb_build_array(jsonb_build_object('name', 'Rina 042', 'final_amount', 30000, 'items_summary', 'Paket'))
    )
  );
  v_res := public.confirm_split_talangan(v_user_id, v_draft_split_talangan);
  IF (v_res->>'confirmed')::BOOLEAN <> true THEN
    RAISE EXCEPTION '042 check 10b failed (confirm_split_talangan): %', v_res;
  END IF;

  -- 11. CONC-M1: undo_transactions_batch reverses expense BEFORE income so balance never dips < 0
  INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived)
  VALUES (v_wallet_c, v_user_id, 'Batch 042', 'batch-042', 'cash', 0, 0, false);
  -- Batch had +50000 income then -50000 expense -> ending balance = 0.
  -- Reversing income first would cause -50000 violation; reversing expense first (+50000 then -50000) succeeds!
  INSERT INTO public.transactions (id, user_id, wallet_id, category_id, type, amount, signed_delta, description, source, external_message_id)
  VALUES
    (gen_random_uuid(), v_user_id, v_wallet_c, v_cat_inc_id, 'income', 50000, 50000, 'Batch inc', 'web', v_batch_prefix || '0'),
    (gen_random_uuid(), v_user_id, v_wallet_c, v_cat_id, 'expense', 50000, -50000, 'Batch exp', 'web', v_batch_prefix || '1');
  v_res := public.undo_transactions_batch(v_user_id, v_batch_prefix);
  IF (v_res->>'undone_count')::INT <> 2 THEN
    RAISE EXCEPTION '042 check 11 failed (undo_transactions_batch): %', v_res;
  END IF;
  SELECT current_balance INTO v_bal FROM public.wallets WHERE id = v_wallet_c;
  IF v_bal <> 0 THEN
    RAISE EXCEPTION '042 check 11 balance mismatch: expected 0, got %', v_bal;
  END IF;

  -- 12. CONC-H2: reconcile_wallet_balance rejects stale p_expected_recorded_balance
  BEGIN
    PERFORM public.reconcile_wallet_balance(v_user_id, v_wallet_b, 70000, 'rec_wb_042', 999999);
    RAISE EXCEPTION '042 check 12 failed: expected STALE_WALLET_BALANCE';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'STALE_WALLET_BALANCE|%' THEN
      RAISE EXCEPTION '042 check 12 unexpected error: %', SQLERRM;
    END IF;
  END;

  -- 13. AUD-H1 / SEC-H4: restore_user_backup_atomic defaults NULL icon/color/merchant & rejects NULL debt_payments.wallet_id
  -- 13a: NULL debt_payments.wallet_id MUST be rejected with INVALID_WALLET_REFERENCE
  BEGIN
    PERFORM public.restore_user_backup_atomic(
      v_user_id,
      jsonb_build_object(
        'schemaVersion', 1,
        'exportedAt', now(),
        'userPreferences', jsonb_build_object('defaultWalletId', v_restore_wallet),
        'data', jsonb_build_object(
          'wallets', jsonb_build_array(jsonb_build_object(
            'id', v_restore_wallet, 'name', 'Restored BCA', 'slug', 'restored-bca',
            'type', 'bank', 'initial_balance', 100000, 'current_balance', 100000, 'is_archived', false
          )),
          'debts', jsonb_build_array(jsonb_build_object(
            'id', v_restore_debt, 'direction', 'payable', 'counterparty_name', 'Dina',
            'total_amount', 50000, 'paid_amount', 10000, 'status', 'partial', 'affects_wallet', false
          )),
          'debtPayments', jsonb_build_array(jsonb_build_object(
            'id', v_restore_dp, 'debt_id', v_restore_debt, 'wallet_id', NULL, 'amount', 10000
          ))
        )
      )
    );
    RAISE EXCEPTION '042 check 13a failed: expected INVALID_WALLET_REFERENCE';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%INVALID_WALLET_REFERENCE%' THEN
      RAISE EXCEPTION '042 check 13a unexpected error: %', SQLERRM;
    END IF;
  END;

  -- 13b: NULL categories.icon/color and receivables.merchant MUST succeed with safe defaults
  v_res := public.restore_user_backup_atomic(
    v_user_id,
    jsonb_build_object(
      'schemaVersion', 1,
      'exportedAt', now(),
      'userPreferences', jsonb_build_object('defaultWalletId', v_restore_wallet, 'emergencyFundTargetMonths', 6),
      'data', jsonb_build_object(
        'wallets', jsonb_build_array(jsonb_build_object(
          'id', v_restore_wallet, 'name', 'Restored BCA', 'slug', 'restored-bca',
          'type', 'bank', 'initial_balance', 100000, 'current_balance', 100000, 'is_archived', false, 'is_emergency_fund', true
        )),
        'categories', jsonb_build_array(jsonb_build_object(
          'id', v_restore_cat, 'name', 'Kustom 042', 'slug', 'kustom-042', 'type', 'expense', 'icon', NULL, 'color', NULL
        )),
        'receivables', jsonb_build_array(jsonb_build_object(
          'id', v_restore_rcvb, 'debtor_name', 'Eko', 'merchant', NULL, 'total_amount', 25000, 'paid_amount', 0, 'status', 'unpaid', 'wallet_id', v_restore_wallet
        ))
      )
    )
  );
  IF (v_res->'restoredCounts'->>'wallets')::INT <> 1
     OR (v_res->'restoredCounts'->>'categories')::INT <> 1
     OR (v_res->'restoredCounts'->>'receivables')::INT <> 1 THEN
    RAISE EXCEPTION '042 check 13b failed (restore_user_backup_atomic): %', v_res;
  END IF;

  SELECT icon, color INTO v_cat_icon, v_cat_color FROM public.categories WHERE id = v_restore_cat;
  SELECT merchant INTO v_rcvb_merchant FROM public.receivables WHERE id = v_restore_rcvb;
  IF v_cat_icon <> '📦' OR v_cat_color <> '#64748b' OR v_rcvb_merchant <> 'Talangan' THEN
    RAISE EXCEPTION '042 check 13b default guard failed: icon=%, color=%, merchant=%', v_cat_icon, v_cat_color, v_rcvb_merchant;
  END IF;

  RAISE NOTICE 'ALL 042 VERIFICATION CHECKS (1..13) PASSED SUCCESSFULLY';
END;
$$;

ROLLBACK;
