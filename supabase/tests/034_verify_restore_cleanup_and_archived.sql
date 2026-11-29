-- 034_verify_restore_cleanup_and_archived.sql
-- Non-destructive verification script for migration 034:
-- 1. P1: Cancels stale pending_receipts & pending_balance_adjustments during restore.
-- 2. P2: Rejects archived wallets with non-zero balance OR ledger drift != 0 with RESTORE_LEDGER_DRIFT_DETECTED.
-- 3. Success: Accepts healthy active + healthy archived (balance = 0, drift = 0) snapshot.
-- 4. Security: Verifies search_path = public, pg_temp and REVOKE from anon/authenticated.
-- Runs entirely inside BEGIN ... ROLLBACK so production data is never touched.

BEGIN;

DO $$
DECLARE
  v_user UUID := gen_random_uuid();
  v_wallet_active UUID := gen_random_uuid();
  v_wallet_arch UUID := gen_random_uuid();
  v_cat_exp UUID;
  v_tx_active UUID := gen_random_uuid();
  v_tx_arch_out UUID := gen_random_uuid();
  v_rcpt_id UUID := gen_random_uuid();
  v_adj_id UUID := gen_random_uuid();
  v_snapshot_ok JSONB;
  v_snapshot_arch_nonzero JSONB;
  v_snapshot_arch_drift JSONB;
  v_rcpt_status TEXT;
  v_rcpt_wallet UUID;
  v_rcpt_cat UUID;
  v_adj_status TEXT;
  v_active_bal BIGINT;
  v_caught_nonzero BOOLEAN := false;
  v_caught_drift BOOLEAN := false;
  v_bad_sp INT;
  v_priv_leak BOOLEAN;
BEGIN
  SELECT id INTO v_cat_exp
  FROM public.categories
  WHERE user_id IS NULL AND type = 'expense'
  ORDER BY created_at ASC
  LIMIT 1;

  IF v_cat_exp IS NULL THEN
    RAISE EXCEPTION 'Missing seeded expense system category';
  END IF;

  INSERT INTO public.users (id, phone_number, full_name, currency, timezone)
  VALUES (
    v_user,
    't34-' || left(replace(v_user::text, '-', ''), 14),
    'Test Restore 034',
    'IDR',
    'Asia/Jakarta'
  );

  -- 1 active wallet: initial 1,000,000 - 100,000 expense = 900,000
  -- 1 archived wallet: initial 200,000 - 200,000 expense = 0 (healthy archived wallet!)
  INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_archived, archived_at, ledger_baseline_synced)
  VALUES
    (v_wallet_active, v_user, 'BCA Aktif', 'bca-aktif', 'bank', 1000000, 900000, false, NULL, true),
    (v_wallet_arch, v_user, 'OVO Lama', 'ovo-lama', 'ewallet', 200000, 0, true, now() - interval '1 day', true);

  UPDATE public.users SET default_wallet_id = v_wallet_active WHERE id = v_user;

  INSERT INTO public.transactions (id, user_id, wallet_id, category_id, type, amount, description, source, transaction_date)
  VALUES
    (v_tx_active, v_user, v_wallet_active, v_cat_exp, 'expense', 100000, 'Belanja', 'web', now() - interval '2 days'),
    (v_tx_arch_out, v_user, v_wallet_arch, v_cat_exp, 'expense', 200000, 'Habiskan OVO', 'web', now() - interval '3 days');

  -- Export clean baseline snapshot (contains 1 healthy active + 1 healthy archived wallet)
  v_snapshot_ok := public.export_user_backup_snapshot(v_user);

  -- Insert active stale drafts BEFORE restore (P1 test setup)
  INSERT INTO public.pending_receipts (
    id, user_id, external_message_id, merchant, description, amount, type, category_id, wallet_id, status
  ) VALUES (
    v_rcpt_id,
    v_user,
    'ext-rcpt-' || left(replace(v_rcpt_id::text, '-', ''), 16),
    'Warung Uji',
    'Makan siang',
    50000,
    'expense',
    v_cat_exp,
    v_wallet_active,
    'pending'
  );

  INSERT INTO public.pending_balance_adjustments (
    id, user_id, changes, reason, status, expires_at
  ) VALUES (
    v_adj_id,
    v_user::text,
    jsonb_build_array(jsonb_build_object('walletId', v_wallet_active, 'targetBalance', 500000)),
    'Test setsaldo',
    'pending',
    now() + interval '15 minutes'
  );

  -- TEST 1 (P1 + Healthy Archived Success): Restore clean snapshot -> must succeed AND cancel stale pending rows
  PERFORM public.restore_user_backup_atomic(v_user, v_snapshot_ok);

  SELECT status, wallet_id, category_id
  INTO v_rcpt_status, v_rcpt_wallet, v_rcpt_cat
  FROM public.pending_receipts
  WHERE id = v_rcpt_id;

  IF v_rcpt_status <> 'cancelled' OR v_rcpt_wallet IS NOT NULL OR v_rcpt_cat IS NOT NULL THEN
    RAISE EXCEPTION 'ASSERT_FAILED_P1_RECEIPT: expected cancelled + NULL FKs, got status=%, wallet=%, cat=%',
      v_rcpt_status, v_rcpt_wallet, v_rcpt_cat;
  END IF;

  SELECT status
  INTO v_adj_status
  FROM public.pending_balance_adjustments
  WHERE id = v_adj_id;

  IF v_adj_status <> 'cancelled' THEN
    RAISE EXCEPTION 'ASSERT_FAILED_P1_BALANCE_ADJ: expected cancelled, got status=%', v_adj_status;
  END IF;

  -- TEST 2 (P2 #1a): Archived wallet with current_balance <> 0 (even if initial_balance matches ledger!) -> MUST reject
  v_snapshot_arch_nonzero := jsonb_set(
    jsonb_set(
      v_snapshot_ok,
      '{data,wallets,1,initial_balance}',
      to_jsonb(700000::BIGINT)
    ),
    '{data,wallets,1,current_balance}',
    to_jsonb(500000::BIGINT)
  );

  BEGIN
    PERFORM public.restore_user_backup_atomic(v_user, v_snapshot_arch_nonzero);
    RAISE EXCEPTION 'ASSERT_FAILED_P2_ARCH_NONZERO: should have raised RESTORE_LEDGER_DRIFT_DETECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%RESTORE_LEDGER_DRIFT_DETECTED%' THEN
      v_caught_nonzero := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_caught_nonzero THEN
    RAISE EXCEPTION 'ASSERT_FAILED_P2_ARCH_NONZERO: exception not caught';
  END IF;

  -- TEST 3 (P2 #1b): Archived wallet with current_balance = 0 but initial_balance inconsistent (drift != 0) -> MUST reject
  v_snapshot_arch_drift := jsonb_set(
    v_snapshot_ok,
    '{data,wallets,1,initial_balance}',
    to_jsonb(999999::BIGINT)
  );

  BEGIN
    PERFORM public.restore_user_backup_atomic(v_user, v_snapshot_arch_drift);
    RAISE EXCEPTION 'ASSERT_FAILED_P2_ARCH_DRIFT: should have raised RESTORE_LEDGER_DRIFT_DETECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%RESTORE_LEDGER_DRIFT_DETECTED%' THEN
      v_caught_drift := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_caught_drift THEN
    RAISE EXCEPTION 'ASSERT_FAILED_P2_ARCH_DRIFT: exception not caught';
  END IF;

  -- Verify user's pre-existing healthy state is completely untouched after both failed restores
  SELECT current_balance INTO v_active_bal FROM public.wallets WHERE id = v_wallet_active AND user_id = v_user;
  IF v_active_bal <> 900000 THEN
    RAISE EXCEPTION 'ASSERT_FAILED_ROLLBACK_PRESERVATION: expected 900000, got %', v_active_bal;
  END IF;

  -- TEST 4 (Security Catalog): search_path = public, pg_temp and REVOKE from anon/authenticated
  SELECT COUNT(*) INTO v_bad_sp
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'restore_user_backup_atomic'
    AND (
      NOT p.prosecdef
      OR NOT ('search_path=public, pg_temp' = ANY(COALESCE(p.proconfig, ARRAY[]::TEXT[])))
    );

  IF v_bad_sp <> 0 THEN
    RAISE EXCEPTION 'ASSERT_FAILED_SECURITY_SEARCH_PATH';
  END IF;

  SELECT (
    has_function_privilege('anon', 'public.restore_user_backup_atomic(uuid, jsonb)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.restore_user_backup_atomic(uuid, jsonb)', 'EXECUTE')
  ) INTO v_priv_leak;

  IF v_priv_leak THEN
    RAISE EXCEPTION 'ASSERT_FAILED_SECURITY_PRIVILEGES';
  END IF;

  RAISE NOTICE 'ALL 034 RESTORE CLEANUP & ARCHIVED WALLET ASSERTIONS PASSED (100%%)';
END $$;

ROLLBACK;
