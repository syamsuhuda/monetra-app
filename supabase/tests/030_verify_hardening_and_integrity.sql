-- 030_verify_hardening_and_integrity.sql
-- Non-destructive verification script for migration 030_integrity_and_rpc_hardening.sql.
-- Safe to run directly in Supabase SQL Editor: wrapped in BEGIN ... ROLLBACK.

BEGIN;

DO $$
DECLARE
    v_user_id UUID := gen_random_uuid();
    v_phone VARCHAR(20) := 't030-' || left(replace(v_user_id::text, '-', ''), 12);
    v_w1 UUID := gen_random_uuid();
    v_w2 UUID := gen_random_uuid();
    v_w3 UUID := gen_random_uuid();
    v_cat_exp UUID;
    v_tal_res JSONB;
    v_tal_tx_id UUID;
    v_rcvb_id UUID;
    v_settle_res JSONB;
    v_pel_tx_id UUID;
    v_upd_res JSONB;
    v_arch_res JSONB;
    v_sum_res JSONB;
    v_health JSONB;
    v_drift BIGINT;
    v_debt_status TEXT;
    v_debt_paid BIGINT;
    v_new_default UUID;
    v_caught BOOLEAN;
    v_bad_fn RECORD;
BEGIN
    -- 0. Setup isolated test user & 3 wallets
    INSERT INTO public.users (id, phone_number, full_name, currency, timezone)
    VALUES (v_user_id, v_phone, 'Test User 030', 'IDR', 'Asia/Jakarta');

    INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived)
    VALUES
        (v_w1, v_user_id, 'BCA Test', 'bca-test', 'bank', 1000000, 1000000, false),
        (v_w2, v_user_id, 'OVO Test', 'ovo-test', 'ewallet', 0, 0, false),
        (v_w3, v_user_id, 'Cash Test', 'cash-test', 'cash', 500000, 500000, false);

    UPDATE public.users SET default_wallet_id = v_w2 WHERE id = v_user_id;

    SELECT id INTO v_cat_exp
    FROM public.categories
    WHERE user_id IS NULL AND type = 'expense'
    LIMIT 1;

    -- =========================================================================
    -- TEST 1: record_quick_talangan + update_transaction_atomic protection (P0)
    -- =========================================================================
    v_tal_res := public.record_quick_talangan(
        v_user_id,
        v_w1,
        'Budi',
        120000,
        'Makan siang bareng',
        'web',
        'test_030_tal_' || v_user_id::text,
        now()
    );
    v_tal_tx_id := (v_tal_res->>'transaction_id')::UUID;
    v_rcvb_id := (v_tal_res->>'receivable_id')::UUID;

    IF v_tal_tx_id IS NULL OR v_rcvb_id IS NULL THEN
        RAISE EXCEPTION 'FAIL T1: record_quick_talangan did not return transaction_id & receivable_id';
    END IF;

    -- 1a. Attempt to mutate talangan into expense -> MUST FAIL
    v_caught := false;
    BEGIN
        PERFORM public.update_transaction_atomic(
            v_user_id, v_tal_tx_id, 'Typo fix', 120000, 'expense', v_cat_exp, v_w1, now()
        );
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%TRANSFER_EDIT_UNSUPPORTED%' THEN
            v_caught := true;
        ELSE
            RAISE;
        END IF;
    END;
    IF NOT v_caught THEN
        RAISE EXCEPTION 'FAIL T1a: update_transaction_atomic allowed mutating talangan type to expense';
    END IF;

    -- 1b. Attempt to mutate talangan amount -> MUST FAIL
    v_caught := false;
    BEGIN
        PERFORM public.update_transaction_atomic(
            v_user_id, v_tal_tx_id, 'Typo fix', 150000, 'talangan', v_cat_exp, v_w1, now()
        );
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%TRANSFER_EDIT_UNSUPPORTED%' THEN
            v_caught := true;
        ELSE
            RAISE;
        END IF;
    END;
    IF NOT v_caught THEN
        RAISE EXCEPTION 'FAIL T1b: update_transaction_atomic allowed changing talangan amount';
    END IF;

    -- 1c. Metadata-only edit on talangan (same amount/wallet/type) -> MUST SUCCEED
    v_upd_res := public.update_transaction_atomic(
        v_user_id, v_tal_tx_id, 'Talangan Budi (revisi catatan)', 120000, 'talangan', v_cat_exp, v_w1, now()
    );
    IF (v_upd_res->'transaction'->>'type') <> 'talangan' THEN
        RAISE EXCEPTION 'FAIL T1c: talangan type changed unexpectedly to %', v_upd_res->'transaction'->>'type';
    END IF;

    -- 1d. Direct delete of talangan -> MUST FAIL
    v_caught := false;
    BEGIN
        PERFORM public.delete_transaction_atomic(v_user_id, v_tal_tx_id);
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%TALANGAN_DELETE_UNSUPPORTED%' THEN
            v_caught := true;
        ELSE
            RAISE;
        END IF;
    END;
    IF NOT v_caught THEN
        RAISE EXCEPTION 'FAIL T1d: delete_transaction_atomic allowed deleting talangan directly';
    END IF;

    -- =========================================================================
    -- TEST 2: settle_receivable syncs public.debts + pelunasan protection + drift = 0
    -- =========================================================================
    v_settle_res := public.settle_receivable(
        v_user_id,
        NULL,
        v_rcvb_id,
        NULL,
        v_w1,
        'test_030_settle_' || v_user_id::text
    );
    v_pel_tx_id := (v_settle_res->>'transaction_id')::UUID;

    IF COALESCE((v_settle_res->>'settled')::BOOLEAN, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL T2: settle_receivable failed: %', v_settle_res;
    END IF;

    SELECT status, paid_amount INTO v_debt_status, v_debt_paid
    FROM public.debts
    WHERE id = v_rcvb_id AND user_id = v_user_id::text;

    IF v_debt_status <> 'paid' OR v_debt_paid <> 120000 THEN
        RAISE EXCEPTION 'FAIL T2a: public.debts was not synced by settle_receivable (status=%, paid=%)', v_debt_status, v_debt_paid;
    END IF;

    -- Attempt to mutate pelunasan amount -> MUST FAIL
    v_caught := false;
    BEGIN
        PERFORM public.update_transaction_atomic(
            v_user_id, v_pel_tx_id, 'Pelunasan edited', 99999, 'pelunasan', NULL, v_w1, now()
        );
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%TRANSFER_EDIT_UNSUPPORTED%' THEN
            v_caught := true;
        ELSE
            RAISE;
        END IF;
    END;
    IF NOT v_caught THEN
        RAISE EXCEPTION 'FAIL T2b: update_transaction_atomic allowed changing pelunasan amount';
    END IF;

    -- Attempt to delete pelunasan directly -> MUST FAIL
    v_caught := false;
    BEGIN
        PERFORM public.delete_transaction_atomic(v_user_id, v_pel_tx_id);
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%TALANGAN_DELETE_UNSUPPORTED%' THEN
            v_caught := true;
        ELSE
            RAISE;
        END IF;
    END;
    IF NOT v_caught THEN
        RAISE EXCEPTION 'FAIL T2c: delete_transaction_atomic allowed deleting pelunasan directly';
    END IF;

    -- Verify ledger integrity drift = 0 for all wallets
    SELECT COALESCE(MAX(ABS(drift)), 0)
    INTO v_drift
    FROM public.check_ledger_integrity_for_user(v_user_id);

    IF v_drift <> 0 THEN
        RAISE EXCEPTION 'FAIL T2d: ledger integrity drift is non-zero (%)', v_drift;
    END IF;

    -- =========================================================================
    -- TEST 3: archive_wallet_atomic safety guards & default wallet reassignment
    -- =========================================================================
    -- 3a. Non-zero balance wallet -> MUST FAIL
    v_caught := false;
    BEGIN
        PERFORM public.archive_wallet_atomic(v_user_id, v_w1);
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%WALLET_BALANCE_NOT_ZERO%' THEN
            v_caught := true;
        ELSE
            RAISE;
        END IF;
    END;
    IF NOT v_caught THEN
        RAISE EXCEPTION 'FAIL T3a: archive_wallet_atomic allowed archiving non-zero wallet';
    END IF;

    -- 3b. Zero balance wallet (also currently default_wallet_id) -> MUST SUCCEED and reassign default
    v_arch_res := public.archive_wallet_atomic(v_user_id, v_w2);
    SELECT default_wallet_id INTO v_new_default FROM public.users WHERE id = v_user_id;

    IF (v_arch_res->>'archivedWalletId')::UUID <> v_w2 OR v_new_default IS NULL OR v_new_default = v_w2 THEN
        RAISE EXCEPTION 'FAIL T3b: archive_wallet_atomic did not archive or reassign default_wallet_id (res=%, new_default=%)', v_arch_res, v_new_default;
    END IF;

    -- 3c. Zero out w1 & w3 and try archiving down to last active wallet -> MUST FAIL on last
    UPDATE public.wallets SET current_balance = 0 WHERE id IN (v_w1, v_w3);
    PERFORM public.archive_wallet_atomic(v_user_id, v_w3);

    v_caught := false;
    BEGIN
        PERFORM public.archive_wallet_atomic(v_user_id, v_w1);
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%LAST_ACTIVE_WALLET%' THEN
            v_caught := true;
        ELSE
            RAISE;
        END IF;
    END;
    IF NOT v_caught THEN
        RAISE EXCEPTION 'FAIL T3c: archive_wallet_atomic allowed archiving last active wallet';
    END IF;

    -- =========================================================================
    -- TEST 4: get_web_transactions_summary SQL aggregation
    -- =========================================================================
    v_sum_res := public.get_web_transactions_summary(v_user_id, NULL, NULL, NULL, NULL, NULL, 'Budi');
    IF COALESCE((v_sum_res->>'count')::BIGINT, 0) < 2 THEN
        RAISE EXCEPTION 'FAIL T4: get_web_transactions_summary returned unexpected count: %', v_sum_res;
    END IF;

    -- =========================================================================
    -- TEST 5: Security catalog verification (search_path + REVOKE anon/authenticated)
    -- =========================================================================
    FOR v_bad_fn IN
        SELECT p.oid, p.proname, p.proconfig
        FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.prosecdef = true
          AND NOT EXISTS (
              SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e'
          )
    LOOP
        IF v_bad_fn.proconfig IS NULL OR NOT EXISTS (
            SELECT 1 FROM unnest(v_bad_fn.proconfig) cfg WHERE cfg LIKE 'search_path=%'
        ) THEN
            RAISE EXCEPTION 'FAIL T5a: SECURITY DEFINER function % is missing SET search_path', v_bad_fn.proname;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
           AND has_function_privilege('anon', v_bad_fn.oid, 'EXECUTE') THEN
            RAISE EXCEPTION 'FAIL T5b: anon still has EXECUTE on SECURITY DEFINER function %', v_bad_fn.proname;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
           AND has_function_privilege('authenticated', v_bad_fn.oid, 'EXECUTE') THEN
            RAISE EXCEPTION 'FAIL T5c: authenticated still has EXECUTE on SECURITY DEFINER function %', v_bad_fn.proname;
        END IF;
    END LOOP;

    RAISE NOTICE 'ALL 030 VERIFICATION ASSERTIONS PASSED (T1-T5 OK, drift = 0, SECURITY DEFINER hardened)';
END $$;

ROLLBACK;
