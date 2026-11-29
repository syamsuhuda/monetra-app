-- 028_fix_ledger_integrity_and_adjustments.sql
-- Gelombang 1: Fixes P0 Ledger Integrity & Balance Adjustment Rollback Bugs,
-- restores full transaction type constraint ('talangan', 'pelunasan'),
-- synchronizes transfer destination columns (target_wallet_id & to_wallet_id),
-- upgrades legacy reconcile_wallet_balance for defense-in-depth, and safely re-anchors initial_balance.
-- Idempotent migration: safe to run on production databases with live transaction histories.

-- 1. Restore full transactions.type CHECK constraint (including 'talangan' and 'pelunasan')
DO $$
DECLARE
  v_constraint_name TEXT;
BEGIN
  FOR v_constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.transactions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%type%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.transactions DROP CONSTRAINT IF EXISTS %I',
      v_constraint_name
    );
  END LOOP;

  ALTER TABLE public.transactions
    ADD CONSTRAINT transactions_type_check
    CHECK (type IN ('expense', 'income', 'transfer', 'adjustment', 'talangan', 'pelunasan'));
END $$;

-- 2. Ensure transfer destination & signed_delta columns exist and synchronize legacy rows
ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS to_wallet_id UUID NULL REFERENCES public.wallets(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS target_wallet_id UUID NULL REFERENCES public.wallets(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS signed_delta BIGINT NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_user_target_wallet
  ON public.transactions (user_id, target_wallet_id, transaction_date DESC)
  WHERE deleted_at IS NULL AND target_wallet_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_user_to_wallet
  ON public.transactions (user_id, to_wallet_id, transaction_date DESC)
  WHERE deleted_at IS NULL AND to_wallet_id IS NOT NULL;

-- Sync existing transfer rows between to_wallet_id and target_wallet_id
UPDATE public.transactions
SET target_wallet_id = to_wallet_id
WHERE type = 'transfer'
  AND target_wallet_id IS NULL
  AND to_wallet_id IS NOT NULL;

UPDATE public.transactions
SET to_wallet_id = target_wallet_id
WHERE type = 'transfer'
  AND to_wallet_id IS NULL
  AND target_wallet_id IS NOT NULL;

-- Best-effort backfill for legacy transfers where both columns are NULL using "A -> B" description
UPDATE public.transactions t
SET target_wallet_id = w.id,
    to_wallet_id = w.id
FROM public.wallets w
WHERE t.type = 'transfer'
  AND t.target_wallet_id IS NULL
  AND t.to_wallet_id IS NULL
  AND t.description LIKE '%->%'
  AND w.user_id = t.user_id
  AND w.id <> t.wallet_id
  AND LOWER(w.name) = LOWER(TRIM(SPLIT_PART(t.description, '->', 2)));

-- Backfill signed_delta for legacy adjustment rows that lack signed_delta
UPDATE public.transactions
SET signed_delta = CASE
  WHEN description LIKE '%(+%' THEN amount
  ELSE -amount
END
WHERE type = 'adjustment'
  AND signed_delta IS NULL;

-- 3. Update transfer_between_wallets to populate BOTH target_wallet_id and to_wallet_id
CREATE OR REPLACE FUNCTION public.transfer_between_wallets(
    p_user_id UUID,
    p_from_wallet_id UUID,
    p_to_wallet_id UUID,
    p_amount BIGINT,
    p_admin_fee BIGINT DEFAULT 0,
    p_description TEXT DEFAULT 'Transfer antar dompet',
    p_source TEXT DEFAULT 'whatsapp',
    p_external_message_id VARCHAR DEFAULT NULL,
    p_transaction_date TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_existing_id UUID;
    v_from_wallet RECORD;
    v_to_wallet RECORD;
    v_cat_lainnya_id UUID;
    v_cat_tagihan_id UUID;
    v_tx_id UUID;
    v_from_new_balance BIGINT;
    v_to_new_balance BIGINT;
    v_total_balance BIGINT;
    v_source TEXT;
    v_fee BIGINT;
    v_tx_date TIMESTAMPTZ;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Transfer amount must be greater than 0';
    END IF;

    v_fee := COALESCE(p_admin_fee, 0);
    IF v_fee < 0 THEN
        RAISE EXCEPTION 'Admin fee cannot be negative';
    END IF;

    IF p_from_wallet_id = p_to_wallet_id THEN
        RAISE EXCEPTION 'Source and destination wallets must be different';
    END IF;

    v_source := COALESCE(p_source, 'whatsapp');
    IF v_source NOT IN ('whatsapp', 'telegram', 'web', 'mobile') THEN
        RAISE EXCEPTION 'Invalid transaction source: %', v_source;
    END IF;

    v_tx_date := COALESCE(p_transaction_date, now());

    IF p_external_message_id IS NOT NULL THEN
        SELECT id INTO v_existing_id
        FROM public.transactions
        WHERE external_message_id = p_external_message_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'duplicate', true,
                'transaction_id', v_existing_id
            );
        END IF;
    END IF;

    IF p_from_wallet_id < p_to_wallet_id THEN
        PERFORM 1 FROM public.wallets
        WHERE id IN (p_from_wallet_id, p_to_wallet_id)
          AND user_id = p_user_id
          AND is_archived = false
        ORDER BY id ASC
        FOR UPDATE;
    ELSE
        PERFORM 1 FROM public.wallets
        WHERE id IN (p_to_wallet_id, p_from_wallet_id)
          AND user_id = p_user_id
          AND is_archived = false
        ORDER BY id ASC
        FOR UPDATE;
    END IF;

    SELECT id, name, current_balance INTO v_from_wallet
    FROM public.wallets
    WHERE id = p_from_wallet_id AND user_id = p_user_id AND is_archived = false;

    SELECT id, name, current_balance INTO v_to_wallet
    FROM public.wallets
    WHERE id = p_to_wallet_id AND user_id = p_user_id AND is_archived = false;

    IF v_from_wallet.id IS NULL OR v_to_wallet.id IS NULL THEN
        RAISE EXCEPTION 'Source or destination wallet not found or archived';
    END IF;

    v_from_new_balance := v_from_wallet.current_balance - p_amount - v_fee;
    v_to_new_balance := v_to_wallet.current_balance + p_amount;

    UPDATE public.wallets SET current_balance = v_from_new_balance WHERE id = v_from_wallet.id;
    UPDATE public.wallets SET current_balance = v_to_new_balance WHERE id = v_to_wallet.id;

    SELECT id INTO v_cat_lainnya_id
    FROM public.categories
    WHERE user_id IS NULL AND slug = 'lainnya' AND type = 'expense'
    LIMIT 1;

    INSERT INTO public.transactions (
        user_id,
        wallet_id,
        target_wallet_id,
        to_wallet_id,
        category_id,
        type,
        amount,
        description,
        source,
        external_message_id,
        transaction_date
    )
    VALUES (
        p_user_id,
        v_from_wallet.id,
        v_to_wallet.id,
        v_to_wallet.id,
        v_cat_lainnya_id,
        'transfer',
        p_amount,
        COALESCE(NULLIF(TRIM(p_description), ''), 'Transfer ' || v_from_wallet.name || ' -> ' || v_to_wallet.name),
        v_source,
        p_external_message_id,
        v_tx_date
    )
    RETURNING id INTO v_tx_id;

    IF v_fee > 0 THEN
        SELECT id INTO v_cat_tagihan_id
        FROM public.categories
        WHERE user_id IS NULL AND slug = 'tagihan' AND type = 'expense'
        LIMIT 1;

        INSERT INTO public.transactions (
            user_id,
            wallet_id,
            category_id,
            type,
            amount,
            description,
            source,
            external_message_id,
            transaction_date
        )
        VALUES (
            p_user_id,
            v_from_wallet.id,
            COALESCE(v_cat_tagihan_id, v_cat_lainnya_id),
            'expense',
            v_fee,
            'Biaya admin transfer ' || v_from_wallet.name || ' -> ' || v_to_wallet.name,
            v_source,
            CASE WHEN p_external_message_id IS NOT NULL THEN p_external_message_id || '_fee' ELSE NULL END,
            v_tx_date
        );
    END IF;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'transaction_id', v_tx_id,
        'from_wallet_name', v_from_wallet.name,
        'from_wallet_balance', v_from_new_balance,
        'to_wallet_name', v_to_wallet.name,
        'to_wallet_balance', v_to_new_balance,
        'amount', p_amount,
        'admin_fee', v_fee,
        'total_balance', v_total_balance,
        'transaction_date', v_tx_date
    );
END;
$$;

-- 4. Update compute_wallet_ledger_net to cover ALL wallet-mutating movements accurately
--    - transactions: income (+), expense (-), transfer out (-), transfer in (+ via COALESCE(target_wallet_id, to_wallet_id)),
--                    talangan (-), pelunasan (+), adjustment (COALESCE(signed_delta, legacy (+ fallback))
--    - debts (only affects_wallet = true, which does NOT write to transactions; split/quick talangan writes affects_wallet = false)
--    - debt_payments (does NOT write to transactions; legacy settle_receivable writes 'pelunasan' to transactions only)
CREATE OR REPLACE FUNCTION public.compute_wallet_ledger_net(
  p_user_id UUID,
  p_wallet_id UUID
)
RETURNS BIGINT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    COALESCE((
      SELECT SUM(
        CASE
          WHEN t.type = 'income' AND t.wallet_id = p_wallet_id THEN t.amount
          WHEN t.type = 'expense' AND t.wallet_id = p_wallet_id THEN -t.amount
          WHEN t.type = 'transfer' AND t.wallet_id = p_wallet_id THEN -t.amount
          WHEN t.type = 'transfer'
               AND COALESCE(t.target_wallet_id, t.to_wallet_id) = p_wallet_id
               AND t.wallet_id <> p_wallet_id THEN t.amount
          WHEN t.type = 'talangan' AND t.wallet_id = p_wallet_id THEN -t.amount
          WHEN t.type = 'pelunasan' AND t.wallet_id = p_wallet_id THEN t.amount
          WHEN t.type = 'adjustment' AND t.wallet_id = p_wallet_id THEN
            COALESCE(
              t.signed_delta,
              CASE
                WHEN t.description LIKE '%(+%' THEN t.amount
                ELSE -t.amount
              END
            )
          ELSE 0
        END
      )::BIGINT
      FROM public.transactions t
      WHERE t.user_id = p_user_id
        AND t.deleted_at IS NULL
        AND (
          t.wallet_id = p_wallet_id
          OR COALESCE(t.target_wallet_id, t.to_wallet_id) = p_wallet_id
        )
    ), 0)
    + COALESCE((
      SELECT SUM(
        CASE
          WHEN d.direction = 'payable' THEN d.total_amount
          WHEN d.direction = 'receivable' THEN -d.total_amount
          ELSE 0
        END
      )::BIGINT
      FROM public.debts d
      WHERE d.user_id = p_user_id::text
        AND d.affects_wallet = true
        AND d.source_wallet_id = p_wallet_id
    ), 0)
    + COALESCE((
      SELECT SUM(
        CASE
          WHEN d.direction = 'payable' THEN -dp.amount
          WHEN d.direction = 'receivable' THEN dp.amount
          ELSE 0
        END
      )::BIGINT
      FROM public.debt_payments dp
      JOIN public.debts d ON d.id = dp.debt_id
      WHERE dp.user_id = p_user_id::text
        AND dp.wallet_id = p_wallet_id
    ), 0);
$$;

-- 5. Fix delete_transaction_atomic: use COALESCE(target_wallet_id, to_wallet_id) for transfers
--    and exact signed_delta rollback for adjustments (prevents 2x balance corruption on positive reconciliation deletes)
CREATE OR REPLACE FUNCTION public.delete_transaction_atomic(
    p_user_id UUID,
    p_tx_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_tx RECORD;
    v_to_wallet_id UUID;
    v_target_name TEXT;
    v_signed_delta BIGINT;
    v_updated_wallets JSONB;
BEGIN
    SELECT id, user_id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description
    INTO v_tx
    FROM public.transactions
    WHERE id = p_tx_id
      AND user_id = p_user_id
      AND deleted_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'deleted', false,
            'deletedId', NULL,
            'updatedWallets', '[]'::jsonb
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

        IF v_tx.type = 'expense' OR v_tx.type = 'talangan' THEN
            UPDATE public.wallets
            SET current_balance = current_balance + v_tx.amount
            WHERE id = v_tx.wallet_id AND user_id = p_user_id;
        ELSIF v_tx.type = 'income' OR v_tx.type = 'pelunasan' THEN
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

    DELETE FROM public.transactions
    WHERE id = v_tx.id AND user_id = p_user_id;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', id,
                'name', name,
                'slug', slug,
                'current_balance', current_balance
            ) ORDER BY created_at ASC
        ),
        '[]'::jsonb
    )
    INTO v_updated_wallets
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'deleted', true,
        'deletedId', v_tx.id,
        'updatedWallets', v_updated_wallets
    );
END;
$$;

-- 6. Fix undo_transaction_by_id: exact signed_delta rollback for adjustment + full support for transfer/talangan/pelunasan
CREATE OR REPLACE FUNCTION public.undo_transaction_by_id(
    p_user_id UUID,
    p_transaction_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
    SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description
    INTO v_tx
    FROM public.transactions
    WHERE id = p_transaction_id
      AND user_id = p_user_id
      AND deleted_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'undone', false,
            'message', 'Transaksi sudah dibatalkan atau tidak ditemukan.'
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

        IF v_tx.type = 'expense' OR v_tx.type = 'talangan' THEN
            v_new_balance := v_wallet.current_balance + v_tx.amount;
        ELSIF v_tx.type = 'income' OR v_tx.type = 'pelunasan' THEN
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

        UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;
    END IF;

    UPDATE public.transactions SET deleted_at = now() WHERE id = v_tx.id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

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

-- 7. Defense-in-depth: upgrade legacy reconcile_wallet_balance RPC so any legacy caller (WA/Telegram)
--    also populates signed_delta, updates wallets.last_reconciled_at, and records wallet_reconciliations
CREATE OR REPLACE FUNCTION public.reconcile_wallet_balance(
    p_user_id UUID,
    p_wallet_id UUID,
    p_target_balance BIGINT,
    p_external_message_id VARCHAR DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_now TIMESTAMPTZ := now();
    v_existing_id UUID;
    v_wallet RECORD;
    v_diff BIGINT;
    v_cat_id UUID;
    v_tx_id UUID := NULL;
    v_total_balance BIGINT;
    v_desc TEXT;
    v_idem_key TEXT := CASE
      WHEN NULLIF(TRIM(COALESCE(p_external_message_id, '')), '') IS NOT NULL
      THEN 'legacy_' || TRIM(p_external_message_id)
      ELSE NULL
    END;
BEGIN
    IF p_external_message_id IS NOT NULL THEN
        SELECT id INTO v_existing_id
        FROM public.transactions
        WHERE external_message_id = p_external_message_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'duplicate', true,
                'transaction_id', v_existing_id
            );
        END IF;
    END IF;

    SELECT id, name, current_balance
    INTO v_wallet
    FROM public.wallets
    WHERE id = p_wallet_id
      AND user_id = p_user_id
      AND is_archived = false
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Wallet not found or archived';
    END IF;

    v_diff := p_target_balance - v_wallet.current_balance;

    IF v_diff = 0 THEN
        UPDATE public.wallets
        SET last_reconciled_at = v_now
        WHERE id = v_wallet.id;

        INSERT INTO public.wallet_reconciliations (
            user_id,
            account_id,
            recorded_balance,
            actual_balance,
            delta,
            resolution_type,
            adjustment_transaction_id,
            note,
            idempotency_key,
            reconciled_at
        )
        VALUES (
            p_user_id,
            v_wallet.id,
            v_wallet.current_balance,
            p_target_balance,
            0,
            'matched',
            NULL,
            'Rekonsiliasi saldo ' || v_wallet.name,
            v_idem_key,
            v_now
        )
        ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

        SELECT COALESCE(SUM(current_balance), 0)
        INTO v_total_balance
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false;

        RETURN jsonb_build_object(
            'duplicate', false,
            'changed', false,
            'wallet_name', v_wallet.name,
            'previous_balance', v_wallet.current_balance,
            'new_balance', p_target_balance,
            'diff', 0,
            'total_balance', v_total_balance
        );
    END IF;

    UPDATE public.wallets
    SET current_balance = p_target_balance,
        last_reconciled_at = v_now
    WHERE id = v_wallet.id;

    SELECT id INTO v_cat_id
    FROM public.categories
    WHERE user_id IS NULL AND slug = 'lainnya' AND type = 'expense'
    LIMIT 1;

    v_desc := 'Rekonsiliasi saldo ' || v_wallet.name || ' (' ||
              CASE WHEN v_diff > 0 THEN '+' ELSE '-' END ||
              'Rp' || ABS(v_diff)::TEXT || ')';

    INSERT INTO public.transactions (
        user_id,
        wallet_id,
        category_id,
        type,
        amount,
        signed_delta,
        description,
        source,
        external_message_id,
        transaction_date
    )
    VALUES (
        p_user_id,
        v_wallet.id,
        v_cat_id,
        'adjustment',
        ABS(v_diff),
        v_diff,
        v_desc,
        'telegram',
        p_external_message_id,
        v_now
    )
    RETURNING id INTO v_tx_id;

    INSERT INTO public.wallet_reconciliations (
        user_id,
        account_id,
        recorded_balance,
        actual_balance,
        delta,
        resolution_type,
        adjustment_transaction_id,
        note,
        idempotency_key,
        reconciled_at
    )
    VALUES (
        p_user_id,
        v_wallet.id,
        v_wallet.current_balance,
        p_target_balance,
        v_diff,
        'adjustment',
        v_tx_id,
        v_desc,
        v_idem_key,
        v_now
    )
    ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'changed', true,
        'transaction_id', v_tx_id,
        'wallet_name', v_wallet.name,
        'previous_balance', v_wallet.current_balance,
        'new_balance', p_target_balance,
        'diff', v_diff,
        'total_balance', v_total_balance
    );
END;
$$;

-- 8. Safely re-anchor initial_balance on existing wallets so live histories with transfers/talangan/pelunasan read drift = 0
UPDATE public.wallets w
SET initial_balance = w.current_balance - public.compute_wallet_ledger_net(w.user_id, w.id),
    ledger_baseline_synced = true;

REVOKE ALL ON FUNCTION public.compute_wallet_ledger_net(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_wallet_ledger_net(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.delete_transaction_atomic(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_transaction_atomic(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.undo_transaction_by_id(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.undo_transaction_by_id(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.transfer_between_wallets(UUID, UUID, UUID, BIGINT, BIGINT, TEXT, TEXT, VARCHAR, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transfer_between_wallets(UUID, UUID, UUID, BIGINT, BIGINT, TEXT, TEXT, VARCHAR, TIMESTAMPTZ) TO service_role;

REVOKE ALL ON FUNCTION public.reconcile_wallet_balance(UUID, UUID, BIGINT, VARCHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reconcile_wallet_balance(UUID, UUID, BIGINT, VARCHAR) TO service_role;
