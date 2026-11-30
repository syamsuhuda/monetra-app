-- ============================================================================
-- Migration 037: Persistent State Table for External Service Health Watchdog
-- ============================================================================
-- Stores stateful health status across stateless Cloudflare Workers cron runs
-- for anti-alert-fatigue cooldowns, transient fail thresholds, and accurate
-- downtime duration calculation on recovery.

CREATE TABLE IF NOT EXISTS public.service_health_state (
  service_name TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'healthy' CHECK (status IN ('healthy', 'degraded', 'down')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_reported_gateway_status TEXT NULL,
  last_error TEXT NULL,
  last_memory_mb NUMERIC NULL,
  down_since TIMESTAMPTZ NULL,
  last_checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_alerted_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Strict RLS Hardening: Enable RLS without granting any anon/authenticated policies.
-- Only Cloudflare Worker backend (service_role) may access or mutate this system table.
ALTER TABLE public.service_health_state ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.service_health_state FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.service_health_state FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.service_health_state FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.service_health_state TO service_role;
  END IF;
END $$;
