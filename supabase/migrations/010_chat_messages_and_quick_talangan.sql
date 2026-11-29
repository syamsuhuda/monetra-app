-- 010_chat_messages_and_quick_talangan.sql
-- Adds chat_messages table for multi-turn Gemini Agent memory
-- and record_quick_talangan RPC for ad-hoc lending without a receipt photo.

-- 1. Chat messages table (multi-turn conversation memory)
CREATE TABLE IF NOT EXISTS public.chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'model')),
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_user_created
    ON public.chat_messages (user_id, created_at DESC);

ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "chat_messages_own" ON public.chat_messages;
CREATE POLICY "chat_messages_own" ON public.chat_messages
    FOR ALL USING (auth.uid() = user_id);

-- 2. RPC: record_quick_talangan (ad-hoc lending without a receipt photo)
CREATE OR REPLACE FUNCTION record_quick_talangan(
    p_user_id UUID,
    p_wallet_id UUID,
    p_debtor_name TEXT,
    p_amount BIGINT,
    p_description TEXT,
    p_source TEXT DEFAULT 'telegram',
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
    v_cat_lainnya_id UUID;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_tx_id UUID;
    v_rcvb_id UUID;
    v_tx_date TIMESTAMPTZ;
    v_clean_debtor TEXT;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Talangan amount must be greater than 0';
    END IF;

    v_clean_debtor := TRIM(COALESCE(p_debtor_name, ''));
    IF v_clean_debtor = '' THEN
        RAISE EXCEPTION 'Debtor name is required';
    END IF;

    v_tx_date := COALESCE(p_transaction_date, NOW());

    IF p_external_message_id IS NOT NULL THEN
        SELECT id INTO v_existing_id
        FROM public.transactions
        WHERE external_message_id = p_external_message_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object('duplicate', true, 'transaction_id', v_existing_id);
        END IF;
    END IF;

    SELECT id, name, current_balance INTO v_wallet
    FROM public.wallets
    WHERE id = p_wallet_id AND user_id = p_user_id AND is_archived = false
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Wallet not found or archived';
    END IF;

    SELECT id INTO v_cat_lainnya_id
    FROM public.categories
    WHERE user_id IS NULL AND type = 'expense' AND slug = 'lainnya'
    LIMIT 1;

    v_new_balance := v_wallet.current_balance - p_amount;
    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
    )
    VALUES (
        p_user_id, v_wallet.id, v_cat_lainnya_id, 'talangan', p_amount,
        'Talangan ' || v_clean_debtor || ': ' || TRIM(p_description),
        COALESCE(p_source, 'telegram'), p_external_message_id, v_tx_date
    )
    RETURNING id INTO v_tx_id;

    INSERT INTO public.receivables (
        user_id, debtor_name, debtor_name_normalized, merchant, items_summary,
        total_amount, paid_amount, status, wallet_id, occurred_at
    )
    VALUES (
        p_user_id, v_clean_debtor, LOWER(v_clean_debtor), TRIM(p_description), TRIM(p_description),
        p_amount, 0, 'unpaid', v_wallet.id, v_tx_date
    )
    RETURNING id INTO v_rcvb_id;

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'duplicate', false,
        'transaction_id', v_tx_id,
        'receivable_id', v_rcvb_id,
        'debtor_name', v_clean_debtor,
        'amount', p_amount,
        'description', TRIM(p_description),
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;
