-- 026_idempotency_and_duplicate_protection.sql
-- Production-grade persistent Idempotency Keys, Receipt SHA-256 deduplication, and atomic claim/prune RPCs

CREATE TABLE IF NOT EXISTS public.idempotency_keys (
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
  response_status INTEGER NULL,
  response_body JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  PRIMARY KEY (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires_at
  ON public.idempotency_keys (expires_at);

ALTER TABLE public.idempotency_keys ENABLE ROW LEVEL SECURITY;

-- Receipt image SHA-256 hash column for duplicate upload detection (24h window)
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS image_sha256 TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_messages_user_image_sha256
  ON public.chat_messages (user_id, image_sha256, created_at DESC)
  WHERE image_sha256 IS NOT NULL;

-- Atomic claim / takeover / replay RPC (eliminates concurrent TOCTOU races across Worker isolates)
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
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_expires TIMESTAMPTZ := v_now + make_interval(hours => GREATEST(1, COALESCE(p_ttl_hours, 24)));
  v_stale_cutoff TIMESTAMPTZ := v_now - make_interval(secs => GREATEST(5, COALESCE(p_stale_seconds, 60)));
  v_existing public.idempotency_keys%ROWTYPE;
BEGIN
  -- Fast path: try claiming a brand-new key atomically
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

  -- Key already exists: lock row exclusively to inspect & resolve state without race conditions
  SELECT *
  INTO v_existing
  FROM public.idempotency_keys
  WHERE user_id = p_user_id
    AND idempotency_key = p_key
  FOR UPDATE;

  -- Expired key: safely recycle with new payload hash
  IF v_existing.expires_at <= v_now THEN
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

  -- Active key reused with a different payload -> 409 Conflict
  IF v_existing.request_hash <> p_request_hash THEN
    RETURN QUERY SELECT 'conflict'::TEXT, NULL::INTEGER, NULL::JSONB;
    RETURN;
  END IF;

  -- Completed response -> deterministic replay without re-executing handler
  IF v_existing.status = 'completed' THEN
    RETURN QUERY SELECT 'replayed'::TEXT, v_existing.response_status, v_existing.response_body;
    RETURN;
  END IF;

  -- Previous attempt failed OR Worker crashed mid-flight (stale lock > p_stale_seconds) -> allow retry takeover
  IF v_existing.status = 'failed'
     OR (v_existing.status = 'processing' AND v_existing.updated_at <= v_stale_cutoff) THEN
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

CREATE OR REPLACE FUNCTION public.prune_expired_idempotency_keys()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted INTEGER := 0;
BEGIN
  DELETE FROM public.idempotency_keys
  WHERE expires_at <= NOW();
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_idempotency_key(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_idempotency_key(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.prune_expired_idempotency_keys() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prune_expired_idempotency_keys() TO service_role;
