-- 032_verify_debt_update_and_delete.sql
-- Non-destructive verification script for migration 032_debt_update_wallet_and_delete_sync.sql.
-- Safe to run directly in Supabase SQL Editor: wrapped in BEGIN ... ROLLBACK.

BEGIN;

DO $$
DECLARE
    v_user_id UUID := gen_random_uuid();
    v_phone VARCHAR(20) := 't032-' || left(replace(v_user_id::text, '-', ''), 12);
    v_w_bca UUID := gen_random_uuid();
    v_w_gopay UUID := gen_random_uuid();
    v_create_res JSONB;
    v_debt_id UUID;
    v_upd_res JSONB;
    v_del_res JSONB;
    v_bal_bca BIGINT;
    v_bal_gopay BIGINT;
    v_count INT;
    v_drift BIGINT;
    v_rcvb_id UUID := gen_random_uuid();
    v_rcvb_status TEXT;
    v_fn RECORD;
BEGIN
    -- 0. Setup isolated test user & 2 wallets
    INSERT INTO public.users (id, phone_number, full_name, currency, timezone)
    VALUES (v_user_id, v_phone, 'Test User 032', 'IDR', 'Asia/Jakarta');

    INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived)
    VALUES
        (v_w_bca, v_user_id, 'BCA 032', 'bca-032', 'bank', 10000000, 10000000, false),
        (v_w_gopay, v_user_id, 'GoPay 032', 'gopay-032', 'ewallet', 1000000, 1000000, false);

    -- =========================================================================
    -- TEST 1: Create receivable Wisnu Rp6,000,000 (affects_wallet = false)
    --         -> update_debt_atomic to affects_wallet = true, BCA
    --         -> verify BCA drops by 6,000,000, only 1 debt row, drift = 0
    -- =========================================================================
    v_create_res := public.create_debt_atomic(
        v_user_id::text, 'receivable', 'Wisnu', 6000000, NULL, 'Pinjaman awal', false, NULL
    );
    v_debt_id := (v_create_res->'debt'->>'id')::UUID;

    SELECT current_balance INTO v_bal_bca FROM public.wallets WHERE id = v_w_bca;
    IF v_bal_bca <> 10000000 THEN
        RAISE EXCEPTION 'FAIL T1a: BCA should stay 10,000,000 before wallet attach (got %)', v_bal_bca;
    END IF;

    v_upd_res := public.update_debt_atomic(
        v_user_id::text, v_debt_id, NULL, NULL, NULL, false, 'Transfer via BCA', true, true, v_w_bca
    );

    SELECT current_balance INTO v_bal_bca FROM public.wallets WHERE id = v_w_bca;
    SELECT COUNT(*)::INT INTO v_count FROM public.debts WHERE user_id = v_user_id::text AND counterparty_name = 'Wisnu';

    IF v_bal_bca <> 4000000 OR v_count <> 1 THEN
        RAISE EXCEPTION 'FAIL T1b: Expected BCA=4,000,000 & count=1 (got BCA=%, count=%)', v_bal_bca, v_count;
    END IF;

    SELECT COALESCE(MAX(ABS(drift)), 0) INTO v_drift FROM public.check_ledger_integrity_for_user(v_user_id);
    IF v_drift <> 0 THEN
        RAISE EXCEPTION 'FAIL T1c: ledger drift non-zero (%) after false->true wallet update', v_drift;
    END IF;

    -- Switch wallet BCA -> GoPay (still drift = 0 on both!)
    PERFORM public.update_debt_atomic(
        v_user_id::text, v_debt_id, NULL, 500000, NULL, false, NULL, false, true, v_w_gopay
    );
    SELECT current_balance INTO v_bal_bca FROM public.wallets WHERE id = v_w_bca;
    SELECT current_balance INTO v_bal_gopay FROM public.wallets WHERE id = v_w_gopay;
    IF v_bal_bca <> 10000000 OR v_bal_gopay <> 500000 THEN
        RAISE EXCEPTION 'FAIL T1d: Expected BCA=10,000,000 & GoPay=500,000 after wallet switch (BCA=%, GoPay=%)', v_bal_bca, v_bal_gopay;
    END IF;

    SELECT COALESCE(MAX(ABS(drift)), 0) INTO v_drift FROM public.check_ledger_integrity_for_user(v_user_id);
    IF v_drift <> 0 THEN
        RAISE EXCEPTION 'FAIL T1e: ledger drift non-zero (%) after wallet switch', v_drift;
    END IF;

    -- =========================================================================
    -- TEST 2: delete_debt_atomic restores GoPay, cancels linked receivables, drift = 0
    -- =========================================================================
    v_del_res := public.delete_debt_atomic(v_user_id::text, v_debt_id);
    SELECT current_balance INTO v_bal_gopay FROM public.wallets WHERE id = v_w_gopay;
    IF COALESCE((v_del_res->>'deleted')::BOOLEAN, false) IS NOT TRUE OR v_bal_gopay <> 1000000 THEN
        RAISE EXCEPTION 'FAIL T2a: delete_debt_atomic did not restore GoPay (res=%, GoPay=%)', v_del_res, v_bal_gopay;
    END IF;

    -- Test linked public.receivables cancellation on delete_debt_atomic
    INSERT INTO public.receivables (id, user_id, debtor_name, debtor_name_normalized, merchant, total_amount, paid_amount, status, wallet_id)
    VALUES (v_rcvb_id, v_user_id, 'Andi', 'andi', 'Kopi', 100000, 0, 'unpaid', v_w_bca);

    INSERT INTO public.debts (id, user_id, direction, counterparty_name, total_amount, paid_amount, status, affects_wallet)
    VALUES (v_rcvb_id, v_user_id::text, 'receivable', 'Andi', 100000, 0, 'unpaid', false);

    PERFORM public.delete_debt_atomic(v_user_id::text, v_rcvb_id);
    SELECT status INTO v_rcvb_status FROM public.receivables WHERE id = v_rcvb_id;
    IF v_rcvb_status <> 'cancelled' THEN
        RAISE EXCEPTION 'FAIL T2b: linked public.receivables was not cancelled (status=%)', v_rcvb_status;
    END IF;

    SELECT COALESCE(MAX(ABS(drift)), 0) INTO v_drift FROM public.check_ledger_integrity_for_user(v_user_id);
    IF v_drift <> 0 THEN
        RAISE EXCEPTION 'FAIL T2c: ledger drift non-zero (%) after delete_debt_atomic', v_drift;
    END IF;

    -- =========================================================================
    -- TEST 3: Security catalog verification on pg_proc
    -- =========================================================================
    FOR v_fn IN
        SELECT p.oid, p.proname, p.proconfig
        FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('update_debt_atomic', 'delete_debt_atomic')
    LOOP
        IF v_fn.proconfig IS NULL OR NOT EXISTS (
            SELECT 1 FROM unnest(v_fn.proconfig) cfg WHERE cfg = 'search_path=public, pg_temp'
        ) THEN
            RAISE EXCEPTION 'FAIL T3a: function % missing search_path=public, pg_temp', v_fn.proname;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
           AND has_function_privilege('anon', v_fn.oid, 'EXECUTE') THEN
            RAISE EXCEPTION 'FAIL T3b: anon still has EXECUTE on %', v_fn.proname;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
           AND has_function_privilege('authenticated', v_fn.oid, 'EXECUTE') THEN
            RAISE EXCEPTION 'FAIL T3c: authenticated still has EXECUTE on %', v_fn.proname;
        END IF;
    END LOOP;

    RAISE NOTICE 'ALL 032 VERIFICATION ASSERTIONS PASSED (T1-T3 OK, drift = 0, SECURITY DEFINER hardened)';
END $$;

ROLLBACK;
