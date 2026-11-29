-- 006_add_personal_wallets_and_transfer.sql
-- Add 6 personal wallets (BCA, SeaBank, ShopeePay, GoPay, DANA, OVO)
-- and atomic transfer_between_wallets RPC

-- 1. Idempotently add 6 personal wallets for the owner user
DO $$
DECLARE
    v_user_id UUID;
BEGIN
    SELECT id INTO v_user_id
    FROM public.users
    WHERE telegram_chat_id = 1743116200
       OR phone_number = '6285236020003'
    LIMIT 1;

    IF v_user_id IS NOT NULL THEN
        INSERT INTO public.wallets (user_id, name, slug, type, initial_balance, current_balance)
        VALUES
            (v_user_id, 'BCA', 'bca', 'bank', 0, 0),
            (v_user_id, 'SeaBank', 'seabank', 'bank', 0, 0),
            (v_user_id, 'ShopeePay', 'shopeepay', 'ewallet', 0, 0),
            (v_user_id, 'GoPay', 'gopay', 'ewallet', 0, 0),
            (v_user_id, 'DANA', 'dana', 'ewallet', 0, 0),
            (v_user_id, 'OVO', 'ovo', 'ewallet', 0, 0)
        ON CONFLICT (user_id, slug) DO NOTHING;
    END IF;
END $$;

-- 2. Atomic transfer/top-up between two wallets (excluded from income/expense summaries)
CREATE OR REPLACE FUNCTION transfer_between_wallets(
    p_user_id UUID,
    p_from_wallet_id UUID,
    p_to_wallet_id UUID,
    p_amount BIGINT,
    p_admin_fee BIGINT DEFAULT 0,
    p_description TEXT DEFAULT 'Transfer antar dompet',
    p_source TEXT DEFAULT 'whatsapp',
    p_external_message_id VARCHAR DEFAULT NULL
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

    -- Idempotency check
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

    -- Lock both wallets in deterministic UUID order to avoid deadlocks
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
        external_message_id
    )
    VALUES (
        p_user_id,
        v_from_wallet.id,
        v_cat_lainnya_id,
        'transfer',
        p_amount,
        COALESCE(NULLIF(TRIM(p_description), ''), 'Transfer ' || v_from_wallet.name || ' -> ' || v_to_wallet.name),
        v_source,
        p_external_message_id
    )
    RETURNING id INTO v_tx_id;

    -- Record optional admin fee as an expense in Biaya Admin / Tagihan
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
            external_message_id
        )
        VALUES (
            p_user_id,
            v_from_wallet.id,
            COALESCE(v_cat_tagihan_id, v_cat_lainnya_id),
            'expense',
            v_fee,
            'Biaya admin transfer ' || v_from_wallet.name || ' -> ' || v_to_wallet.name,
            v_source,
            CASE WHEN p_external_message_id IS NOT NULL THEN p_external_message_id || '_fee' ELSE NULL END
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
        'total_balance', v_total_balance
    );
END;
$$;
