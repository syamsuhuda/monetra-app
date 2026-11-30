import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index';
import type { Env } from '../types/env';
import {
  type ServiceHealthStateRow,
  WA_WATCHDOG_CRON_EXPRESSION,
  WA_WATCHDOG_SERVICE_NAME,
  classifyWaHealthProbe,
  formatDowntimeBetweenIso,
  formatDurationHuman,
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
    expect(sentTelegramTexts[0]).toContain('[ALERT] Bot WhatsApp (tanda-wa-gateway) Terputus');
    expect(sentTelegramTexts[0]).toContain('pm2 status');
    expect(sentEmailPayloads[0]?.subject).toBe(
      '[ALERT] Bot WhatsApp (tanda-wa-gateway) Terputus'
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
      '[REMINDER] Bot WhatsApp (tanda-wa-gateway) Terputus'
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
      '[PULIH] Bot WhatsApp (tanda-wa-gateway) Kembali Online'
    );
    expect(sentTelegramTexts[0]).toContain('2 jam 15 menit');
    expect(sentTelegramTexts[0]).toContain('121.0 MB');
    expect(sentSubjects[0]).toBe(
      '[PULIH] Bot WhatsApp (tanda-wa-gateway) Kembali Online'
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
