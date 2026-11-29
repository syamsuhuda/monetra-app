-- 018_atomic_debts_and_accounting.sql
-- Adds source_wallet_id & affects_wallet to debts, atomic create/update/delete debt RPCs,
-- and syncs split-bill & quick-talangan receivables into public.debts (affects_wallet = false).

-- 1. Add wallet-tracking columns on public.debts
ALTER TABLE public.debts
  ADD COLUMN IF NOT EXISTS source_wallet_id UUID NULL REFERENCES public.wallets(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS affects_wallet BOOLEAN NOT NULL DEFAULT false;

-- 2. RPC: create_debt_atomic
CREATE OR REPLACE FUNCTION public.create_debt_atomic(
  p_user_id TEXT,
  p_direction TEXT,
  p_counterparty_name TEXT,
  p_total_amount BIGINT,
  p_due_date DATE DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_affects_wallet BOOLEAN DEFAULT false,
  p_source_wallet_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_name TEXT;
  v_wallet RECORD;
  v_new_balance BIGINT;
  v_debt RECORD;
  v_updated_wallet JSONB := NULL;
  v_affects BOOLEAN := COALESCE(p_affects_wallet, false);
BEGIN
  IF p_direction NOT IN ('receivable', 'payable') THEN
    RAISE EXCEPTION 'INVALID_DIRECTION';
  END IF;

  IF p_total_amount IS NULL OR p_total_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  v_clean_name := TRIM(COALESCE(p_counterparty_name, ''));
  IF v_clean_name = '' THEN
    RAISE EXCEPTION 'INVALID_COUNTERPARTY';
  END IF;

  IF v_affects THEN
    IF p_source_wallet_id IS NULL THEN
      RAISE EXCEPTION 'WALLET_REQUIRED';
    END IF;

    SELECT id, name, current_balance
    INTO v_wallet
    FROM public.wallets
    WHERE id = p_source_wallet_id
      AND user_id::text = p_user_id
      AND is_archived = false
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    IF p_direction = 'receivable' THEN
      -- Lending money out reduces wallet balance
      v_new_balance := v_wallet.current_balance - p_total_amount;
    ELSE
      -- Borrowing cash into wallet increases wallet balance
      v_new_balance := v_wallet.current_balance + p_total_amount;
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

  INSERT INTO public.debts (
    user_id,
    direction,
    counterparty_name,
    total_amount,
    paid_amount,
    due_date,
    note,
    status,
    source_wallet_id,
    affects_wallet
  )
  VALUES (
    p_user_id,
    p_direction,
    v_clean_name,
    p_total_amount,
    0,
    p_due_date,
    NULLIF(TRIM(COALESCE(p_note, '')), ''),
    'unpaid',
    CASE WHEN v_affects THEN p_source_wallet_id ELSE NULL END,
    v_affects
  )
  RETURNING * INTO v_debt;

  RETURN jsonb_build_object(
    'debt', to_jsonb(v_debt),
    'updatedWallet', v_updated_wallet
  );
END;
$$;

-- 3. RPC: update_debt_atomic
CREATE OR REPLACE FUNCTION public.update_debt_atomic(
  p_user_id TEXT,
  p_debt_id UUID,
  p_counterparty_name TEXT DEFAULT NULL,
  p_total_amount BIGINT DEFAULT NULL,
  p_due_date DATE DEFAULT NULL,
  p_clear_due_date BOOLEAN DEFAULT false,
  p_note TEXT DEFAULT NULL,
  p_update_note BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_debt RECORD;
  v_wallet RECORD;
  v_next_total BIGINT;
  v_next_name TEXT;
  v_next_status TEXT;
  v_delta BIGINT;
  v_new_balance BIGINT;
  v_updated_debt RECORD;
  v_updated_wallet JSONB := NULL;
BEGIN
  SELECT *
  INTO v_debt
  FROM public.debts
  WHERE id = p_debt_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEBT_NOT_FOUND';
  END IF;

  v_next_total := COALESCE(p_total_amount, v_debt.total_amount);
  IF v_next_total <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  IF v_next_total < v_debt.paid_amount THEN
    RAISE EXCEPTION 'TOTAL_BELOW_PAID';
  END IF;

  v_next_name := CASE
    WHEN p_counterparty_name IS NOT NULL AND TRIM(p_counterparty_name) <> '' THEN TRIM(p_counterparty_name)
    ELSE v_debt.counterparty_name
  END;

  IF v_debt.affects_wallet AND v_debt.source_wallet_id IS NOT NULL AND v_next_total <> v_debt.total_amount THEN
    v_delta := v_next_total - v_debt.total_amount;

    SELECT id, name, current_balance
    INTO v_wallet
    FROM public.wallets
    WHERE id = v_debt.source_wallet_id
      AND user_id::text = p_user_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_debt.direction = 'receivable' THEN
        v_new_balance := v_wallet.current_balance - v_delta;
      ELSE
        v_new_balance := v_wallet.current_balance + v_delta;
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

  v_next_status := CASE
    WHEN v_debt.paid_amount >= v_next_total THEN 'paid'
    WHEN v_debt.paid_amount > 0 THEN 'partial'
    ELSE 'unpaid'
  END;

  UPDATE public.debts
  SET counterparty_name = v_next_name,
      total_amount = v_next_total,
      due_date = CASE
        WHEN p_clear_due_date THEN NULL
        WHEN p_due_date IS NOT NULL THEN p_due_date
        ELSE due_date
      END,
      note = CASE
        WHEN p_update_note THEN NULLIF(TRIM(COALESCE(p_note, '')), '')
        ELSE note
      END,
      status = v_next_status,
      updated_at = now()
  WHERE id = p_debt_id
    AND user_id = p_user_id
  RETURNING * INTO v_updated_debt;

  RETURN jsonb_build_object(
    'debt', to_jsonb(v_updated_debt),
    'updatedWallet', v_updated_wallet
  );
END;
$$;

-- 4. RPC: delete_debt_atomic (blocks paid_amount > 0, rolls back initial wallet impact if paid_amount = 0)
CREATE OR REPLACE FUNCTION public.delete_debt_atomic(
  p_user_id TEXT,
  p_debt_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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

  IF v_debt.affects_wallet AND v_debt.source_wallet_id IS NOT NULL THEN
    SELECT id, name, current_balance
    INTO v_wallet
    FROM public.wallets
    WHERE id = v_debt.source_wallet_id
      AND user_id::text = p_user_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_debt.direction = 'receivable' THEN
        -- Roll back lending deduction
        v_new_balance := v_wallet.current_balance + v_debt.total_amount;
      ELSE
        -- Roll back borrowing addition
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

-- 5. Sync split-bill talangan into public.debts (affects_wallet = false to avoid double-deduction)
CREATE OR REPLACE FUNCTION public.confirm_split_talangan(
    p_user_id UUID,
    p_draft_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
    v_rcvb_id UUID;
    v_friend JSONB;
    v_friend_amount BIGINT;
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

    -- Deduct full grand_total from wallet (porsiBos + totalPorsiTeman)
    v_new_balance := v_wallet.current_balance - v_grand_total;
    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    -- Record ONLY user's own portion as expense (never include friend portions in expense/budget)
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

    -- Insert 1 receivable per friend (and mirror into public.debts with affects_wallet = false)
    FOR v_friend IN SELECT * FROM jsonb_array_elements(COALESCE(v_draft.split_json->'friends', '[]'::jsonb))
    LOOP
        v_friend_amount := ROUND((v_friend->>'final_amount')::NUMERIC)::BIGINT;
        IF v_friend_amount > 0 THEN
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
                v_friend_amount,
                0,
                'unpaid',
                v_wallet.id,
                p_draft_id,
                v_draft.occurred_at
            )
            RETURNING id INTO v_rcvb_id;

            INSERT INTO public.debts (
                id, user_id, direction, counterparty_name, total_amount, paid_amount,
                note, status, source_wallet_id, affects_wallet
            )
            VALUES (
                v_rcvb_id,
                p_user_id::text,
                'receivable',
                TRIM(v_friend->>'name'),
                v_friend_amount,
                0,
                NULLIF(TRIM(CONCAT_WS(' - ', NULLIF(v_draft.merchant, ''), NULLIF(v_friend->>'items_summary', ''))), ''),
                'unpaid',
                v_wallet.id,
                false
            )
            ON CONFLICT (id) DO NOTHING;

            IF v_friend_names <> '' THEN
                v_friend_names := v_friend_names || ', ';
            END IF;
            v_friend_names := v_friend_names || TRIM(v_friend->>'name');
            v_rcvb_count := v_rcvb_count + 1;
        END IF;
    END LOOP;

    -- Record talangan transaction (excluded from expense/income summary & budgets)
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

-- 6. Sync record_quick_talangan into public.debts (affects_wallet = false)
CREATE OR REPLACE FUNCTION public.record_quick_talangan(
    p_user_id UUID,
    p_wallet_id UUID,
    p_debtor_name TEXT,
    p_amount BIGINT,
    p_description TEXT,
    p_source TEXT DEFAULT 'telegram',
    p_external_message_id TEXT DEFAULT NULL,
    p_transaction_date TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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

    INSERT INTO public.debts (
        id, user_id, direction, counterparty_name, total_amount, paid_amount,
        note, status, source_wallet_id, affects_wallet
    )
    VALUES (
        v_rcvb_id,
        p_user_id::text,
        'receivable',
        v_clean_debtor,
        p_amount,
        0,
        NULLIF(TRIM(p_description), ''),
        'unpaid',
        v_wallet.id,
        false
    )
    ON CONFLICT (id) DO NOTHING;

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
