-- 038_zero_tolerance_audit_hardening.sql
-- Zero-Tolerance Forensic Audit Hardening Migration:
-- 1. [P0] Drop stale/ambiguous function overloads (PGRST203 fix: record_quick_talangan,
--         record_transaction 8-arg, transfer_between_wallets 8-arg).
-- 2. [P0] claim_idempotency_key: check status = 'failed' BEFORE request_hash conflict so
--         retries after 409 DUPLICATE_TRANSACTION_DETECTED / 422 INSUFFICIENT_BALANCE work.
-- 3. [P0/P1] undo_transactions_batch: eliminate SQL LIKE wildcard injection ('_'/'%'),
--         pre-lock all involved wallets ORDER BY id ASC (anti-deadlock), and guard
--         legacy transfers with unresolvable destinations across all undo/delete RPCs.
-- 4. [P1] enforce_wallet_accounting_invariants: permit strictly deficit-reducing inflows/repairs
--         on legacy negative wallets while keeping absolute balance >= 0 enforcement on outflows.
-- 5. [P1] Deadlock-free canonical lock ordering:
--         - debts -> receivables -> wallets across record_debt_payment_atomic, settle_receivable,
--           and update_debt_atomic (+ sync edited total_amount/counterparty_name to receivables).
--         - users -> wallets across archive_wallet_atomic and restore_user_backup_atomic.
-- 6. [P1] create_debt_atomic: add optional idempotency_key column/index & p_idempotency_key.
-- 7. [P1] reconcile_account_balance_atomic & reconcile_wallet_balance: reject negative target
--         before v_delta=0 early return, fix 'lainnya-in' income fallback slug, guard VARCHAR(128).
-- 8. [P1] restore_user_backup_atomic: COALESCE NOT NULL defaults (categories.icon/color,
--         receivables.merchant) and explicit wallet_id validation on debt_payments.
-- 9. [P1] update_transaction_category & update_transaction_wallet: protect non-cashflow types,
--         enforce category.type = tx.type, lock & check is_archived on old/new wallets.
-- 10. [P1] get_period_summary: half-open WIB interval (< p_end_ts) & LEFT JOIN categories.
-- 11. [P2] record_transactions_batch: deduplicate soft-deleted & intra-batch external_message_id,
--         and count only newly recorded items in recorded_count.
-- 12. [P2] confirm_pending_receipt / confirm_split_self_only / confirm_split_talangan:
--         enforce expires_at check and strict split_json arithmetic parity (drift = 0).
--
-- Idempotent migration: safe to run on production databases with live data.

-- ============================================================================
-- 1. Drop stale / ambiguous RPC overloads (prevents PostgREST PGRST203)
-- ============================================================================
DROP FUNCTION IF EXISTS public.record_quick_talangan(
  UUID, UUID, TEXT, BIGINT, TEXT, TEXT, VARCHAR, TIMESTAMPTZ
);

DROP FUNCTION IF EXISTS public.record_transaction(
  UUID, UUID, UUID, TEXT, BIGINT, TEXT, TEXT, VARCHAR
);

DROP FUNCTION IF EXISTS public.transfer_between_wallets(
  UUID, UUID, UUID, BIGINT, BIGINT, TEXT, TEXT, VARCHAR
);

-- ============================================================================
-- 2. Upgrade claim_idempotency_key: failed keys can be retried cleanly
-- ============================================================================
CREATE OR REPLACE FUNCTION public.claim_idempotency_key(
  p_user_id UUID,
  p_key TEXT,
  p_endpoint TEXT,
  p_request_hash TEXT,
  p_stale_seconds INTEGER DEFAULT 60,
  p_ttl_hours INTEGER DEFAULT 24
)
RETURNS TABLE (
  outcome TEXT,
  response_status INTEGER,
  response_body JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_expires TIMESTAMPTZ := v_now + make_interval(hours => GREATEST(1, COALESCE(p_ttl_hours, 24)));
  v_stale_cutoff TIMESTAMPTZ := v_now - make_interval(secs => GREATEST(5, COALESCE(p_stale_seconds, 60)));
  v_existing public.idempotency_keys%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_key IS NULL OR LENGTH(TRIM(p_key)) < 8 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY';
  END IF;

  INSERT INTO public.idempotency_keys (
    user_id,
    idempotency_key,
    endpoint,
    request_hash,
    status,
    created_at,
    updated_at,
    expires_at
  )
  VALUES (
    p_user_id,
    p_key,
    p_endpoint,
    p_request_hash,
    'processing',
    v_now,
    v_now,
    v_expires
  )
  ON CONFLICT (user_id, idempotency_key) DO NOTHING;

  IF FOUND THEN
    RETURN QUERY SELECT 'claimed'::TEXT, NULL::INTEGER, NULL::JSONB;
    RETURN;
  END IF;

  SELECT *
  INTO v_existing
  FROM public.idempotency_keys
  WHERE user_id = p_user_id
    AND idempotency_key = p_key
  FOR UPDATE;

  -- Expired OR previously failed attempt -> allow clean retry (even with updated payload/allowDuplicate)
  IF v_existing.expires_at <= v_now OR v_existing.status = 'failed' THEN
    UPDATE public.idempotency_keys
    SET
      endpoint = p_endpoint,
      request_hash = p_request_hash,
      status = 'processing',
      response_status = NULL,
      response_body = NULL,
      updated_at = v_now,
      expires_at = v_expires
    WHERE user_id = p_user_id
      AND idempotency_key = p_key;

    RETURN QUERY SELECT 'claimed'::TEXT, NULL::INTEGER, NULL::JSONB;
    RETURN;
  END IF;

  -- Active ('processing' or 'completed') key reused for different endpoint/payload -> 409 Conflict
  IF v_existing.endpoint <> p_endpoint OR v_existing.request_hash <> p_request_hash THEN
    RETURN QUERY SELECT 'conflict'::TEXT, NULL::INTEGER, NULL::JSONB;
    RETURN;
  END IF;

  -- Completed response -> deterministic replay without re-executing handler
  IF v_existing.status = 'completed' THEN
    RETURN QUERY SELECT 'replayed'::TEXT, v_existing.response_status, v_existing.response_body;
    RETURN;
  END IF;

  -- Stale 'processing' lock (Worker crashed mid-flight > p_stale_seconds) -> allow takeover
  IF v_existing.status = 'processing' AND v_existing.updated_at <= v_stale_cutoff THEN
    UPDATE public.idempotency_keys
    SET
      status = 'processing',
      response_status = NULL,
      response_body = NULL,
      updated_at = v_now,
      expires_at = v_expires
    WHERE user_id = p_user_id
      AND idempotency_key = p_key;

    RETURN QUERY SELECT 'claimed'::TEXT, NULL::INTEGER, NULL::JSONB;
    RETURN;
  END IF;

  -- Still actively processing on another isolate
  RETURN QUERY SELECT 'in_progress'::TEXT, NULL::INTEGER, NULL::JSONB;
END;
$$;

-- ============================================================================
-- 3. Upgrade enforce_wallet_accounting_invariants: permit deficit-reducing inflows
--    on legacy negative wallets while strictly blocking any negative debit/insert
-- ============================================================================
CREATE OR REPLACE FUNCTION public.enforce_wallet_accounting_invariants()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current BIGINT;
  v_shortfall BIGINT;
  v_required BIGINT;
BEGIN
  -- Archived wallets cannot change balance via undo/delete/edit/reconcile
  IF TG_OP = 'UPDATE'
     AND OLD.is_archived = true
     AND NEW.is_archived = true
     AND NEW.current_balance IS DISTINCT FROM OLD.current_balance THEN
    RAISE EXCEPTION 'WALLET_ARCHIVED';
  END IF;

  -- Archived wallets must have exactly Rp0 balance
  IF COALESCE(NEW.is_archived, false) = true AND COALESCE(NEW.current_balance, 0) <> 0 THEN
    RAISE EXCEPTION 'ARCHIVE_NONZERO_BALANCE';
  END IF;

  -- Non-negative liquid balance invariant:
  -- Allow strictly deficit-reducing inflows/repairs on legacy negative wallets
  -- (OLD < 0 AND NEW > OLD), while blocking ALL negative inserts, debits, and non-improving negatives.
  IF NEW.current_balance < 0 THEN
    IF TG_OP = 'UPDATE'
       AND COALESCE(OLD.current_balance, 0) < 0
       AND NEW.current_balance > OLD.current_balance THEN
      RETURN NEW;
    END IF;

    v_current := CASE
      WHEN TG_OP = 'UPDATE' THEN GREATEST(0, COALESCE(OLD.current_balance, 0))
      ELSE 0
    END;
    v_shortfall := ABS(NEW.current_balance);
    v_required := v_current + v_shortfall;

    RAISE EXCEPTION 'INSUFFICIENT_BALANCE|wallet=%|current=%|required=%|shortfall=%',
      COALESCE(NULLIF(TRIM(NEW.name), ''), 'Dompet'),
      v_current,
      v_required,
      v_shortfall;
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================================
-- 4. Upgrade record_transactions_batch: exact idempotency dedup & non-dup count
-- ============================================================================
CREATE OR REPLACE FUNCTION public.record_transactions_batch(
  p_user_id UUID,
  p_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item JSONB;
  v_wallet_ids UUID[] := ARRAY[]::UUID[];
  v_wallet_id UUID;
  v_wallet_row RECORD;
  v_init_balances JSONB := '{}'::JSONB;
  v_running_balances JSONB := '{}'::JSONB;
  v_wallet_names JSONB := '{}'::JSONB;
  v_min_running_balances JSONB := '{}'::JSONB;
  v_failed_order TEXT[] := ARRAY[]::TEXT[];
  v_failed_wallet_id TEXT;
  v_seen_ext_ids TEXT[] := ARRAY[]::TEXT[];
  v_type TEXT;
  v_amount BIGINT;
  v_ext_id VARCHAR(128);
  v_curr BIGINT;
  v_next BIGINT;
  v_min_running BIGINT;
  v_init BIGINT;
  v_shortfall BIGINT;
  v_required BIGINT;
  v_res JSONB;
  v_results JSONB := '[]'::JSONB;
  v_recorded_count INT := 0;
  v_total_balance BIGINT := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_USER_ID';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_BATCH';
  END IF;

  IF jsonb_array_length(p_items) > 100 THEN
    RAISE EXCEPTION 'BATCH_TOO_LARGE';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT wid ORDER BY wid ASC), ARRAY[]::UUID[])
  INTO v_wallet_ids
  FROM (
    SELECT NULLIF(elem->>'wallet_id', '')::UUID AS wid
    FROM jsonb_array_elements(p_items) AS elem
    WHERE NULLIF(elem->>'wallet_id', '') IS NOT NULL
  ) s;

  IF array_length(v_wallet_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  -- Step A: Lock all distinct wallets in deterministic ORDER BY id ASC
  FOR v_wallet_row IN
    SELECT id, name, current_balance, is_archived
    FROM public.wallets
    WHERE user_id = p_user_id
      AND id = ANY(v_wallet_ids)
    ORDER BY id ASC
    FOR UPDATE
  LOOP
    IF v_wallet_row.is_archived THEN
      RAISE EXCEPTION 'WALLET_ARCHIVED';
    END IF;
    v_init_balances := jsonb_set(v_init_balances, ARRAY[v_wallet_row.id::TEXT], to_jsonb(v_wallet_row.current_balance), true);
    v_running_balances := jsonb_set(v_running_balances, ARRAY[v_wallet_row.id::TEXT], to_jsonb(v_wallet_row.current_balance), true);
    v_wallet_names := jsonb_set(v_wallet_names, ARRAY[v_wallet_row.id::TEXT], to_jsonb(v_wallet_row.name), true);
  END LOOP;

  -- Step B: Pre-validate running balances across batch before inserting any row
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_wallet_id := NULLIF(v_item->>'wallet_id', '')::UUID;
    v_type := v_item->>'type';
    v_amount := (v_item->>'amount')::BIGINT;
    v_ext_id := NULLIF(LEFT(TRIM(COALESCE(v_item->>'external_message_id', '')), 128), '')::VARCHAR;

    IF v_wallet_id IS NULL OR NOT (v_running_balances ? v_wallet_id::TEXT) THEN
      RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    IF v_amount IS NULL OR v_amount <= 0 THEN
      RAISE EXCEPTION 'INVALID_AMOUNT';
    END IF;

    IF v_type NOT IN ('expense', 'income') THEN
      RAISE EXCEPTION 'INVALID_TYPE';
    END IF;

    -- Match record_transaction global idempotency check (including soft-deleted rows) & intra-batch dedup
    IF v_ext_id IS NOT NULL THEN
      IF v_ext_id = ANY(v_seen_ext_ids) OR EXISTS (
        SELECT 1 FROM public.transactions
        WHERE external_message_id = v_ext_id
      ) THEN
        CONTINUE;
      END IF;
      v_seen_ext_ids := array_append(v_seen_ext_ids, v_ext_id::TEXT);
    END IF;

    v_curr := (v_running_balances->>v_wallet_id::TEXT)::BIGINT;
    IF v_type = 'expense' THEN
      v_next := v_curr - v_amount;
    ELSE
      v_next := v_curr + v_amount;
    END IF;

    v_running_balances := jsonb_set(v_running_balances, ARRAY[v_wallet_id::TEXT], to_jsonb(v_next), true);

    IF v_next < 0 THEN
      IF NOT (v_min_running_balances ? v_wallet_id::TEXT) THEN
        v_min_running_balances := jsonb_set(v_min_running_balances, ARRAY[v_wallet_id::TEXT], to_jsonb(v_next), true);
        v_failed_order := array_append(v_failed_order, v_wallet_id::TEXT);
      ELSE
        v_min_running := (v_min_running_balances->>v_wallet_id::TEXT)::BIGINT;
        IF v_next < v_min_running THEN
          v_min_running_balances := jsonb_set(v_min_running_balances, ARRAY[v_wallet_id::TEXT], to_jsonb(v_next), true);
        END IF;
      END IF;
    END IF;
  END LOOP;

  IF array_length(v_failed_order, 1) IS NOT NULL THEN
    v_failed_wallet_id := v_failed_order[1];
    v_init := (v_init_balances->>v_failed_wallet_id)::BIGINT;
    v_min_running := (v_min_running_balances->>v_failed_wallet_id)::BIGINT;
    v_shortfall := ABS(v_min_running);
    v_required := GREATEST(0, v_init) + v_shortfall;
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE|wallet=%|current=%|required=%|shortfall=%|op=batch',
      COALESCE(v_wallet_names->>v_failed_wallet_id, 'Dompet'),
      v_init,
      v_required,
      v_shortfall;
  END IF;

  -- Step C: Execute each item atomically inside this single transaction
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_ext_id := NULLIF(LEFT(TRIM(COALESCE(v_item->>'external_message_id', '')), 128), '')::VARCHAR;
    v_res := public.record_transaction(
      p_user_id,
      (v_item->>'wallet_id')::UUID,
      (v_item->>'category_id')::UUID,
      v_item->>'type',
      (v_item->>'amount')::BIGINT,
      v_item->>'description',
      COALESCE(NULLIF(v_item->>'source', ''), 'whatsapp'),
      v_ext_id,
      CASE
        WHEN NULLIF(v_item->>'transaction_date', '') IS NOT NULL
          THEN (v_item->>'transaction_date')::TIMESTAMPTZ
        ELSE NULL
      END
    );
    v_results := v_results || jsonb_build_array(v_res);
    IF COALESCE((v_res->>'duplicate')::BOOLEAN, false) = false THEN
      v_recorded_count := v_recorded_count + 1;
    END IF;
  END LOOP;

  SELECT COALESCE(SUM(current_balance), 0)
  INTO v_total_balance
  FROM public.wallets
  WHERE user_id = p_user_id AND is_archived = false;

  RETURN jsonb_build_object(
    'recorded_count', v_recorded_count,
    'items', v_results,
    'total_balance', v_total_balance
  );
END;
$$;

-- ============================================================================
-- 5. Upgrade undo_transactions_batch, delete_transaction_atomic,
--    undo_transaction_by_id, undo_last_transaction:
--    - Exact literal prefix matching (eliminates LIKE '_'/'%' injection)
--    - Pre-lock all wallets ORDER BY id ASC (eliminates AB-BA deadlocks)
--    - Never create free money on unresolvable legacy transfers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.undo_transactions_batch(
    p_user_id UUID,
    p_external_id_prefix VARCHAR
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_prefix TEXT := NULLIF(TRIM(COALESCE(p_external_id_prefix, '')), '');
    v_tx RECORD;
    v_to_wallet_id UUID;
    v_target_name TEXT;
    v_signed_delta BIGINT;
    v_undone_count INT := 0;
    v_skipped_protected_count INT := 0;
    v_total_balance BIGINT;
    v_wallet_ids UUID[] := ARRAY[]::UUID[];
BEGIN
    IF v_prefix IS NULL OR LENGTH(v_prefix) < 4 THEN
        RETURN jsonb_build_object(
            'undone', false,
            'undone_count', 0,
            'message', 'Prefix transaksi tidak valid.'
        );
    END IF;

    -- 1. Lock all matching transactions deterministically (exact literal prefix match — immune to LIKE wildcards)
    FOR v_tx IN
        SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, description
        FROM public.transactions
        WHERE user_id = p_user_id
          AND deleted_at IS NULL
          AND external_message_id IS NOT NULL
          AND LEFT(external_message_id, LENGTH(v_prefix)) = v_prefix
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        IF v_tx.type IN ('talangan', 'pelunasan') THEN
            CONTINUE;
        END IF;

        IF v_tx.wallet_id IS NOT NULL THEN
            v_wallet_ids := array_append(v_wallet_ids, v_tx.wallet_id);
        END IF;

        IF v_tx.type = 'transfer' THEN
            v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);
            IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
                v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
                SELECT id INTO v_to_wallet_id
                FROM public.wallets
                WHERE user_id = p_user_id
                  AND LOWER(name) = LOWER(v_target_name)
                LIMIT 1;
            END IF;
            IF v_to_wallet_id IS NOT NULL THEN
                v_wallet_ids := array_append(v_wallet_ids, v_to_wallet_id);
            END IF;
        END IF;
    END LOOP;

    -- 2. Pre-lock ALL distinct involved wallets in deterministic ORDER BY id ASC (prevents AB-BA deadlocks)
    IF array_length(v_wallet_ids, 1) IS NOT NULL THEN
        PERFORM 1
        FROM public.wallets
        WHERE user_id = p_user_id
          AND id = ANY(v_wallet_ids)
        ORDER BY id ASC
        FOR UPDATE;
    END IF;

    -- 3. Roll back locked transactions
    FOR v_tx IN
        SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description
        FROM public.transactions
        WHERE user_id = p_user_id
          AND deleted_at IS NULL
          AND external_message_id IS NOT NULL
          AND LEFT(external_message_id, LENGTH(v_prefix)) = v_prefix
        ORDER BY created_at DESC, id DESC
    LOOP
        IF v_tx.type IN ('talangan', 'pelunasan') THEN
            v_skipped_protected_count := v_skipped_protected_count + 1;
            CONTINUE;
        END IF;

        IF v_tx.type = 'transfer' THEN
            v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);

            IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
                v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
                SELECT id INTO v_to_wallet_id
                FROM public.wallets
                WHERE user_id = p_user_id
                  AND LOWER(name) = LOWER(v_target_name)
                  AND is_archived = false
                LIMIT 1;
            END IF;

            IF v_to_wallet_id IS NULL OR v_to_wallet_id = v_tx.wallet_id THEN
                RAISE EXCEPTION 'TRANSFER_DESTINATION_UNRESOLVABLE: Dompet tujuan transfer tidak ditemukan sehingga pembatalan ditolak demi integritas saldo.';
            END IF;

            UPDATE public.wallets
            SET current_balance = current_balance + v_tx.amount
            WHERE id = v_tx.wallet_id AND user_id = p_user_id;

            UPDATE public.wallets
            SET current_balance = current_balance - v_tx.amount
            WHERE id = v_to_wallet_id AND user_id = p_user_id;
        ELSE
            IF v_tx.type = 'expense' THEN
                UPDATE public.wallets
                SET current_balance = current_balance + v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            ELSIF v_tx.type = 'income' THEN
                UPDATE public.wallets
                SET current_balance = current_balance - v_tx.amount
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            ELSIF v_tx.type = 'adjustment' THEN
                v_signed_delta := COALESCE(
                    v_tx.signed_delta,
                    CASE
                        WHEN v_tx.description LIKE '%(+%' THEN v_tx.amount
                        ELSE -v_tx.amount
                    END
                );
                UPDATE public.wallets
                SET current_balance = current_balance - v_signed_delta
                WHERE id = v_tx.wallet_id AND user_id = p_user_id;
            END IF;
        END IF;

        UPDATE public.transactions
        SET deleted_at = now()
        WHERE id = v_tx.id;

        v_undone_count := v_undone_count + 1;
    END LOOP;

    IF v_undone_count = 0 THEN
        RETURN jsonb_build_object(
            'undone', false,
            'undone_count', 0,
            'message', CASE
                WHEN v_skipped_protected_count > 0 THEN
                    'Transaksi talangan/pelunasan tidak dapat dibatalkan langsung agar catatan Hutang/Piutang tetap sinkron.'
                ELSE
                    'Transaksi batch sudah dibatalkan atau tidak ditemukan.'
            END
        );
    END IF;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    RETURN jsonb_build_object(
        'undone', true,
        'undone_count', v_undone_count,
        'total_balance', v_total_balance
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_transaction_atomic(
    p_user_id UUID,
    p_tx_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tx RECORD;
    v_to_wallet_id UUID;
    v_target_name TEXT;
    v_signed_delta BIGINT;
    v_updated_wallets JSONB;
BEGIN
    SELECT id, user_id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description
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

    IF v_tx.type IN ('talangan', 'pelunasan') THEN
        RAISE EXCEPTION 'TALANGAN_DELETE_UNSUPPORTED: Transaksi talangan/pelunasan tidak dapat dihapus langsung dari Riwayat agar catatan Hutang/Piutang tetap sinkron. Kelola melalui menu Hutang & Piutang.';
    END IF;

    IF v_tx.type = 'transfer' THEN
        v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);

        IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
            v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
            SELECT id INTO v_to_wallet_id
            FROM public.wallets
            WHERE user_id = p_user_id
              AND LOWER(name) = LOWER(v_target_name)
              AND is_archived = false
            LIMIT 1;
        END IF;

        IF v_to_wallet_id IS NULL OR v_to_wallet_id = v_tx.wallet_id THEN
            RAISE EXCEPTION 'TRANSFER_DESTINATION_UNRESOLVABLE: Dompet tujuan transfer tidak ditemukan sehingga penghapusan ditolak demi integritas saldo.';
        END IF;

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

        IF v_tx.type = 'expense' THEN
            UPDATE public.wallets
            SET current_balance = current_balance + v_tx.amount
            WHERE id = v_tx.wallet_id AND user_id = p_user_id;
        ELSIF v_tx.type = 'income' THEN
            UPDATE public.wallets
            SET current_balance = current_balance - v_tx.amount
            WHERE id = v_tx.wallet_id AND user_id = p_user_id;
        ELSIF v_tx.type = 'adjustment' THEN
            v_signed_delta := COALESCE(
                v_tx.signed_delta,
                CASE
                    WHEN v_tx.description LIKE '%(+%' THEN v_tx.amount
                    ELSE -v_tx.amount
                END
            );
            UPDATE public.wallets
            SET current_balance = current_balance - v_signed_delta
            WHERE id = v_tx.wallet_id AND user_id = p_user_id;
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

CREATE OR REPLACE FUNCTION public.undo_transaction_by_id(
    p_user_id UUID,
    p_transaction_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tx RECORD;
    v_wallet RECORD;
    v_to_wallet_id UUID;
    v_target_name TEXT;
    v_signed_delta BIGINT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
BEGIN
    SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description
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

    IF v_tx.type IN ('talangan', 'pelunasan') THEN
        RETURN jsonb_build_object(
            'undone', false,
            'message', 'Transaksi talangan/pelunasan tidak dapat dibatalkan langsung agar catatan Hutang/Piutang tetap sinkron. Kelola melalui menu Hutang & Piutang.'
        );
    END IF;

    IF v_tx.type = 'transfer' THEN
        v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);

        IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
            v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
            SELECT id INTO v_to_wallet_id
            FROM public.wallets
            WHERE user_id = p_user_id
              AND LOWER(name) = LOWER(v_target_name)
              AND is_archived = false
            LIMIT 1;
        END IF;

        IF v_to_wallet_id IS NULL OR v_to_wallet_id = v_tx.wallet_id THEN
            RAISE EXCEPTION 'TRANSFER_DESTINATION_UNRESOLVABLE: Dompet tujuan transfer tidak ditemukan sehingga pembatalan ditolak demi integritas saldo.';
        END IF;

        PERFORM 1
        FROM public.wallets
        WHERE id IN (v_tx.wallet_id, v_to_wallet_id)
          AND user_id = p_user_id
        ORDER BY id ASC
        FOR UPDATE;

        SELECT id, name, current_balance INTO v_wallet
        FROM public.wallets
        WHERE id = v_tx.wallet_id;

        v_new_balance := v_wallet.current_balance + v_tx.amount;
        UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_tx.wallet_id;
        UPDATE public.wallets SET current_balance = current_balance - v_tx.amount WHERE id = v_to_wallet_id;
    ELSE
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
            v_signed_delta := COALESCE(
                v_tx.signed_delta,
                CASE
                    WHEN v_tx.description LIKE '%(+%' THEN v_tx.amount
                    ELSE -v_tx.amount
                END
            );
            v_new_balance := v_wallet.current_balance - v_signed_delta;
        ELSE
            v_new_balance := v_wallet.current_balance;
        END IF;

        UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;
    END IF;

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

CREATE OR REPLACE FUNCTION public.undo_last_transaction(
    p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tx RECORD;
    v_wallet RECORD;
    v_to_wallet_id UUID;
    v_target_name TEXT;
    v_signed_delta BIGINT;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
BEGIN
    SELECT id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description, transaction_date
    INTO v_tx
    FROM public.transactions
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'undone', false,
            'message', 'Belum ada transaksi yang dapat dibatalkan.'
        );
    END IF;

    IF v_tx.type IN ('talangan', 'pelunasan') THEN
        RETURN jsonb_build_object(
            'undone', false,
            'message', 'Transaksi talangan/pelunasan tidak dapat dibatalkan langsung agar catatan Hutang/Piutang tetap sinkron. Kelola melalui menu Hutang & Piutang.'
        );
    END IF;

    IF v_tx.type = 'transfer' THEN
        v_to_wallet_id := COALESCE(v_tx.target_wallet_id, v_tx.to_wallet_id);

        IF v_to_wallet_id IS NULL AND v_tx.description LIKE '%->%' THEN
            v_target_name := TRIM(SPLIT_PART(v_tx.description, '->', 2));
            SELECT id INTO v_to_wallet_id
            FROM public.wallets
            WHERE user_id = p_user_id
              AND LOWER(name) = LOWER(v_target_name)
              AND is_archived = false
            LIMIT 1;
        END IF;

        IF v_to_wallet_id IS NULL OR v_to_wallet_id = v_tx.wallet_id THEN
            RAISE EXCEPTION 'TRANSFER_DESTINATION_UNRESOLVABLE: Dompet tujuan transfer tidak ditemukan sehingga pembatalan ditolak demi integritas saldo.';
        END IF;

        PERFORM 1
        FROM public.wallets
        WHERE id IN (v_tx.wallet_id, v_to_wallet_id)
          AND user_id = p_user_id
        ORDER BY id ASC
        FOR UPDATE;

        SELECT id, name, current_balance INTO v_wallet
        FROM public.wallets
        WHERE id = v_tx.wallet_id;

        v_new_balance := v_wallet.current_balance + v_tx.amount;
        UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_tx.wallet_id;
        UPDATE public.wallets SET current_balance = current_balance - v_tx.amount WHERE id = v_to_wallet_id;
    ELSE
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
            v_signed_delta := COALESCE(
                v_tx.signed_delta,
                CASE
                    WHEN v_tx.description LIKE '%(+%' THEN v_tx.amount
                    ELSE -v_tx.amount
                END
            );
            v_new_balance := v_wallet.current_balance - v_signed_delta;
        ELSE
            v_new_balance := v_wallet.current_balance;
        END IF;

        UPDATE public.wallets
        SET current_balance = v_new_balance
        WHERE id = v_wallet.id;
    END IF;

    UPDATE public.transactions
    SET deleted_at = now()
    WHERE id = v_tx.id;

    SELECT COALESCE(SUM(current_balance), 0)
    INTO v_total_balance
    FROM public.wallets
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

-- ============================================================================
-- 6. Harden live Telegram RPCs: update_transaction_category & update_transaction_wallet
-- ============================================================================
CREATE OR REPLACE FUNCTION public.update_transaction_category(
    p_user_id UUID,
    p_transaction_id UUID,
    p_category_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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

    IF v_tx.type NOT IN ('expense', 'income') THEN
        RETURN jsonb_build_object(
            'updated', false,
            'message', 'Kategori transaksi transfer, penyesuaian, atau talangan tidak dapat diubah.'
        );
    END IF;

    SELECT id, name, current_balance, is_archived
    INTO v_wallet
    FROM public.wallets
    WHERE id = v_tx.wallet_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND OR v_wallet.is_archived THEN
        RAISE EXCEPTION 'WALLET_ARCHIVED';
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

    IF v_cat.type <> v_tx.type THEN
        RETURN jsonb_build_object(
            'updated', false,
            'message', 'Tipe kategori tidak cocok dengan tipe transaksi.'
        );
    END IF;

    UPDATE public.transactions
    SET category_id = v_cat.id
    WHERE id = v_tx.id;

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

CREATE OR REPLACE FUNCTION public.update_transaction_wallet(
    p_user_id UUID,
    p_transaction_id UUID,
    p_new_wallet_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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
            'message', 'Transaksi tipe transfer, penyesuaian, atau talangan tidak mendukung ganti dompet.'
        );
    END IF;

    -- Lock both wallets (including archived check) in deterministic ORDER BY id ASC
    PERFORM 1
    FROM public.wallets
    WHERE id IN (v_tx.wallet_id, p_new_wallet_id)
      AND user_id = p_user_id
    ORDER BY id ASC
    FOR UPDATE;

    SELECT id, name, current_balance, is_archived
    INTO v_old_wallet
    FROM public.wallets
    WHERE id = v_tx.wallet_id AND user_id = p_user_id;

    SELECT id, name, current_balance, is_archived
    INTO v_new_wallet
    FROM public.wallets
    WHERE id = p_new_wallet_id AND user_id = p_user_id;

    IF v_old_wallet.id IS NULL OR v_old_wallet.is_archived THEN
        RAISE EXCEPTION 'WALLET_ARCHIVED';
    END IF;

    IF v_new_wallet.id IS NULL OR v_new_wallet.is_archived THEN
        RAISE EXCEPTION 'WALLET_ARCHIVED';
    END IF;

    IF v_tx.wallet_id = p_new_wallet_id THEN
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

-- ============================================================================
-- 7. Debts & Receivables: Idempotent create_debt_atomic + Deadlock-free lock order
--    (canonical order: debts -> receivables -> wallets ORDER BY id ASC)
--    + update_debt_atomic sync to public.receivables
-- ============================================================================
ALTER TABLE public.debts
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_debts_user_idempotency_key
  ON public.debts (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

DROP FUNCTION IF EXISTS public.create_debt_atomic(
  TEXT, TEXT, TEXT, BIGINT, DATE, TEXT, BOOLEAN, UUID
);

CREATE OR REPLACE FUNCTION public.create_debt_atomic(
  p_user_id TEXT,
  p_direction TEXT,
  p_counterparty_name TEXT,
  p_total_amount BIGINT,
  p_due_date DATE DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_affects_wallet BOOLEAN DEFAULT false,
  p_source_wallet_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean_name TEXT;
  v_clean_key TEXT := NULLIF(LEFT(TRIM(COALESCE(p_idempotency_key, '')), 128), '');
  v_existing_debt RECORD;
  v_wallet RECORD;
  v_new_balance BIGINT;
  v_debt RECORD;
  v_updated_wallet JSONB := NULL;
  v_affects BOOLEAN := COALESCE(p_affects_wallet, false);
BEGIN
  IF v_clean_key IS NOT NULL THEN
    SELECT *
    INTO v_existing_debt
    FROM public.debts
    WHERE user_id = p_user_id
      AND idempotency_key = v_clean_key
    LIMIT 1;

    IF FOUND THEN
      IF v_existing_debt.affects_wallet AND v_existing_debt.source_wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance INTO v_wallet
        FROM public.wallets
        WHERE id = v_existing_debt.source_wallet_id;

        IF FOUND THEN
          v_updated_wallet := jsonb_build_object(
            'id', v_wallet.id,
            'name', v_wallet.name,
            'balance', v_wallet.current_balance
          );
        END IF;
      END IF;

      RETURN jsonb_build_object(
        'debt', to_jsonb(v_existing_debt),
        'updatedWallet', v_updated_wallet,
        'idempotentHit', true
      );
    END IF;
  END IF;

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

    SELECT id, name, current_balance, is_archived
    INTO v_wallet
    FROM public.wallets
    WHERE id = p_source_wallet_id
      AND user_id::text = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    IF v_wallet.is_archived THEN
      RAISE EXCEPTION 'WALLET_ARCHIVED';
    END IF;

    IF p_direction = 'receivable' THEN
      v_new_balance := v_wallet.current_balance - p_total_amount;
    ELSE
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
    affects_wallet,
    idempotency_key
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
    v_affects,
    v_clean_key
  )
  RETURNING * INTO v_debt;

  RETURN jsonb_build_object(
    'debt', to_jsonb(v_debt),
    'updatedWallet', v_updated_wallet,
    'idempotentHit', false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_debt_payment_atomic(
  p_user_id TEXT,
  p_debt_id UUID,
  p_wallet_id UUID,
  p_amount BIGINT,
  p_note TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean_key TEXT;
  v_existing_payment RECORD;
  v_debt RECORD;
  v_wallet RECORD;
  v_payment RECORD;
  v_updated_debt RECORD;
  v_new_balance BIGINT;
  v_remaining BIGINT;
  v_new_paid BIGINT;
  v_new_status TEXT;
BEGIN
  v_clean_key := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');

  IF v_clean_key IS NOT NULL THEN
    SELECT *
    INTO v_existing_payment
    FROM public.debt_payments
    WHERE user_id = p_user_id
      AND idempotency_key = v_clean_key
    LIMIT 1;

    IF FOUND THEN
      SELECT * INTO v_debt FROM public.debts WHERE id = v_existing_payment.debt_id;
      SELECT id, name, current_balance INTO v_wallet FROM public.wallets WHERE id = v_existing_payment.wallet_id;
      RETURN jsonb_build_object(
        'payment', to_jsonb(v_existing_payment),
        'debt', to_jsonb(v_debt),
        'walletId', v_existing_payment.wallet_id,
        'walletName', COALESCE(v_wallet.name, 'Dompet'),
        'updatedWalletBalance', COALESCE(v_wallet.current_balance, 0),
        'idempotentHit', true
      );
    END IF;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  -- Canonical lock order: 1. debts -> 2. receivables -> 3. wallets
  SELECT *
  INTO v_debt
  FROM public.debts
  WHERE id = p_debt_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEBT_NOT_FOUND';
  END IF;

  IF v_debt.status = 'paid' OR v_debt.paid_amount >= v_debt.total_amount THEN
    RAISE EXCEPTION 'DEBT_ALREADY_PAID';
  END IF;

  v_remaining := v_debt.total_amount - v_debt.paid_amount;
  IF p_amount > v_remaining THEN
    RAISE EXCEPTION 'PAYMENT_EXCEEDS_REMAINING';
  END IF;

  -- Lock linked receivable BEFORE wallet (matches settle_receivable lock order)
  IF v_debt.direction = 'receivable' THEN
    PERFORM 1
    FROM public.receivables
    WHERE id = p_debt_id
      AND user_id::text = p_user_id
    FOR UPDATE;
  END IF;

  SELECT id, name, current_balance, is_archived
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_wallet_id
    AND user_id::text = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  IF v_wallet.is_archived THEN
    RAISE EXCEPTION 'WALLET_ARCHIVED';
  END IF;

  INSERT INTO public.debt_payments (
    debt_id,
    user_id,
    wallet_id,
    amount,
    idempotency_key,
    note
  )
  VALUES (
    p_debt_id,
    p_user_id,
    p_wallet_id,
    p_amount,
    v_clean_key,
    NULLIF(TRIM(COALESCE(p_note, '')), '')
  )
  RETURNING * INTO v_payment;

  v_new_paid := v_debt.paid_amount + p_amount;
  v_new_status := CASE
    WHEN v_new_paid >= v_debt.total_amount THEN 'paid'
    ELSE 'partial'
  END;

  UPDATE public.debts
  SET paid_amount = v_new_paid,
      status = v_new_status,
      updated_at = now()
  WHERE id = p_debt_id
    AND user_id = p_user_id
  RETURNING * INTO v_updated_debt;

  IF v_debt.direction = 'receivable' THEN
    UPDATE public.receivables
    SET paid_amount = LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)),
        status = CASE
          WHEN v_new_status = 'paid'
            OR LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) >= total_amount
          THEN 'paid'
          WHEN LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) > 0
          THEN 'partial'
          ELSE status
        END,
        settled_at = CASE
          WHEN v_new_status = 'paid'
            OR LEAST(total_amount, GREATEST(paid_amount, v_new_paid::NUMERIC)) >= total_amount
          THEN COALESCE(settled_at, now())
          ELSE settled_at
        END
    WHERE id = p_debt_id
      AND user_id::text = p_user_id
      AND status IN ('unpaid', 'partial');
  END IF;

  IF v_debt.direction = 'payable' THEN
    v_new_balance := v_wallet.current_balance - p_amount;
  ELSE
    v_new_balance := v_wallet.current_balance + p_amount;
  END IF;

  UPDATE public.wallets
  SET current_balance = v_new_balance
  WHERE id = p_wallet_id
    AND user_id::text = p_user_id;

  RETURN jsonb_build_object(
    'payment', to_jsonb(v_payment),
    'debt', to_jsonb(v_updated_debt),
    'walletId', v_wallet.id,
    'walletName', v_wallet.name,
    'updatedWalletBalance', v_new_balance,
    'idempotentHit', false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.settle_receivable(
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
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing_tx_id UUID;
    v_rcvb RECORD;
    v_wallet RECORD;
    v_cat_lainnya_id UUID;
    v_remaining_to_apply NUMERIC;
    v_row_owed NUMERIC;
    v_pay_now NUMERIC;
    v_pay_now_bigint BIGINT;
    v_total_paid_now BIGINT := 0;
    v_settled_count INT := 0;
    v_debtor_label TEXT := '';
    v_target_wallet_id UUID := p_wallet_id;
    v_new_balance BIGINT;
    v_total_balance BIGINT;
    v_remaining_debt NUMERIC := 0;
    v_tx_id UUID;
    v_ext_id VARCHAR(128) := NULLIF(LEFT(TRIM(COALESCE(p_external_message_id, '')), 128), '')::VARCHAR;
    v_candidate_ids UUID[] := ARRAY[]::UUID[];
BEGIN
    IF v_ext_id IS NOT NULL THEN
        SELECT id INTO v_existing_tx_id
        FROM public.transactions
        WHERE external_message_id = v_ext_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object('duplicate', true, 'transaction_id', v_existing_tx_id);
        END IF;
    END IF;

    IF p_amount IS NOT NULL AND ROUND(p_amount) <= 0 THEN
        RETURN jsonb_build_object('settled', false, 'message', 'Nominal pelunasan harus minimal Rp1.');
    END IF;

    -- Identify candidate receivable IDs and lock in canonical order: 1. debts -> 2. receivables -> 3. wallets
    SELECT COALESCE(array_agg(id ORDER BY id ASC), ARRAY[]::UUID[])
    INTO v_candidate_ids
    FROM public.receivables
    WHERE user_id = p_user_id
      AND status IN ('unpaid', 'partial')
      AND (
          (p_receivable_id IS NOT NULL AND id = p_receivable_id)
          OR (p_receivable_id IS NULL AND p_debtor_query IS NOT NULL AND debtor_name_normalized = LOWER(TRIM(p_debtor_query)))
      );

    IF array_length(v_candidate_ids, 1) IS NULL THEN
        RETURN jsonb_build_object(
            'settled', false,
            'message', 'Tidak ada piutang aktif yang cocok untuk dilunasi.'
        );
    END IF;

    PERFORM 1
    FROM public.debts
    WHERE user_id = p_user_id::text
      AND id = ANY(v_candidate_ids)
    ORDER BY id ASC
    FOR UPDATE;

    PERFORM 1
    FROM public.receivables
    WHERE user_id = p_user_id
      AND id = ANY(v_candidate_ids)
    ORDER BY id ASC
    FOR UPDATE;

    v_remaining_to_apply := CASE WHEN p_amount IS NOT NULL THEN ROUND(p_amount) ELSE NULL END;

    FOR v_rcvb IN
        SELECT *
        FROM public.receivables
        WHERE user_id = p_user_id
          AND id = ANY(v_candidate_ids)
          AND status IN ('unpaid', 'partial')
        ORDER BY occurred_at ASC, created_at ASC, id ASC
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

        v_pay_now_bigint := ROUND(v_pay_now)::BIGINT;
        IF v_pay_now_bigint > 0 THEN
            UPDATE public.receivables
            SET paid_amount = paid_amount + v_pay_now_bigint,
                status = CASE WHEN paid_amount + v_pay_now_bigint >= total_amount THEN 'paid' ELSE 'partial' END,
                settled_at = CASE WHEN paid_amount + v_pay_now_bigint >= total_amount THEN NOW() ELSE settled_at END
            WHERE id = v_rcvb.id;

            UPDATE public.debts
            SET paid_amount = LEAST(total_amount, paid_amount + v_pay_now_bigint),
                status = CASE
                    WHEN LEAST(total_amount, paid_amount + v_pay_now_bigint) >= total_amount THEN 'paid'
                    ELSE 'partial'
                END,
                updated_at = NOW()
            WHERE id = v_rcvb.id
              AND user_id = p_user_id::text
              AND status IN ('unpaid', 'partial');

            v_total_paid_now := v_total_paid_now + v_pay_now_bigint;
            v_settled_count := v_settled_count + 1;
        END IF;

        IF v_remaining_to_apply IS NOT NULL AND v_remaining_to_apply <= 0 THEN
            EXIT;
        END IF;
    END LOOP;

    IF v_settled_count = 0 OR v_total_paid_now <= 0 THEN
        RETURN jsonb_build_object(
            'settled', false,
            'message', 'Tidak ada piutang aktif yang cocok untuk dilunasi.'
        );
    END IF;

    IF v_target_wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance, is_archived INTO v_wallet
        FROM public.wallets
        WHERE id = v_target_wallet_id AND user_id = p_user_id
        FOR UPDATE;

        IF FOUND AND v_wallet.is_archived THEN
            IF p_wallet_id IS NOT NULL THEN
                RAISE EXCEPTION 'WALLET_ARCHIVED';
            END IF;
            v_wallet := NULL;
        END IF;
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
        'Pelunasan piutang ' || v_debtor_label, 'telegram', v_ext_id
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

CREATE OR REPLACE FUNCTION public.update_debt_atomic(
  p_user_id TEXT,
  p_debt_id UUID,
  p_counterparty_name TEXT DEFAULT NULL,
  p_total_amount BIGINT DEFAULT NULL,
  p_due_date DATE DEFAULT NULL,
  p_clear_due_date BOOLEAN DEFAULT false,
  p_note TEXT DEFAULT NULL,
  p_update_note BOOLEAN DEFAULT false,
  p_affects_wallet BOOLEAN DEFAULT NULL,
  p_source_wallet_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_debt RECORD;
  v_wallet RECORD;
  v_next_total BIGINT;
  v_next_name TEXT;
  v_next_status TEXT;
  v_next_affects BOOLEAN;
  v_next_wallet_id UUID;
  v_wallet_changed BOOLEAN;
  v_old_delta BIGINT := 0;
  v_new_delta BIGINT := 0;
  v_updated_debt RECORD;
  v_updated_wallet JSONB := NULL;
BEGIN
  -- Canonical lock order: 1. debts -> 2. receivables -> 3. wallets
  SELECT *
  INTO v_debt
  FROM public.debts
  WHERE id = p_debt_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEBT_NOT_FOUND';
  END IF;

  IF v_debt.direction = 'receivable' THEN
    PERFORM 1
    FROM public.receivables
    WHERE id = p_debt_id
      AND user_id::text = p_user_id
    FOR UPDATE;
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

  v_next_affects := COALESCE(p_affects_wallet, v_debt.affects_wallet);
  v_next_wallet_id := CASE
    WHEN v_next_affects THEN COALESCE(p_source_wallet_id, v_debt.source_wallet_id)
    ELSE NULL
  END;

  v_wallet_changed :=
    (v_next_affects IS DISTINCT FROM v_debt.affects_wallet)
    OR (v_next_wallet_id IS DISTINCT FROM v_debt.source_wallet_id);

  IF v_wallet_changed THEN
    IF v_debt.paid_amount > 0 THEN
      RAISE EXCEPTION 'DEBT_HAS_PAYMENTS';
    END IF;

    IF v_next_affects AND EXISTS (
      SELECT 1 FROM public.receivables r WHERE r.id = v_debt.id
    ) THEN
      RAISE EXCEPTION 'SPLIT_BILL_WALLET_LOCKED';
    END IF;
  END IF;

  IF v_next_affects AND v_next_wallet_id IS NULL THEN
    RAISE EXCEPTION 'WALLET_REQUIRED';
  END IF;

  IF (v_debt.affects_wallet AND v_debt.source_wallet_id IS NOT NULL)
     OR (v_next_affects AND v_next_wallet_id IS NOT NULL) THEN
    PERFORM 1
    FROM public.wallets
    WHERE user_id::text = p_user_id
      AND id IN (
        COALESCE(v_debt.source_wallet_id, v_next_wallet_id),
        COALESCE(v_next_wallet_id, v_debt.source_wallet_id)
      )
    ORDER BY id ASC
    FOR UPDATE;
  END IF;

  IF v_next_affects THEN
    SELECT id, name, current_balance, is_archived
    INTO v_wallet
    FROM public.wallets
    WHERE id = v_next_wallet_id
      AND user_id::text = p_user_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    IF v_wallet.is_archived THEN
      RAISE EXCEPTION 'WALLET_ARCHIVED';
    END IF;
  END IF;

  IF v_debt.affects_wallet AND v_debt.source_wallet_id IS NOT NULL THEN
    v_old_delta := CASE
      WHEN v_debt.direction = 'receivable' THEN v_debt.total_amount
      ELSE -v_debt.total_amount
    END;
  END IF;

  IF v_next_affects AND v_next_wallet_id IS NOT NULL THEN
    v_new_delta := CASE
      WHEN v_debt.direction = 'receivable' THEN -v_next_total
      ELSE v_next_total
    END;
  END IF;

  IF v_debt.affects_wallet AND v_next_affects AND v_debt.source_wallet_id = v_next_wallet_id THEN
    IF (v_old_delta + v_new_delta) <> 0 THEN
      UPDATE public.wallets
      SET current_balance = current_balance + v_old_delta + v_new_delta
      WHERE id = v_next_wallet_id
        AND user_id::text = p_user_id
      RETURNING id, name, current_balance INTO v_wallet;

      v_updated_wallet := jsonb_build_object(
        'id', v_wallet.id,
        'name', v_wallet.name,
        'balance', v_wallet.current_balance
      );
    END IF;
  ELSE
    IF v_old_delta <> 0 AND v_debt.source_wallet_id IS NOT NULL THEN
      UPDATE public.wallets
      SET current_balance = current_balance + v_old_delta
      WHERE id = v_debt.source_wallet_id
        AND user_id::text = p_user_id
      RETURNING id, name, current_balance INTO v_wallet;

      IF NOT v_next_affects THEN
        v_updated_wallet := jsonb_build_object(
          'id', v_wallet.id,
          'name', v_wallet.name,
          'balance', v_wallet.current_balance
        );
      END IF;
    END IF;

    IF v_new_delta <> 0 AND v_next_wallet_id IS NOT NULL THEN
      UPDATE public.wallets
      SET current_balance = current_balance + v_new_delta
      WHERE id = v_next_wallet_id
        AND user_id::text = p_user_id
      RETURNING id, name, current_balance INTO v_wallet;

      v_updated_wallet := jsonb_build_object(
        'id', v_wallet.id,
        'name', v_wallet.name,
        'balance', v_wallet.current_balance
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
      affects_wallet = v_next_affects,
      source_wallet_id = v_next_wallet_id,
      status = v_next_status,
      updated_at = now()
  WHERE id = p_debt_id
    AND user_id = p_user_id
  RETURNING * INTO v_updated_debt;

  -- Sync linked public.receivables row so settle_receivable never over-credits after an edit
  IF v_debt.direction = 'receivable' THEN
    UPDATE public.receivables
    SET debtor_name = v_next_name,
        debtor_name_normalized = LOWER(v_next_name),
        total_amount = v_next_total::NUMERIC(15, 2),
        paid_amount = LEAST(v_next_total::NUMERIC(15, 2), paid_amount),
        status = CASE
          WHEN v_next_status = 'paid' THEN 'paid'
          WHEN LEAST(v_next_total::NUMERIC(15, 2), paid_amount) > 0 THEN 'partial'
          ELSE 'unpaid'
        END,
        settled_at = CASE
          WHEN v_next_status = 'paid' THEN COALESCE(settled_at, now())
          ELSE NULL
        END
    WHERE id = p_debt_id
      AND user_id::text = p_user_id
      AND status <> 'cancelled';
  END IF;

  RETURN jsonb_build_object(
    'debt', to_jsonb(v_updated_debt),
    'updatedWallet', v_updated_wallet
  );
END;
$$;

-- ============================================================================
-- 8. Upgrade reconcile_account_balance_atomic & reconcile_wallet_balance
--    - Reject negative target BEFORE v_delta = 0
--    - Fix 'lainnya-in' income fallback category slug
--    - Guard external_message_id <= 128 chars
-- ============================================================================
CREATE OR REPLACE FUNCTION public.reconcile_account_balance_atomic(
  p_user_id UUID,
  p_account_id UUID,
  p_actual_balance BIGINT,
  p_resolution_type TEXT DEFAULT 'adjustment',
  p_category_id UUID DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_clean_key TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
  v_ext_msg_id VARCHAR(128) := CASE
    WHEN NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '') IS NOT NULL
      THEN LEFT('reconcile_' || TRIM(p_idempotency_key), 128)::VARCHAR(128)
    ELSE NULL
  END;
  v_clean_note TEXT := NULLIF(TRIM(COALESCE(p_note, '')), '');
  v_existing RECORD;
  v_wallet RECORD;
  v_delta BIGINT;
  v_effective_resolution TEXT;
  v_tx_type TEXT;
  v_cat_id UUID;
  v_tx_id UUID := NULL;
  v_desc TEXT;
  v_reconcile_id UUID;
BEGIN
  IF p_actual_balance IS NULL THEN
    RAISE EXCEPTION 'INVALID_ACTUAL_BALANCE';
  END IF;

  IF p_actual_balance < 0 THEN
    RAISE EXCEPTION 'NEGATIVE_TARGET_BALANCE';
  END IF;

  IF p_resolution_type NOT IN ('matched', 'adjustment', 'recorded_mutation') THEN
    RAISE EXCEPTION 'INVALID_RESOLUTION_TYPE';
  END IF;

  SELECT id, name, current_balance, is_archived
  INTO v_wallet
  FROM public.wallets
  WHERE id = p_account_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  IF v_wallet.is_archived THEN
    RAISE EXCEPTION 'WALLET_ARCHIVED';
  END IF;

  IF v_clean_key IS NOT NULL THEN
    SELECT r.*, w.name AS wallet_name
    INTO v_existing
    FROM public.wallet_reconciliations r
    JOIN public.wallets w ON w.id = r.account_id
    WHERE r.user_id = p_user_id
      AND r.idempotency_key = v_clean_key
    LIMIT 1;

    IF FOUND THEN
      IF v_existing.account_id <> p_account_id OR v_existing.actual_balance::BIGINT <> p_actual_balance THEN
        RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT';
      END IF;

      RETURN jsonb_build_object(
        'reconciliationId', v_existing.id,
        'accountId', v_existing.account_id,
        'accountName', v_existing.wallet_name,
        'recordedBalance', v_existing.recorded_balance::BIGINT,
        'actualBalance', v_existing.actual_balance::BIGINT,
        'delta', v_existing.delta::BIGINT,
        'resolutionType', v_existing.resolution_type,
        'transactionId', v_existing.adjustment_transaction_id,
        'reconciledAt', v_existing.reconciled_at,
        'idempotentReplay', true
      );
    END IF;
  END IF;

  v_delta := p_actual_balance - v_wallet.current_balance;

  IF v_delta = 0 THEN
    v_effective_resolution := 'matched';

    UPDATE public.wallets
    SET last_reconciled_at = v_now
    WHERE id = v_wallet.id;
  ELSE
    IF p_resolution_type = 'matched' THEN
      v_effective_resolution := 'adjustment';
    ELSE
      v_effective_resolution := p_resolution_type;
    END IF;

    IF v_effective_resolution = 'adjustment' THEN
      SELECT id INTO v_cat_id
      FROM public.categories
      WHERE (user_id IS NULL OR user_id = p_user_id)
        AND slug = 'lainnya'
        AND type = 'expense'
      ORDER BY user_id NULLS LAST
      LIMIT 1;

      IF v_cat_id IS NULL THEN
        SELECT id INTO v_cat_id
        FROM public.categories
        WHERE user_id IS NULL OR user_id = p_user_id
        LIMIT 1;
      END IF;

      v_desc := COALESCE(v_clean_note, 'Penyesuaian saldo (rekonsiliasi)');

      INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, signed_delta,
        description, source, external_message_id, transaction_date
      )
      VALUES (
        p_user_id, v_wallet.id, v_cat_id, 'adjustment', ABS(v_delta), v_delta,
        v_desc, 'web', v_ext_msg_id, v_now
      )
      RETURNING id INTO v_tx_id;
    ELSE
      v_tx_type := CASE WHEN v_delta > 0 THEN 'income' ELSE 'expense' END;

      IF p_category_id IS NOT NULL THEN
        SELECT id INTO v_cat_id
        FROM public.categories
        WHERE id = p_category_id
          AND (user_id IS NULL OR user_id = p_user_id)
          AND type = v_tx_type
        LIMIT 1;
      END IF;

      IF v_cat_id IS NULL THEN
        SELECT id INTO v_cat_id
        FROM public.categories
        WHERE (user_id IS NULL OR user_id = p_user_id)
          AND type = v_tx_type
          AND slug IN ('lainnya-in', 'lainnya', 'lainnya-masuk')
        ORDER BY user_id NULLS LAST, CASE WHEN slug = 'lainnya-in' THEN 0 ELSE 1 END
        LIMIT 1;
      END IF;

      IF v_cat_id IS NULL THEN
        SELECT id INTO v_cat_id
        FROM public.categories
        WHERE (user_id IS NULL OR user_id = p_user_id)
          AND type = v_tx_type
        ORDER BY user_id NULLS LAST
        LIMIT 1;
      END IF;

      v_desc := COALESCE(
        v_clean_note,
        CASE
          WHEN v_delta > 0 THEN 'Pemasukan selisih rekonsiliasi ' || v_wallet.name
          ELSE 'Pengeluaran selisih rekonsiliasi ' || v_wallet.name
        END
      );

      INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount,
        description, source, external_message_id, transaction_date
      )
      VALUES (
        p_user_id, v_wallet.id, v_cat_id, v_tx_type, ABS(v_delta),
        v_desc, 'web', v_ext_msg_id, v_now
      )
      RETURNING id INTO v_tx_id;
    END IF;

    UPDATE public.wallets
    SET current_balance = p_actual_balance,
        last_reconciled_at = v_now
    WHERE id = v_wallet.id;
  END IF;

  INSERT INTO public.wallet_reconciliations (
    user_id, account_id, recorded_balance, actual_balance, delta,
    resolution_type, adjustment_transaction_id, note, idempotency_key, reconciled_at
  )
  VALUES (
    p_user_id, v_wallet.id, v_wallet.current_balance, p_actual_balance, v_delta,
    v_effective_resolution, v_tx_id, v_clean_note, v_clean_key, v_now
  )
  RETURNING id INTO v_reconcile_id;

  RETURN jsonb_build_object(
    'reconciliationId', v_reconcile_id,
    'accountId', v_wallet.id,
    'accountName', v_wallet.name,
    'recordedBalance', v_wallet.current_balance,
    'actualBalance', p_actual_balance,
    'delta', v_delta,
    'resolutionType', v_effective_resolution,
    'transactionId', v_tx_id,
    'reconciledAt', v_now,
    'idempotentReplay', false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reconcile_wallet_balance(
    p_user_id UUID,
    p_wallet_id UUID,
    p_target_balance BIGINT,
    p_external_message_id VARCHAR DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := now();
    v_existing_id UUID;
    v_wallet RECORD;
    v_diff BIGINT;
    v_cat_id UUID;
    v_tx_id UUID := NULL;
    v_total_balance BIGINT;
    v_desc TEXT;
    v_ext_id VARCHAR(128) := NULLIF(LEFT(TRIM(COALESCE(p_external_message_id, '')), 128), '')::VARCHAR;
    v_idem_key TEXT := CASE
      WHEN NULLIF(TRIM(COALESCE(p_external_message_id, '')), '') IS NOT NULL
      THEN LEFT('legacy_' || TRIM(p_external_message_id), 128)
      ELSE NULL
    END;
BEGIN
    IF p_target_balance IS NULL OR p_target_balance < 0 THEN
        RAISE EXCEPTION 'NEGATIVE_TARGET_BALANCE';
    END IF;

    IF v_ext_id IS NOT NULL THEN
        SELECT id INTO v_existing_id
        FROM public.transactions
        WHERE external_message_id = v_ext_id
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'duplicate', true,
                'transaction_id', v_existing_id
            );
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

    v_diff := p_target_balance - v_wallet.current_balance;

    IF v_diff = 0 THEN
        UPDATE public.wallets
        SET last_reconciled_at = v_now
        WHERE id = v_wallet.id;

        INSERT INTO public.wallet_reconciliations (
            user_id, account_id, recorded_balance, actual_balance, delta,
            resolution_type, adjustment_transaction_id, note, idempotency_key, reconciled_at
        )
        VALUES (
            p_user_id, v_wallet.id, v_wallet.current_balance, p_target_balance, 0,
            'matched', NULL, 'Rekonsiliasi saldo ' || v_wallet.name, v_idem_key, v_now
        )
        ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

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
    SET current_balance = p_target_balance,
        last_reconciled_at = v_now
    WHERE id = v_wallet.id;

    SELECT id INTO v_cat_id
    FROM public.categories
    WHERE user_id IS NULL AND slug = 'lainnya' AND type = 'expense'
    LIMIT 1;

    v_desc := 'Rekonsiliasi saldo ' || v_wallet.name || ' (' ||
              CASE WHEN v_diff > 0 THEN '+' ELSE '-' END ||
              'Rp' || ABS(v_diff)::TEXT || ')';

    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, signed_delta,
        description, source, external_message_id, transaction_date
    )
    VALUES (
        p_user_id, v_wallet.id, v_cat_id, 'adjustment', ABS(v_diff), v_diff,
        v_desc, 'telegram', v_ext_id, v_now
    )
    RETURNING id INTO v_tx_id;

    INSERT INTO public.wallet_reconciliations (
        user_id, account_id, recorded_balance, actual_balance, delta,
        resolution_type, adjustment_transaction_id, note, idempotency_key, reconciled_at
    )
    VALUES (
        p_user_id, v_wallet.id, v_wallet.current_balance, p_target_balance, v_diff,
        'adjustment', v_tx_id, v_desc, v_idem_key, v_now
    )
    ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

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

-- ============================================================================
-- 9. Upgrade archive_wallet_atomic (users -> wallets lock order) &
--    restore_user_backup_atomic (COALESCE NOT NULL defaults)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.archive_wallet_atomic(
    p_user_id UUID,
    p_wallet_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_target RECORD;
    v_active_count INT := 0;
    v_current_default UUID;
    v_new_default_id UUID := NULL;
BEGIN
    -- Canonical lock order: users FIRST, then wallets ORDER BY id ASC (matches restore_user_backup_atomic)
    SELECT default_wallet_id
    INTO v_current_default
    FROM public.users
    WHERE id = p_user_id
    FOR UPDATE;

    PERFORM 1
    FROM public.wallets
    WHERE user_id = p_user_id
      AND (is_archived = false OR id = p_wallet_id)
    ORDER BY id ASC
    FOR UPDATE;

    SELECT id, name, current_balance, is_archived
    INTO v_target
    FROM public.wallets
    WHERE id = p_wallet_id
      AND user_id = p_user_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'WALLET_NOT_FOUND';
    END IF;

    IF v_target.is_archived THEN
        RETURN jsonb_build_object(
            'archivedWalletId', p_wallet_id,
            'newDefaultWalletId', v_current_default,
            'alreadyArchived', true
        );
    END IF;

    IF COALESCE(v_target.current_balance, 0) <> 0 THEN
        RAISE EXCEPTION 'WALLET_BALANCE_NOT_ZERO';
    END IF;

    SELECT COUNT(*)::INT
    INTO v_active_count
    FROM public.wallets
    WHERE user_id = p_user_id
      AND is_archived = false;

    IF v_active_count <= 1 THEN
        RAISE EXCEPTION 'LAST_ACTIVE_WALLET';
    END IF;

    UPDATE public.wallets
    SET is_archived = true,
        archived_at = now()
    WHERE id = p_wallet_id
      AND user_id = p_user_id;

    IF v_current_default = p_wallet_id THEN
        SELECT id
        INTO v_new_default_id
        FROM public.wallets
        WHERE user_id = p_user_id
          AND is_archived = false
          AND id <> p_wallet_id
        ORDER BY created_at ASC, id ASC
        LIMIT 1;

        UPDATE public.users
        SET default_wallet_id = v_new_default_id
        WHERE id = p_user_id;
    ELSE
        v_new_default_id := v_current_default;
    END IF;

    RETURN jsonb_build_object(
        'archivedWalletId', p_wallet_id,
        'newDefaultWalletId', v_new_default_id,
        'alreadyArchived', false
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.restore_user_backup_atomic(
  p_user_id UUID,
  p_snapshot JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_max_safe_amount CONSTANT BIGINT := 1000000000000;
  v_schema_version INT;
  v_data JSONB;
  v_sys_refs JSONB;
  v_wallets JSONB;
  v_categories JSONB;
  v_payment_accounts JSONB;
  v_savings_goals JSONB;
  v_budgets JSONB;
  v_receivables JSONB;
  v_debts JSONB;
  v_transactions JSONB;
  v_debt_payments JSONB;
  v_wallet_reconciliations JSONB;
  v_active_wallet_count INT := 0;
  v_item JSONB;
  v_id UUID;
  v_wallet_id UUID;
  v_target_wallet_id UUID;
  v_to_wallet_id UUID;
  v_debt_id UUID;
  v_adj_tx_id UUID;
  v_raw_cat_id UUID;
  v_resolved_cat_id UUID;
  v_ref_slug TEXT;
  v_ref_name TEXT;
  v_ref_type TEXT;
  v_fallback_expense_cat UUID;
  v_fallback_income_cat UUID;
  v_tx_type TEXT;
  v_tx_amount BIGINT;
  v_tx_signed_delta BIGINT;
  v_tx_source TEXT;
  v_ext_msg_id VARCHAR(128);
  v_default_wallet_raw TEXT;
  v_default_wallet_id UUID := NULL;
  v_init_bal BIGINT;
  v_curr_bal BIGINT;
  v_total_amt BIGINT;
  v_paid_amt BIGINT;
  v_drift_row RECORD;
  v_all_wallet_audit RECORD;
  v_restored_wallets INT := 0;
  v_restored_categories INT := 0;
  v_restored_payment_accounts INT := 0;
  v_restored_savings_goals INT := 0;
  v_restored_budgets INT := 0;
  v_restored_receivables INT := 0;
  v_restored_debts INT := 0;
  v_restored_transactions INT := 0;
  v_restored_debt_payments INT := 0;
  v_restored_reconciliations INT := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_USER_ID';
  END IF;

  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_SNAPSHOT_FORMAT';
  END IF;

  PERFORM 1
  FROM public.users
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  BEGIN
    v_schema_version := (p_snapshot->>'schemaVersion')::INT;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'UNSUPPORTED_SCHEMA_VERSION';
  END;

  IF v_schema_version IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'UNSUPPORTED_SCHEMA_VERSION';
  END IF;

  v_data := p_snapshot->'data';
  IF v_data IS NULL OR jsonb_typeof(v_data) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_SNAPSHOT_DATA';
  END IF;

  v_sys_refs := COALESCE(p_snapshot->'systemCategoryRefs', '[]'::jsonb);
  v_wallets := COALESCE(v_data->'wallets', '[]'::jsonb);
  v_categories := COALESCE(v_data->'categories', '[]'::jsonb);
  v_payment_accounts := COALESCE(v_data->'paymentAccounts', '[]'::jsonb);
  v_savings_goals := COALESCE(v_data->'savingsGoals', '[]'::jsonb);
  v_budgets := COALESCE(v_data->'budgets', '[]'::jsonb);
  v_receivables := COALESCE(v_data->'receivables', '[]'::jsonb);
  v_debts := COALESCE(v_data->'debts', '[]'::jsonb);
  v_transactions := COALESCE(v_data->'transactions', '[]'::jsonb);
  v_debt_payments := COALESCE(v_data->'debtPayments', '[]'::jsonb);
  v_wallet_reconciliations := COALESCE(v_data->'walletReconciliations', '[]'::jsonb);

  IF jsonb_typeof(v_sys_refs) <> 'array'
     OR jsonb_typeof(v_wallets) <> 'array'
     OR jsonb_typeof(v_categories) <> 'array'
     OR jsonb_typeof(v_payment_accounts) <> 'array'
     OR jsonb_typeof(v_savings_goals) <> 'array'
     OR jsonb_typeof(v_budgets) <> 'array'
     OR jsonb_typeof(v_receivables) <> 'array'
     OR jsonb_typeof(v_debts) <> 'array'
     OR jsonb_typeof(v_transactions) <> 'array'
     OR jsonb_typeof(v_debt_payments) <> 'array'
     OR jsonb_typeof(v_wallet_reconciliations) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_SNAPSHOT_ARRAYS';
  END IF;

  SELECT COUNT(*)
  INTO v_active_wallet_count
  FROM jsonb_array_elements(v_wallets) AS elem
  WHERE COALESCE((elem->>'is_archived')::BOOLEAN, false) = false;

  IF v_active_wallet_count < 1 THEN
    RAISE EXCEPTION 'INVALID_BACKUP_NO_ACTIVE_WALLET';
  END IF;

  SELECT id INTO v_fallback_expense_cat
  FROM public.categories
  WHERE user_id IS NULL AND type = 'expense' AND slug IN ('lainnya', 'other', 'lain-lain')
  ORDER BY CASE WHEN slug = 'lainnya' THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  IF v_fallback_expense_cat IS NULL THEN
    SELECT id INTO v_fallback_expense_cat
    FROM public.categories
    WHERE user_id IS NULL AND type = 'expense'
    ORDER BY created_at ASC
    LIMIT 1;
  END IF;

  SELECT id INTO v_fallback_income_cat
  FROM public.categories
  WHERE user_id IS NULL AND type = 'income' AND slug IN ('lainnya-in', 'lainnya', 'other-income')
  ORDER BY CASE WHEN slug = 'lainnya-in' THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  IF v_fallback_income_cat IS NULL THEN
    SELECT id INTO v_fallback_income_cat
    FROM public.categories
    WHERE user_id IS NULL AND type = 'income'
    ORDER BY created_at ASC
    LIMIT 1;
  END IF;

  UPDATE public.users
  SET default_wallet_id = NULL
  WHERE id = p_user_id;

  UPDATE public.pending_receipts
  SET wallet_id = NULL,
      category_id = NULL,
      status = CASE
        WHEN status IN ('pending', 'split_ready', 'awaiting_split') THEN 'cancelled'
        ELSE status
      END,
      updated_at = v_now
  WHERE user_id = p_user_id;

  UPDATE public.pending_balance_adjustments
  SET status = 'cancelled'
  WHERE user_id = p_user_id::text
    AND status = 'pending';

  DELETE FROM public.wallet_reconciliations WHERE user_id = p_user_id;
  DELETE FROM public.debt_payments WHERE user_id = p_user_id::text;
  DELETE FROM public.transactions WHERE user_id = p_user_id;
  DELETE FROM public.debts WHERE user_id = p_user_id::text;
  DELETE FROM public.receivables WHERE user_id = p_user_id;
  DELETE FROM public.category_budgets WHERE user_id = p_user_id::text;
  DELETE FROM public.budgets WHERE user_id = p_user_id;
  DELETE FROM public.savings_goals WHERE user_id = p_user_id;
  DELETE FROM public.categories WHERE user_id = p_user_id;
  DELETE FROM public.wallets WHERE user_id = p_user_id;

  -- 1. Restore wallets
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_wallets) LOOP
    v_id := (v_item->>'id')::UUID;
    v_init_bal := COALESCE((v_item->>'initial_balance')::BIGINT, 0);
    v_curr_bal := COALESCE((v_item->>'current_balance')::BIGINT, 0);

    IF ABS(v_init_bal) > v_max_safe_amount OR ABS(v_curr_bal) > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    INSERT INTO public.wallets (
      id, user_id, name, slug, type, initial_balance, current_balance,
      is_archived, archived_at, last_reconciled_at, ledger_baseline_synced, created_at
    ) VALUES (
      v_id,
      p_user_id,
      COALESCE(NULLIF(TRIM(v_item->>'name'), ''), 'Dompet'),
      COALESCE(NULLIF(TRIM(v_item->>'slug'), ''), 'dompet-' || left(replace(v_id::text, '-', ''), 8)),
      CASE
        WHEN v_item->>'type' IN ('cash', 'bank', 'ewallet', 'investment') THEN v_item->>'type'
        ELSE 'bank'
      END,
      v_init_bal,
      v_curr_bal,
      COALESCE((v_item->>'is_archived')::BOOLEAN, false),
      NULLIF(v_item->>'archived_at', '')::TIMESTAMPTZ,
      NULLIF(v_item->>'last_reconciled_at', '')::TIMESTAMPTZ,
      COALESCE((v_item->>'ledger_baseline_synced')::BOOLEAN, true),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_wallets := v_restored_wallets + 1;
  END LOOP;

  -- 2. Restore custom user categories (safe NOT NULL defaults for icon & color)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_categories) LOOP
    v_id := (v_item->>'id')::UUID;

    INSERT INTO public.categories (
      id, user_id, name, slug, type, icon, color, created_at
    ) VALUES (
      v_id,
      p_user_id,
      COALESCE(NULLIF(TRIM(v_item->>'name'), ''), 'Lainnya'),
      COALESCE(NULLIF(TRIM(v_item->>'slug'), ''), 'cat-' || left(replace(v_id::text, '-', ''), 8)),
      CASE
        WHEN v_item->>'type' IN ('expense', 'income') THEN v_item->>'type'
        ELSE 'expense'
      END,
      COALESCE(NULLIF(TRIM(v_item->>'icon'), ''), '📦'),
      COALESCE(NULLIF(left(TRIM(COALESCE(v_item->>'color', '')), 20), ''), '#64748b'),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_categories := v_restored_categories + 1;
  END LOOP;

  -- 3. Restore savings_goals
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_savings_goals) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := NULLIF(v_item->>'linked_wallet_id', '')::UUID;
    v_total_amt := (v_item->>'target_amount')::BIGINT;
    v_paid_amt := COALESCE((v_item->>'current_amount')::BIGINT, 0);

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount OR v_paid_amt < 0 OR v_paid_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF v_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      v_wallet_id := NULL;
    END IF;

    INSERT INTO public.savings_goals (
      id, user_id, linked_wallet_id, name, target_amount, current_amount, target_date, status, created_at
    ) VALUES (
      v_id, p_user_id, v_wallet_id,
      COALESCE(NULLIF(TRIM(v_item->>'name'), ''), 'Target Tabungan'),
      v_total_amt, v_paid_amt,
      NULLIF(v_item->>'target_date', '')::DATE,
      CASE
        WHEN v_item->>'status' IN ('active', 'completed', 'paused') THEN v_item->>'status'
        ELSE 'active'
      END,
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_savings_goals := v_restored_savings_goals + 1;
  END LOOP;

  -- 4. Restore category_budgets
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_budgets) LOOP
    v_id := (v_item->>'id')::UUID;
    v_total_amt := (v_item->>'monthly_limit')::BIGINT;

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    INSERT INTO public.category_budgets (
      id, user_id, category, monthly_limit, created_at, updated_at
    ) VALUES (
      v_id, p_user_id::text, TRIM(v_item->>'category'), v_total_amt,
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now),
      COALESCE(NULLIF(v_item->>'updated_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_budgets := v_restored_budgets + 1;
  END LOOP;

  -- 5. Restore receivables (safe NOT NULL default for merchant)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_receivables) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := NULLIF(v_item->>'wallet_id', '')::UUID;

    IF v_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF (v_item->>'total_amount')::NUMERIC <= 0
       OR (v_item->>'total_amount')::NUMERIC > v_max_safe_amount
       OR COALESCE((v_item->>'paid_amount')::NUMERIC, 0) < 0
       OR COALESCE((v_item->>'paid_amount')::NUMERIC, 0) > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    INSERT INTO public.receivables (
      id, user_id, debtor_name, debtor_name_normalized, merchant, items_summary,
      total_amount, paid_amount, status, wallet_id, receipt_draft_id, occurred_at, settled_at, created_at
    ) VALUES (
      v_id, p_user_id,
      TRIM(v_item->>'debtor_name'),
      COALESCE(NULLIF(TRIM(v_item->>'debtor_name_normalized'), ''), LOWER(TRIM(v_item->>'debtor_name'))),
      COALESCE(NULLIF(TRIM(v_item->>'merchant'), ''), 'Talangan'),
      NULLIF(v_item->>'items_summary', ''),
      (v_item->>'total_amount')::NUMERIC(15, 2),
      COALESCE((v_item->>'paid_amount')::NUMERIC(15, 2), 0),
      CASE
        WHEN v_item->>'status' IN ('unpaid', 'partial', 'paid', 'cancelled') THEN v_item->>'status'
        ELSE 'unpaid'
      END,
      v_wallet_id,
      NULL,
      COALESCE(NULLIF(v_item->>'occurred_at', '')::TIMESTAMPTZ, v_now),
      NULLIF(v_item->>'settled_at', '')::TIMESTAMPTZ,
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_receivables := v_restored_receivables + 1;
  END LOOP;

  -- 6. Restore debts
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_debts) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := NULLIF(v_item->>'source_wallet_id', '')::UUID;
    v_total_amt := (v_item->>'total_amount')::BIGINT;
    v_paid_amt := COALESCE((v_item->>'paid_amount')::BIGINT, 0);

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount OR v_paid_amt < 0 OR v_paid_amt > v_total_amt THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF v_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    INSERT INTO public.debts (
      id, user_id, direction, counterparty_name, total_amount, paid_amount,
      due_date, last_reminded_date, note, status, source_wallet_id, affects_wallet, created_at, updated_at
    ) VALUES (
      v_id, p_user_id::text, v_item->>'direction', TRIM(v_item->>'counterparty_name'),
      v_total_amt, v_paid_amt,
      NULLIF(v_item->>'due_date', '')::DATE,
      NULLIF(v_item->>'last_reminded_date', '')::DATE,
      NULLIF(v_item->>'note', ''),
      CASE
        WHEN v_item->>'status' IN ('unpaid', 'partial', 'paid') THEN v_item->>'status'
        ELSE 'unpaid'
      END,
      v_wallet_id,
      COALESCE((v_item->>'affects_wallet')::BOOLEAN, false),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now),
      COALESCE(NULLIF(v_item->>'updated_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_debts := v_restored_debts + 1;
  END LOOP;

  -- 7. Restore transactions
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_transactions) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := (v_item->>'wallet_id')::UUID;
    v_target_wallet_id := NULLIF(v_item->>'target_wallet_id', '')::UUID;
    v_to_wallet_id := NULLIF(v_item->>'to_wallet_id', '')::UUID;
    v_tx_type := v_item->>'type';
    v_tx_amount := (v_item->>'amount')::BIGINT;
    v_tx_signed_delta := NULLIF(v_item->>'signed_delta', '')::BIGINT;
    v_tx_source := COALESCE(NULLIF(TRIM(v_item->>'source'), ''), 'web');

    IF v_tx_amount <= 0 OR v_tx_amount > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF v_tx_signed_delta IS NOT NULL AND ABS(v_tx_signed_delta) > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF v_tx_source NOT IN ('whatsapp', 'telegram', 'web', 'mobile') THEN
      v_tx_source := 'web';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF v_tx_type = 'transfer' THEN
      v_target_wallet_id := COALESCE(v_target_wallet_id, v_to_wallet_id);
      v_to_wallet_id := COALESCE(v_to_wallet_id, v_target_wallet_id);
    END IF;

    IF v_target_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_target_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF v_to_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_to_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    v_raw_cat_id := NULLIF(v_item->>'category_id', '')::UUID;
    v_resolved_cat_id := NULL;

    IF v_raw_cat_id IS NOT NULL THEN
      SELECT id INTO v_resolved_cat_id
      FROM public.categories
      WHERE id = v_raw_cat_id
        AND (user_id IS NULL OR user_id = p_user_id)
      LIMIT 1;
    END IF;

    IF v_resolved_cat_id IS NULL AND v_raw_cat_id IS NOT NULL THEN
      SELECT ref->>'slug', ref->>'name', ref->>'type'
      INTO v_ref_slug, v_ref_name, v_ref_type
      FROM jsonb_array_elements(v_sys_refs) AS ref
      WHERE (ref->>'id') = v_raw_cat_id::text
      LIMIT 1;

      IF v_ref_slug IS NOT NULL OR v_ref_name IS NOT NULL THEN
        SELECT id INTO v_resolved_cat_id
        FROM public.categories
        WHERE user_id IS NULL
          AND (v_ref_type IS NULL OR type = v_ref_type)
          AND (
            (v_ref_slug IS NOT NULL AND slug = v_ref_slug)
            OR (v_ref_name IS NOT NULL AND LOWER(name) = LOWER(v_ref_name))
          )
        ORDER BY CASE WHEN slug = v_ref_slug THEN 0 ELSE 1 END
        LIMIT 1;
      END IF;
    END IF;

    IF v_resolved_cat_id IS NULL THEN
      IF v_tx_type IN ('income', 'pelunasan') THEN
        v_resolved_cat_id := COALESCE(v_fallback_income_cat, v_fallback_expense_cat);
      ELSE
        v_resolved_cat_id := COALESCE(v_fallback_expense_cat, v_fallback_income_cat);
      END IF;
    END IF;

    IF v_resolved_cat_id IS NULL THEN
      RAISE EXCEPTION 'CATEGORY_RESOLUTION_FAILED';
    END IF;

    v_ext_msg_id := NULLIF(left(COALESCE(v_item->>'external_message_id', ''), 128), '');
    IF v_ext_msg_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.transactions
      WHERE external_message_id = v_ext_msg_id
        AND user_id <> p_user_id
    ) THEN
      v_ext_msg_id := NULL;
    END IF;

    INSERT INTO public.transactions (
      id, user_id, wallet_id, target_wallet_id, to_wallet_id, category_id,
      type, amount, signed_delta, description, source, external_message_id,
      transaction_date, created_at, deleted_at
    ) VALUES (
      v_id, p_user_id, v_wallet_id, v_target_wallet_id, v_to_wallet_id, v_resolved_cat_id,
      v_tx_type, v_tx_amount, v_tx_signed_delta,
      COALESCE(v_item->>'description', ''),
      v_tx_source, v_ext_msg_id,
      COALESCE(NULLIF(v_item->>'transaction_date', '')::TIMESTAMPTZ, v_now),
      COALESCE(NULLIF(v_item->>'created_at', '')::TIMESTAMPTZ, v_now),
      NULLIF(v_item->>'deleted_at', '')::TIMESTAMPTZ
    );
    v_restored_transactions := v_restored_transactions + 1;
  END LOOP;

  -- 8. Restore debt_payments (explicit NOT NULL wallet_id guard)
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_debt_payments) LOOP
    v_id := (v_item->>'id')::UUID;
    v_debt_id := (v_item->>'debt_id')::UUID;
    v_wallet_id := NULLIF(v_item->>'wallet_id', '')::UUID;
    v_total_amt := (v_item->>'amount')::BIGINT;

    IF v_total_amt <= 0 OR v_total_amt > v_max_safe_amount THEN
      RAISE EXCEPTION 'INVALID_AMOUNT_OUT_OF_RANGE';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.debts WHERE id = v_debt_id AND user_id = p_user_id::text
    ) THEN
      RAISE EXCEPTION 'INVALID_DEBT_REFERENCE';
    END IF;

    IF v_wallet_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    INSERT INTO public.debt_payments (
      id, debt_id, user_id, wallet_id, amount, idempotency_key, note, paid_at
    ) VALUES (
      v_id, v_debt_id, p_user_id::text, v_wallet_id, v_total_amt,
      NULLIF(v_item->>'idempotency_key', ''),
      NULLIF(v_item->>'note', ''),
      COALESCE(NULLIF(v_item->>'paid_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_debt_payments := v_restored_debt_payments + 1;
  END LOOP;

  -- 9. Restore wallet_reconciliations
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_wallet_reconciliations) LOOP
    v_id := (v_item->>'id')::UUID;
    v_wallet_id := (v_item->>'account_id')::UUID;
    v_adj_tx_id := NULLIF(v_item->>'adjustment_transaction_id', '')::UUID;

    IF NOT EXISTS (
      SELECT 1 FROM public.wallets WHERE id = v_wallet_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'INVALID_WALLET_REFERENCE';
    END IF;

    IF v_adj_tx_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.transactions WHERE id = v_adj_tx_id AND user_id = p_user_id
    ) THEN
      v_adj_tx_id := NULL;
    END IF;

    INSERT INTO public.wallet_reconciliations (
      id, user_id, account_id, recorded_balance, actual_balance, delta,
      resolution_type, adjustment_transaction_id, note, idempotency_key, reconciled_at
    ) VALUES (
      v_id, p_user_id, v_wallet_id,
      (v_item->>'recorded_balance')::NUMERIC,
      (v_item->>'actual_balance')::NUMERIC,
      (v_item->>'delta')::NUMERIC,
      v_item->>'resolution_type',
      v_adj_tx_id,
      NULLIF(v_item->>'note', ''),
      NULLIF(v_item->>'idempotency_key', ''),
      COALESCE(NULLIF(v_item->>'reconciled_at', '')::TIMESTAMPTZ, v_now)
    );
    v_restored_reconciliations := v_restored_reconciliations + 1;
  END LOOP;

  -- 10. Restore user preferences
  v_default_wallet_raw := NULLIF(TRIM(COALESCE(p_snapshot->'userPreferences'->>'defaultWalletId', '')), '');
  IF v_default_wallet_raw IS NOT NULL THEN
    BEGIN
      v_default_wallet_id := v_default_wallet_raw::UUID;
    EXCEPTION WHEN OTHERS THEN
      v_default_wallet_id := NULL;
    END;

    IF v_default_wallet_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.wallets
      WHERE id = v_default_wallet_id AND user_id = p_user_id AND is_archived = false
    ) THEN
      v_default_wallet_id := NULL;
    END IF;
  END IF;

  UPDATE public.users
  SET default_wallet_id = v_default_wallet_id,
      payment_accounts = v_payment_accounts
  WHERE id = p_user_id;

  v_restored_payment_accounts := jsonb_array_length(v_payment_accounts);

  -- 11. MANDATORY POST-RESTORE SELF-AUDIT LEDGER INTEGRITY GATE
  SELECT account_id, account_name, stored_balance, computed_balance, drift, is_healthy
  INTO v_drift_row
  FROM public.check_ledger_integrity_for_user(p_user_id)
  WHERE drift <> 0 OR is_healthy = false
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'RESTORE_LEDGER_DRIFT_DETECTED: wallet=% stored=% computed=% drift=%',
      v_drift_row.account_name, v_drift_row.stored_balance, v_drift_row.computed_balance, v_drift_row.drift;
  END IF;

  SELECT
    w.id AS account_id,
    w.name AS account_name,
    w.is_archived,
    w.current_balance AS stored_balance,
    (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id))::BIGINT AS computed_balance,
    (w.current_balance - (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id)))::BIGINT AS drift
  INTO v_all_wallet_audit
  FROM public.wallets w
  WHERE w.user_id = p_user_id
    AND (
      w.current_balance <> (w.initial_balance + public.compute_wallet_ledger_net(p_user_id, w.id))::BIGINT
      OR (w.is_archived = true AND w.current_balance <> 0)
    )
  ORDER BY w.created_at ASC
  LIMIT 1;

  IF FOUND THEN
    IF v_all_wallet_audit.is_archived AND v_all_wallet_audit.stored_balance <> 0 THEN
      RAISE EXCEPTION 'RESTORE_LEDGER_DRIFT_DETECTED: archived_wallet=% non_zero_balance=%',
        v_all_wallet_audit.account_name, v_all_wallet_audit.stored_balance;
    END IF;

    RAISE EXCEPTION 'RESTORE_LEDGER_DRIFT_DETECTED: wallet=% archived=% stored=% computed=% drift=%',
      v_all_wallet_audit.account_name, v_all_wallet_audit.is_archived,
      v_all_wallet_audit.stored_balance, v_all_wallet_audit.computed_balance, v_all_wallet_audit.drift;
  END IF;

  RETURN jsonb_build_object(
    'restoredAt', v_now,
    'restoredCounts', jsonb_build_object(
      'wallets', v_restored_wallets,
      'categories', v_restored_categories,
      'paymentAccounts', v_restored_payment_accounts,
      'savingsGoals', v_restored_savings_goals,
      'budgets', v_restored_budgets,
      'receivables', v_restored_receivables,
      'debts', v_restored_debts,
      'transactions', v_restored_transactions,
      'debtPayments', v_restored_debt_payments,
      'walletReconciliations', v_restored_reconciliations
    )
  );
END;
$$;

-- ============================================================================
-- 10. Upgrade get_period_summary: half-open WIB interval (< p_end_ts) & LEFT JOIN categories
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_period_summary(
    p_user_id UUID,
    p_start_ts TIMESTAMPTZ,
    p_end_ts TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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
    FROM public.transactions
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
      AND transaction_date >= p_start_ts
      AND transaction_date < p_end_ts;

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
            COALESCE(c.name, 'Lainnya') AS category_name,
            COALESCE(c.icon, '📌') AS category_icon
        FROM public.transactions t
        JOIN public.wallets w ON w.id = t.wallet_id
        LEFT JOIN public.categories c ON c.id = t.category_id
        WHERE t.user_id = p_user_id
          AND t.deleted_at IS NULL
          AND t.transaction_date >= p_start_ts
          AND t.transaction_date < p_end_ts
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

-- ============================================================================
-- 11. Upgrade pending receipt confirmation RPCs: expires_at guard + split math parity
-- ============================================================================
CREATE OR REPLACE FUNCTION public.confirm_pending_receipt(
    p_user_id UUID,
    p_draft_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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
    SELECT id, user_id, merchant, description, amount, type, category_id, wallet_id, occurred_at, status, expires_at
    INTO v_draft
    FROM public.pending_receipts
    WHERE id = p_draft_id
      AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('confirmed', false, 'code', 'NOT_FOUND', 'message', 'Draft struk tidak ditemukan.');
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

    IF v_draft.expires_at IS NOT NULL AND v_draft.expires_at <= NOW() THEN
        UPDATE public.pending_receipts SET status = 'cancelled', updated_at = NOW() WHERE id = p_draft_id;
        RETURN jsonb_build_object(
            'confirmed', false,
            'code', 'EXPIRED',
            'message', 'Draft struk sudah kedaluwarsa. Silakan kirim ulang foto struk.'
        );
    END IF;

    v_amount := ROUND(v_draft.amount)::BIGINT;
    IF v_amount <= 0 THEN
        RETURN jsonb_build_object('confirmed', false, 'code', 'INVALID_AMOUNT', 'message', 'Nominal struk harus lebih dari 0.');
    END IF;

    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance, is_archived
        INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id AND user_id = p_user_id
        FOR UPDATE;

        IF FOUND AND v_wallet.is_archived THEN
            RAISE EXCEPTION 'WALLET_ARCHIVED';
        END IF;
    END IF;

    IF v_wallet.id IS NULL THEN
        SELECT id, name, current_balance
        INTO v_wallet
        FROM public.wallets
        WHERE user_id = p_user_id AND is_archived = false
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE;
    END IF;

    IF v_wallet.id IS NULL THEN
        RETURN jsonb_build_object('confirmed', false, 'code', 'WALLET_NOT_FOUND', 'message', 'Dompet aktif tidak ditemukan.');
    END IF;

    IF v_draft.category_id IS NOT NULL THEN
        SELECT id, name, icon INTO v_category FROM public.categories WHERE id = v_draft.category_id;
    END IF;

    IF v_category.id IS NULL THEN
        SELECT id, name, icon INTO v_category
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

    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

    v_ext_id := 'tg_rcpt_' || p_draft_id::text;

    INSERT INTO public.transactions (
        user_id, wallet_id, category_id, type, amount, description, source, external_message_id, transaction_date
    )
    VALUES (
        p_user_id, v_wallet.id, v_category.id, v_draft.type, v_amount,
        TRIM(v_draft.description), 'telegram', v_ext_id, v_draft.occurred_at
    )
    RETURNING id INTO v_tx_id;

    UPDATE public.pending_receipts SET status = 'confirmed', updated_at = NOW() WHERE id = p_draft_id;

    SELECT COALESCE(SUM(current_balance), 0) INTO v_total_balance
    FROM public.wallets
    WHERE user_id = p_user_id AND is_archived = false;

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

CREATE OR REPLACE FUNCTION public.confirm_split_self_only(
    p_user_id UUID,
    p_draft_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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
    SELECT id, user_id, merchant, description, category_id, wallet_id, occurred_at, status, split_json, expires_at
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

    IF v_draft.expires_at IS NOT NULL AND v_draft.expires_at <= NOW() THEN
        UPDATE public.pending_receipts SET status = 'cancelled', updated_at = NOW() WHERE id = p_draft_id;
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk sudah kedaluwarsa. Silakan kirim ulang foto struk.');
    END IF;

    v_my_amount := ROUND(COALESCE((v_draft.split_json->>'my_total')::NUMERIC, 0))::BIGINT;
    IF v_my_amount <= 0 THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Porsi Saya bernilai Rp0, tidak ada pengeluaran untuk dicatat.');
    END IF;

    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance, is_archived INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id AND user_id = p_user_id
        FOR UPDATE;

        IF FOUND AND v_wallet.is_archived THEN
            RAISE EXCEPTION 'WALLET_ARCHIVED';
        END IF;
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

    SELECT id, name, icon INTO v_category FROM public.categories WHERE id = v_draft.category_id;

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

    UPDATE public.pending_receipts SET status = 'confirmed', updated_at = NOW() WHERE id = p_draft_id;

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

CREATE OR REPLACE FUNCTION public.confirm_split_talangan(
    p_user_id UUID,
    p_draft_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_draft RECORD;
    v_wallet RECORD;
    v_category RECORD;
    v_cat_lainnya_id UUID;
    v_grand_total BIGINT;
    v_my_amount BIGINT;
    v_others_total BIGINT;
    v_friends_sum BIGINT := 0;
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
    SELECT id, user_id, merchant, amount, category_id, wallet_id, occurred_at, status, split_json, expires_at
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

    IF v_draft.expires_at IS NOT NULL AND v_draft.expires_at <= NOW() THEN
        UPDATE public.pending_receipts SET status = 'cancelled', updated_at = NOW() WHERE id = p_draft_id;
        RETURN jsonb_build_object('confirmed', false, 'message', 'Draft struk sudah kedaluwarsa. Silakan kirim ulang foto struk.');
    END IF;

    v_grand_total := ROUND(v_draft.amount)::BIGINT;
    v_my_amount := ROUND(COALESCE((v_draft.split_json->>'my_total')::NUMERIC, 0))::BIGINT;

    IF v_grand_total <= 0 OR v_my_amount < 0 OR v_my_amount > v_grand_total THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Rincian split bill tidak valid (porsi tidak cocok dengan total struk).');
    END IF;

    v_others_total := v_grand_total - v_my_amount;

    FOR v_friend IN SELECT * FROM jsonb_array_elements(COALESCE(v_draft.split_json->'friends', '[]'::jsonb))
    LOOP
        v_friend_amount := ROUND(COALESCE((v_friend->>'final_amount')::NUMERIC, 0))::BIGINT;
        IF v_friend_amount <= 0 THEN
            RETURN jsonb_build_object('confirmed', false, 'message', 'Nominal porsi teman pada split bill harus lebih dari Rp0.');
        END IF;
        v_friends_sum := v_friends_sum + v_friend_amount;
    END LOOP;

    IF v_friends_sum <> v_others_total THEN
        RETURN jsonb_build_object('confirmed', false, 'message', 'Total porsi teman tidak sesuai dengan selisih total struk. Ulangi perhitungan split bill.');
    END IF;

    IF v_draft.wallet_id IS NOT NULL THEN
        SELECT id, name, current_balance, is_archived INTO v_wallet
        FROM public.wallets
        WHERE id = v_draft.wallet_id AND user_id = p_user_id
        FOR UPDATE;

        IF FOUND AND v_wallet.is_archived THEN
            RAISE EXCEPTION 'WALLET_ARCHIVED';
        END IF;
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

    SELECT id, name, icon INTO v_category FROM public.categories WHERE id = v_draft.category_id;

    SELECT id INTO v_cat_lainnya_id
    FROM public.categories
    WHERE user_id IS NULL AND type = 'expense' AND slug = 'lainnya'
    LIMIT 1;

    v_new_balance := v_wallet.current_balance - v_grand_total;
    UPDATE public.wallets SET current_balance = v_new_balance WHERE id = v_wallet.id;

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

    FOR v_friend IN SELECT * FROM jsonb_array_elements(COALESCE(v_draft.split_json->'friends', '[]'::jsonb))
    LOOP
        v_friend_amount := ROUND((v_friend->>'final_amount')::NUMERIC)::BIGINT;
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
    END LOOP;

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

    UPDATE public.pending_receipts SET status = 'confirmed', updated_at = NOW() WHERE id = p_draft_id;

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

-- ============================================================================
-- 12. Security Parity: REVOKE PUBLIC/anon/authenticated, GRANT service_role
-- ============================================================================
REVOKE ALL ON FUNCTION public.claim_idempotency_key(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_idempotency_key(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.enforce_wallet_accounting_invariants() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.record_transactions_batch(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_transactions_batch(UUID, JSONB) TO service_role;

REVOKE ALL ON FUNCTION public.undo_transactions_batch(UUID, VARCHAR) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.undo_transactions_batch(UUID, VARCHAR) TO service_role;

REVOKE ALL ON FUNCTION public.delete_transaction_atomic(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_transaction_atomic(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.undo_transaction_by_id(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.undo_transaction_by_id(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.undo_last_transaction(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.undo_last_transaction(UUID) TO service_role;

REVOKE ALL ON FUNCTION public.update_transaction_category(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_transaction_category(UUID, UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.update_transaction_wallet(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_transaction_wallet(UUID, UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.create_debt_atomic(TEXT, TEXT, TEXT, BIGINT, DATE, TEXT, BOOLEAN, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_debt_atomic(TEXT, TEXT, TEXT, BIGINT, DATE, TEXT, BOOLEAN, UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.record_debt_payment_atomic(TEXT, UUID, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_debt_payment_atomic(TEXT, UUID, UUID, BIGINT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.settle_receivable(UUID, TEXT, UUID, NUMERIC, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_receivable(UUID, TEXT, UUID, NUMERIC, UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.update_debt_atomic(TEXT, UUID, TEXT, BIGINT, DATE, BOOLEAN, TEXT, BOOLEAN, BOOLEAN, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_debt_atomic(TEXT, UUID, TEXT, BIGINT, DATE, BOOLEAN, TEXT, BOOLEAN, BOOLEAN, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.reconcile_account_balance_atomic(UUID, UUID, BIGINT, TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_account_balance_atomic(UUID, UUID, BIGINT, TEXT, UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.reconcile_wallet_balance(UUID, UUID, BIGINT, VARCHAR) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_wallet_balance(UUID, UUID, BIGINT, VARCHAR) TO service_role;

REVOKE ALL ON FUNCTION public.archive_wallet_atomic(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_wallet_atomic(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.restore_user_backup_atomic(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_user_backup_atomic(UUID, JSONB) TO service_role;

REVOKE ALL ON FUNCTION public.get_period_summary(UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_period_summary(UUID, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

REVOKE ALL ON FUNCTION public.confirm_pending_receipt(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_pending_receipt(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.confirm_split_self_only(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_split_self_only(UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.confirm_split_talangan(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_split_talangan(UUID, UUID) TO service_role;
