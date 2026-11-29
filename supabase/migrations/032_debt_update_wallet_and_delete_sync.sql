-- 032_debt_update_wallet_and_delete_sync.sql
-- 1. Upgrade update_debt_atomic to atomically support changing affects_wallet (false <-> true)
--    and source_wallet_id (when paid_amount = 0) while preserving compute_wallet_ledger_net drift = 0.
-- 2. Upgrade delete_debt_atomic to also cancel any linked public.receivables row (closing P2 audit note)
--    while keeping DEBT_HAS_PAYMENTS guard intact.
-- 3. Maintain 030/031 security parity: SECURITY DEFINER SET search_path = public, pg_temp
--    + REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role.
--
-- Idempotent migration: safe to run on production databases with live data.

-- Drop old 8-argument overload first so the 10-argument function with defaults is unambiguous
DROP FUNCTION IF EXISTS public.update_debt_atomic(
  TEXT, UUID, TEXT, BIGINT, DATE, BOOLEAN, TEXT, BOOLEAN
);

CREATE OR REPLACE FUNCTION public.update_debt_atomic(
  p_user_id TEXT,
  p_debt_id UUID,
  p_counterparty_name TEXT DEFAULT NULL,
  p_total_amount BIGINT DEFAULT NULL,
  p_due_date DATE DEFAULT NULL,
  p_clear_due_date BOOLEAN DEFAULT false,
  p_note TEXT DEFAULT NULL,
  p_update_note BOOLEAN DEFAULT false,
  p_affects_wallet BOOLEAN DEFAULT NULL,
  p_source_wallet_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_debt RECORD;
  v_wallet RECORD;
  v_next_total BIGINT;
  v_next_name TEXT;
  v_next_status TEXT;
  v_next_affects BOOLEAN;
  v_next_wallet_id UUID;
  v_wallet_changed BOOLEAN;
  v_old_delta BIGINT := 0;
  v_new_delta BIGINT := 0;
  v_new_balance BIGINT;
  v_updated_debt RECORD;
  v_updated_wallet JSONB := NULL;
BEGIN
  SELECT *
  INTO v_debt
  FROM public.debts
  WHERE id = p_debt_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEBT_NOT_FOUND';
  END IF;

  v_next_total := COALESCE(p_total_amount, v_debt.total_amount);
  IF v_next_total <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  IF v_next_total < v_debt.paid_amount THEN
    RAISE EXCEPTION 'TOTAL_BELOW_PAID';
  END IF;

  v_next_name := CASE
    WHEN p_counterparty_name IS NOT NULL AND TRIM(p_counterparty_name) <> '' THEN TRIM(p_counterparty_name)
    ELSE v_debt.counterparty_name
  END;

  v_next_affects := COALESCE(p_affects_wallet, v_debt.affects_wallet);
  v_next_wallet_id := CASE
    WHEN v_next_affects THEN COALESCE(p_source_wallet_id, v_debt.source_wallet_id)
    ELSE NULL
  END;

  v_wallet_changed :=
    (v_next_affects IS DISTINCT FROM v_debt.affects_wallet)
    OR (v_next_wallet_id IS DISTINCT FROM v_debt.source_wallet_id);

  IF v_wallet_changed THEN
    IF v_debt.paid_amount > 0 THEN
      RAISE EXCEPTION 'DEBT_HAS_PAYMENTS';
    END IF;

    IF v_next_affects AND EXISTS (
      SELECT 1 FROM public.receivables r WHERE r.id = v_debt.id
    ) THEN
      RAISE EXCEPTION 'SPLIT_BILL_WALLET_LOCKED';
    END IF;
  END IF;

  IF v_next_affects AND v_next_wallet_id IS NULL THEN
    RAISE EXCEPTION 'WALLET_REQUIRED';
  END IF;

  -- Lock all involved wallets in deterministic UUID order to avoid deadlocks
  IF (v_debt.affects_wallet AND v_debt.source_wallet_id IS NOT NULL)
     OR (v_next_affects AND v_next_wallet_id IS NOT NULL) THEN
    PERFORM 1
    FROM public.wallets
    WHERE user_id::text = p_user_id
      AND id IN (
        COALESCE(v_debt.source_wallet_id, v_next_wallet_id),
        COALESCE(v_next_wallet_id, v_debt.source_wallet_id)
      )
    ORDER BY id ASC
    FOR UPDATE;
  END IF;

  -- Verify destination wallet is active when affects_wallet = true
  IF v_next_affects THEN
    SELECT id, name, current_balance
    INTO v_wallet
    FROM public.wallets
    WHERE id = v_next_wallet_id
      AND user_id::text = p_user_id
      AND is_archived = false;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;
  END IF;

  -- Apply exact wallet ledger rollback + re-apply so compute_wallet_ledger_net stays drift = 0
  IF v_debt.affects_wallet AND v_debt.source_wallet_id IS NOT NULL THEN
    v_old_delta := CASE
      WHEN v_debt.direction = 'receivable' THEN v_debt.total_amount
      ELSE -v_debt.total_amount
    END;
  END IF;

  IF v_next_affects AND v_next_wallet_id IS NOT NULL THEN
    v_new_delta := CASE
      WHEN v_debt.direction = 'receivable' THEN -v_next_total
      ELSE v_next_total
    END;
  END IF;

  IF v_debt.affects_wallet AND v_next_affects AND v_debt.source_wallet_id = v_next_wallet_id THEN
    IF (v_old_delta + v_new_delta) <> 0 THEN
      UPDATE public.wallets
      SET current_balance = current_balance + v_old_delta + v_new_delta
      WHERE id = v_next_wallet_id
        AND user_id::text = p_user_id
      RETURNING id, name, current_balance INTO v_wallet;

      v_updated_wallet := jsonb_build_object(
        'id', v_wallet.id,
        'name', v_wallet.name,
        'balance', v_wallet.current_balance
      );
    END IF;
  ELSE
    IF v_old_delta <> 0 AND v_debt.source_wallet_id IS NOT NULL THEN
      UPDATE public.wallets
      SET current_balance = current_balance + v_old_delta
      WHERE id = v_debt.source_wallet_id
        AND user_id::text = p_user_id
      RETURNING id, name, current_balance INTO v_wallet;

      IF NOT v_next_affects THEN
        v_updated_wallet := jsonb_build_object(
          'id', v_wallet.id,
          'name', v_wallet.name,
          'balance', v_wallet.current_balance
        );
      END IF;
    END IF;

    IF v_new_delta <> 0 AND v_next_wallet_id IS NOT NULL THEN
      UPDATE public.wallets
      SET current_balance = current_balance + v_new_delta
      WHERE id = v_next_wallet_id
        AND user_id::text = p_user_id
      RETURNING id, name, current_balance INTO v_wallet;

      v_updated_wallet := jsonb_build_object(
        'id', v_wallet.id,
        'name', v_wallet.name,
        'balance', v_wallet.current_balance
      );
    END IF;
  END IF;

  v_next_status := CASE
    WHEN v_debt.paid_amount >= v_next_total THEN 'paid'
    WHEN v_debt.paid_amount > 0 THEN 'partial'
    ELSE 'unpaid'
  END;

  UPDATE public.debts
  SET counterparty_name = v_next_name,
      total_amount = v_next_total,
      due_date = CASE
        WHEN p_clear_due_date THEN NULL
        WHEN p_due_date IS NOT NULL THEN p_due_date
        ELSE due_date
      END,
      note = CASE
        WHEN p_update_note THEN NULLIF(TRIM(COALESCE(p_note, '')), '')
        ELSE note
      END,
      affects_wallet = v_next_affects,
      source_wallet_id = v_next_wallet_id,
      status = v_next_status,
      updated_at = now()
  WHERE id = p_debt_id
    AND user_id = p_user_id
  RETURNING * INTO v_updated_debt;

  RETURN jsonb_build_object(
    'debt', to_jsonb(v_updated_debt),
    'updatedWallet', v_updated_wallet
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_debt_atomic(
  p_user_id TEXT,
  p_debt_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_debt RECORD;
  v_wallet RECORD;
  v_new_balance BIGINT;
  v_updated_wallet JSONB := NULL;
BEGIN
  SELECT *
  INTO v_debt
  FROM public.debts
  WHERE id = p_debt_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'deleted', false,
      'deletedId', NULL,
      'updatedWallet', NULL
    );
  END IF;

  IF v_debt.paid_amount > 0 THEN
    RAISE EXCEPTION 'DEBT_HAS_PAYMENTS';
  END IF;

  IF v_debt.affects_wallet AND v_debt.source_wallet_id IS NOT NULL THEN
    SELECT id, name, current_balance
    INTO v_wallet
    FROM public.wallets
    WHERE id = v_debt.source_wallet_id
      AND user_id::text = p_user_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_debt.direction = 'receivable' THEN
        v_new_balance := v_wallet.current_balance + v_debt.total_amount;
      ELSE
        v_new_balance := v_wallet.current_balance - v_debt.total_amount;
      END IF;

      UPDATE public.wallets
      SET current_balance = v_new_balance
      WHERE id = v_wallet.id
        AND user_id::text = p_user_id;

      v_updated_wallet := jsonb_build_object(
        'id', v_wallet.id,
        'name', v_wallet.name,
        'balance', v_new_balance
      );
    END IF;
  END IF;

  -- Cancel linked legacy public.receivables row (if any) so stale chat buttons can never resurrect it
  UPDATE public.receivables
  SET status = 'cancelled'
  WHERE id = p_debt_id
    AND user_id::text = p_user_id
    AND status IN ('unpaid', 'partial');

  DELETE FROM public.debts
  WHERE id = p_debt_id
    AND user_id = p_user_id;

  RETURN jsonb_build_object(
    'deleted', true,
    'deletedId', p_debt_id,
    'updatedWallet', v_updated_wallet
  );
END;
$$;

-- Security parity (030/031): REVOKE PUBLIC/anon/authenticated, GRANT service_role
DO $$
DECLARE
  v_sig TEXT;
  v_sigs TEXT[] := ARRAY[
    'public.update_debt_atomic(text, uuid, text, bigint, date, boolean, text, boolean, boolean, uuid)',
    'public.delete_debt_atomic(text, uuid)'
  ];
BEGIN
  FOREACH v_sig IN ARRAY v_sigs
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', v_sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_sig);

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', v_sig);
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', v_sig);
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);
    END IF;
  END LOOP;
END $$;
