import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../index';
import type { Env } from '../types/env';
import {
  RECURRING_BILL_REMINDER_CRON_EXPRESSION,
  buildRecurringBillReminderMessage,
  deriveWaGatewaySendUrl,
  resolveReminderTargetPhone,
  runRecurringBillReminders,
} from './recurringBillReminderService';
import type { RecurringBillRow } from './recurringBillService';

const SECRET_API_KEY = 'super-secret-wa-gateway-key-999';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WALLET_ID = '22222222-2222-4222-8222-222222222222';

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    WA_GATEWAY_HEALTH_URL: 'https://wa.msh.my.id/health',
    WA_GATEWAY_API_KEY: SECRET_API_KEY,
    RECURRING_BILL_WA_PHONE: '6285236020003',
    AI_PROVIDER: 'google',
    AI_AGENT_MODEL: 'gemini-4-hydrogen',
    AI_VISION_MODEL: 'gemini-4-hydrogen',
    AI_FALLBACK_MODEL: 'gemini-3.8-flash',
    DEFAULT_TIMEZONE: 'Asia/Jakarta',
    BOT_NAME: 'Monetra',
    USER_FULL_NAME: 'Owner',
    USER_NICKNAME: 'Owner',
    META_GRAPH_API_VERSION: 'v21.0',
    ...overrides,
  };
}

function makeBill(overrides: Partial<RecurringBillRow> = {}): RecurringBillRow {
  return {
    id: 'bill-1',
    user_id: USER_ID,
    name: 'Spotify',
    amount: 55000,
    category_id: null,
    default_wallet_id: WALLET_ID,
    interval_months: 1,
    due_day: 16,
    next_due_date: '2026-05-16',
    reminder_days_before: [1, 0],
    is_active: true,
    notes: null,
    created_at: '2026-04-01T00:00:00.000Z',
    updated_at: '2026-04-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeMockSupabase(params: {
  bills: RecurringBillRow[];
  existingLogKeys?: Set<string>;
  logReadErrorBillId?: string;
}) {
  const insertedLogs: Array<Record<string, unknown>> = [];
  const existing = params.existingLogKeys ?? new Set<string>();

  const supabase = {
    from: vi.fn((table: string) => {
      if (table === 'recurring_bills') {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: params.bills, error: null }),
            }),
          }),
        };
      }
      if (table === 'users') {
        return {
          select: () => ({
            in: async () => ({
              data: [{ id: USER_ID, phone_number: '6285236020003' }],
              error: null,
            }),
          }),
        };
      }
      if (table === 'wallets') {
        return {
          select: () => ({
            in: async () => ({
              data: [{ id: WALLET_ID, name: 'BCA' }],
              error: null,
            }),
          }),
        };
      }
      if (table === 'recurring_bill_reminder_logs') {
        return {
          select: () => {
            const filters: Record<string, unknown> = {};
            const chain = {
              eq: (col: string, val: unknown) => {
                filters[col] = val;
                return chain;
              },
              maybeSingle: async () => {
                if (
                  params.logReadErrorBillId &&
                  filters.recurring_bill_id === params.logReadErrorBillId
                ) {
                  return {
                    data: null,
                    error: { message: 'db read failure' },
                  };
                }
                const key = `${filters.recurring_bill_id}|${filters.cycle_due_date}|${filters.offset_days}`;
                return {
                  data: existing.has(key) ? { id: 'existing-log' } : null,
                  error: null,
                };
              },
            };
            return chain;
          },
          insert: async (payload: Record<string, unknown>) => {
            insertedLogs.push(payload);
            const key = `${payload.recurring_bill_id}|${payload.cycle_due_date}|${payload.offset_days}`;
            existing.add(key);
            return { data: null, error: null };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    }),
  } as unknown as SupabaseClient;

  return { supabase, insertedLogs };
}

describe('recurringBillReminderService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('derives POST /send URL and normalizes WA phone correctly', () => {
    expect(deriveWaGatewaySendUrl('https://wa.msh.my.id/health', null)).toBe(
      'https://wa.msh.my.id/send'
    );
    expect(deriveWaGatewaySendUrl('https://wa.msh.my.id/health/internal', null)).toBe(
      'https://wa.msh.my.id/send'
    );
    expect(
      deriveWaGatewaySendUrl(
        'https://wa.msh.my.id/health',
        'https://custom-wa.example.com/send'
      )
    ).toBe('https://custom-wa.example.com/send');

    expect(
      resolveReminderTargetPhone(
        { RECURRING_BILL_WA_PHONE: '0852-3602-0003', ALLOWED_WA_PHONES: undefined },
        null
      )
    ).toBe('6285236020003');
  });

  it('sends 1 separate POST /send per matching bill (monthly H-1/H-0 vs multi-month H-7/H-1/H-0) with exact contract', async () => {
    // 2026-05-15 08:00 WIB = 2026-05-15T01:00:00Z
    const now = new Date('2026-05-15T01:00:00.000Z');
    const bills: RecurringBillRow[] = [
      // Monthly due tomorrow (H-1 -> SHOULD SEND)
      makeBill({
        id: 'bill-spotify',
        name: 'Spotify',
        amount: 55000,
        interval_months: 1,
        next_due_date: '2026-05-16',
        reminder_days_before: [1, 0],
      }),
      // Monthly due in 7 days (NOT in [1, 0] -> SHOULD SKIP)
      makeBill({
        id: 'bill-wifi',
        name: 'WiFi',
        amount: 300000,
        interval_months: 1,
        next_due_date: '2026-05-22',
        reminder_days_before: [1, 0],
      }),
      // 3-month VPS due in 7 days (H-7 -> SHOULD SEND)
      makeBill({
        id: 'bill-vps',
        name: 'Sewa VPS',
        amount: 150000,
        interval_months: 3,
        next_due_date: '2026-05-22',
        reminder_days_before: [7, 1, 0],
      }),
    ];

    const { supabase, insertedLogs } = makeMockSupabase({ bills });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await runRecurringBillReminders(makeEnv(), {
      supabaseOverride: supabase,
      now,
    });

    expect(result.skipped).toBe(false);
    expect(result.todayWib).toBe('2026-05-15');
    expect(result.evaluated).toBe(2);
    expect(result.sent).toBe(2);
    expect(result.alreadySent).toBe(0);
    expect(result.failed).toBe(0);

    // 2 separate POST /send calls (1 message per bill for 1:1 reply-to-reminder matching)
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [call1Url, call1Init] = fetchMock.mock.calls[0];
    expect(call1Url).toBe('https://wa.msh.my.id/send');
    expect(call1Init.method).toBe('POST');
    expect(call1Init.headers).toEqual({
      'x-api-key': SECRET_API_KEY,
      'Content-Type': 'application/json',
    });
    expect(call1Init.signal).toBeInstanceOf(AbortSignal);

    const body1 = JSON.parse(call1Init.body as string);
    expect(body1.to).toBe('6285236020003');
    expect(body1.message).toContain('Pengingat Tagihan — Spotify');
    expect(body1.message).toContain('Besok');

    const body2 = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body2.to).toBe('6285236020003');
    expect(body2.message).toContain('Pengingat Tagihan — Sewa VPS');
    expect(body2.message).toContain('H-7');

    // Logs written for both bills
    expect(insertedLogs).toHaveLength(2);
    expect(insertedLogs[0]).toMatchObject({
      recurring_bill_id: 'bill-spotify',
      cycle_due_date: '2026-05-16',
      offset_days: 1,
      channel: 'whatsapp',
    });
    expect(insertedLogs[1]).toMatchObject({
      recurring_bill_id: 'bill-vps',
      cycle_due_date: '2026-05-22',
      offset_days: 7,
      channel: 'whatsapp',
    });

    // Re-running on same day is 100% idempotent (0 new sends)
    fetchMock.mockClear();
    const secondRun = await runRecurringBillReminders(makeEnv(), {
      supabaseOverride: supabase,
      now,
    });
    expect(secondRun.sent).toBe(0);
    expect(secondRun.alreadySent).toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('isolates HTTP 503 (paused) failure: does NOT log failed bill, leaks NO secret, and still sends next bill', async () => {
    const now = new Date('2026-05-15T01:00:00.000Z');
    const bills = [
      makeBill({
        id: 'bill-1',
        name: 'Spotify',
        next_due_date: '2026-05-15',
        reminder_days_before: [1, 0],
      }),
      makeBill({
        id: 'bill-2',
        name: 'Domain',
        interval_months: 12,
        next_due_date: '2026-05-15',
        reminder_days_before: [7, 1, 0],
      }),
    ];

    const { supabase, insertedLogs } = makeMockSupabase({ bills });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            paused: true,
            error: `paused while using ${SECRET_API_KEY}`,
          }),
          { status: 503 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 })
      );
    vi.stubGlobal('fetch', fetchMock);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await runRecurringBillReminders(makeEnv(), {
      supabaseOverride: supabase,
      now,
    });

    expect(result.sent).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].billId).toBe('bill-1');
    expect(result.errors[0].reason).toContain('HTTP 503');
    expect(result.errors[0].reason).not.toContain(SECRET_API_KEY);

    // Only bill-2 was logged as sent; bill-1 can be retried safely
    expect(insertedLogs).toHaveLength(1);
    expect(insertedLogs[0].recurring_bill_id).toBe('bill-2');

    // Verify no secret leaked into logs
    const warnOutput = JSON.stringify(warnSpy.mock.calls);
    expect(warnOutput).not.toContain(SECRET_API_KEY);
  });

  it('routes cron "0 1 * * *" in src/index.ts exclusively to recurring bill reminders without triggering keepAlive or watchdog', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    // WA_GATEWAY_API_KEY intentionally unset -> runRecurringBillReminders skips cleanly with 0 fetch calls
    const env = makeEnv({
      WA_GATEWAY_API_KEY: undefined,
      WA_GATEWAY_HEALTH_URL: 'https://wa.msh.my.id/health',
    });

    await worker.scheduled(
      { cron: RECURRING_BILL_REMINDER_CRON_EXPRESSION } as ScheduledController,
      env,
      ctx
    );
    await Promise.all(pending);

    // Must NOT call watchdog /health or keepAlive
    expect(fetchMock).not.toHaveBeenCalled();

    // Also verify message builder format
    const msg = buildRecurringBillReminderMessage({
      billName: 'Spotify',
      amount: 55000,
      nextDueDate: '2026-05-15',
      intervalMonths: 1,
      diffDays: 0,
      walletName: 'BCA',
    });
    expect(msg).toContain('Hari Ini');
    expect(msg).toContain('sudah bayar');
  });
});
