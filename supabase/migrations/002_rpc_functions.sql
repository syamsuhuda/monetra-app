-- 002_rpc_functions.sql
-- ACID PostgreSQL RPC functions for Phase 1 MVP & Phase 2/3 API-First expansion

-- 1. Record a transaction atomically with external_message_id idempotency & balance update
CREATE OR REPLACE FUNCTION record_transaction(
    p_user_id UUID,
    p_wallet_id UUID,
    p_category_id UUID,
    p_type TEXT,
    p_amount BIGINT,
    p_description TEXT,
    p_source TEXT DEFAULT 'whatsapp',
    p_external_message_id VARCHAR DEFAULT NULL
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
BEGIN
    IF p_type NOT IN ('expense', 'income', 'transfer') THEN
        RAISE EXCEPTION 'Invalid transaction type: %', p_type;
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Transaction amount must be greater than 0';
    END IF;

    -- Idempotency check on external_message_id (Meta wamid)
    IF p_external_message_id IS NOT NULL THEN
        SELECT id INTO v_existing_id
        FROM transactions
        WHERE external_message_id = p_external_message_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'duplicate', true,
                'transaction_id', v_existing_id
            );
        END IF;
    END IF;

    -- Lock target wallet row
    SELECT id, name, current_balance
    INTO v_wallet
    FROM wallets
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

    UPDATE wallets
    SET current_balance = v_new_balance
    WHERE id = v_wallet.id;

    INSERT INTO transactions (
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
        p_category_id,
        p_type,
        p_amount,
        TRIM(p_description),
        COALESCE(p_source, 'whatsapp'),
        p_external_message_id
    )
    RETURNING id INTO v_tx_id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'transaction_id', v_tx_id,
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

-- 2. Undo the latest active transaction atomically
CREATE OR REPLACE FUNCTION undo_last_transaction(
    p_user_id UUID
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
    SELECT id, wallet_id, type, amount, description, transaction_date
    INTO v_tx
    FROM transactions
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'undone', false,
            'message', 'Belum ada transaksi yang dapat dibatalkan.'
        );
    END IF;

    SELECT id, name, current_balance
    INTO v_wallet
    FROM wallets
    WHERE id = v_tx.wallet_id
    FOR UPDATE;

    IF v_tx.type = 'expense' THEN
        v_new_balance := v_wallet.current_balance + v_tx.amount;
    ELSIF v_tx.type = 'income' THEN
        v_new_balance := v_wallet.current_balance - v_tx.amount;
    ELSE
        v_new_balance := v_wallet.current_balance;
    END IF;

    UPDATE wallets
    SET current_balance = v_new_balance
    WHERE id = v_wallet.id;

    UPDATE transactions
    SET deleted_at = now()
    WHERE id = v_tx.id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM wallets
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

-- 3. Period summary (total income, expense, net cashflow, tx count, and 5 latest transactions)
CREATE OR REPLACE FUNCTION get_period_summary(
    p_user_id UUID,
    p_start_ts TIMESTAMPTZ,
    p_end_ts TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_total_income BIGINT := 0;
    v_total_expense BIGINT := 0;
    v_tx_count INT := 0;
    v_recent JSONB;
BEGIN
    SELECT
        COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0),
        COUNT(*)
    INTO v_total_income, v_total_expense, v_tx_count
    FROM transactions
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
      AND transaction_date >= p_start_ts
      AND transaction_date <= p_end_ts;

    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    INTO v_recent
    FROM (
        SELECT
            t.id,
            t.type,
            t.amount,
            t.description,
            t.transaction_date,
            w.name AS wallet_name,
            c.name AS category_name,
            c.icon AS category_icon
        FROM transactions t
        JOIN wallets w ON w.id = t.wallet_id
        JOIN categories c ON c.id = t.category_id
        WHERE t.user_id = p_user_id
          AND t.deleted_at IS NULL
          AND t.transaction_date >= p_start_ts
          AND t.transaction_date <= p_end_ts
        ORDER BY t.transaction_date DESC, t.created_at DESC
        LIMIT 5
    ) AS item;

    RETURN jsonb_build_object(
        'total_income', v_total_income,
        'total_expense', v_total_expense,
        'net_cashflow', v_total_income - v_total_expense,
        'tx_count', v_tx_count,
        'recent_transactions', v_recent
    );
END;
$$;

-- 4. Lightweight keep-alive ping for Supabase free-tier heartbeat
CREATE OR REPLACE FUNCTION keep_alive_ping()
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
AS $$
    SELECT jsonb_build_object(
        'alive', true,
        'server_time', now()
    );
$$;
