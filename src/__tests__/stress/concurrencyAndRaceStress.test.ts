import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import {
  computeSha256Hex,
  executeIdempotent,
} from '../../services/idempotencyService';
import { executeAccountReconciliation } from '../../services/reconciliationService';
import { runRecurringBillReminders } from '../../services/recurringBillReminderService';
import {
  payRecurringBill,
  RecurringBillServiceError,
} from '../../services/recurringBillService';
import type { Env } from '../../types/env';

describe('Stress Test 2 — Multi-Device Concurrency, Fencing Tokens & Race Conditions', () => {
  it('blocks parallel multi-device double-pay on same recurring bill cycle (1 succeeds, same key replays, new keys get BILL_CYCLE_ALREADY_PAID)', async () => {
    let walletBalance = 500_000;
    let currentNextDue = '2026-12-15';
    const processedExtKeys = new Map<string, Record<string, unknown>>();

    const supabaseMock = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn !== 'pay_recurring_bill_atomic') {
          return { data: null, error: { message: 'UNKNOWN_RPC' } };
        }
        // Synchronous critical section mimicking Postgres SELECT ... FOR UPDATE row lock
        const extId = args.p_external_message_id as string | null;
        if (extId && processedExtKeys.has(extId)) {
          return {
            data: { ...processedExtKeys.get(extId), idempotent_replay: true },
            error: null,
          };
        }
        const expectedCycle = args.p_expected_cycle_due_date as string | null;
        if (expectedCycle && expectedCycle !== currentNextDue) {
          return { data: null, error: { message: 'BILL_CYCLE_ALREADY_PAID' } };
        }
        const amount = Number(args.p_actual_amount ?? 55_000);
        if (walletBalance < amount) {
          return {
            data: null,
            error: { message: `INSUFFICIENT_BALANCE|BCA|${walletBalance}|${amount}` },
          };
        }
        walletBalance -= amount;
        const paidCycle = currentNextDue;
        currentNextDue = '2027-01-15';
        const result = {
          payment_id: 'pay-1',
          transaction_id: 'tx-1',
          bill_id: args.p_bill_id,
          bill_name: 'Spotify',
          cycle_due_date: paidCycle,
          next_due_date: currentNextDue,
          paid_date: args.p_paid_date ?? '2026-12-15',
          amount_paid: amount,
          wallet_id: args.p_wallet_id,
          wallet_name: 'BCA',
          wallet_balance: walletBalance,
          total_balance: walletBalance,
          transaction_date: '2026-12-15T08:00:00+07:00',
          idempotent_replay: false,
        };
        if (extId) processedExtKeys.set(extId, result);
        return { data: result, error: null };
      }),
    } as unknown as SupabaseClient;

    // Fire 20 concurrent calls: 10 retries with same key + 10 distinct multi-device keys on stale cycle
    const calls = [
      ...Array.from({ length: 10 }, () =>
        payRecurringBill(supabaseMock, 'u-1', {
          billId: 'bill-1',
          walletId: 'w-bca',
          actualAmount: 55_000,
          paidDate: '2026-12-15',
          expectedCycleDueDate: '2026-12-15',
          externalMessageId: 'web_bill_retry_key_1',
        }),
      ),
      ...Array.from({ length: 10 }, (_, idx) =>
        payRecurringBill(supabaseMock, 'u-1', {
          billId: 'bill-1',
          walletId: 'w-bca',
          actualAmount: 55_000,
          paidDate: '2026-12-15',
          expectedCycleDueDate: '2026-12-15',
          externalMessageId: `device_other_key_${idx}`,
        }),
      ),
    ];

    const settled = await Promise.allSettled(calls);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');

    // Wallet MUST be deducted ONCE (500k - 55k = 445k)
    expect(walletBalance).toBe(445_000);
    expect(currentNextDue).toBe('2027-01-15');
    // All 10 retries with winning key succeed (1 fresh + 9 idempotent replays); all 10 other device keys reject with 409 BILL_CYCLE_ALREADY_PAID
    expect(fulfilled).toHaveLength(10);
    expect(rejected).toHaveLength(10);
    for (const rej of rejected) {
      expect(rej.reason).toBeInstanceOf(RecurringBillServiceError);
      expect((rej.reason as RecurringBillServiceError).code).toBe('BILL_CYCLE_ALREADY_PAID');
      expect((rej.reason as RecurringBillServiceError).status).toBe(409);
    }
  });

  it('enforces fencing-token CAS in executeIdempotent so a slow stale worker cannot clobber a newer takeover worker', async () => {
    const keyRow = {
      status: 'processing' as 'processing' | 'completed' | 'failed',
      updated_at: '2026-12-15T01:00:00.000Z',
      response_status: null as number | null,
      response_body: null as unknown,
      request_hash: await computeSha256Hex('{"amount":50000}'),
    };
    let claimCount = 0;
    const updateCalls: Array<{ expectedUpdatedAt?: string; applied: boolean; body: unknown }> = [];

    const supabaseMock = {
      rpc: vi.fn(async (fn: string) => {
        if (fn !== 'claim_idempotency_key') return { data: null, error: null };
        claimCount += 1;
        if (claimCount === 1) {
          keyRow.status = 'processing';
          keyRow.updated_at = '2026-12-15T01:00:00.000Z';
          return {
            data: [{ outcome: 'claimed', claimed_at: keyRow.updated_at }],
            error: null,
          };
        }
        if (claimCount === 2) {
          // Concurrent caller while key is fresh -> 409 REQUEST_IN_PROGRESS
          return { data: [{ outcome: 'in_progress' }], error: null };
        }
        // Stale takeover after 60s -> new claimed_at fencing token!
        keyRow.status = 'processing';
        keyRow.updated_at = '2026-12-15T01:02:00.000Z';
        return {
          data: [{ outcome: 'claimed', claimed_at: keyRow.updated_at }],
          error: null,
        };
      }),
      from: vi.fn(() => {
        let patchData: Record<string, unknown> = {};
        const eqFilters: Record<string, unknown> = {};
        const builder = {
          update(patch: Record<string, unknown>) {
            patchData = patch;
            return builder;
          },
          eq(col: string, val: unknown) {
            eqFilters[col] = val;
            return builder;
          },
          then(resolve: (val: { error: null }) => void) {
            // Simulate PostgreSQL WHERE status = 'processing' AND updated_at = claimedAt
            const matchesStatus =
              !eqFilters.status || keyRow.status === eqFilters.status;
            const matchesFence =
              !eqFilters.updated_at || keyRow.updated_at === eqFilters.updated_at;
            const applied = matchesStatus && matchesFence;
            if (applied) {
              keyRow.status = patchData.status as 'completed' | 'failed';
              keyRow.response_status = (patchData.response_status as number | null) ?? null;
              keyRow.response_body = patchData.response_body ?? null;
              keyRow.updated_at = String(patchData.updated_at ?? keyRow.updated_at);
            }
            updateCalls.push({
              expectedUpdatedAt: eqFilters.updated_at as string | undefined,
              applied,
              body: patchData.response_body,
            });
            resolve({ error: null });
          },
        };
        return builder;
      }),
    } as unknown as SupabaseClient;

    let releaseWorker1!: () => void;
    const worker1Gate = new Promise<void>((r) => {
      releaseWorker1 = r;
    });

    const reqHash = keyRow.request_hash;

    // Start Worker 1 (slow)
    const worker1Promise = executeIdempotent({
      supabase: supabaseMock,
      userId: 'u-1',
      key: 'idem_fence_stress_001',
      endpoint: 'POST /api/v1/web/debts/d-1/payments',
      requestHash: reqHash,
      execute: async () => {
        await worker1Gate;
        return { status: 200, body: { worker: 'stale-1' } };
      },
    });

    // Worker 2 arrives while Worker 1 is active -> gets 409 REQUEST_IN_PROGRESS
    const worker2 = await executeIdempotent({
      supabase: supabaseMock,
      userId: 'u-1',
      key: 'idem_fence_stress_001',
      endpoint: 'POST /api/v1/web/debts/d-1/payments',
      requestHash: reqHash,
      execute: async () => ({ status: 200, body: { worker: 'should-not-run' } }),
    });
    expect(worker2.status).toBe(409);
    expect((worker2.body as { code?: string }).code).toBe('REQUEST_IN_PROGRESS');

    // Worker 3 takes over stale lock and completes with winner body
    const worker3 = await executeIdempotent({
      supabase: supabaseMock,
      userId: 'u-1',
      key: 'idem_fence_stress_001',
      endpoint: 'POST /api/v1/web/debts/d-1/payments',
      requestHash: reqHash,
      execute: async () => ({ status: 200, body: { worker: 'takeover-3' } }),
    });
    expect(worker3.status).toBe(200);
    expect(keyRow.response_body).toEqual({ worker: 'takeover-3' });

    // Now slow Worker 1 finishes -> its fenced UPDATE MUST NOT overwrite Worker 3!
    releaseWorker1();
    await worker1Promise;
    expect(keyRow.response_body).toEqual({ worker: 'takeover-3' });
    expect(updateCalls.some((c) => c.body && (c.body as { worker?: string }).worker === 'stale-1' && !c.applied)).toBe(true);
  });

  it('rejects parallel stale balance reconciliations (STALE_WALLET_BALANCE) once wallet mutates concurrently', async () => {
    let liveBalance = 1_000_000;
    const supabaseMock = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn !== 'reconcile_account_balance_atomic') {
          return { data: null, error: { message: 'UNKNOWN_RPC' } };
        }
        const expected = args.p_expected_recorded_balance as number | null;
        if (expected !== null && expected !== undefined && liveBalance !== expected) {
          return {
            data: null,
            error: { message: `STALE_WALLET_BALANCE|${liveBalance}|${expected}` },
          };
        }
        const actual = Number(args.p_actual_balance);
        const delta = actual - liveBalance;
        const recorded = liveBalance;
        liveBalance = actual;
        return {
          data: {
            reconciliation_id: 'rec-1',
            account_id: args.p_account_id,
            account_name: 'BCA',
            recorded_balance: recorded,
            actual_balance: actual,
            delta,
            resolution_type: args.p_resolution_type,
            transaction_id: 'tx-adj',
            reconciled_at: '2026-12-15T08:00:00Z',
            idempotent_replay: false,
          },
          error: null,
        };
      }),
    } as unknown as SupabaseClient;

    // 15 devices all saw recordedBalance = 1_000_000 and concurrently reconcile to different values
    const results = await Promise.allSettled(
      Array.from({ length: 15 }, (_, idx) =>
        executeAccountReconciliation(supabaseMock, 'u-1', {
          accountId: 'w-bca',
          actualBalance: 900_000 + idx * 1_000,
          resolutionType: 'adjustment',
          expectedRecordedBalance: 1_000_000,
        }),
      ),
    );

    const winners = results.filter((r) => r.status === 'fulfilled');
    const staleRejected = results.filter((r) => r.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(staleRejected).toHaveLength(14);
    for (const rej of staleRejected) {
      expect(String(rej.reason)).toContain('STALE_WALLET_BALANCE');
    }
  });

  it('prevents duplicate WhatsApp reminders when cron 08:00 WIB runs in parallel with user paying a bill', async () => {
    const sentLogs = new Set<string>();
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const bills = [
      {
        id: 'bill-1',
        user_id: 'u-1',
        name: 'Spotify',
        amount: 55_000,
        category_id: null,
        default_wallet_id: 'w-bca',
        interval_months: 1,
        due_day: 15,
        next_due_date: '2026-12-15',
        reminder_days_before: [1, 0],
        is_active: true,
        notes: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        wallets: { name: 'BCA' },
        users: { phone_number: '628123456789' },
      },
    ];

    const supabaseMock = {
      from: vi.fn((table: string) => {
        if (table === 'recurring_bills') {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({ data: bills, error: null }),
              }),
            }),
          };
        }
        if (table === 'recurring_bill_reminder_logs') {
          return {
            select: () => {
              const filters: Record<string, unknown> = {};
              const builder = {
                eq(col: string, val: unknown) {
                  filters[col] = val;
                  return builder;
                },
                async maybeSingle() {
                  const key = `${filters.recurring_bill_id}|${filters.cycle_due_date}|${filters.offset_days}`;
                  return { data: sentLogs.has(key) ? { id: 'log-1' } : null, error: null };
                },
              };
              return builder;
            },
            insert: async (row: Record<string, unknown>) => {
              const key = `${row.recurring_bill_id}|${row.cycle_due_date}|${row.offset_days}`;
              if (sentLogs.has(key)) {
                return { data: null, error: { code: '23505', message: 'duplicate key' } };
              }
              sentLogs.add(key);
              return { data: row, error: null };
            },
          };
        }
        if (table === 'users') {
          return {
            select: () => ({
              in: async () => ({
                data: [{ id: 'u-1', phone_number: '628123456789' }],
                error: null,
              }),
            }),
          };
        }
        if (table === 'wallets') {
          return {
            select: () => ({
              in: async () => ({
                data: [{ id: 'w-bca', name: 'BCA' }],
                error: null,
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: async () => ({ data: [], error: null }),
          }),
        };
      }),
    } as unknown as SupabaseClient;

    const env = {
      WA_GATEWAY_HEALTH_URL: 'https://wa.example.com/health',
      WA_GATEWAY_API_KEY: 'secret-key',
      RECURRING_BILL_WA_PHONE: '628123456789',
    } as unknown as Env;

    const now = new Date('2026-12-15T01:00:00Z'); // 08:00 WIB
    // Run first cron invocation -> sends reminder once & records log
    const run1 = await runRecurringBillReminders(env, {
      supabaseOverride: supabaseMock,
      now,
    });
    // User pays bill concurrently -> next_due_date advances to 2027-01-15
    bills[0].next_due_date = '2027-01-15';
    // Second cron run immediately after -> sends 0 reminders!
    const run2 = await runRecurringBillReminders(env, {
      supabaseOverride: supabaseMock,
      now,
    });

    expect(run1.sent).toBe(1);
    expect(run2.sent).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
  });
});
