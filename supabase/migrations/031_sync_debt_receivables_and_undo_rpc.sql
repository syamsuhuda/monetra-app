-- 031_sync_debt_receivables_and_undo_rpc.sql
-- Final Sign-Off Hardening (Closes the last 2 P1 items for UNCONDITIONAL GO):
-- 1. Sync record_debt_payment_atomic -> public.receivables (+ safe idempotent backfill)
--    so split-bill receivables paid via the Debts tab can NEVER be double-credited by settle_receivable.
-- 2. Upgrade undo_last_transaction & undo_transactions_batch to match 030 ledger integrity:
--    - Refuse to soft-delete talangan/pelunasan (no orphan debts/receivables, no drift)
--    - Reverse transfer atomically on both wallets with deterministic UUID lock ordering
--    - Reverse adjustment precisely via signed_delta (with legacy description fallback)
-- 3. Enforce 030 security parity (SET search_path = public, pg_temp + REVOKE PUBLIC/anon/authenticated)
--
-- Idempotent migration: safe to run on production databases with live data.

-- ============================================================================
-- 1. Idempotent Backfill: Align legacy public.receivables with public.debts
-- ============================================================================
UPDATE public.receivables r
SET paid_amount = LEAST(r.total_amount, GREATEST(r.paid_amount, d.paid_amount::NUMERIC)),
    status = CASE
      WHEN d.status = 'paid'
        OR LEAST(r.total_amount, GREATEST(r.paid_amount, d.paid_amount::NUMERIC)) >= r.total_amount
      THEN 'paid'
      WHEN LEAST(r.total_amount, GREATEST(r.paid_amount, d.paid_amount::NUMERIC)) > 0
      THEN 'partial'
      ELSE r.status
    END,
    settled_at = CASE
      WHEN d.status = 'paid'
        OR LEAST(r.total_amount, GREATEST(r.paid_amount, d.paid_amount::NUMERIC)) >= r.total_amount
      THEN COALESCE(r.settled_at, d.updated_at, now())
      ELSE r.settled_at
    END
FROM public.debts d
WHERE d.id = r.id
  AND d.user_id = r.user_id::text
  AND d.direction = 'receivable'
  AND r.status IN ('unpaid', 'partial')
  AND (d.status = 'paid' OR d.paid_amount::NUMERIC > r.paid_amount);

-- ============================================================================
-- 2. Upgrade record_debt_payment_atomic: mirror settlement into public.receivables
-- ============================================================================
CREATE OR REPLACE FUNCTION public.record_debt_payment_atomic(
  p_user_id TEXT,
  p_debt_id UUID,
  p_wallet_id UUID,
  p_amount BIGINT,
  p_note TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean_key TEXT;
  v_existing_payment RECORD;
  v_debt RECORD;
  v_wallet RECORD;
  v_payment RECORD;
  v_updated_debt RECORD;
  v_new_balance BIGINT;
  v_remaining BIGINT;
  v_new_paid BIGINT;
  v_new_status TEXT;
BEGIN
  v_clean_key := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');

  -- Idempotency check
  IF v_clean_key IS NOT NULL THEN
    SELECT *
    INTO v_existing_payment
    FROM public.debt_payments
    WHERE user_id = p_user_id
      AND idempotency_key = v_clean_key
    LIMIT 1;

    IF FOUND THEN
      SELECT * INTO v_debt FROM public.debts WHERE id = v_existing_payment.debt_id;
      SELECT id, name, current_balance INTO v_wallet FROM public.wallets WHERE id = v_existing_payment.wallet_id;
      RETURN jsonb_build_object(
        'payment', to_jsonb(v_existing_payment),
        'debt', to_jsonb(v_debt),
        'walletId', v_existing_payment.wallet_id,
        'walletName', COALESCE(v_wallet.name, 'Dompet'),
        'updatedWalletBalance', COALESCE(v_wallet.current_balance, 0),
        'idempotentHit', true
      );
    END IF;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  -- Lock debt row
  SELECT *
  INTO v_debt
  FROM public.debts
  WHERE id = p_debt_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEBT_NOT_FOUND';
  END IF;

  IF v_debt.status = 'paid' OR v_debt.paid_amount >= v_debt.total_amount THEN
    RAISE EXCEPTION 'DEBT_ALREADY_PAID';
  END IF;

  v_remaining := v_debt.total_amount - v_debt.paid_amount;
  IF p_amount > v_remaining THEN
    RAISE EXCEPTION 'PAYMENT_EXCEEDS_REMAINING';
  END IF;

  -- Lock wallet row
  SELECT id, name, current_balance
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_wallet_id
    AND user_id::text = p_user_id
    AND is_archived = false
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  INSERT INTO public.debt_payments (
    debt_id,
    user_id,
    wallet_id,
    amount,
    idempotency_key,
    note
  )
  VALUES (
    p_debt_id,
    p_user_id,
    p_wallet_id,
    p_amount,
    v_clean_key,
    NULLIF(TRIM(COALESCE(p_note, '')), '')
  )
  RETURNING * INTO v_payment;

  v_new_paid := v_debt.paid_amount + p_amount;
  v_new_status := CASE
    WHEN v_new_paid >= v_debt.total_amount THEN 'paid'
    ELSE 'partial'
  END;

  UPDATE public.debts
  SET paid_amount = v_new_paid,
      status = v_new_status,
      updated_at = now()
  WHERE id = p_debt_id
    AND user_id = p_user_id
  RETURNING * INTO v_updated_debt;

  -- Mirror receivable settlement into linked public.receivables row (split-bill / quick talangan)
  -- so legacy settle_receivable can never double-credit this receivable.
  IF v_debt.direction = 'receivable' THEN
    UPDATE public.receivables
    SET paid_amount = LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)),
        status = CASE
          WHEN v_new_status = 'paid'
            OR LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) >= total_amount
          THEN 'paid'
          WHEN LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) > 0
          THEN 'partial'
          ELSE status
        END,
        settled_at = CASE
          WHEN v_new_status = 'paid'
            OR LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) >= total_amount
          THEN COALESCE(settled_at, now())
          ELSE settled_at
        END
    WHERE id = p_debt_id
      AND user_id::text = p_user_id
      AND status IN ('unpaid', 'partial');
  END IF;

  IF v_debt.direction = 'payable' THEN
    v_new_balance := v_wallet.current_balance - p_amount;
  ELSE
    v_new_balance := v_wallet.current_balance + p_amount;
  END IF;

  UPDATE public.wallets
  SET current_balance = v_new_balance
  WHERE id = p_wallet_id
    AND user_id::text = p_user_id;

  RETURN jsonb_build_object(
    'payment', to_jsonb(v_payment),
    'debt', to_jsonb(v_updated_debt),
    'walletId', v_wallet.id,
    'walletName', v_wallet.name,
    'updatedWalletBalance', v_new_balance,
    'idempotentHit', false
  );
END;
$$;

-- ============================================================================
-- 3. Upgrade undo_last_transaction: full transfer/adjustment rollback + talangan/pelunasan guard
-- ============================================================================
CREATE OR REPLACE FUNCTION public.undo_last_transaction(
    p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tx RECORD;
    v_wallet RECORD;
    v_to_wallet_id UUID;
    v_target_name TEXT;
    v_signed_delta BIGINT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
BEGIN
    SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description, transaction_date
    INTO v_tx
    FROM public.transactions
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'undone', false,
            'message', 'Belum ada transaksi yang dapat dibatalkan.'
        );
    END IF;

    IF v_tx.type IN ('talangan', 'pelunasan') THEN
        RETURN jsonb_build_object(
            'undone', false,
            'message', 'Transaksi talangan/pelunasan tidak dapat dibatalkan langsung agar catatan Hutang/Piutang tetap sinkron. Kelola melalui menu Hutang & Piutang.'
        );
    END IF;

    IF v_tx.type = 'transfer' THEN
        v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);

        IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
            v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
            SELECT id INTO v_to_wallet_id
            FROM public.wallets
            WHERE user_id = p_user_id
              AND LOWER(name) = LOWER(v_target_name)
              AND is_archived = false
            LIMIT 1;
        END IF;

        IF v_to_wallet_id IS NOT NULL AND v_to_wallet_id <> v_tx.wallet_id THEN
            PERFORM 1
            FROM public.wallets
            WHERE id IN (v_tx.wallet_id, v_to_wallet_id)
              AND user_id = p_user_id
            ORDER BY id ASC
            FOR UPDATE;

            SELECT id, name, current_balance INTO v_wallet
            FROM public.wallets
            WHERE id = v_tx.wallet_id;

            v_new_balance := v_wallet.current_balance + v_tx.amount;
            UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_tx.wallet_id;
            UPDATE public.wallets SET current_balance = current_balance - v_tx.amount WHERE id = v_to_wallet_id;
        ELSE
            SELECT id, name, current_balance
            INTO v_wallet
            FROM public.wallets
            WHERE id = v_tx.wallet_id
            FOR UPDATE;

            v_new_balance := v_wallet.current_balance + v_tx.amount;
            UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;
        END IF;
    ELSE
        SELECT id, name, current_balance
        INTO v_wallet
        FROM public.wallets
        WHERE id = v_tx.wallet_id
        FOR UPDATE;

        IF v_tx.type = 'expense' THEN
            v_new_balance := v_wallet.current_balance + v_tx.amount;
        ELSIF v_tx.type = 'income' THEN
            v_new_balance := v_wallet.current_balance - v_tx.amount;
        ELSIF v_tx.type = 'adjustment' THEN
            v_signed_delta := COALESCE(
                v_tx.signed_delta,
                CASE
                    WHEN v_tx.description LIKE '%(+%' THEN v_tx.amount
                    ELSE -v_tx.amount
                END
            );
            v_new_balance := v_wallet.current_balance - v_signed_delta;
        ELSE
            v_new_balance := v_wallet.current_balance;
        END IF;

        UPDATE public.wallets
        SET current_balance = v_new_balance
        WHERE id = v_wallet.id;
    END IF;

    UPDATE public.transactions
    SET deleted_at = now()
    WHERE id = v_tx.id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'undone', true,
        'transaction_id', v_tx.id,
        'type', v_tx.type,
        'amount', v_tx.amount,
        'description', v_tx.description,
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

-- ============================================================================
-- 4. Upgrade undo_transactions_batch: full transfer/adjustment rollback + talangan/pelunasan guard
-- ============================================================================
CREATE OR REPLACE FUNCTION public.undo_transactions_batch(
    p_user_id UUID,
    p_external_id_prefix VARCHAR
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tx RECORD;
    v_to_wallet_id UUID;
    v_target_name TEXT;
    v_signed_delta BIGINT;
    v_undone_count INT := 0;
    v_skipped_protected_count INT := 0;
    v_total_balance BIGINT;
BEGIN
    FOR v_tx IN
        SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description
        FROM public.transactions
        WHERE user_id = p_user_id
          AND deleted_at IS NULL
          AND external_message_id LIKE p_external_id_prefix || '%'
        ORDER BY created_at DESC, id DESC
        FOR UPDATE
    LOOP
        -- Never soft-delete talangan/pelunasan directly so public.debts/receivables never become orphaned
        IF v_tx.type IN ('talangan', 'pelunasan') THEN
            v_skipped_protected_count := v_skipped_protected_count + 1;
            CONTINUE;
        END IF;

        IF v_tx.type = 'transfer' THEN
            v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);

            IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
                v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
                SELECT id INTO v_to_wallet_id
                FROM public.wallets
                WHERE user_id = p_user_id
                  AND LOWER(name) = LOWER(v_target_name)
                  AND is_archived = false
                LIMIT 1;
            END IF;

            IF v_to_wallet_id IS NOT NULL AND v_to_wallet_id <> v_tx.wallet_id THEN
                PERFORM 1
                FROM public.wallets
                WHERE id IN (v_tx.wallet_id, v_to_wallet_id)
                  AND user_id = p_user_id
                ORDER BY id ASC
                FOR UPDATE;

                UPDATE public.wallets
                SET current_balance = current_balance + v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;

                UPDATE public.wallets
                SET current_balance = current_balance - v_tx.amount
                WHERE id = v_to_wallet_id AND user_id = p_user_id;
            ELSE
                PERFORM 1
                FROM public.wallets
                WHERE id = v_tx.wallet_id AND user_id = p_user_id
                FOR UPDATE;

                UPDATE public.wallets
                SET current_balance = current_balance + v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            END IF;
        ELSE
            PERFORM 1
            FROM public.wallets
            WHERE id = v_tx.wallet_id AND user_id = p_user_id
            FOR UPDATE;

            IF v_tx.type = 'expense' THEN
                UPDATE public.wallets
                SET current_balance = current_balance + v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            ELSIF v_tx.type = 'income' THEN
                UPDATE public.wallets
                SET current_balance = current_balance - v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            ELSIF v_tx.type = 'adjustment' THEN
                v_signed_delta := COALESCE(
                    v_tx.signed_delta,
                    CASE
                        WHEN v_tx.description LIKE '%(+%' THEN v_tx.amount
                        ELSE -v_tx.amount
                    END
                );
                UPDATE public.wallets
                SET current_balance = current_balance - v_signed_delta
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            END IF;
        END IF;

        UPDATE public.transactions
        SET deleted_at = now()
        WHERE id = v_tx.id;

        v_undone_count := v_undone_count + 1;
    END LOOP;

    IF v_undone_count = 0 THEN
        RETURN jsonb_build_object(
            'undone', false,
            'undone_count', 0,
            'message', CASE
                WHEN v_skipped_protected_count > 0
                THEN 'Transaksi talangan/pelunasan tidak dapat dibatalkan langsung agar catatan Hutang/Piutang tetap sinkron. Kelola melalui menu Hutang & Piutang.'
                ELSE 'Batch transaksi sudah dibatalkan atau tidak ditemukan.'
            END
        );
    END IF;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'undone', true,
        'undone_count', v_undone_count,
        'total_balance', v_total_balance
    );
END;
$$;

-- ============================================================================
-- 5. Security Parity (030): REVOKE PUBLIC/anon/authenticated, GRANT service_role
-- ============================================================================
DO $$
DECLARE
    v_sig TEXT;
    v_sigs TEXT[] := ARRAY[
        'public.record_debt_payment_atomic(text, uuid, uuid, bigint, text, text)',
        'public.undo_last_transaction(uuid)',
        'public.undo_transactions_batch(uuid, character varying)'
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
