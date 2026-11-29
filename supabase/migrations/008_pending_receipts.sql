-- 008_pending_receipts.sql
-- Receipt & payment proof OCR draft table (Option B: Preview, Quick Edit, Confirm)
-- and atomic confirm_pending_receipt RPC

-- 1. Pending receipts table
CREATE TABLE IF NOT EXISTS public.pending_receipts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    external_message_id TEXT NOT NULL UNIQUE,
    merchant TEXT NOT NULL,
    description TEXT NOT NULL,
    amount NUMERIC(15, 2) NOT NULL CHECK (amount > 0),
    type TEXT NOT NULL DEFAULT 'expense' CHECK (type IN ('expense', 'income')),
    category_id UUID REFERENCES public.categories(id),
    wallet_id UUID REFERENCES public.wallets(id),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    payment_hint TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours')
);

CREATE INDEX IF NOT EXISTS idx_pending_receipts_user_status
    ON public.pending_receipts (user_id, status);

CREATE INDEX IF NOT EXISTS idx_pending_receipts_expires_at
    ON public.pending_receipts (expires_at);

ALTER TABLE public.pending_receipts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "pending_receipts_own" ON public.pending_receipts;
CREATE POLICY "pending_receipts_own" ON public.pending_receipts
    FOR ALL USING (auth.uid() = user_id);

-- 2. Atomic confirm_pending_receipt RPC
CREATE OR REPLACE FUNCTION confirm_pending_receipt(
    p_user_id UUID,
    p_draft_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_draft RECORD;
    v_wallet RECORD;
    v_category RECORD;
    v_amount BIGINT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_tx_id UUID;
    v_ext_id VARCHAR(128);
BEGIN
    -- Lock draft row
    SELECT id, user_id, merchant, description, amount, type, category_id, wallet_id, occurred_at, status
    INTO v_draft
    FROM public.pending_receipts
    WHERE id = p_draft_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'confirmed', false,
            'code', 'NOT_FOUND',
            'message', 'Draft struk tidak ditemukan.'
        );
    END IF;

    IF v_draft.status <> 'pending' THEN
        RETURN jsonb_build_object(
            'confirmed', false,
            'code', 'ALREADY_PROCESSED',
            'status', v_draft.status,
            'message', CASE
                WHEN v_draft.status = 'confirmed' THEN 'Struk ini sudah dikonfirmasi sebelumnya.'
                ELSE 'Struk ini sudah dibatalkan sebelumnya.'
            END
        );
    END IF;

    v_amount := ROUND(v_draft.amount)::BIGINT;
    IF v_amount <= 0 THEN
        RETURN jsonb_build_object(
            'confirmed', false,
            'code', 'INVALID_AMOUNT',
            'message', 'Nominal struk harus lebih dari 0.'
        );
    END IF;

    -- Resolve & lock wallet
    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance
        INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id
          AND user_id = p_user_id
          AND is_archived = false
        FOR UPDATE;
    END IF;

    IF v_wallet.id IS NULL THEN
        SELECT id, name, current_balance
        INTO v_wallet
        FROM public.wallets
        WHERE user_id = p_user_id
          AND is_archived = false
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE;
    END IF;

    IF v_wallet.id IS NULL THEN
        RETURN jsonb_build_object(
            'confirmed', false,
            'code', 'WALLET_NOT_FOUND',
            'message', 'Dompet aktif tidak ditemukan.'
        );
    END IF;

    -- Resolve category (fallback to 'lainnya' / 'lainnya-in')
    IF v_draft.category_id IS NOT NULL THEN
        SELECT id, name, icon
        INTO v_category
        FROM public.categories
        WHERE id = v_draft.category_id;
    END IF;

    IF v_category.id IS NULL THEN
        SELECT id, name, icon
        INTO v_category
        FROM public.categories
        WHERE user_id IS NULL
          AND type = v_draft.type
          AND slug = CASE WHEN v_draft.type = 'income' THEN 'lainnya-in' ELSE 'lainnya' END
        LIMIT 1;
    END IF;

    IF v_draft.type = 'expense' THEN
        v_new_balance := v_wallet.current_balance - v_amount;
    ELSE
        v_new_balance := v_wallet.current_balance + v_amount;
    END IF;

    UPDATE public.wallets
    SET current_balance = v_new_balance
    WHERE id = v_wallet.id;

    v_ext_id := 'tg_rcpt_' || p_draft_id::text;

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
        v_category.id,
        v_draft.type,
        v_amount,
        TRIM(v_draft.description),
        'telegram',
        v_ext_id,
        v_draft.occurred_at
    )
    RETURNING id INTO v_tx_id;

    UPDATE public.pending_receipts
    SET status = 'confirmed'
    WHERE id = p_draft_id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'confirmed', true,
        'transaction_id', v_tx_id,
        'type', v_draft.type,
        'amount', v_amount,
        'description', v_draft.description,
        'transaction_date', v_draft.occurred_at,
        'category_name', COALESCE(v_category.name, 'Lainnya'),
        'category_icon', COALESCE(v_category.icon, '📌'),
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;
