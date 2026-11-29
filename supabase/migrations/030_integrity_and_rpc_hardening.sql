-- 030_integrity_and_rpc_hardening.sql
-- Gelombang 3A: Final Hardening & Ledger Integrity
-- 1. Protect talangan & pelunasan in update_transaction_atomic, delete_transaction_atomic, and undo_transaction_by_id
-- 2. Add atomic archive_wallet_atomic RPC (prevents non-zero balance hiding race condition)
-- 3. Sync settle_receivable with public.debts (closes Net Worth double-counting)
-- 4. Add get_web_transactions_summary SQL aggregation RPC (removes 1,000-row PostgREST cap)
-- 5. Harden ALL public SECURITY DEFINER application RPCs (SET search_path = public, pg_temp & REVOKE PUBLIC/anon/authenticated)
--
-- Idempotent migration: safe to run on production databases with live data.

-- ============================================================================
-- 1. Protect talangan & pelunasan in update_transaction_atomic
-- ============================================================================
CREATE OR REPLACE FUNCTION public.update_transaction_atomic(
    p_user_id UUID,
    p_tx_id UUID,
    p_description TEXT,
    p_amount BIGINT,
    p_type TEXT,
    p_category_id UUID,
    p_wallet_id UUID,
    p_tx_date TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tx RECORD;
    v_updated_tx RECORD;
    v_clean_desc TEXT;
    v_target_category_id UUID;
    v_old_delta BIGINT;
    v_new_delta BIGINT;
    v_updated_wallets JSONB;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'INVALID_AMOUNT';
    END IF;

    IF p_type NOT IN ('expense', 'income', 'transfer', 'adjustment', 'talangan', 'pelunasan') THEN
        RAISE EXCEPTION 'INVALID_TYPE';
    END IF;

    v_clean_desc := TRIM(COALESCE(p_description, ''));
    IF v_clean_desc = '' THEN
        RAISE EXCEPTION 'Deskripsi transaksi wajib diisi';
    END IF;

    -- Lock target transaction row
    SELECT id, user_id, wallet_id, category_id, type, amount, description, transaction_date
    INTO v_tx
    FROM public.transactions
    WHERE id = p_tx_id
      AND user_id = p_user_id
      AND deleted_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'TX_NOT_FOUND';
    END IF;

    -- Verify category exists and is accessible (fallback to existing category_id if NULL)
    v_target_category_id := COALESCE(p_category_id, v_tx.category_id);
    IF v_target_category_id IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM public.categories
        WHERE id = v_target_category_id
          AND (user_id IS NULL OR user_id = p_user_id)
    ) THEN
        RAISE EXCEPTION 'CATEGORY_NOT_FOUND';
    END IF;

    -- Accounting protection for transfer, adjustment, talangan, and pelunasan transactions:
    -- Never allow changing amount, wallet_id, or type (prevents double-deduction, drift != 0, and debt desync).
    IF v_tx.type IN ('transfer', 'adjustment', 'talangan', 'pelunasan') THEN
        IF p_amount <> v_tx.amount
           OR p_wallet_id <> v_tx.wallet_id
           OR p_type <> v_tx.type THEN
            RAISE EXCEPTION 'TRANSFER_EDIT_UNSUPPORTED';
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM public.wallets
            WHERE id = p_wallet_id
              AND user_id = p_user_id
        ) THEN
            RAISE EXCEPTION 'WALLET_NOT_FOUND';
        END IF;

        UPDATE public.transactions
        SET description = v_clean_desc,
            category_id = v_target_category_id,
            transaction_date = COALESCE(p_tx_date, transaction_date)
        WHERE id = v_tx.id
          AND user_id = p_user_id
        RETURNING * INTO v_updated_tx;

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
            'transaction', to_jsonb(v_updated_tx),
            'updatedWallets', v_updated_wallets
        );
    END IF;

    -- Non-protected transactions (income/expense) cannot be mutated into protected system types
    IF p_type NOT IN ('expense', 'income') THEN
        RAISE EXCEPTION 'INVALID_TYPE';
    END IF;

    -- Verify target wallet ownership & active status
    IF NOT EXISTS (
        SELECT 1
        FROM public.wallets
        WHERE id = p_wallet_id
          AND user_id = p_user_id
          AND is_archived = false
    ) THEN
        RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    -- Lock old and new wallets in deterministic order to avoid deadlocks
    PERFORM 1
    FROM public.wallets
    WHERE id IN (v_tx.wallet_id, p_wallet_id)
      AND user_id = p_user_id
    ORDER BY id ASC
    FOR UPDATE;

    -- Rollback old effect on old wallet
    v_old_delta := CASE
        WHEN v_tx.type = 'expense' THEN v_tx.amount
        WHEN v_tx.type = 'income' THEN -v_tx.amount
        ELSE 0
    END;

    -- Apply new effect on target wallet
    v_new_delta := CASE
        WHEN p_type = 'expense' THEN -p_amount
        WHEN p_type = 'income' THEN p_amount
        ELSE 0
    END;

    IF v_tx.wallet_id = p_wallet_id THEN
        UPDATE public.wallets
        SET current_balance = current_balance + v_old_delta + v_new_delta
        WHERE id = p_wallet_id AND user_id = p_user_id;
    ELSE
        UPDATE public.wallets
        SET current_balance = current_balance + v_old_delta
        WHERE id = v_tx.wallet_id AND user_id = p_user_id;

        UPDATE public.wallets
        SET current_balance = current_balance + v_new_delta
        WHERE id = p_wallet_id AND user_id = p_user_id;
    END IF;

    UPDATE public.transactions
    SET description = v_clean_desc,
        amount = p_amount,
        type = p_type,
        category_id = v_target_category_id,
        wallet_id = p_wallet_id,
        transaction_date = COALESCE(p_tx_date, transaction_date)
    WHERE id = v_tx.id
      AND user_id = p_user_id
    RETURNING * INTO v_updated_tx;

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
        'transaction', to_jsonb(v_updated_tx),
        'updatedWallets', v_updated_wallets
    );
END;
$$;

-- ============================================================================
-- 2. Protect talangan & pelunasan in delete_transaction_atomic & undo_transaction_by_id
-- ============================================================================
CREATE OR REPLACE FUNCTION public.delete_transaction_atomic(
    p_user_id UUID,
    p_tx_id UUID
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

    IF v_tx.type IN ('talangan', 'pelunasan') THEN
        RAISE EXCEPTION 'TALANGAN_DELETE_UNSUPPORTED: Transaksi talangan/pelunasan tidak dapat dihapus langsung dari Riwayat agar catatan Hutang/Piutang tetap sinkron. Kelola melalui menu Hutang & Piutang.';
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

CREATE OR REPLACE FUNCTION public.undo_transaction_by_id(
    p_user_id UUID,
    p_transaction_id UUID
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

-- ============================================================================
-- 3. Atomic Wallet Archiving RPC (closes non-zero balance race condition)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.archive_wallet_atomic(
    p_user_id UUID,
    p_wallet_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_target RECORD;
    v_active_count INT := 0;
    v_current_default UUID;
    v_new_default_id UUID := NULL;
BEGIN
    -- Deterministically lock all active wallets (plus target wallet) in UUID order to prevent deadlocks
    PERFORM 1
    FROM public.wallets
    WHERE user_id = p_user_id
      AND (is_archived = false OR id = p_wallet_id)
    ORDER BY id ASC
    FOR UPDATE;

    SELECT id, name, current_balance, is_archived
    INTO v_target
    FROM public.wallets
    WHERE id = p_wallet_id
      AND user_id = p_user_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    IF v_target.is_archived THEN
        SELECT default_wallet_id INTO v_current_default
        FROM public.users
        WHERE id = p_user_id;

        RETURN jsonb_build_object(
            'archivedWalletId', p_wallet_id,
            'newDefaultWalletId', v_current_default,
            'alreadyArchived', true
        );
    END IF;

    IF COALESCE(v_target.current_balance, 0) <> 0 THEN
        RAISE EXCEPTION 'WALLET_BALANCE_NOT_ZERO';
    END IF;

    SELECT COUNT(*)::INT
    INTO v_active_count
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    IF v_active_count <= 1 THEN
        RAISE EXCEPTION 'LAST_ACTIVE_WALLET';
    END IF;

    UPDATE public.wallets
    SET is_archived = true,
        archived_at = now()
    WHERE id = p_wallet_id
      AND user_id = p_user_id;

    SELECT default_wallet_id
    INTO v_current_default
    FROM public.users
    WHERE id = p_user_id
    FOR UPDATE;

    IF v_current_default = p_wallet_id THEN
        SELECT id
        INTO v_new_default_id
        FROM public.wallets
        WHERE user_id = p_user_id
          AND is_archived = false
          AND id <> p_wallet_id
        ORDER BY created_at ASC, id ASC
        LIMIT 1;

        UPDATE public.users
        SET default_wallet_id = v_new_default_id
        WHERE id = p_user_id;
    ELSE
        v_new_default_id := v_current_default;
    END IF;

    RETURN jsonb_build_object(
        'archivedWalletId', p_wallet_id,
        'newDefaultWalletId', v_new_default_id,
        'alreadyArchived', false
    );
END;
$$;

-- ============================================================================
-- 4. Sync settle_receivable with public.debts (closes Net Worth double-counting)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.settle_receivable(
    p_user_id UUID,
    p_debtor_query TEXT DEFAULT NULL,
    p_receivable_id UUID DEFAULT NULL,
    p_amount NUMERIC DEFAULT NULL,
    p_wallet_id UUID DEFAULT NULL,
    p_external_message_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing_tx_id UUID;
    v_rcvb RECORD;
    v_wallet RECORD;
    v_cat_lainnya_id UUID;
    v_remaining_to_apply NUMERIC;
    v_row_owed NUMERIC;
    v_pay_now NUMERIC;
    v_pay_now_bigint BIGINT;
    v_total_paid_now BIGINT := 0;
    v_settled_count INT := 0;
    v_debtor_label TEXT := '';
    v_target_wallet_id UUID := p_wallet_id;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_remaining_debt NUMERIC := 0;
    v_tx_id UUID;
BEGIN
    IF p_external_message_id IS NOT NULL THEN
        SELECT id INTO v_existing_tx_id
        FROM public.transactions
        WHERE external_message_id = p_external_message_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object('duplicate', true, 'transaction_id', v_existing_tx_id);
        END IF;
    END IF;

    IF p_amount IS NOT NULL AND p_amount <= 0 THEN
        RETURN jsonb_build_object('settled', false, 'message', 'Nominal pelunasan harus lebih dari 0.');
    END IF;

    v_remaining_to_apply := p_amount; -- NULL means pay all owed

    FOR v_rcvb IN
        SELECT *
        FROM public.receivables
        WHERE user_id = p_user_id
          AND status IN ('unpaid', 'partial')
          AND (
              (p_receivable_id IS NOT NULL AND id = p_receivable_id)
              OR (p_receivable_id IS NULL AND p_debtor_query IS NOT NULL AND debtor_name_normalized = LOWER(TRIM(p_debtor_query)))
          )
        ORDER BY occurred_at ASC, created_at ASC
        FOR UPDATE
    LOOP
        IF v_debtor_label = '' THEN
            v_debtor_label := v_rcvb.debtor_name;
        END IF;

        IF v_target_wallet_id IS NULL THEN
            v_target_wallet_id := v_rcvb.wallet_id;
        END IF;

        v_row_owed := v_rcvb.total_amount - v_rcvb.paid_amount;
        IF v_row_owed <= 0 THEN
            CONTINUE;
        END IF;

        IF v_remaining_to_apply IS NULL THEN
            v_pay_now := v_row_owed;
        ELSE
            v_pay_now := LEAST(v_remaining_to_apply, v_row_owed);
            v_remaining_to_apply := v_remaining_to_apply - v_pay_now;
        END IF;

        IF v_pay_now > 0 THEN
            v_pay_now_bigint := ROUND(v_pay_now)::BIGINT;

            UPDATE public.receivables
            SET paid_amount = paid_amount + v_pay_now,
                status = CASE WHEN paid_amount + v_pay_now >= total_amount THEN 'paid' ELSE 'partial' END,
                settled_at = CASE WHEN paid_amount + v_pay_now >= total_amount THEN NOW() ELSE settled_at END
            WHERE id = v_rcvb.id;

            -- Mirror settlement into linked public.debts row (confirm_split_talangan & record_quick_talangan use id = v_rcvb.id)
            -- Note: we intentionally do NOT insert into debt_payments because the wallet cash inflow is already tracked
            -- by the 'pelunasan' row in public.transactions below, preserving compute_wallet_ledger_net drift = 0.
            UPDATE public.debts
            SET paid_amount = LEAST(total_amount, paid_amount + v_pay_now_bigint),
                status = CASE
                    WHEN LEAST(total_amount, paid_amount + v_pay_now_bigint) >= total_amount THEN 'paid'
                    ELSE 'partial'
                END,
                updated_at = NOW()
            WHERE id = v_rcvb.id
              AND user_id = p_user_id::text
              AND status IN ('unpaid', 'partial');

            v_total_paid_now := v_total_paid_now + v_pay_now_bigint;
            v_settled_count := v_settled_count + 1;
        END IF;

        IF v_remaining_to_apply IS NOT NULL AND v_remaining_to_apply <= 0 THEN
            EXIT;
        END IF;
    END LOOP;

    IF v_settled_count = 0 THEN
        RETURN jsonb_build_object(
            'settled', false,
            'message', 'Tidak ada piutang aktif yang cocok untuk dilunasi.'
        );
    END IF;

    -- Resolve & lock destination wallet
    IF v_target_wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance INTO v_wallet
        FROM public.wallets
        WHERE id = v_target_wallet_id AND user_id = p_user_id AND is_archived = false
        FOR UPDATE;
    END IF;

    IF v_wallet.id IS NULL THEN
        SELECT id, name, current_balance INTO v_wallet
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false
        ORDER BY created_at ASC LIMIT 1
        FOR UPDATE;
    END IF;

    IF v_wallet.id IS NULL THEN
        RAISE EXCEPTION 'Wallet not found';
    END IF;

    v_new_balance := v_wallet.current_balance + v_total_paid_now;
    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    SELECT id INTO v_cat_lainnya_id
    FROM public.categories
    WHERE user_id IS NULL AND type = 'income' AND slug = 'lainnya-in'
    LIMIT 1;

    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, description, source, external_message_id
    )
    VALUES (
        p_user_id, v_wallet.id, v_cat_lainnya_id, 'pelunasan', v_total_paid_now,
        'Pelunasan piutang ' || v_debtor_label, 'telegram', p_external_message_id
    )
    RETURNING id INTO v_tx_id;

    SELECT COALESCE(SUM(total_amount - paid_amount), 0) INTO v_remaining_debt
    FROM public.receivables
    WHERE user_id = p_user_id
      AND status IN ('unpaid', 'partial')
      AND debtor_name_normalized = LOWER(TRIM(v_debtor_label));

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'settled', true,
        'transaction_id', v_tx_id,
        'debtor_name', v_debtor_label,
        'paid_amount', v_total_paid_now,
        'settled_count', v_settled_count,
        'remaining_debt', v_remaining_debt,
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

-- ============================================================================
-- 5. SQL Aggregation RPC for Transaction Summary (removes PostgREST 1,000-row cap)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_web_transactions_summary(
    p_user_id UUID,
    p_start_ts TIMESTAMPTZ DEFAULT NULL,
    p_end_ts TIMESTAMPTZ DEFAULT NULL,
    p_type TEXT DEFAULT NULL,
    p_wallet_id UUID DEFAULT NULL,
    p_category_id UUID DEFAULT NULL,
    p_search_escaped TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'count', COUNT(*)::BIGINT,
        'total_income', COALESCE(SUM(t.amount) FILTER (WHERE t.type = 'income'), 0)::BIGINT,
        'total_expense', COALESCE(SUM(t.amount) FILTER (WHERE t.type = 'expense'), 0)::BIGINT
    )
    FROM public.transactions t
    WHERE t.user_id = p_user_id
      AND t.deleted_at IS NULL
      AND (p_start_ts IS NULL OR t.transaction_date >= p_start_ts)
      AND (p_end_ts IS NULL OR t.transaction_date < p_end_ts)
      AND (p_type IS NULL OR t.type = p_type)
      AND (p_wallet_id IS NULL OR t.wallet_id = p_wallet_id)
      AND (p_category_id IS NULL OR t.category_id = p_category_id)
      AND (
          p_search_escaped IS NULL
          OR p_search_escaped = ''
          OR t.description ILIKE ('%' || p_search_escaped || '%') ESCAPE '\'
      );
$$;

-- ============================================================================
-- 6. Comprehensive Hardening of ALL Application SECURITY DEFINER Functions in public
-- ============================================================================
DO $$
DECLARE
    r RECORD;
    v_sig TEXT;
BEGIN
    FOR r IN
        SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid) AS args
        FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.prosecdef = true
          AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.objid = p.oid
                AND d.deptype = 'e'
          )
    LOOP
        v_sig := format('public.%I(%s)', r.proname, r.args);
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
