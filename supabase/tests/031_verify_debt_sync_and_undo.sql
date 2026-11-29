-- 031_verify_debt_sync_and_undo.sql
-- Non-destructive verification script for migration 031_sync_debt_receivables_and_undo_rpc.sql.
-- Safe to run directly in Supabase SQL Editor: wrapped in BEGIN ... ROLLBACK.

BEGIN;

DO $$
DECLARE
    v_user_id UUID := gen_random_uuid();
    v_phone VARCHAR(20) := 't031-' || left(replace(v_user_id::text, '-', ''), 12);
    v_w1 UUID := gen_random_uuid();
    v_w2 UUID := gen_random_uuid();
    v_cat_exp UUID;
    v_draft_id UUID := gen_random_uuid();
    v_split_res JSONB;
    v_rcvb_id UUID;
    v_pay_res JSONB;
    v_settle_res JSONB;
    v_rcvb_status TEXT;
    v_rcvb_paid NUMERIC;
    v_bal_w1 BIGINT;
    v_bal_w2 BIGINT;
    v_drift BIGINT;
    v_batch_prefix TEXT := 'test_031_batch_' || replace(v_user_id::text, '-', '') || '_';
    v_batch_res JSONB;
    v_undo_res JSONB;
    v_tal_res JSONB;
    v_tal_tx_id UUID;
    v_tal_deleted TIMESTAMPTZ;
    v_fn RECORD;
BEGIN
    -- 0. Setup isolated test user & 2 wallets
    INSERT INTO public.users (id, phone_number, full_name, currency, timezone)
    VALUES (v_user_id, v_phone, 'Test User 031', 'IDR', 'Asia/Jakarta');

    INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived)
    VALUES
        (v_w1, v_user_id, 'BCA 031', 'bca-031', 'bank', 2000000, 2000000, false),
        (v_w2, v_user_id, 'GoPay 031', 'gopay-031', 'ewallet', 500000, 500000, false);

    SELECT id INTO v_cat_exp
    FROM public.categories
    WHERE user_id IS NULL AND type = 'expense'
    LIMIT 1;

    -- =========================================================================
    -- TEST 1: Anti-Double-Credit Split Bill (confirm_split_talangan -> record_debt_payment_atomic -> settle_receivable)
    -- =========================================================================
    INSERT INTO public.pending_receipts (
        id, user_id, external_message_id, merchant, description, amount, type,
        category_id, wallet_id, occurred_at, status, split_json
    )
    VALUES (
        v_draft_id,
        v_user_id,
        'test_031_rcpt_' || v_user_id::text,
        'Pizza Test',
        'Pizza Test',
        200000,
        'expense',
        v_cat_exp,
        v_w1,
        now(),
        'split_ready',
        jsonb_build_object(
            'my_total', 80000,
            'friends', jsonb_build_array(
                jsonb_build_object(
                    'name', 'Budi',
                    'items_summary', '1x Pizza',
                    'final_amount', 120000
                )
            )
        )
    );

    v_split_res := public.confirm_split_talangan(v_user_id, v_draft_id);
    IF COALESCE((v_split_res->>'confirmed')::BOOLEAN, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL T1: confirm_split_talangan failed: %', v_split_res;
    END IF;

    SELECT id INTO v_rcvb_id
    FROM public.receivables
    WHERE user_id = v_user_id AND receipt_draft_id = v_draft_id
    LIMIT 1;

    IF v_rcvb_id IS NULL THEN
        RAISE EXCEPTION 'FAIL T1: receivable row was not created';
    END IF;

    -- Settle via Debts tab RPC (record_debt_payment_atomic)
    v_pay_res := public.record_debt_payment_atomic(
        v_user_id::text,
        v_rcvb_id,
        v_w1,
        120000,
        'Bayar lewat tab Hutang',
        'test_031_pay_' || v_user_id::text
    );

    -- Verify public.receivables is synced to paid
    SELECT status, paid_amount INTO v_rcvb_status, v_rcvb_paid
    FROM public.receivables
    WHERE id = v_rcvb_id;

    IF v_rcvb_status <> 'paid' OR v_rcvb_paid <> 120000 THEN
        RAISE EXCEPTION 'FAIL T1a: public.receivables not synced to paid (status=%, paid=%)', v_rcvb_status, v_rcvb_paid;
    END IF;

    -- Wallet W1 should be: 2,000,000 - 200,000 (split) + 120,000 (paid) = 1,920,000
    SELECT current_balance INTO v_bal_w1 FROM public.wallets WHERE id = v_w1;
    IF v_bal_w1 <> 1920000 THEN
        RAISE EXCEPTION 'FAIL T1b: unexpected wallet balance after debt payment (got %, expected 1920000)', v_bal_w1;
    END IF;

    -- Attempt legacy settle_receivable on the SAME receivable -> MUST BE NO-OP (settled = false, balance unchanged)
    v_settle_res := public.settle_receivable(
        v_user_id,
        NULL,
        v_rcvb_id,
        NULL,
        v_w1,
        'test_031_dup_settle_' || v_user_id::text
    );
    IF COALESCE((v_settle_res->>'settled')::BOOLEAN, true) IS NOT FALSE THEN
        RAISE EXCEPTION 'FAIL T1c: settle_receivable double-credited an already-paid debt! res=%', v_settle_res;
    END IF;

    SELECT current_balance INTO v_bal_w1 FROM public.wallets WHERE id = v_w1;
    IF v_bal_w1 <> 1920000 THEN
        RAISE EXCEPTION 'FAIL T1d: wallet balance mutated by duplicate settle_receivable (got %)', v_bal_w1;
    END IF;

    SELECT COALESCE(MAX(ABS(drift)), 0) INTO v_drift
    FROM public.check_ledger_integrity_for_user(v_user_id);
    IF v_drift <> 0 THEN
        RAISE EXCEPTION 'FAIL T1e: ledger drift non-zero (%) after split-bill lifecycle', v_drift;
    END IF;

    -- =========================================================================
    -- TEST 2: undo_transactions_batch (Expense + Transfer + Positive Adjustment)
    -- =========================================================================
    -- Snapshot balances before batch: W1 = 1,920,000, W2 = 500,000
    PERFORM public.record_transaction(
        v_user_id, v_w1, v_cat_exp, 'expense', 50000, 'Kopi batch', 'web', v_batch_prefix || '1', now()
    );
    PERFORM public.transfer_between_wallets(
        v_user_id, v_w1, v_w2, 300000, 0, 'Transfer batch', 'web', v_batch_prefix || '2', now()
    );
    -- Insert positive adjustment in the same batch (+300,000 on W1)
    UPDATE public.wallets SET current_balance = current_balance + 300000 WHERE id = v_w1;
    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, signed_delta, description, source, external_message_id, transaction_date
    )
    VALUES (
        v_user_id, v_w1, v_cat_exp, 'adjustment', 300000, 300000, 'Penyesuaian batch (+Rp300000)', 'web', v_batch_prefix || '3', now()
    );

    -- Sanity check mid-batch balances: W1 = 1,920,000 - 50,000 - 300,000 + 300,000 = 1,870,000; W2 = 800,000
    v_batch_res := public.undo_transactions_batch(v_user_id, v_batch_prefix);
    IF COALESCE((v_batch_res->>'undone')::BOOLEAN, false) IS NOT TRUE
       OR COALESCE((v_batch_res->>'undone_count')::INT, 0) <> 3 THEN
        RAISE EXCEPTION 'FAIL T2: undo_transactions_batch failed: %', v_batch_res;
    END IF;

    SELECT current_balance INTO v_bal_w1 FROM public.wallets WHERE id = v_w1;
    SELECT current_balance INTO v_bal_w2 FROM public.wallets WHERE id = v_w2;
    IF v_bal_w1 <> 1920000 OR v_bal_w2 <> 500000 THEN
        RAISE EXCEPTION 'FAIL T2a: balances did not restore cleanly after batch undo (W1=%, W2=%)', v_bal_w1, v_bal_w2;
    END IF;

    SELECT COALESCE(MAX(ABS(drift)), 0) INTO v_drift
    FROM public.check_ledger_integrity_for_user(v_user_id);
    IF v_drift <> 0 THEN
        RAISE EXCEPTION 'FAIL T2b: ledger drift non-zero (%) after undo_transactions_batch', v_drift;
    END IF;

    -- =========================================================================
    -- TEST 3: undo_last_transaction on positive adjustment & transfer
    -- =========================================================================
    -- 3a. Positive adjustment (+250,000 on W1 -> 2,170,000) then undo_last_transaction -> 1,920,000
    UPDATE public.wallets SET current_balance = current_balance + 250000 WHERE id = v_w1;
    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, signed_delta, description, source, external_message_id, transaction_date, created_at
    )
    VALUES (
        v_user_id, v_w1, v_cat_exp, 'adjustment', 250000, 250000, 'Adj +250k', 'web', 'test_031_adj_' || v_user_id::text, now(), now() + interval '1 second'
    );

    v_undo_res := public.undo_last_transaction(v_user_id);
    SELECT current_balance INTO v_bal_w1 FROM public.wallets WHERE id = v_w1;
    IF COALESCE((v_undo_res->>'undone')::BOOLEAN, false) IS NOT TRUE OR v_bal_w1 <> 1920000 THEN
        RAISE EXCEPTION 'FAIL T3a: undo_last_transaction on positive adjustment failed (res=%, W1=%)', v_undo_res, v_bal_w1;
    END IF;

    -- 3b. Transfer (W1 -> W2 150,000) then undo_last_transaction -> W1 = 1,920,000, W2 = 500,000
    PERFORM public.transfer_between_wallets(
        v_user_id, v_w1, v_w2, 150000, 0, 'Transfer last', 'web', 'test_031_trf_' || v_user_id::text, now()
    );
    UPDATE public.transactions
    SET created_at = now() + interval '2 seconds'
    WHERE external_message_id = 'test_031_trf_' || v_user_id::text;

    v_undo_res := public.undo_last_transaction(v_user_id);
    SELECT current_balance INTO v_bal_w1 FROM public.wallets WHERE id = v_w1;
    SELECT current_balance INTO v_bal_w2 FROM public.wallets WHERE id = v_w2;
    IF COALESCE((v_undo_res->>'undone')::BOOLEAN, false) IS NOT TRUE OR v_bal_w1 <> 1920000 OR v_bal_w2 <> 500000 THEN
        RAISE EXCEPTION 'FAIL T3b: undo_last_transaction on transfer failed (res=%, W1=%, W2=%)', v_undo_res, v_bal_w1, v_bal_w2;
    END IF;

    SELECT COALESCE(MAX(ABS(drift)), 0) INTO v_drift
    FROM public.check_ledger_integrity_for_user(v_user_id);
    IF v_drift <> 0 THEN
        RAISE EXCEPTION 'FAIL T3c: ledger drift non-zero (%) after undo_last_transaction', v_drift;
    END IF;

    -- =========================================================================
    -- TEST 4: Protection of talangan on undo_last_transaction & undo_transactions_batch
    -- =========================================================================
    v_tal_res := public.record_quick_talangan(
        v_user_id, v_w1, 'Siti', 75000, 'Tiket nonton', 'web', 'test_031_tal_prot_' || v_user_id::text, now()
    );
    v_tal_tx_id := (v_tal_res->>'transaction_id')::UUID;
    UPDATE public.transactions
    SET created_at = now() + interval '5 seconds'
    WHERE id = v_tal_tx_id;

    -- 4a. undo_last_transaction MUST refuse and keep deleted_at IS NULL
    v_undo_res := public.undo_last_transaction(v_user_id);
    SELECT deleted_at INTO v_tal_deleted FROM public.transactions WHERE id = v_tal_tx_id;
    IF COALESCE((v_undo_res->>'undone')::BOOLEAN, true) IS NOT FALSE OR v_tal_deleted IS NOT NULL THEN
        RAISE EXCEPTION 'FAIL T4a: undo_last_transaction soft-deleted talangan! res=%', v_undo_res;
    END IF;

    -- 4b. undo_transactions_batch MUST skip/refuse talangan and keep deleted_at IS NULL
    v_batch_res := public.undo_transactions_batch(v_user_id, 'test_031_tal_prot_' || v_user_id::text);
    SELECT deleted_at INTO v_tal_deleted FROM public.transactions WHERE id = v_tal_tx_id;
    IF COALESCE((v_batch_res->>'undone')::BOOLEAN, true) IS NOT FALSE OR v_tal_deleted IS NOT NULL THEN
        RAISE EXCEPTION 'FAIL T4b: undo_transactions_batch soft-deleted talangan! res=%', v_batch_res;
    END IF;

    SELECT COALESCE(MAX(ABS(drift)), 0) INTO v_drift
    FROM public.check_ledger_integrity_for_user(v_user_id);
    IF v_drift <> 0 THEN
        RAISE EXCEPTION 'FAIL T4c: ledger drift non-zero (%) after protected talangan undo attempts', v_drift;
    END IF;

    -- =========================================================================
    -- TEST 5: Security catalog verification on the 3 updated functions
    -- =========================================================================
    FOR v_fn IN
        SELECT p.oid, p.proname, p.proconfig
        FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('record_debt_payment_atomic', 'undo_last_transaction', 'undo_transactions_batch')
    LOOP
        IF v_fn.proconfig IS NULL OR NOT EXISTS (
            SELECT 1 FROM unnest(v_fn.proconfig) cfg WHERE cfg = 'search_path=public, pg_temp'
        ) THEN
            RAISE EXCEPTION 'FAIL T5a: function % missing search_path=public, pg_temp (proconfig=%)', v_fn.proname, v_fn.proconfig;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
           AND has_function_privilege('anon', v_fn.oid, 'EXECUTE') THEN
            RAISE EXCEPTION 'FAIL T5b: anon still has EXECUTE on %', v_fn.proname;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
           AND has_function_privilege('authenticated', v_fn.oid, 'EXECUTE') THEN
            RAISE EXCEPTION 'FAIL T5c: authenticated still has EXECUTE on %', v_fn.proname;
        END IF;
    END LOOP;

    RAISE NOTICE 'ALL 031 VERIFICATION ASSERTIONS PASSED (T1-T5 OK, anti-double-credit verified, drift = 0, SECURITY DEFINER hardened)';
END $$;

ROLLBACK;
