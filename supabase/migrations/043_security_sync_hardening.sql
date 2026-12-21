-- ============================================================================
-- Migration 043: Security Hardening & Sync State RPC Consolidation
-- ============================================================================
-- 1. increment_token_version_atomic(p_user_id TEXT):
--    Atomically bumps app_security_settings.token_version so all existing
--    stateless HMAC-SHA256 bearer tokens are revoked immediately (fail-closed).
-- 2. request_pin_otp_atomic(...):
--    Adds global daily anti-flooding cap (p_max_per_day, default 10 / 24h)
--    across all OTP purposes while preserving per-purpose cooldown/hourly rules.
-- 3. get_user_sync_state(p_user_id UUID):
--    Consolidates the 16 PostgREST queries of computeSyncState into 1 read-only
--    RPC returning raw domain change signals for server-side SHA-256 hashing.
--
-- Idempotent migration: safe to re-run on live databases.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. increment_token_version_atomic
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.increment_token_version_atomic(
  p_user_id TEXT
)
RETURNS TABLE (
  token_version INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_current INTEGER := 1;
  v_next INTEGER := 2;
BEGIN
  IF p_user_id IS NULL OR TRIM(p_user_id) = '' THEN
    RAISE EXCEPTION 'INVALID_USER_ID';
  END IF;

  INSERT INTO public.app_security_settings (user_id, token_version, updated_at)
  VALUES (p_user_id, 1, v_now)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT COALESCE(s.token_version, 1)
  INTO v_current
  FROM public.app_security_settings s
  WHERE s.user_id = p_user_id
  FOR UPDATE;

  v_next := GREATEST(1, v_current) + 1;

  UPDATE public.app_security_settings s
  SET
    token_version = v_next,
    updated_at = v_now
  WHERE s.user_id = p_user_id;

  RETURN QUERY SELECT v_next;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_token_version_atomic(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_token_version_atomic(TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. request_pin_otp_atomic (drop 10-arg overload to prevent PGRST203)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.request_pin_otp_atomic(
  TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, TIMESTAMPTZ, BOOLEAN
);

CREATE OR REPLACE FUNCTION public.request_pin_otp_atomic(
  p_user_id TEXT,
  p_purpose TEXT,
  p_code_hash TEXT,
  p_target_email TEXT DEFAULT NULL,
  p_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_cooldown_seconds INTEGER DEFAULT 60,
  p_max_per_hour INTEGER DEFAULT 5,
  p_max_attempts INTEGER DEFAULT 5,
  p_now TIMESTAMPTZ DEFAULT NULL,
  p_scope_by_purpose BOOLEAN DEFAULT false,
  p_max_per_day INTEGER DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := COALESCE(p_now, now());
  v_one_hour_ago TIMESTAMPTZ := v_now - INTERVAL '1 hour';
  v_one_day_ago TIMESTAMPTZ := v_now - INTERVAL '24 hours';
  v_cooldown INT := GREATEST(1, COALESCE(p_cooldown_seconds, 60));
  v_max_hour INT := GREATEST(1, COALESCE(p_max_per_hour, 5));
  v_max_day INT := GREATEST(1, COALESCE(p_max_per_day, 10));
  v_max_att INT := GREATEST(1, COALESCE(p_max_attempts, 5));
  v_expires TIMESTAMPTZ := COALESCE(p_expires_at, v_now + INTERVAL '10 minutes');
  v_daily_count INT := 0;
  v_oldest_daily_created TIMESTAMPTZ;
  v_recent_count INT := 0;
  v_latest_created TIMESTAMPTZ;
  v_oldest_created TIMESTAMPTZ;
  v_unlock_at TIMESTAMPTZ;
  v_retry_after INT;
  v_otp_id UUID;
BEGIN
  IF p_user_id IS NULL OR TRIM(p_user_id) = '' OR p_purpose IS NULL OR p_code_hash IS NULL THEN
    RAISE EXCEPTION 'INVALID_OTP_PARAMS';
  END IF;

  -- Serialize concurrent OTP requests for this user (prevents burst bypass of cooldown/hourly/daily caps)
  PERFORM pg_advisory_xact_lock(hashtext('pin_otp_req:' || p_user_id));

  -- Lock all rows in the 24h anti-flooding window
  PERFORM 1
  FROM public.pin_otp_codes
  WHERE user_id = p_user_id
    AND created_at >= v_one_day_ago
  ORDER BY created_at DESC, id ASC
  FOR UPDATE;

  -- Global 24-hour cap across ALL purposes (anti-email-flooding)
  SELECT
    COUNT(*)::INT,
    MIN(created_at)
  INTO v_daily_count, v_oldest_daily_created
  FROM public.pin_otp_codes
  WHERE user_id = p_user_id
    AND created_at >= v_one_day_ago;

  IF v_daily_count >= v_max_day AND v_oldest_daily_created IS NOT NULL THEN
    v_unlock_at := v_oldest_daily_created + INTERVAL '24 hours';
    v_retry_after := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_unlock_at - v_now)))::INT);
    RETURN jsonb_build_object(
      'ok', false,
      'status', 'daily_limit',
      'retry_after_seconds', v_retry_after,
      'retry_at', v_unlock_at
    );
  END IF;

  -- Cooldown and hourly cap (optionally scoped by purpose for change_email_new)
  SELECT
    COUNT(*)::INT,
    MAX(created_at),
    MIN(created_at)
  INTO v_recent_count, v_latest_created, v_oldest_created
  FROM public.pin_otp_codes
  WHERE user_id = p_user_id
    AND created_at >= v_one_hour_ago
    AND (NOT p_scope_by_purpose OR purpose = p_purpose);

  IF v_recent_count > 0 AND v_latest_created IS NOT NULL THEN
    v_unlock_at := v_latest_created + make_interval(secs => v_cooldown);
    IF v_unlock_at > v_now THEN
      v_retry_after := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_unlock_at - v_now)))::INT);
      RETURN jsonb_build_object(
        'ok', false,
        'status', 'cooldown',
        'retry_after_seconds', v_retry_after,
        'retry_at', v_unlock_at
      );
    END IF;

    IF v_recent_count >= v_max_hour AND v_oldest_created IS NOT NULL THEN
      v_unlock_at := v_oldest_created + INTERVAL '1 hour';
      v_retry_after := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_unlock_at - v_now)))::INT);
      RETURN jsonb_build_object(
        'ok', false,
        'status', 'hourly_limit',
        'retry_after_seconds', v_retry_after,
        'retry_at', v_unlock_at
      );
    END IF;
  END IF;

  UPDATE public.pin_otp_codes
  SET consumed_at = v_now
  WHERE user_id = p_user_id
    AND purpose = p_purpose
    AND consumed_at IS NULL;

  INSERT INTO public.pin_otp_codes (
    user_id,
    purpose,
    target_email,
    code_hash,
    attempts,
    max_attempts,
    expires_at,
    created_at
  ) VALUES (
    p_user_id,
    p_purpose,
    NULLIF(LOWER(TRIM(COALESCE(p_target_email, ''))), ''),
    p_code_hash,
    0,
    v_max_att,
    v_expires,
    v_now
  )
  RETURNING id INTO v_otp_id;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'created',
    'otp_id', v_otp_id,
    'retry_at', v_now + make_interval(secs => v_cooldown)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.request_pin_otp_atomic(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, TIMESTAMPTZ, BOOLEAN, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_pin_otp_atomic(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, TIMESTAMPTZ, BOOLEAN, INTEGER) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. get_user_sync_state (consolidates 16 PostgREST queries into 1 RPC)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_user_sync_state(
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'wallets', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', w.id,
          'name', w.name,
          'type', w.type,
          'current_balance', w.current_balance,
          'is_archived', w.is_archived,
          'is_emergency_fund', COALESCE(w.is_emergency_fund, false),
          'last_reconciled_at', w.last_reconciled_at
        )
        ORDER BY w.id ASC
      )
      FROM public.wallets w
      WHERE w.user_id = p_user_id
    ), '[]'::jsonb),

    'txActiveCount', (
      SELECT COUNT(*)::INT
      FROM public.transactions t
      WHERE t.user_id = p_user_id AND t.deleted_at IS NULL
    ),
    'txTotalCount', (
      SELECT COUNT(*)::INT
      FROM public.transactions t
      WHERE t.user_id = p_user_id
    ),
    'txMaxUpdatedAt', (
      SELECT MAX(t.updated_at)
      FROM public.transactions t
      WHERE t.user_id = p_user_id
    ),
    'txMaxDeletedAt', (
      SELECT MAX(t.deleted_at)
      FROM public.transactions t
      WHERE t.user_id = p_user_id
    ),
    'txRecent', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', sub.id,
          'amount', sub.amount,
          'type', sub.type,
          'wallet_id', sub.wallet_id,
          'category_id', sub.category_id,
          'description', sub.description,
          'transaction_date', sub.transaction_date,
          'deleted_at', sub.deleted_at,
          'created_at', sub.created_at,
          'updated_at', sub.updated_at
        )
        ORDER BY sub.created_at DESC, sub.id DESC
      )
      FROM (
        SELECT
          t.id, t.amount, t.type, t.wallet_id, t.category_id,
          t.description, t.transaction_date, t.deleted_at, t.created_at, t.updated_at
        FROM public.transactions t
        WHERE t.user_id = p_user_id
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT 50
      ) sub
    ), '[]'::jsonb),

    'debts', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', d.id,
          'direction', d.direction,
          'status', d.status,
          'total_amount', d.total_amount,
          'paid_amount', d.paid_amount,
          'due_date', d.due_date,
          'updated_at', d.updated_at
        )
        ORDER BY d.id ASC
      )
      FROM public.debts d
      WHERE d.user_id = p_user_id::text
    ), '[]'::jsonb),

    'debtPaymentsCount', (
      SELECT COUNT(*)::INT
      FROM public.debt_payments dp
      WHERE dp.user_id = p_user_id::text
    ),
    'debtPaymentsLatest', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', sub.id,
          'amount', sub.amount,
          'paid_at', sub.paid_at
        )
      )
      FROM (
        SELECT dp.id, dp.amount, dp.paid_at
        FROM public.debt_payments dp
        WHERE dp.user_id = p_user_id::text
        ORDER BY dp.paid_at DESC, dp.id DESC
        LIMIT 1
      ) sub
    ), '[]'::jsonb),

    'receivables', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', r.id,
          'status', r.status,
          'total_amount', r.total_amount,
          'paid_amount', r.paid_amount,
          'settled_at', r.settled_at
        )
        ORDER BY r.id ASC
      )
      FROM public.receivables r
      WHERE r.user_id = p_user_id
    ), '[]'::jsonb),

    'budgets', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', b.id,
          'category', b.category,
          'monthly_limit', b.monthly_limit,
          'updated_at', b.updated_at
        )
        ORDER BY b.id ASC
      )
      FROM public.category_budgets b
      WHERE b.user_id = p_user_id::text
    ), '[]'::jsonb),

    'recurringBills', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', rb.id,
          'amount', rb.amount,
          'is_active', rb.is_active,
          'next_due_date', rb.next_due_date,
          'updated_at', rb.updated_at,
          'default_wallet_id', rb.default_wallet_id,
          'category_id', rb.category_id
        )
        ORDER BY rb.id ASC
      )
      FROM public.recurring_bills rb
      WHERE rb.user_id = p_user_id
    ), '[]'::jsonb),

    'recurringPaymentsCount', (
      SELECT COUNT(*)::INT
      FROM public.recurring_bill_payments rbp
      WHERE rbp.user_id = p_user_id
    ),
    'recurringPaymentsLatest', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', sub.id,
          'amount_paid', sub.amount_paid,
          'paid_date', sub.paid_date,
          'created_at', sub.created_at
        )
      )
      FROM (
        SELECT rbp.id, rbp.amount_paid, rbp.paid_date, rbp.created_at
        FROM public.recurring_bill_payments rbp
        WHERE rbp.user_id = p_user_id
        ORDER BY rbp.created_at DESC, rbp.id DESC
        LIMIT 1
      ) sub
    ), '[]'::jsonb),

    'reconciliationsCount', (
      SELECT COUNT(*)::INT
      FROM public.wallet_reconciliations wr
      WHERE wr.user_id = p_user_id
    ),
    'reconciliationsLatest', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', sub.id,
          'reconciled_at', sub.reconciled_at,
          'delta', sub.delta
        )
      )
      FROM (
        SELECT wr.id, wr.reconciled_at, wr.delta
        FROM public.wallet_reconciliations wr
        WHERE wr.user_id = p_user_id
        ORDER BY wr.reconciled_at DESC, wr.id DESC
        LIMIT 1
      ) sub
    ), '[]'::jsonb),

    'chatCount', (
      SELECT COUNT(*)::INT
      FROM public.chat_messages cm
      WHERE cm.user_id = p_user_id
    ),
    'chatRecent', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', sub.id,
          'role', sub.role,
          'created_at', sub.created_at,
          'image_path', sub.image_path,
          'image_pruned', COALESCE(sub.image_pruned, false),
          'tx_meta', sub.tx_meta
        )
        ORDER BY sub.created_at DESC, sub.id DESC
      )
      FROM (
        SELECT cm.id, cm.role, cm.created_at, cm.image_path, cm.image_pruned, cm.tx_meta
        FROM public.chat_messages cm
        WHERE cm.user_id = p_user_id
        ORDER BY cm.created_at DESC, cm.id DESC
        LIMIT 30
      ) sub
    ), '[]'::jsonb),

    'pendingReceipts', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', pr.id,
          'status', pr.status,
          'updated_at', pr.updated_at,
          'amount', pr.amount
        )
        ORDER BY pr.id ASC
      )
      FROM public.pending_receipts pr
      WHERE pr.user_id = p_user_id
        AND pr.status IN ('pending', 'awaiting_split', 'split_ready')
    ), '[]'::jsonb),

    'pendingAdjustments', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', pba.id,
          'status', pba.status,
          'created_at', pba.created_at
        )
        ORDER BY pba.id ASC
      )
      FROM public.pending_balance_adjustments pba
      WHERE pba.user_id = p_user_id::text
        AND pba.status = 'pending'
    ), '[]'::jsonb),

    'userPrefs', (
      SELECT jsonb_build_object(
        'default_wallet_id', u.default_wallet_id,
        'payment_accounts', COALESCE(u.payment_accounts, '[]'::jsonb),
        'emergency_fund_target_months', u.emergency_fund_target_months
      )
      FROM public.users u
      WHERE u.id = p_user_id
    ),

    'categories', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', c.id,
          'name', c.name,
          'icon', c.icon,
          'type', c.type
        )
        ORDER BY c.id ASC
      )
      FROM public.categories c
      WHERE c.user_id = p_user_id
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.get_user_sync_state(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_sync_state(UUID) TO service_role;
