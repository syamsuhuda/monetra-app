-- 007_batch_edit_reconcile_backdate.sql
-- Adds: backdating (p_transaction_date), edit category/wallet RPCs,
-- wallet balance reconciliation (/setsaldo) with 'adjustment' type,
-- single undo by ID, and batch undo RPC.

-- 1. Allow 'adjustment' in public.transactions.type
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
        CHECK (type IN ('expense', 'income', 'transfer', 'adjustment'));
END $$;

-- 2. Update record_transaction to support p_transaction_date (backdating)
CREATE OR REPLACE FUNCTION record_transaction(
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
AS $$
DECLARE
    v_existing_id UUID;
    v_wallet RECORD;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_tx_id UUID;
    v_source TEXT;
    v_tx_date TIMESTAMPTZ;
BEGIN
    IF p_type NOT IN ('expense', 'income', 'transfer', 'adjustment') THEN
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

    IF p_type = 'expense' THEN
        v_new_balance := v_wallet.current_balance - p_amount;
    ELSIF p_type = 'income' THEN
        v_new_balance := v_wallet.current_balance + p_amount;
    ELSE
        v_new_balance := v_wallet.current_balance;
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

-- 3. Update transfer_between_wallets to support p_transaction_date (backdating)
CREATE OR REPLACE FUNCTION transfer_between_wallets(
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

-- 4. Update transaction category atomically
CREATE OR REPLACE FUNCTION update_transaction_category(
    p_user_id UUID,
    p_transaction_id UUID,
    p_category_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_tx RECORD;
    v_cat RECORD;
    v_wallet RECORD;
    v_total_balance BIGINT;
BEGIN
    SELECT id, wallet_id, type, amount, description, transaction_date
    INTO v_tx
    FROM public.transactions
    WHERE id = p_transaction_id
      AND user_id = p_user_id
      AND deleted_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'updated', false,
            'message', 'Transaksi tidak ditemukan atau sudah dibatalkan.'
        );
    END IF;

    SELECT id, name, slug, icon, type
    INTO v_cat
    FROM public.categories
    WHERE id = p_category_id
      AND (user_id = p_user_id OR user_id IS NULL);

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'updated', false,
            'message', 'Kategori tidak ditemukan.'
        );
    END IF;

    UPDATE public.transactions
    SET category_id = v_cat.id
    WHERE id = v_tx.id;

    SELECT name, current_balance INTO v_wallet
    FROM public.wallets
    WHERE id = v_tx.wallet_id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'updated', true,
        'transaction_id', v_tx.id,
        'type', v_tx.type,
        'amount', v_tx.amount,
        'description', v_tx.description,
        'transaction_date', v_tx.transaction_date,
        'wallet_name', v_wallet.name,
        'wallet_balance', v_wallet.current_balance,
        'total_balance', v_total_balance,
        'category_id', v_cat.id,
        'category_name', v_cat.name,
        'category_icon', v_cat.icon
    );
END;
$$;

-- 5. Update transaction wallet atomically with dual-wallet row locks
CREATE OR REPLACE FUNCTION update_transaction_wallet(
    p_user_id UUID,
    p_transaction_id UUID,
    p_new_wallet_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_tx RECORD;
    v_old_wallet RECORD;
    v_new_wallet RECORD;
    v_cat RECORD;
    v_old_new_balance BIGINT;
    v_new_new_balance BIGINT;
    v_total_balance BIGINT;
BEGIN
    SELECT id, wallet_id, category_id, type, amount, description, transaction_date
    INTO v_tx
    FROM public.transactions
    WHERE id = p_transaction_id
      AND user_id = p_user_id
      AND deleted_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'updated', false,
            'message', 'Transaksi tidak ditemukan atau sudah dibatalkan.'
        );
    END IF;

    IF v_tx.type NOT IN ('expense', 'income') THEN
        RETURN jsonb_build_object(
            'updated', false,
            'message', 'Transaksi tipe transfer atau penyesuaian tidak mendukung ganti dompet.'
        );
    END IF;

    IF v_tx.wallet_id = p_new_wallet_id THEN
        SELECT id, name, current_balance INTO v_new_wallet
        FROM public.wallets
        WHERE id = p_new_wallet_id;

        SELECT name, icon INTO v_cat
        FROM public.categories
        WHERE id = v_tx.category_id;

        SELECT COALESCE(SUM(current_balance), 0)
        INTO v_total_balance
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false;

        RETURN jsonb_build_object(
            'updated', true,
            'transaction_id', v_tx.id,
            'type', v_tx.type,
            'amount', v_tx.amount,
            'description', v_tx.description,
            'transaction_date', v_tx.transaction_date,
            'wallet_name', v_new_wallet.name,
            'wallet_balance', v_new_wallet.current_balance,
            'total_balance', v_total_balance,
            'category_name', v_cat.name,
            'category_icon', v_cat.icon
        );
    END IF;

    -- Lock both wallets in deterministic UUID order
    IF v_tx.wallet_id < p_new_wallet_id THEN
        PERFORM 1 FROM public.wallets
        WHERE id IN (v_tx.wallet_id, p_new_wallet_id)
          AND user_id = p_user_id
          AND is_archived = false
        ORDER BY id ASC
        FOR UPDATE;
    ELSE
        PERFORM 1 FROM public.wallets
        WHERE id IN (p_new_wallet_id, v_tx.wallet_id)
          AND user_id = p_user_id
          AND is_archived = false
        ORDER BY id ASC
        FOR UPDATE;
    END IF;

    SELECT id, name, current_balance INTO v_old_wallet
    FROM public.wallets
    WHERE id = v_tx.wallet_id AND user_id = p_user_id;

    SELECT id, name, current_balance INTO v_new_wallet
    FROM public.wallets
    WHERE id = p_new_wallet_id AND user_id = p_user_id AND is_archived = false;

    IF v_new_wallet.id IS NULL THEN
        RETURN jsonb_build_object(
            'updated', false,
            'message', 'Dompet tujuan tidak ditemukan atau diarsipkan.'
        );
    END IF;

    IF v_tx.type = 'expense' THEN
        v_old_new_balance := v_old_wallet.current_balance + v_tx.amount;
        v_new_new_balance := v_new_wallet.current_balance - v_tx.amount;
    ELSE
        v_old_new_balance := v_old_wallet.current_balance - v_tx.amount;
        v_new_new_balance := v_new_wallet.current_balance + v_tx.amount;
    END IF;

    UPDATE public.wallets SET current_balance = v_old_new_balance WHERE id = v_old_wallet.id;
    UPDATE public.wallets SET current_balance = v_new_new_balance WHERE id = v_new_wallet.id;

    UPDATE public.transactions
    SET wallet_id = v_new_wallet.id
    WHERE id = v_tx.id;

    SELECT name, icon INTO v_cat
    FROM public.categories
    WHERE id = v_tx.category_id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'updated', true,
        'transaction_id', v_tx.id,
        'type', v_tx.type,
        'amount', v_tx.amount,
        'description', v_tx.description,
        'transaction_date', v_tx.transaction_date,
        'wallet_name', v_new_wallet.name,
        'wallet_balance', v_new_new_balance,
        'total_balance', v_total_balance,
        'category_name', v_cat.name,
        'category_icon', v_cat.icon
    );
END;
$$;

-- 6. Reconcile wallet balance (/setsaldo) atomically
CREATE OR REPLACE FUNCTION reconcile_wallet_balance(
    p_user_id UUID,
    p_wallet_id UUID,
    p_target_balance BIGINT,
    p_external_message_id VARCHAR DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_existing_id UUID;
    v_wallet RECORD;
    v_diff BIGINT;
    v_cat_id UUID;
    v_tx_id UUID;
    v_total_balance BIGINT;
    v_desc TEXT;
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
    SET current_balance = p_target_balance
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
        description,
        source,
        external_message_id
    )
    VALUES (
        p_user_id,
        v_wallet.id,
        v_cat_id,
        'adjustment',
        ABS(v_diff),
        v_desc,
        'telegram',
        p_external_message_id
    )
    RETURNING id INTO v_tx_id;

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

-- 7. Undo a specific transaction by ID (supports expense, income, and adjustment)
CREATE OR REPLACE FUNCTION undo_transaction_by_id(
    p_user_id UUID,
    p_transaction_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_tx RECORD;
    v_wallet RECORD;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
BEGIN
    SELECT id, wallet_id, type, amount, description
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
        IF v_tx.description LIKE '%(+%' THEN
            v_new_balance := v_wallet.current_balance - v_tx.amount;
        ELSE
            v_new_balance := v_wallet.current_balance + v_tx.amount;
        END IF;
    ELSE
        v_new_balance := v_wallet.current_balance;
    END IF;

    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;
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

-- 8. Undo a batch of transactions by external_message_id prefix (e.g. tg_<chatId>_<msgId>_)
CREATE OR REPLACE FUNCTION undo_transactions_batch(
    p_user_id UUID,
    p_external_id_prefix VARCHAR
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_tx RECORD;
    v_undone_count INT := 0;
    v_total_balance BIGINT;
BEGIN
    -- Lock all matching active transactions and their wallets
    FOR v_tx IN
        SELECT id, wallet_id, type, amount, description
        FROM public.transactions
        WHERE user_id = p_user_id
          AND deleted_at IS NULL
          AND external_message_id LIKE p_external_id_prefix || '%'
        ORDER BY created_at DESC
        FOR UPDATE
    LOOP
        UPDATE public.wallets
        SET current_balance = CASE
            WHEN v_tx.type = 'expense' THEN current_balance + v_tx.amount
            WHEN v_tx.type = 'income' THEN current_balance - v_tx.amount
            ELSE current_balance
        END
        WHERE id = v_tx.wallet_id;

        UPDATE public.transactions
        SET deleted_at = now()
        WHERE id = v_tx.id;

        v_undone_count := v_undone_count + 1;
    END LOOP;

    IF v_undone_count = 0 THEN
        RETURN jsonb_build_object(
            'undone', false,
            'undone_count', 0,
            'message', 'Batch transaksi sudah dibatalkan atau tidak ditemukan.'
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
