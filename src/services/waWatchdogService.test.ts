import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index';
import type { Env } from '../types/env';
import {
  SPOTIFY_WATCHDOG_SERVICE_NAME,
  type ServiceHealthStateRow,
  TANDA_WATCHDOG_SERVICE_NAME,
  WA_WATCHDOG_CRON_EXPRESSION,
  WA_WATCHDOG_SERVICE_NAME,
  classifyWaHealthProbe,
  deriveWaGatewayInternalHealthUrl,
  formatDowntimeBetweenIso,
  formatDurationHuman,
  runEcosystemWatchdog,
  runSpotifyVpsWatchdog,
  runTandaDashboardWatchdog,
  runWaGatewayWatchdog,
} from './waWatchdogService';

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'super-secret-supabase-role-key-do-not-leak',
  TELEGRAM_BOT_TOKEN: '123456:telegram-secret-token-do-not-leak',
  ALLOWED_TELEGRAM_IDS: '99887766',
  RESEND_API_KEY: 're_secret_resend_api_key_do_not_leak',
  RECOVERY_EMAIL: 'owner@example.com',
  WA_GATEWAY_HEALTH_URL: 'https://wa.domainkamu.com/health',
  WA_WATCHDOG_FAIL_THRESHOLD: '2',
  WA_WATCHDOG_ALERT_COOLDOWN_MINUTES: '180',
  WA_WATCHDOG_TIMEOUT_MS: '10000',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

function makeHealthStateSupabase(initialRow: ServiceHealthStateRow | null = null) {
  let storedRow: ServiceHealthStateRow | null = initialRow ? { ...initialRow } : null;

  const supabaseStub = {
    from: vi.fn((table: string) => {
      if (table === 'service_health_state') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: storedRow ? { ...storedRow } : null,
                error: null,
              }),
            }),
          }),
          upsert: async (row: ServiceHealthStateRow) => {
            storedRow = { ...row };
            return { error: null };
          },
        };
      }
      if (table === 'users') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
            not: () => ({
              limit: () => ({
                maybeSingle: async () => ({ data: { telegram_chat_id: '99887766' }, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'app_security_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      return {};
    }),
  };

  return {
    supabaseStub,
    getStoredRow: () => storedRow,
  };
}

function makeGatewayResponse(
  body: Record<string, unknown>,
  status: number = 200
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('WA Gateway Health Watchdog (waWatchdogService.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('1. Opt-in skip: WA_GATEWAY_HEALTH_URL empty/unset -> 0 fetch, 0 DB query, 0 alert', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { supabaseStub } = makeHealthStateSupabase();

    const resUnset = await runWaGatewayWatchdog(
      { ...BASE_ENV, WA_GATEWAY_HEALTH_URL: undefined },
      { supabaseOverride: supabaseStub as never }
    );
    const resBlank = await runWaGatewayWatchdog(
      { ...BASE_ENV, WA_GATEWAY_HEALTH_URL: '   ' },
      { supabaseOverride: supabaseStub as never }
    );

    expect(resUnset).toEqual({
      skipped: true,
      reason: 'WA_GATEWAY_HEALTH_URL not configured',
    });
    expect(resBlank.skipped).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(supabaseStub.from).not.toHaveBeenCalled();
  });

  it('2. Healthy normal & paused (/bot off / /monetra off while connected) -> remains healthy with 0 alerts', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === BASE_ENV.WA_GATEWAY_HEALTH_URL) {
        return makeGatewayResponse({
          ok: true,
          status: 'connected',
          lastError: null,
          uptimeSec: 12345,
          memoryMb: 126.3,
          authStorage: 'file',
          botState: {
            monetraEnabled: false,
            outboundEnabled: false,
            updatedAt: '2026-12-01T00:00:00Z',
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { supabaseStub, getStoredRow } = makeHealthStateSupabase();
    const result = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T01:00:00Z'),
    });

    expect(result).toMatchObject({
      skipped: false,
      classification: 'healthy',
      previousStatus: 'healthy',
      currentStatus: 'healthy',
      consecutiveFailures: 0,
      alertSent: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, reqInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(reqInit.headers).toMatchObject({ 'Cache-Control': 'no-cache' });
    expect(getStoredRow()).toMatchObject({
      service_name: WA_WATCHDOG_SERVICE_NAME,
      status: 'healthy',
      consecutive_failures: 0,
      last_reported_gateway_status: 'connected',
      last_memory_mb: 126.3,
    });
  });

  it('3. Transient blip (1x timeout -> degraded with 0 alerts -> next connected -> healthy with 0 alerts)', async () => {
    let callIdx = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url !== BASE_ENV.WA_GATEWAY_HEALTH_URL) {
        throw new Error(`Should not send alert to ${url}`);
      }
      callIdx += 1;
      if (callIdx === 1) {
        const timeoutErr = new Error('The operation timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      return makeGatewayResponse({
        ok: true,
        status: 'connected',
        uptimeSec: 3600,
        memoryMb: 132.5,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { supabaseStub, getStoredRow } = makeHealthStateSupabase();

    // Check 1: 1x timeout -> degraded, no alert
    const res1 = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T01:00:00Z'),
    });
    expect(res1).toMatchObject({
      classification: 'transient_failure',
      previousStatus: 'healthy',
      currentStatus: 'degraded',
      consecutiveFailures: 1,
      alertSent: null,
    });
    expect(getStoredRow()?.down_since).toBe('2026-12-01T01:00:00.000Z');

    // Check 2: connected -> recovers from degraded to healthy WITHOUT sending alert
    const res2 = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T01:15:00Z'),
    });
    expect(res2).toMatchObject({
      classification: 'healthy',
      previousStatus: 'degraded',
      currentStatus: 'healthy',
      consecutiveFailures: 0,
      alertSent: null,
    });
    expect(getStoredRow()?.down_since).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2); // Only health checks, 0 Telegram/Resend
  });

  it('4. Sustained outage: 2x consecutive fail -> OUTAGE ALERT, cooldown suppresses spam, reminder after 180m', async () => {
    const sentTelegramTexts: string[] = [];
    const sentEmailPayloads: Array<{ subject: string; html: string }> = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === BASE_ENV.WA_GATEWAY_HEALTH_URL) {
        return new Response('Bad Gateway', { status: 502 });
      }
      if (url.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        sentTelegramTexts.push(body.text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string; html: string };
        sentEmailPayloads.push({ subject: body.subject, html: body.html });
        return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { supabaseStub, getStoredRow } = makeHealthStateSupabase();

    // Check 1 (T+0): transient 502 -> degraded, 0 alerts
    const c1 = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T01:00:00Z'),
    });
    expect(c1.currentStatus).toBe('degraded');
    expect(c1.alertSent).toBeNull();

    // Check 2 (T+15m): 2nd fail >= threshold -> DOWN + 1x OUTAGE ALERT
    const c2 = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T01:15:00Z'),
    });
    expect(c2).toMatchObject({
      classification: 'transient_failure',
      previousStatus: 'degraded',
      currentStatus: 'down',
      consecutiveFailures: 2,
      alertSent: 'outage',
      dispatchResult: { telegramSent: true, emailSent: true },
    });
    expect(sentTelegramTexts).toHaveLength(1);
    expect(sentTelegramTexts[0]).toContain('[ALERT] Bot WhatsApp (wa-gateway) Terputus');
    expect(sentTelegramTexts[0]).toContain('pm2 status');
    expect(sentEmailPayloads[0]?.subject).toBe(
      '[ALERT] Bot WhatsApp (wa-gateway) Terputus'
    );

    // Check 3 (T+30m, within 180m cooldown): still down -> 0 additional alerts
    const c3 = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T01:30:00Z'),
    });
    expect(c3).toMatchObject({
      currentStatus: 'down',
      consecutiveFailures: 3,
      alertSent: null,
    });
    expect(sentTelegramTexts).toHaveLength(1);
    expect(sentEmailPayloads).toHaveLength(1);

    // Check 4 (T+195m, 180m elapsed since last_alerted_at): -> 1x REMINDER ALERT
    const c4 = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T04:15:00Z'),
    });
    expect(c4).toMatchObject({
      currentStatus: 'down',
      consecutiveFailures: 4,
      alertSent: 'reminder',
      dispatchResult: { telegramSent: true, emailSent: true },
    });
    expect(sentTelegramTexts).toHaveLength(2);
    expect(sentTelegramTexts[1]).toContain(
      '[REMINDER] Bot WhatsApp (wa-gateway) Terputus'
    );
    expect(sentTelegramTexts[1]).toContain('Durasi Down');
    expect(getStoredRow()?.last_alerted_at).toBe('2026-12-01T04:15:00.000Z');
  });

  it('5. Terminal auth error (waiting_pair / logged_out / 401) bypasses fail threshold on 1st detection with pairing advice', async () => {
    const sentTelegramTexts: string[] = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === BASE_ENV.WA_GATEWAY_HEALTH_URL) {
        return makeGatewayResponse({
          ok: false,
          status: 'waiting_pair',
          lastError: 'Connection Closed (401 Logged Out)',
          memoryMb: 118.4,
        });
      }
      if (url.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        sentTelegramTexts.push(body.text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        return new Response(JSON.stringify({ id: 'email-term-1' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { supabaseStub, getStoredRow } = makeHealthStateSupabase();

    // First ever check -> immediately alerts (bypasses threshold=2)
    const res = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T02:00:00Z'),
    });

    expect(res).toMatchObject({
      classification: 'terminal_auth_down',
      previousStatus: 'healthy',
      currentStatus: 'down',
      consecutiveFailures: 1,
      alertSent: 'outage',
    });
    expect(sentTelegramTexts).toHaveLength(1);
    expect(sentTelegramTexts[0]).toContain('waiting_pair');
    expect(sentTelegramTexts[0]).toContain('POST /reset-session');
    expect(sentTelegramTexts[0]).toContain('POST /pair');
    expect(getStoredRow()?.last_reported_gateway_status).toBe('waiting_pair');

    // Direct classifier coverage for Bad MAC & logged_out
    expect(
      classifyWaHealthProbe({
        httpStatus: 200,
        payload: { ok: false, status: 'reconnecting', lastError: 'Error: Bad MAC' },
      }).classification
    ).toBe('terminal_auth_down');
    expect(
      classifyWaHealthProbe({
        httpStatus: 200,
        payload: { ok: false, status: 'logged_out', lastError: null },
      }).classification
    ).toBe('terminal_auth_down');
  });

  it('6. Recovery alert: transition down -> connected resets state and dispatches RECOVERY ALERT with downtime duration', async () => {
    const sentTelegramTexts: string[] = [];
    const sentSubjects: string[] = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === BASE_ENV.WA_GATEWAY_HEALTH_URL) {
        return makeGatewayResponse({
          ok: true,
          status: 'connected',
          lastError: null,
          uptimeSec: 90,
          memoryMb: 121.0,
          botState: { monetraEnabled: true, outboundEnabled: true },
        });
      }
      if (url.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        sentTelegramTexts.push(body.text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string };
        sentSubjects.push(body.subject);
        return new Response(JSON.stringify({ id: 'email-rec-1' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { supabaseStub, getStoredRow } = makeHealthStateSupabase({
      service_name: WA_WATCHDOG_SERVICE_NAME,
      status: 'down',
      consecutive_failures: 5,
      last_reported_gateway_status: 'reconnecting',
      last_error: 'HTTP 502',
      last_memory_mb: 115,
      down_since: '2026-12-01T00:00:00.000Z',
      last_checked_at: '2026-12-01T02:00:00.000Z',
      last_alerted_at: '2026-12-01T00:15:00.000Z',
      updated_at: '2026-12-01T02:00:00.000Z',
    });

    const res = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-01T02:15:00.000Z'), // 2 hours 15 minutes downtime
    });

    expect(res).toMatchObject({
      classification: 'healthy',
      previousStatus: 'down',
      currentStatus: 'healthy',
      consecutiveFailures: 0,
      alertSent: 'recovery',
      dispatchResult: { telegramSent: true, emailSent: true },
    });
    expect(sentTelegramTexts[0]).toContain(
      '[PULIH] Bot WhatsApp (wa-gateway) Kembali Online'
    );
    expect(sentTelegramTexts[0]).toContain('2 jam 15 menit');
    expect(sentTelegramTexts[0]).toContain('121.0 MB');
    expect(sentSubjects[0]).toBe(
      '[PULIH] Bot WhatsApp (wa-gateway) Kembali Online'
    );
    expect(getStoredRow()).toMatchObject({
      status: 'healthy',
      consecutive_failures: 0,
      down_since: null,
      last_error: null,
      last_reported_gateway_status: 'connected',
    });

    expect(formatDurationHuman(1800)).toBe('30 menit');
    expect(
      formatDowntimeBetweenIso('2026-12-01T00:00:00Z', '2026-12-01T02:15:00Z')
    ).toBe('2 jam 15 menit');
  });

  it('7. Channel isolation & secret safety: Resend failure does not block Telegram alert and leaks no secrets', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const fetchMock = vi.fn(async (url: string) => {
      if (url === BASE_ENV.WA_GATEWAY_HEALTH_URL) {
        return makeGatewayResponse({ ok: false, status: 'logged_out' });
      }
      if (url.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        return new Response('Resend Down', { status: 500 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { supabaseStub } = makeHealthStateSupabase();
    const res = await runWaGatewayWatchdog(BASE_ENV, {
      supabaseOverride: supabaseStub as never,
    });

    expect(res.alertSent).toBe('outage');
    expect(res.dispatchResult).toEqual({
      telegramSent: true,
      emailSent: false,
    });

    const combinedLogs = [...warnSpy.mock.calls, ...errSpy.mock.calls]
      .flat()
      .join(' ');
    expect(combinedLogs).not.toContain(BASE_ENV.TELEGRAM_BOT_TOKEN!);
    expect(combinedLogs).not.toContain(BASE_ENV.RESEND_API_KEY!);
    expect(combinedLogs).not.toContain(BASE_ENV.SUPABASE_SERVICE_ROLE_KEY);
  });

  it('8. Worker cron routing in src/index.ts isolates "*/15 * * * *" (watchdog only) from "0 3 */3 * *" (keep-alive + prune)', async () => {
    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calledUrls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === BASE_ENV.WA_GATEWAY_HEALTH_URL) {
        return makeGatewayResponse({ ok: true, status: 'connected', memoryMb: 120 });
      }
      if (url.includes('/rest/v1/wallets')) {
        return new Response(JSON.stringify([{ id: 'w-1' }]), { status: 200 });
      }
      if (url.includes('/rest/v1/rpc/prune_expired_idempotency_keys')) {
        return new Response('0', { status: 200 });
      }
      if (url.includes('/rest/v1/service_health_state')) {
        return new Response(JSON.stringify(null), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    // 8a. Watchdog cron ("*/15 * * * *") runs ONLY watchdog
    const watchdogPromises: Array<Promise<unknown>> = [];
    const watchdogCtx = {
      waitUntil: vi.fn((p: Promise<unknown>) => watchdogPromises.push(p)),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    await worker.scheduled(
      { cron: WA_WATCHDOG_CRON_EXPRESSION } as ScheduledController,
      BASE_ENV,
      watchdogCtx
    );
    await Promise.all(watchdogPromises);

    expect(calledUrls.some((u) => u.includes(BASE_ENV.WA_GATEWAY_HEALTH_URL!))).toBe(
      true
    );
    expect(calledUrls.some((u) => u.includes('/rest/v1/wallets'))).toBe(false);
    expect(
      calledUrls.some((u) => u.includes('prune_expired_idempotency_keys'))
    ).toBe(false);

    // 8b. Keep-alive cron ("0 3 */3 * *") runs keep-alive + idempotency prune WITHOUT probing WA gateway
    calledUrls.length = 0;
    const keepAlivePromises: Array<Promise<unknown>> = [];
    const keepAliveCtx = {
      waitUntil: vi.fn((p: Promise<unknown>) => keepAlivePromises.push(p)),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    await worker.scheduled(
      { cron: '0 3 */3 * *' } as ScheduledController,
      BASE_ENV,
      keepAliveCtx
    );
    await Promise.all(keepAlivePromises);

    expect(calledUrls.some((u) => u.includes('/rest/v1/wallets'))).toBe(true);
    expect(calledUrls.some((u) => u.includes(BASE_ENV.WA_GATEWAY_HEALTH_URL!))).toBe(
      false
    );
  });

  it('9. Migration 037 defines public.service_health_state with strict RLS and service_role grants only', () => {
    const sqlPath = path.resolve(
      process.cwd(),
      'supabase/migrations/037_wa_gateway_health_state.sql'
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS public.service_health_state');
    expect(sql).toContain("CHECK (status IN ('healthy', 'degraded', 'down'))");
    expect(sql).toContain('ALTER TABLE public.service_health_state ENABLE ROW LEVEL SECURITY');
    expect(sql).not.toContain('CREATE POLICY');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.service_health_state TO service_role');
  });
});

function makeMultiServiceHealthStateSupabase(options?: {
  initialRows?: Record<string, ServiceHealthStateRow>;
  failReadServices?: Set<string>;
  failWriteServices?: Set<string>;
}) {
  const rows = new Map<string, ServiceHealthStateRow>();
  if (options?.initialRows) {
    for (const [k, v] of Object.entries(options.initialRows)) {
      rows.set(k, { ...v });
    }
  }
  const failRead = options?.failReadServices ?? new Set<string>();
  const failWrite = options?.failWriteServices ?? new Set<string>();

  const supabaseStub = {
    from: vi.fn((table: string) => {
      if (table === 'service_health_state') {
        return {
          select: () => ({
            eq: (_col: string, serviceName: string) => ({
              maybeSingle: async () => {
                if (failRead.has(serviceName)) {
                  return {
                    data: null,
                    error: { code: '08006', message: `DB read failed for ${serviceName}` },
                  };
                }
                const found = rows.get(serviceName);
                return { data: found ? { ...found } : null, error: null };
              },
            }),
          }),
          upsert: async (row: ServiceHealthStateRow) => {
            if (failWrite.has(row.service_name)) {
              return {
                error: { code: '57014', message: `DB write failed for ${row.service_name}` },
              };
            }
            rows.set(row.service_name, { ...row });
            return { error: null };
          },
        };
      }
      if (table === 'users') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
            not: () => ({
              limit: () => ({
                maybeSingle: async () => ({
                  data: { telegram_chat_id: '99887766' },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'app_security_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      return {};
    }),
  };

  return {
    supabaseStub,
    getRow: (serviceName: string) => rows.get(serviceName) ?? null,
    getAllRows: () => Object.fromEntries(rows.entries()),
  };
}

const ECOSYSTEM_ENV: Env = {
  ...BASE_ENV,
  WA_GATEWAY_API_KEY: 'super-secret-wa-internal-api-key-999',
  TANDA_HEALTH_URL: 'https://tanda-pengingat.vercel.app/api/health',
  TANDA_HEALTH_TOKEN: 'super-secret-tanda-health-token-888',
};

describe('Ecosystem Multi-Service Watchdog (spotify-vps-player & tanda-pengingat-dashboard)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('10. deriveWaGatewayInternalHealthUrl derives /health/internal safely and honors explicit override', () => {
    expect(
      deriveWaGatewayInternalHealthUrl('https://tandawa-bot.duckdns.org/health')
    ).toBe('https://tandawa-bot.duckdns.org/health/internal');
    expect(
      deriveWaGatewayInternalHealthUrl('https://tandawa-bot.duckdns.org/health/')
    ).toBe('https://tandawa-bot.duckdns.org/health/internal');
    expect(
      deriveWaGatewayInternalHealthUrl(
        'https://tandawa-bot.duckdns.org/health',
        'https://custom-internal.example.com/v2/health/internal'
      )
    ).toBe('https://custom-internal.example.com/v2/health/internal');
    expect(deriveWaGatewayInternalHealthUrl('not-a-valid-url')).toBeNull();
  });

  it('11. spotify-vps-player: ok -> healthy, down -> DOWN alert (Email+Telegram) + 180m cooldown, recovery -> PULIH alert', async () => {
    const sentTelegramTexts: string[] = [];
    const sentEmails: Array<{ subject: string; html: string }> = [];
    let spotifyResponse: Record<string, unknown> = { spotify: { status: 'ok' } };
    let capturedApiKey: string | null = null;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://wa.domainkamu.com/health/internal') {
        const hdrs = init?.headers as Record<string, string> | undefined;
        capturedApiKey = hdrs?.['x-api-key'] ?? null;
        return makeGatewayResponse(spotifyResponse);
      }
      if (url.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        sentTelegramTexts.push(body.text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string; html: string };
        sentEmails.push({ subject: body.subject, html: body.html });
        return new Response(JSON.stringify({ id: 'email-sp-1' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { supabaseStub, getRow } = makeMultiServiceHealthStateSupabase();

    // T+0: ok -> healthy, 0 alerts
    const r1 = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-04T02:00:00Z'),
      waGatewayHttpReachable: true,
    });
    expect(r1).toMatchObject({
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      skipped: false,
      currentStatus: 'healthy',
      alertSent: null,
    });
    expect(capturedApiKey).toBe(ECOSYSTEM_ENV.WA_GATEWAY_API_KEY);
    expect(sentEmails).toHaveLength(0);

    // T+15m: down (active window) -> DOWN alert via Email & Telegram
    spotifyResponse = {
      spotify: {
        status: 'down',
        reason: `Port 3099 tidak merespons di jam aktif (key=${ECOSYSTEM_ENV.WA_GATEWAY_API_KEY})`,
      },
    };
    const r2 = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-04T02:15:00Z'),
      waGatewayHttpReachable: true,
    });
    expect(r2).toMatchObject({
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      currentStatus: 'down',
      consecutiveFailures: 1,
      alertSent: 'outage',
      dispatchResult: { telegramSent: true, emailSent: true },
    });
    expect(sentEmails[0]?.subject).toBe('[DOWN] Spotify VPS Player Bermasalah');
    expect(sentTelegramTexts[0]).toContain('[DOWN] Spotify VPS Player Bermasalah');
    expect(sentTelegramTexts[0]).toContain('Port 3099 tidak merespons di jam aktif');
    // Zero secret leakage in Email, Telegram, or DB
    expect(sentEmails[0]?.html).not.toContain(ECOSYSTEM_ENV.WA_GATEWAY_API_KEY!);
    expect(sentTelegramTexts[0]).not.toContain(ECOSYSTEM_ENV.WA_GATEWAY_API_KEY!);
    expect(getRow(SPOTIFY_WATCHDOG_SERVICE_NAME)?.last_error).not.toContain(
      ECOSYSTEM_ENV.WA_GATEWAY_API_KEY!
    );

    // T+30m (within 180m cooldown): still down -> suppressed (no extra alert)
    const r3 = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-04T02:30:00Z'),
      waGatewayHttpReachable: true,
    });
    expect(r3.alertSent).toBeNull();
    expect(r3.consecutiveFailures).toBe(2);
    expect(sentEmails).toHaveLength(1);
    expect(sentTelegramTexts).toHaveLength(1);

    // T+195m (180m elapsed): still down -> reminder alert
    const r4 = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-04T05:15:00Z'),
      waGatewayHttpReachable: true,
    });
    expect(r4.alertSent).toBe('reminder');
    expect(sentEmails).toHaveLength(2);
    expect(sentTelegramTexts).toHaveLength(2);

    // T+210m: back to ok -> PULIH alert with downtime duration
    spotifyResponse = { spotify: { status: 'ok' } };
    const r5 = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: supabaseStub as never,
      now: new Date('2026-12-04T05:30:00Z'),
      waGatewayHttpReachable: true,
    });
    expect(r5).toMatchObject({
      previousStatus: 'down',
      currentStatus: 'healthy',
      consecutiveFailures: 0,
      alertSent: 'recovery',
      dispatchResult: { telegramSent: true, emailSent: true },
    });
    expect(sentEmails[2]?.subject).toBe('[PULIH] Spotify VPS Player Kembali Normal');
    expect(sentTelegramTexts[2]).toContain('[PULIH] Spotify VPS Player Kembali Normal');
    expect(sentTelegramTexts[2]).toContain('3 jam 15 menit');
  });

  it('12. spotify-vps-player offline_scheduled: stays silent when healthy AND never sends false PULIH when previously down', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'https://wa.domainkamu.com/health/internal') {
        return makeGatewayResponse({ spotify: { status: 'offline_scheduled' } });
      }
      throw new Error(`Should not send any alert to ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    // 12a. Previously healthy -> stays healthy, 0 alerts
    const healthyStore = makeMultiServiceHealthStateSupabase();
    const resHealthy = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: healthyStore.supabaseStub as never,
      now: new Date('2026-12-04T17:00:00Z'), // 00:00 WIB (outside active hours)
      waGatewayHttpReachable: true,
    });
    expect(resHealthy).toMatchObject({
      classification: 'offline_scheduled',
      currentStatus: 'healthy',
      alertSent: null,
    });

    // 12b. Previously down -> stays down, NO false PULIH alert, preserves down_since & last_alerted_at
    const downStore = makeMultiServiceHealthStateSupabase({
      initialRows: {
        [SPOTIFY_WATCHDOG_SERVICE_NAME]: {
          service_name: SPOTIFY_WATCHDOG_SERVICE_NAME,
          status: 'down',
          consecutive_failures: 3,
          last_reported_gateway_status: 'down',
          last_error: 'Port 3099 tidak merespons di jam aktif',
          last_memory_mb: null,
          down_since: '2026-12-04T15:00:00.000Z',
          last_checked_at: '2026-12-04T15:45:00.000Z',
          last_alerted_at: '2026-12-04T15:00:00.000Z',
          updated_at: '2026-12-04T15:45:00.000Z',
        },
      },
    });
    const resDown = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: downStore.supabaseStub as never,
      now: new Date('2026-12-04T17:00:00Z'),
      waGatewayHttpReachable: true,
    });
    expect(resDown).toMatchObject({
      classification: 'offline_scheduled',
      previousStatus: 'down',
      currentStatus: 'down',
      consecutiveFailures: 3,
      alertSent: null,
    });
    expect(downStore.getRow(SPOTIFY_WATCHDOG_SERVICE_NAME)).toMatchObject({
      status: 'down',
      down_since: '2026-12-04T15:00:00.000Z',
      last_alerted_at: '2026-12-04T15:00:00.000Z',
      last_reported_gateway_status: 'offline_scheduled',
    });
  });

  it('13. spotify-vps-player: 401/403 triggers config DOWN alert, disabled/5xx/timeout skip cleanly', async () => {
    const sentEmails: Array<{ subject: string; html: string }> = [];
    let mode: '401' | 'disabled' | '502' = '401';

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://wa.domainkamu.com/health/internal') {
        if (mode === '401') return new Response('Unauthorized', { status: 401 });
        if (mode === 'disabled') return makeGatewayResponse({ spotify: { status: 'disabled' } });
        return new Response('Bad Gateway', { status: 502 });
      }
      if (url.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string; html: string };
        sentEmails.push(body);
        return new Response(JSON.stringify({ id: 'e-auth' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const store = makeMultiServiceHealthStateSupabase();
    const res401 = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      waGatewayHttpReachable: true,
    });
    expect(res401.currentStatus).toBe('down');
    expect(res401.alertSent).toBe('outage');
    expect(sentEmails[0]?.html).toContain('Auth API key ke /health/internal ditolak (HTTP 401/403)');

    mode = 'disabled';
    const resDisabled = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      waGatewayHttpReachable: true,
    });
    expect(resDisabled).toMatchObject({ skipped: true, reason: 'spotify_disabled', alertSent: null });

    mode = '502';
    const res502 = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      waGatewayHttpReachable: true,
    });
    expect(res502).toMatchObject({
      skipped: true,
      reason: 'gateway_internal_unreachable',
      alertSent: null,
    });
  });

  it('14. Cascade suppression: wa-gateway timeout/5xx alerts wa-gateway only and skips spotify-vps-player without double alarm', async () => {
    const calledUrls: string[] = [];
    const sentEmails: Array<{ subject: string }> = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calledUrls.push(url);
      if (url === ECOSYSTEM_ENV.WA_GATEWAY_HEALTH_URL) {
        return new Response('Bad Gateway', { status: 502 });
      }
      if (url === ECOSYSTEM_ENV.TANDA_HEALTH_URL) {
        return makeGatewayResponse({ ok: true });
      }
      if (url.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string };
        sentEmails.push(body);
        return new Response(JSON.stringify({ id: 'e-wa-down' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const store = makeMultiServiceHealthStateSupabase({
      initialRows: {
        [WA_WATCHDOG_SERVICE_NAME]: {
          service_name: WA_WATCHDOG_SERVICE_NAME,
          status: 'degraded',
          consecutive_failures: 1,
          last_reported_gateway_status: null,
          last_error: 'HTTP 502',
          last_memory_mb: 110,
          down_since: '2026-12-04T01:00:00.000Z',
          last_checked_at: '2026-12-04T01:00:00.000Z',
          last_alerted_at: null,
          updated_at: '2026-12-04T01:00:00.000Z',
        },
      },
    });

    const summary = await runEcosystemWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      now: new Date('2026-12-04T01:15:00Z'),
    });

    expect(summary.waGateway.currentStatus).toBe('down');
    expect(summary.waGateway.alertSent).toBe('outage');
    expect(summary.spotifyVpsPlayer).toMatchObject({
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'cascade_suppressed_wa_gateway_unreachable',
      alertSent: null,
    });
    expect(summary.tandaDashboard).toMatchObject({
      service: TANDA_WATCHDOG_SERVICE_NAME,
      skipped: false,
      currentStatus: 'healthy',
      alertSent: null,
    });
    expect(calledUrls.some((u) => u.includes('/health/internal'))).toBe(false);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.subject).toBe('[ALERT] Bot WhatsApp (wa-gateway) Terputus');
  });

  it('15. tanda-pengingat-dashboard: 200 ok -> healthy, 503 redis_unreachable & timeout -> DOWN alert + cooldown, 200 -> PULIH alert', async () => {
    const sentTelegramTexts: string[] = [];
    const sentEmails: Array<{ subject: string; html: string }> = [];
    let capturedToken: string | null = null;
    let mode: 'ok' | '503' | 'timeout' = 'ok';

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === ECOSYSTEM_ENV.TANDA_HEALTH_URL) {
        const hdrs = init?.headers as Record<string, string> | undefined;
        capturedToken = hdrs?.['x-health-token'] ?? null;
        if (mode === 'ok') {
          return makeGatewayResponse({ ok: true });
        }
        if (mode === '503') {
          return makeGatewayResponse({ ok: false, error: 'redis_unreachable' }, 503);
        }
        const err = new Error(`Timed out with ${ECOSYSTEM_ENV.TANDA_HEALTH_TOKEN}`);
        err.name = 'TimeoutError';
        throw err;
      }
      if (url.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        sentTelegramTexts.push(body.text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string; html: string };
        sentEmails.push(body);
        return new Response(JSON.stringify({ id: 'e-tanda-1' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const store = makeMultiServiceHealthStateSupabase();

    // T+0: healthy
    const r1 = await runTandaDashboardWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      now: new Date('2026-12-04T01:00:00Z'),
    });
    expect(r1.currentStatus).toBe('healthy');
    expect(r1.alertSent).toBeNull();
    expect(capturedToken).toBe(ECOSYSTEM_ENV.TANDA_HEALTH_TOKEN);

    // T+15m: 503 redis_unreachable -> DOWN alert
    mode = '503';
    const r2 = await runTandaDashboardWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      now: new Date('2026-12-04T01:15:00Z'),
    });
    expect(r2).toMatchObject({
      currentStatus: 'down',
      alertSent: 'outage',
      dispatchResult: { telegramSent: true, emailSent: true },
    });
    expect(sentEmails[0]?.subject).toBe('[DOWN] Tanda Pengingat Dashboard Bermasalah');
    expect(sentTelegramTexts[0]).toContain('Redis tidak terjangkau (HTTP 503)');

    // T+30m: timeout within cooldown -> suppressed, no token leak
    mode = 'timeout';
    const r3 = await runTandaDashboardWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      now: new Date('2026-12-04T01:30:00Z'),
    });
    expect(r3.alertSent).toBeNull();
    expect(store.getRow(TANDA_WATCHDOG_SERVICE_NAME)?.last_error).not.toContain(
      ECOSYSTEM_ENV.TANDA_HEALTH_TOKEN!
    );

    // T+75m: 200 ok:true -> PULIH alert with 1 hour downtime
    mode = 'ok';
    const r4 = await runTandaDashboardWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      now: new Date('2026-12-04T02:15:00Z'),
    });
    expect(r4).toMatchObject({
      previousStatus: 'down',
      currentStatus: 'healthy',
      alertSent: 'recovery',
      dispatchResult: { telegramSent: true, emailSent: true },
    });
    expect(sentEmails[1]?.subject).toBe('[PULIH] Tanda Pengingat Dashboard Kembali Normal');
    expect(sentTelegramTexts[1]).toContain('1 jam');
  });

  it('16. Fail-closed per service & blast-radius isolation: DB error on 1 service halts only that service while others still run', async () => {
    const sentEmails: Array<{ subject: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === ECOSYSTEM_ENV.WA_GATEWAY_HEALTH_URL) {
        return makeGatewayResponse({ ok: true, status: 'connected', memoryMb: 120 });
      }
      if (url === 'https://wa.domainkamu.com/health/internal') {
        return makeGatewayResponse({ spotify: { status: 'down', reason: 'Port 3099 mati' } });
      }
      if (url === ECOSYSTEM_ENV.TANDA_HEALTH_URL) {
        return makeGatewayResponse({ ok: false, error: 'redis_unreachable' }, 503);
      }
      if (url.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string };
        sentEmails.push(body);
        return new Response(JSON.stringify({ id: 'e-iso' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Read failure on spotify-vps-player only -> fails closed without blocking wa-gateway or tanda-pengingat-dashboard
    const storeReadFail = makeMultiServiceHealthStateSupabase({
      failReadServices: new Set([SPOTIFY_WATCHDOG_SERVICE_NAME]),
    });
    const res1 = await runEcosystemWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: storeReadFail.supabaseStub as never,
    });
    expect(res1.waGateway.currentStatus).toBe('healthy');
    expect(res1.spotifyVpsPlayer).toMatchObject({
      skipped: true,
      reason: 'state_read_failed',
      alertSent: null,
    });
    expect(res1.tandaDashboard).toMatchObject({
      currentStatus: 'down',
      alertSent: 'outage',
    });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.subject).toBe('[DOWN] Tanda Pengingat Dashboard Bermasalah');

    // Write failure on tanda-pengingat-dashboard -> fails closed (no alert storm) without blocking spotify
    sentEmails.length = 0;
    const storeWriteFail = makeMultiServiceHealthStateSupabase({
      failWriteServices: new Set([TANDA_WATCHDOG_SERVICE_NAME]),
    });
    const res2 = await runEcosystemWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: storeWriteFail.supabaseStub as never,
    });
    expect(res2.tandaDashboard).toMatchObject({
      skipped: true,
      reason: 'state_write_failed',
      alertSent: null,
    });
    expect(res2.spotifyVpsPlayer).toMatchObject({
      currentStatus: 'down',
      alertSent: 'outage',
    });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.subject).toBe('[DOWN] Spotify VPS Player Bermasalah');
  });

  it('17. Graceful degradation: unset optional envs skip cleanly and missing Telegram never blocks Resend Email', async () => {
    const sentEmails: Array<{ subject: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === ECOSYSTEM_ENV.TANDA_HEALTH_URL) {
        return makeGatewayResponse({ ok: false, error: 'redis_unreachable' }, 503);
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string };
        sentEmails.push(body);
        return new Response(JSON.stringify({ id: 'e-email-only' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const partialEnv: Env = {
      ...BASE_ENV,
      WA_GATEWAY_HEALTH_URL: undefined,
      WA_GATEWAY_API_KEY: undefined,
      TELEGRAM_BOT_TOKEN: undefined,
      ALLOWED_TELEGRAM_IDS: undefined,
      TANDA_HEALTH_URL: ECOSYSTEM_ENV.TANDA_HEALTH_URL,
      TANDA_HEALTH_TOKEN: ECOSYSTEM_ENV.TANDA_HEALTH_TOKEN,
    };

    const store = makeMultiServiceHealthStateSupabase();
    const summary = await runEcosystemWatchdog(partialEnv, {
      supabaseOverride: store.supabaseStub as never,
    });

    expect(summary.waGateway.skipped).toBe(true);
    expect(summary.spotifyVpsPlayer.skipped).toBe(true);
    expect(summary.tandaDashboard).toMatchObject({
      skipped: false,
      currentStatus: 'down',
      alertSent: 'outage',
      dispatchResult: { telegramSent: false, emailSent: true },
    });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.subject).toBe('[DOWN] Tanda Pengingat Dashboard Bermasalah');
  });

  it('18. wa-gateway HTTP 200 (Baileys conflict) keeps waGatewayHttpReachable=true so Spotify is still probed, and Tanda HTTP 401 alerts without leaking token', async () => {
    const calledUrls: string[] = [];
    const sentEmails: Array<{ subject: string; html: string }> = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calledUrls.push(url);
      if (url === ECOSYSTEM_ENV.WA_GATEWAY_HEALTH_URL) {
        return makeGatewayResponse({ ok: false, status: 'conflict' }, 200);
      }
      if (url === 'https://wa.domainkamu.com/health/internal') {
        return makeGatewayResponse({
          ok: true,
          spotify: { status: 'down', reason: 'Port 3099 tidak merespons di jam aktif' },
        });
      }
      if (url === ECOSYSTEM_ENV.TANDA_HEALTH_URL) {
        return makeGatewayResponse(
          { ok: false, error: `Unauthorized token=${ECOSYSTEM_ENV.TANDA_HEALTH_TOKEN}` },
          401
        );
      }
      if (url.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string; html: string };
        sentEmails.push(body);
        return new Response(JSON.stringify({ id: 'e-18' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const store = makeMultiServiceHealthStateSupabase();
    const summary = await runEcosystemWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      now: new Date('2026-12-04T08:00:00Z'),
    });

    expect(calledUrls).toContain('https://wa.domainkamu.com/health/internal');
    expect(summary.spotifyVpsPlayer).toMatchObject({
      skipped: false,
      currentStatus: 'down',
      alertSent: 'outage',
    });
    expect(summary.tandaDashboard).toMatchObject({
      skipped: false,
      currentStatus: 'down',
      alertSent: 'outage',
    });
    const tandaEmail = sentEmails.find(
      (e) => e.subject === '[DOWN] Tanda Pengingat Dashboard Bermasalah'
    );
    expect(tandaEmail?.html).toContain('Token health Tanda ditolak (HTTP 401)');
    expect(tandaEmail?.html).not.toContain(ECOSYSTEM_ENV.TANDA_HEALTH_TOKEN!);
  });

  it('19. Watchdog probes use redirect:"manual" and explicitly reject 301/302/307/308 while canceling response body', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    for (const redirectStatus of [301, 302, 307, 308]) {
      const cancelTanda = vi.fn(async () => undefined);
      const cancelSpotify = vi.fn(async () => undefined);
      const seenRedirects: Record<string, string | undefined> = {};

      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === ECOSYSTEM_ENV.TANDA_HEALTH_URL) {
          seenRedirects.tanda = init?.redirect;
          return {
            ok: false,
            status: redirectStatus,
            headers: new Headers({ location: 'https://attacker.example/leak' }),
            body: { cancel: cancelTanda },
          } as unknown as Response;
        }
        if (url === 'https://wa.domainkamu.com/health/internal') {
          seenRedirects.spotify = init?.redirect;
          return {
            ok: false,
            status: redirectStatus,
            headers: new Headers({ location: 'https://attacker.example/leak' }),
            body: { cancel: cancelSpotify },
          } as unknown as Response;
        }
        if (url.includes('api.telegram.org') || url === 'https://api.resend.com/emails') {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        throw new Error(`Unexpected redirect follow or URL: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const store = makeMultiServiceHealthStateSupabase();
      const tandaRes = await runTandaDashboardWatchdog(ECOSYSTEM_ENV, {
        supabaseOverride: store.supabaseStub as never,
        now: new Date('2026-12-15T04:00:00Z'),
      });
      const spotifyRes = await runSpotifyVpsWatchdog(ECOSYSTEM_ENV, {
        supabaseOverride: store.supabaseStub as never,
        now: new Date('2026-12-15T04:00:00Z'),
        waGatewayHttpReachable: true,
      });

      expect(seenRedirects.tanda).toBe('manual');
      expect(seenRedirects.spotify).toBe('manual');
      expect(cancelTanda).toHaveBeenCalledTimes(1);
      expect(cancelSpotify).toHaveBeenCalledTimes(1);

      expect(tandaRes).toMatchObject({
        skipped: false,
        currentStatus: 'down',
        alertSent: 'outage',
      });
      expect(store.getRow(TANDA_WATCHDOG_SERVICE_NAME)?.last_error).toBe(
        `Unexpected redirect (HTTP ${redirectStatus})`
      );

      expect(spotifyRes).toMatchObject({
        skipped: false,
        currentStatus: 'down',
        alertSent: 'outage',
      });
      expect(store.getRow(SPOTIFY_WATCHDOG_SERVICE_NAME)?.last_error).toBe(
        `Unexpected redirect (HTTP ${redirectStatus})`
      );
    }
  });

  it('20. Watchdog DOWN -> UP recovery resets 26x consecutive failures, down_since, and last_error cleanly to healthy', async () => {
    const sentEmails: Array<{ subject: string; html: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === ECOSYSTEM_ENV.TANDA_HEALTH_URL) {
        expect(init?.redirect).toBe('manual');
        return makeGatewayResponse({ ok: true }, 200);
      }
      if (url.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body)) as { subject: string; html: string };
        sentEmails.push(body);
        return new Response(JSON.stringify({ id: 'e-recover-26' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const store = makeMultiServiceHealthStateSupabase({
      initialRows: {
        [TANDA_WATCHDOG_SERVICE_NAME]: {
          service_name: TANDA_WATCHDOG_SERVICE_NAME,
          status: 'down',
          consecutive_failures: 26,
          last_reported_gateway_status: 'network_error',
          last_error: 'Invalid redirect value. Use "follow" or "manual".',
          last_memory_mb: null,
          down_since: '2026-12-14T21:30:00.000Z',
          last_checked_at: '2026-12-15T04:00:00.000Z',
          last_alerted_at: '2026-12-15T03:30:00.000Z',
          updated_at: '2026-12-15T04:00:00.000Z',
        },
      },
    });

    const recovered = await runTandaDashboardWatchdog(ECOSYSTEM_ENV, {
      supabaseOverride: store.supabaseStub as never,
      now: new Date('2026-12-15T04:15:00.000Z'),
    });

    expect(recovered).toMatchObject({
      skipped: false,
      previousStatus: 'down',
      currentStatus: 'healthy',
      consecutiveFailures: 0,
      alertSent: 'recovery',
      dispatchResult: { telegramSent: true, emailSent: true },
    });

    const row = store.getRow(TANDA_WATCHDOG_SERVICE_NAME);
    expect(row).toMatchObject({
      status: 'healthy',
      consecutive_failures: 0,
      down_since: null,
      last_error: null,
      last_reported_gateway_status: 'ok',
    });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.subject).toBe('[PULIH] Tanda Pengingat Dashboard Kembali Normal');
  });

  it('21. Static regression guard: zero production files under src/ use Cloudflare-incompatible redirect:"error"', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const offending: string[] = [];

    function walk(dir: string): void {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
          const content = fs.readFileSync(fullPath, 'utf8');
          if (/redirect\s*:\s*['"]error['"]/.test(content)) {
            offending.push(path.relative(process.cwd(), fullPath));
          }
        }
      }
    }

    walk(srcRoot);
    expect(offending).toEqual([]);
  });
});
