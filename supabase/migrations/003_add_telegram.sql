-- 003_add_telegram.sql
-- Add Telegram Bot API channel support alongside WhatsApp Cloud API

-- 1. Add telegram_chat_id to public.users
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS telegram_chat_id BIGINT UNIQUE;

CREATE INDEX IF NOT EXISTS idx_users_telegram_chat_id
    ON public.users (telegram_chat_id)
    WHERE telegram_chat_id IS NOT NULL;

-- 2. Safely update CHECK constraint on public.transactions.source to allow 'telegram'
DO $$
DECLARE
    v_constraint_name TEXT;
BEGIN
    FOR v_constraint_name IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.transactions'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%source%'
    LOOP
        EXECUTE format(
            'ALTER TABLE public.transactions DROP CONSTRAINT IF EXISTS %I',
            v_constraint_name
        );
    END LOOP;

    ALTER TABLE public.transactions
        ADD CONSTRAINT transactions_source_check
        CHECK (source IN ('whatsapp', 'telegram', 'web', 'mobile'));
END $$;

-- 3. Ensure record_transaction RPC explicitly accepts 'telegram' source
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
    v_source TEXT;
BEGIN
    IF p_type NOT IN ('expense', 'income', 'transfer') THEN
        RAISE EXCEPTION 'Invalid transaction type: %', p_type;
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Transaction amount must be greater than 0';
    END IF;

    v_source := COALESCE(p_source, 'whatsapp');
    IF v_source NOT IN ('whatsapp', 'telegram', 'web', 'mobile') THEN
        RAISE EXCEPTION 'Invalid transaction source: %', v_source;
    END IF;

    -- Idempotency check on external_message_id (Meta wamid or tg_<chatId>_<msgId>)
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
        v_source,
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

-- 4. Contoh query SQL untuk menautkan telegram_chat_id ke user yang sudah ada di public.users:
-- UPDATE public.users
-- SET telegram_chat_id = 123456789
-- WHERE phone_number = '6281234567890';
--
-- Atau jika ingin membuat user baru khusus Telegram terlebih dahulu (tanpa nomor WA asli):
-- INSERT INTO public.users (phone_number, telegram_chat_id, full_name, currency, timezone)
-- VALUES ('tg_123456789', 123456789, 'Owner Telegram', 'IDR', 'Asia/Jakarta')
-- ON CONFLICT (telegram_chat_id) DO NOTHING;
