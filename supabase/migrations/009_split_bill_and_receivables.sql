-- 009_split_bill_and_receivables.sql
-- Adds Split Bill support on pending_receipts, receivables table,
-- 'talangan'/'pelunasan' transaction types, and 3 ACID RPCs.

-- 1. Upgrade public.pending_receipts
ALTER TABLE public.pending_receipts
    ADD COLUMN IF NOT EXISTS subtotal NUMERIC(15, 2),
    ADD COLUMN IF NOT EXISTS extra_amount NUMERIC(15, 2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS split_json JSONB,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$
DECLARE
    v_constraint_name TEXT;
BEGIN
    FOR v_constraint_name IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.pending_receipts'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%status%'
    LOOP
        EXECUTE format(
            'ALTER TABLE public.pending_receipts DROP CONSTRAINT IF EXISTS %I',
            v_constraint_name
        );
    END LOOP;

    ALTER TABLE public.pending_receipts
        ADD CONSTRAINT pending_receipts_status_check
        CHECK (status IN ('pending', 'awaiting_split', 'split_ready', 'confirmed', 'cancelled'));
END $$;

-- 2. Upgrade public.transactions.type to allow 'talangan' and 'pelunasan'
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

-- 3. Create public.receivables table
CREATE TABLE IF NOT EXISTS public.receivables (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    debtor_name TEXT NOT NULL,
    debtor_name_normalized TEXT NOT NULL,
    merchant TEXT NOT NULL,
    items_summary TEXT,
    total_amount NUMERIC(15, 2) NOT NULL CHECK (total_amount > 0),
    paid_amount NUMERIC(15, 2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
    status TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'partial', 'paid', 'cancelled')),
    wallet_id UUID REFERENCES public.wallets(id),
    receipt_draft_id UUID REFERENCES public.pending_receipts(id),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    settled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_receivables_user_status
    ON public.receivables (user_id, status);

CREATE INDEX IF NOT EXISTS idx_receivables_user_debtor
    ON public.receivables (user_id, debtor_name_normalized);

ALTER TABLE public.receivables ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "receivables_own" ON public.receivables;
CREATE POLICY "receivables_own" ON public.receivables
    FOR ALL USING (auth.uid() = user_id);

-- 4. RPC: confirm_split_self_only (record only user's own portion as expense)
CREATE OR REPLACE FUNCTION confirm_split_self_only(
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
    v_my_amount BIGINT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_tx_id UUID;
    v_desc TEXT;
BEGIN
    SELECT id, user_id, merchant, description, category_id, wallet_id, occurred_at, status, split_json
    INTO v_draft
    FROM public.pending_receipts
    WHERE id = p_draft_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk tidak ditemukan.');
    END IF;

    IF v_draft.status NOT IN ('split_ready', 'pending') THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk ini sudah dikonfirmasi atau dibatalkan.');
    END IF;

    v_my_amount := ROUND(COALESCE((v_draft.split_json->>'my_total')::NUMERIC, 0))::BIGINT;
    IF v_my_amount <= 0 THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Porsi Saya bernilai Rp0, tidak ada pengeluaran untuk dicatat.');
    END IF;

    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id AND user_id = p_user_id AND is_archived = false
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
        RETURN jsonb_build_object('confirmed', false, 'message', 'Dompet aktif tidak ditemukan.');
    END IF;

    SELECT id, name, icon INTO v_category
    FROM public.categories
    WHERE id = v_draft.category_id;

    IF v_category.id IS NULL THEN
        SELECT id, name, icon INTO v_category
        FROM public.categories
        WHERE user_id IS NULL AND type = 'expense' AND slug = 'lainnya'
        LIMIT 1;
    END IF;

    v_new_balance := v_wallet.current_balance - v_my_amount;
    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    v_desc := v_draft.merchant || ' (Porsi Saya - Split Bill)';

    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
    )
    VALUES (
        p_user_id, v_wallet.id, v_category.id, 'expense', v_my_amount, v_desc, 'telegram', 'tg_rcpt_self_' || p_draft_id::text, v_draft.occurred_at
    )
    RETURNING id INTO v_tx_id;

    UPDATE public.pending_receipts
    SET status = 'confirmed', updated_at = NOW()
    WHERE id = p_draft_id;

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'confirmed', true,
        'transaction_id', v_tx_id,
        'amount', v_my_amount,
        'description', v_desc,
        'transaction_date', v_draft.occurred_at,
        'category_name', COALESCE(v_category.name, 'Lainnya'),
        'category_icon', COALESCE(v_category.icon, '📌'),
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

-- 5. RPC: confirm_split_talangan (pay full grand_total, record self expense + talangan + receivables)
CREATE OR REPLACE FUNCTION confirm_split_talangan(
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
    v_cat_lainnya_id UUID;
    v_grand_total BIGINT;
    v_my_amount BIGINT;
    v_others_total BIGINT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_my_tx_id UUID;
    v_tal_tx_id UUID;
    v_friend JSONB;
    v_friend_names TEXT := '';
    v_rcvb_count INT := 0;
BEGIN
    SELECT id, user_id, merchant, amount, category_id, wallet_id, occurred_at, status, split_json
    INTO v_draft
    FROM public.pending_receipts
    WHERE id = p_draft_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk tidak ditemukan.');
    END IF;

    IF v_draft.status <> 'split_ready' THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk ini sudah dikonfirmasi atau belum di-split.');
    END IF;

    v_grand_total := ROUND(v_draft.amount)::BIGINT;
    v_my_amount := ROUND(COALESCE((v_draft.split_json->>'my_total')::NUMERIC, 0))::BIGINT;
    v_others_total := GREATEST(v_grand_total - v_my_amount, 0);

    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id AND user_id = p_user_id AND is_archived = false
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
        RETURN jsonb_build_object('confirmed', false, 'message', 'Dompet aktif tidak ditemukan.');
    END IF;

    SELECT id, name, icon INTO v_category
    FROM public.categories
    WHERE id = v_draft.category_id;

    SELECT id INTO v_cat_lainnya_id
    FROM public.categories
    WHERE user_id IS NULL AND type = 'expense' AND slug = 'lainnya'
    LIMIT 1;

    -- Deduct full grand_total from wallet
    v_new_balance := v_wallet.current_balance - v_grand_total;
    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    -- Record user's own portion as expense
    IF v_my_amount > 0 THEN
        INSERT INTO public.transactions (
            user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
        )
        VALUES (
            p_user_id, v_wallet.id, COALESCE(v_category.id, v_cat_lainnya_id), 'expense', v_my_amount,
            v_draft.merchant || ' (Porsi Saya)', 'telegram', 'tg_rcpt_my_' || p_draft_id::text, v_draft.occurred_at
        )
        RETURNING id INTO v_my_tx_id;
    END IF;

    -- Insert 1 receivable row per friend
    FOR v_friend IN SELECT * FROM jsonb_array_elements(COALESCE(v_draft.split_json->'friends', '[]'::jsonb))
    LOOP
        IF ROUND((v_friend->>'final_amount')::NUMERIC) > 0 THEN
            INSERT INTO public.receivables (
                user_id, debtor_name, debtor_name_normalized, merchant, items_summary,
                total_amount, paid_amount, status, wallet_id, receipt_draft_id, occurred_at
            )
            VALUES (
                p_user_id,
                TRIM(v_friend->>'name'),
                LOWER(TRIM(v_friend->>'name')),
                v_draft.merchant,
                v_friend->>'items_summary',
                ROUND((v_friend->>'final_amount')::NUMERIC),
                0,
                'unpaid',
                v_wallet.id,
                p_draft_id,
                v_draft.occurred_at
            );

            IF v_friend_names <> '' THEN
                v_friend_names := v_friend_names || ', ';
            END IF;
            v_friend_names := v_friend_names || TRIM(v_friend->>'name');
            v_rcvb_count := v_rcvb_count + 1;
        END IF;
    END LOOP;

    -- Record talangan transaction (excluded from expense/income summary)
    IF v_others_total > 0 THEN
        INSERT INTO public.transactions (
            user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
        )
        VALUES (
            p_user_id, v_wallet.id, COALESCE(v_cat_lainnya_id, v_category.id), 'talangan', v_others_total,
            'Talangan ' || v_draft.merchant || CASE WHEN v_friend_names <> '' THEN ' (' || v_friend_names || ')' ELSE '' END,
            'telegram', 'tg_rcpt_tal_' || p_draft_id::text, v_draft.occurred_at
        )
        RETURNING id INTO v_tal_tx_id;
    END IF;

    UPDATE public.pending_receipts
    SET status = 'confirmed', updated_at = NOW()
    WHERE id = p_draft_id;

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

    RETURN jsonb_build_object(
        'confirmed', true,
        'my_tx_id', v_my_tx_id,
        'talangan_tx_id', v_tal_tx_id,
        'grand_total', v_grand_total,
        'my_amount', v_my_amount,
        'others_total', v_others_total,
        'receivables_count', v_rcvb_count,
        'friend_names', v_friend_names,
        'merchant', v_draft.merchant,
        'wallet_name', v_wallet.name,
        'wallet_balance', v_new_balance,
        'total_balance', v_total_balance
    );
END;
$$;

-- 6. RPC: settle_receivable (FIFO by debtor name or by specific receivable_id)
CREATE OR REPLACE FUNCTION settle_receivable(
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
AS $$
DECLARE
    v_existing_tx_id UUID;
    v_rcvb RECORD;
    v_wallet RECORD;
    v_cat_lainnya_id UUID;
    v_remaining_to_apply NUMERIC;
    v_row_owed NUMERIC;
    v_pay_now NUMERIC;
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
            UPDATE public.receivables
            SET paid_amount = paid_amount + v_pay_now,
                status = CASE WHEN paid_amount + v_pay_now >= total_amount THEN 'paid' ELSE 'partial' END,
                settled_at = CASE WHEN paid_amount + v_pay_now >= total_amount THEN NOW() ELSE settled_at END
            WHERE id = v_rcvb.id;

            v_total_paid_now := v_total_paid_now + ROUND(v_pay_now)::BIGINT;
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
