-- =============================================================================
-- Cleanup Dummy Transactions ([DUMMY_CSV_1M]) & Re-Sync Active Wallet Ledger
-- =============================================================================
-- Safe, atomic (BEGIN ... COMMIT), and idempotent:
--   - Removes ONLY public.transactions rows belonging to v_user_id whose
--     description contains '[DUMMY_CSV_1M]' (including soft-deleted dummy rows).
--   - Recomputes wallets.current_balance across all active wallets of v_user_id
--     using initial_balance + public.compute_wallet_ledger_net(...).
--   - Enforces check_ledger_integrity_for_user() drift = 0 before COMMIT.
-- =============================================================================

BEGIN;

DO $$
DECLARE
  -- Opsional: samakan dengan UUID target jika public.users memiliki > 1 baris.
  -- Jika NULL, skrip otomatis memilih user pertama berdasarkan created_at ASC.
  v_user_id UUID := NULL;
  v_deleted_count INT := 0;
  v_drift_count INT := 0;
  v_wallet_rec RECORD;
BEGIN
  IF v_user_id IS NULL THEN
    SELECT id INTO v_user_id
    FROM public.users
    ORDER BY created_at ASC, id ASC
    LIMIT 1;
  END IF;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Tidak ada user ditemukan di public.users.';
  END IF;

  PERFORM 1 FROM public.users WHERE id = v_user_id FOR UPDATE;

  -- 1. Hapus HANYA transaksi dummy bertag '[DUMMY_CSV_1M]' milik user tersebut
  DELETE FROM public.transactions
  WHERE user_id = v_user_id
    AND description LIKE '%[DUMMY_CSV_1M]%';

  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

  -- 2. Hitung ulang & sinkronkan kembali wallets.current_balance seluruh dompet aktif user
  FOR v_wallet_rec IN
    SELECT id, initial_balance
    FROM public.wallets
    WHERE user_id = v_user_id AND is_archived = false
    FOR UPDATE
  LOOP
    UPDATE public.wallets
    SET current_balance = v_wallet_rec.initial_balance + public.compute_wallet_ledger_net(v_user_id, v_wallet_rec.id)
    WHERE id = v_wallet_rec.id;
  END LOOP;

  -- 3. Verifikasi check_ledger_integrity_for_user wajib drift = 0
  SELECT COUNT(*)::INT INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count > 0 THEN
    RAISE EXCEPTION 'CLEANUP_LEDGER_DRIFT_DETECTED: Ditemukan % dompet dengan drift != 0 setelah cleanup! Transaksi dibatalkan (ROLLBACK).',
      v_drift_count;
  END IF;

  RAISE NOTICE 'SUKSES: % transaksi [DUMMY_CSV_1M] telah dihapus untuk user %. Seluruh saldo dompet aktif disinkronkan kembali persis ke kondisi semula dengan drift = 0 (healthy).',
    v_deleted_count, v_user_id;
END $$;

COMMIT;
