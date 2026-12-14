-- ============================================================================
-- Non-Destructive Verification Script for Migration 041
-- Run in Supabase SQL Editor after executing 041_safe_to_spend_and_emergency_fund.sql
-- Everything runs inside BEGIN ... ROLLBACK so zero test data persists.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_user_id UUID := gen_random_uuid();
  v_wallet_ops_id UUID := gen_random_uuid();
  v_wallet_ef_id UUID := gen_random_uuid();
  v_snapshot JSONB;
  v_legacy_snapshot JSONB;
  v_restore_res JSONB;
  v_ef_flag BOOLEAN;
  v_target_months INT;
  v_rejected BOOLEAN := false;
BEGIN
  -- 1. Create test user with default emergency_fund_target_months (= 6)
  INSERT INTO public.users (id, phone_number, full_name)
  VALUES (v_user_id, '6289900410001', 'Verify 041 User');

  SELECT emergency_fund_target_months INTO v_target_months
  FROM public.users
  WHERE id = v_user_id;

  IF v_target_months <> 6 THEN
    RAISE EXCEPTION 'FAIL: default emergency_fund_target_months expected 6, got %', v_target_months;
  END IF;

  -- 2. Enforce CHECK constraint (1..60)
  BEGIN
    UPDATE public.users SET emergency_fund_target_months = 0 WHERE id = v_user_id;
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: emergency_fund_target_months = 0 should be rejected';
  END IF;

  v_rejected := false;
  BEGIN
    UPDATE public.users SET emergency_fund_target_months = 61 WHERE id = v_user_id;
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: emergency_fund_target_months = 61 should be rejected';
  END IF;

  -- 3. Valid update to 12 months
  UPDATE public.users SET emergency_fund_target_months = 12 WHERE id = v_user_id;

  -- 4. Create operational wallet (default false) and emergency fund wallet (true)
  INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance)
  VALUES (v_wallet_ops_id, v_user_id, 'BCA Ops', 'bca-ops-041', 'bank', 2000000, 2000000);

  INSERT INTO public.wallets (id, user_id, name, slug, type, initial_balance, current_balance, is_emergency_fund)
  VALUES (v_wallet_ef_id, v_user_id, 'Deposito Darurat', 'deposito-darurat-041', 'bank', 15000000, 15000000, true);

  SELECT is_emergency_fund INTO v_ef_flag
  FROM public.wallets WHERE id = v_wallet_ops_id;
  IF v_ef_flag IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: default wallets.is_emergency_fund expected false, got %', v_ef_flag;
  END IF;

  -- 5. Export snapshot and verify fields are present
  v_snapshot := public.export_user_backup_snapshot(v_user_id);
  IF COALESCE((v_snapshot->'userPreferences'->>'emergencyFundTargetMonths')::INT, 0) <> 12 THEN
    RAISE EXCEPTION 'FAIL: export emergencyFundTargetMonths expected 12, got %', v_snapshot->'userPreferences';
  END IF;

  -- 6. Round-trip atomic restore preserves is_emergency_fund and emergencyFundTargetMonths
  UPDATE public.users SET emergency_fund_target_months = 3 WHERE id = v_user_id;
  UPDATE public.wallets SET is_emergency_fund = false WHERE id = v_wallet_ef_id;

  v_restore_res := public.restore_user_backup_atomic(v_user_id, v_snapshot);

  SELECT emergency_fund_target_months INTO v_target_months
  FROM public.users WHERE id = v_user_id;
  IF v_target_months <> 12 THEN
    RAISE EXCEPTION 'FAIL: restore did not restore emergencyFundTargetMonths=12 (got %)', v_target_months;
  END IF;

  SELECT is_emergency_fund INTO v_ef_flag
  FROM public.wallets WHERE id = v_wallet_ef_id;
  IF v_ef_flag IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: restore did not preserve is_emergency_fund=true on emergency wallet';
  END IF;

  -- 7. Backward-compatibility test: legacy snapshot omitting is_emergency_fund & emergencyFundTargetMonths
  v_legacy_snapshot := jsonb_set(
    v_snapshot,
    '{userPreferences}',
    jsonb_build_object('defaultWalletId', v_wallet_ops_id)
  );
  v_legacy_snapshot := jsonb_set(
    v_legacy_snapshot,
    '{data,wallets}',
    (
      SELECT jsonb_agg(elem - 'is_emergency_fund')
      FROM jsonb_array_elements(v_snapshot->'data'->'wallets') AS elem
    )
  );

  v_restore_res := public.restore_user_backup_atomic(v_user_id, v_legacy_snapshot);

  SELECT emergency_fund_target_months INTO v_target_months
  FROM public.users WHERE id = v_user_id;
  IF v_target_months <> 6 THEN
    RAISE EXCEPTION 'FAIL: legacy restore should default emergency_fund_target_months to 6, got %', v_target_months;
  END IF;

  SELECT is_emergency_fund INTO v_ef_flag
  FROM public.wallets WHERE id = v_wallet_ef_id;
  IF v_ef_flag IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: legacy restore should default is_emergency_fund to false, got %', v_ef_flag;
  END IF;

  RAISE NOTICE 'ALL 041 VERIFICATION CHECKS PASSED (non-destructive rollback follows).';
END;
$$;

ROLLBACK;
