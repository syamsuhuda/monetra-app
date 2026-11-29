-- 013_transactions_edit_delete_rpc.sql
-- Adds composite indexes for monthly transaction filtering/search and atomic edit/delete RPCs.

-- 1. Composite indexes for fast monthly queries & wallet filters
CREATE INDEX IF NOT EXISTS idx_transactions_user_txdate_desc
    ON public.transactions (user_id, transaction_date DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_user_wallet_txdate_desc
    ON public.transactions (user_id, wallet_id, transaction_date DESC)
    WHERE deleted_at IS NULL;

-- Optional destination wallet reference for transfers
ALTER TABLE public.transactions
    ADD COLUMN IF NOT EXISTS to_wallet_id UUID REFERENCES public.wallets(id);

-- 2. Atomic update RPC (supports expense/income balance rollback & re-apply, protects transfer/adjustment)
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
SET search_path = public
AS $$
DECLARE
    v_tx RECORD;
    v_old_wallet RECORD;
    v_new_wallet RECORD;
    v_updated_tx RECORD;
    v_clean_desc TEXT;
    v_target_category_id UUID;
    v_old_delta BIGINT;
    v_new_delta BIGINT;
    v_updated_wallets JSONB;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Nominal transaksi harus lebih dari 0';
    END IF;

    IF p_type NOT IN ('expense', 'income', 'transfer') THEN
        RAISE EXCEPTION 'Tipe transaksi tidak valid: %', p_type;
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

    -- Verify target wallet ownership
    IF NOT EXISTS (
        SELECT 1
        FROM public.wallets
        WHERE id = p_wallet_id
          AND user_id = p_user_id
          AND is_archived = false
    ) THEN
        RAISE EXCEPTION 'Dompet tujuan tidak ditemukan';
    END IF;

    -- Verify category exists and is accessible (fallback to existing category_id if NULL)
    v_target_category_id := COALESCE(p_category_id, v_tx.category_id);
    IF NOT EXISTS (
        SELECT 1
        FROM public.categories
        WHERE id = v_target_category_id
          AND (user_id IS NULL OR user_id = p_user_id)
    ) THEN
        RAISE EXCEPTION 'Kategori tidak ditemukan';
    END IF;

    -- Accounting protection for transfer & system adjustment transactions
    IF v_tx.type IN ('transfer', 'adjustment') THEN
        IF p_amount <> v_tx.amount
           OR p_wallet_id <> v_tx.wallet_id
           OR p_type <> v_tx.type THEN
            RAISE EXCEPTION 'TRANSFER_EDIT_UNSUPPORTED';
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

    -- Lock old and new wallets in deterministic order to avoid deadlocks
    PERFORM 1
    FROM public.wallets
    WHERE id IN (v_tx.wallet_id, p_wallet_id)
      AND user_id = p_user_id
      AND is_archived = false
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

-- 3. Atomic delete RPC (rolls back expense, income, adjustment, and transfer balances)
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
    v_updated_wallets JSONB;
BEGIN
    SELECT id, user_id, wallet_id, to_wallet_id, type, amount, description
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
        v_to_wallet_id := v_tx.to_wallet_id;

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
            IF v_tx.description LIKE '%(+%' THEN
                UPDATE public.wallets
                SET current_balance = current_balance - v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            ELSE
                UPDATE public.wallets
                SET current_balance = current_balance + v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            END IF;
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
