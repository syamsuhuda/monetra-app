-- 039_final_signoff_audit_hardening.sql
-- Surgical Final Sign-Off Database Hardening:
-- 1. delete_debt_atomic: block deleting split-bill / quick-talangan receivables
--    linked in public.receivables (prevents Net Worth destruction while keeping
--    canonical lock order debts -> receivables -> wallets and archived-wallet checks).
-- 2. update_transaction_atomic: enforce archived-wallet locks on protected types
--    and validate categories.type = p_type for income/expense updates.
-- 3. record_transaction: restrict to 'expense'/'income' (preventing drift via direct
--    calls with 'transfer'/'adjustment'), validate categories.type = p_type, and
--    explicitly raise WALLET_ARCHIVED when target wallet is archived.
--
-- Idempotent migration: safe to run on production databases with live data.

-- ============================================================================
-- 1. Harden delete_debt_atomic (block talangan/split-bill deletion + lock order)
-- ============================================================================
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

  -- Lock linked legacy receivables row (canonical order: debts -> receivables -> wallets)
  PERFORM 1
  FROM public.receivables
  WHERE id = p_debt_id
    AND user_id::text = p_user_id
  FOR UPDATE;

  IF FOUND THEN
    RAISE EXCEPTION 'TALANGAN_DELETE_UNSUPPORTED';
  END IF;

  IF v_debt.affects_wallet AND v_debt.source_wallet_id IS NOT NULL THEN
    SELECT id, name, current_balance, is_archived
    INTO v_wallet
    FROM public.wallets
    WHERE id = v_debt.source_wallet_id
      AND user_id::text = p_user_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_wallet.is_archived THEN
        RAISE EXCEPTION 'WALLET_ARCHIVED';
      END IF;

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

REVOKE ALL ON FUNCTION public.delete_debt_atomic(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_debt_atomic(TEXT, UUID) TO service_role;

-- ============================================================================
-- 2. Harden update_transaction_atomic (archived wallet lock + category.type check)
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
    v_cat_type TEXT;
    v_old_delta BIGINT;
    v_new_delta BIGINT;
    v_wallet RECORD;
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
    IF v_target_category_id IS NOT NULL THEN
        SELECT type
        INTO v_cat_type
        FROM public.categories
        WHERE id = v_target_category_id
          AND (user_id IS NULL OR user_id = p_user_id);

        IF NOT FOUND THEN
            RAISE EXCEPTION 'CATEGORY_NOT_FOUND';
        END IF;

        IF p_type IN ('expense', 'income') AND v_cat_type IS NOT NULL AND v_cat_type <> p_type THEN
            RAISE EXCEPTION 'CATEGORY_TYPE_MISMATCH';
        END IF;
    END IF;

    -- Accounting protection for transfer, adjustment, talangan, and pelunasan transactions:
    IF v_tx.type IN ('transfer', 'adjustment', 'talangan', 'pelunasan') THEN
        IF p_amount <> v_tx.amount
           OR p_wallet_id <> v_tx.wallet_id
           OR p_type <> v_tx.type THEN
            RAISE EXCEPTION 'TRANSFER_EDIT_UNSUPPORTED';
        END IF;

        SELECT id, is_archived
        INTO v_wallet
        FROM public.wallets
        WHERE id = p_wallet_id
          AND user_id = p_user_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'WALLET_NOT_FOUND';
        END IF;

        IF v_wallet.is_archived THEN
            RAISE EXCEPTION 'WALLET_ARCHIVED';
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

    -- Lock old and new wallets in deterministic order and reject archived wallets atomically
    FOR v_wallet IN
        SELECT id, is_archived
        FROM public.wallets
        WHERE id IN (v_tx.wallet_id, p_wallet_id)
          AND user_id = p_user_id
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        IF v_wallet.is_archived THEN
            RAISE EXCEPTION 'WALLET_ARCHIVED';
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
        FROM public.wallets
        WHERE id = p_wallet_id
          AND user_id = p_user_id
          AND is_archived = false
    ) THEN
        RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    v_old_delta := CASE
        WHEN v_tx.type = 'expense' THEN v_tx.amount
        WHEN v_tx.type = 'income' THEN -v_tx.amount
        ELSE 0
    END;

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

REVOKE ALL ON FUNCTION public.update_transaction_atomic(UUID, UUID, TEXT, BIGINT, TEXT, UUID, UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_transaction_atomic(UUID, UUID, TEXT, BIGINT, TEXT, UUID, UUID, TIMESTAMPTZ) TO service_role;

-- ============================================================================
-- 3. Harden record_transaction (restrict to income/expense + category.type check)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.record_transaction(
    p_user_id UUID,
    p_wallet_id UUID,
    p_category_id UUID,
    p_type TEXT,
    p_amount BIGINT,
    p_description TEXT,
    p_source TEXT DEFAULT 'whatsapp',
    p_external_message_id VARCHAR DEFAULT NULL,
    p_transaction_date TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing_id UUID;
    v_wallet RECORD;
    v_cat_type TEXT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_tx_id UUID;
    v_source TEXT;
    v_tx_date TIMESTAMPTZ;
BEGIN
    IF p_type NOT IN ('expense', 'income') THEN
        RAISE EXCEPTION 'Invalid transaction type: %', p_type;
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Transaction amount must be greater than 0';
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

    IF p_category_id IS NOT NULL THEN
        SELECT type
        INTO v_cat_type
        FROM public.categories
        WHERE id = p_category_id
          AND (user_id IS NULL OR user_id = p_user_id);

        IF NOT FOUND THEN
            RAISE EXCEPTION 'CATEGORY_NOT_FOUND';
        END IF;

        IF v_cat_type IS NOT NULL AND v_cat_type <> p_type THEN
            RAISE EXCEPTION 'CATEGORY_TYPE_MISMATCH';
        END IF;
    END IF;

    SELECT id, name, current_balance, is_archived
    INTO v_wallet
    FROM public.wallets
    WHERE id = p_wallet_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Wallet not found or archived';
    END IF;

    IF v_wallet.is_archived THEN
        RAISE EXCEPTION 'WALLET_ARCHIVED';
    END IF;

    IF p_type = 'expense' THEN
        v_new_balance := v_wallet.current_balance - p_amount;
    ELSE
        v_new_balance := v_wallet.current_balance + p_amount;
    END IF;

    UPDATE public.wallets
    SET current_balance = v_new_balance
    WHERE id = v_wallet.id;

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
        v_wallet.id,
        p_category_id,
        p_type,
        p_amount,
        TRIM(p_description),
        v_source,
        p_external_message_id,
        v_tx_date
    )
    RETURNING id INTO v_tx_id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'transaction_id', v_tx_id,
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance,
        'transaction_date', v_tx_date
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_transaction(UUID, UUID, UUID, TEXT, BIGINT, TEXT, TEXT, VARCHAR, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_transaction(UUID, UUID, UUID, TEXT, BIGINT, TEXT, TEXT, VARCHAR, TIMESTAMPTZ) TO service_role;
