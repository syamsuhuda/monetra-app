import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import type { UserRecord } from '../types/domain';
import type { Env } from '../types/env';
import { signAuthToken } from './authService';
import { getWebDashboard } from './budgetService';
import {
  createDebt,
  deleteDebt,
  recordDebtPayment,
} from './debtService';
import { requestPinOtp } from './pinOtpService';
import { calculateSplitBill } from './splitBillService';
import { TransactionService } from './transactionService';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const AUTH_SECRET = 'test-accounting-secret-12345';
const USER_ID = 'user-uuid-1';
const BCA_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SEABANK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: AUTH_SECRET,
  APP_USER_ID: USER_ID,
  RESEND_API_KEY: 're_test_key',
  RECOVERY_EMAIL: 'syamsu@gmail.com',
  EMAIL_FROM: 'Monetra <onboarding@resend.dev>',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER: UserRecord = {
  id: USER_ID,
  phone_number: '6285236020003',
  telegram_chat_id: 1743116200,
  full_name: 'Syamsu Huda',
  default_wallet_id: BCA_ID,
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

/**
 * In-memory ACID simulator matching create_debt_atomic, record_debt_payment_atomic,
 * and delete_debt_atomic SQL RPC semantics so we can verify full balance-sheet invariants.
 */
function createAccountingLedgerMock() {
  const wallets = new Map<string, { id: string; name: string; current_balance: number }>([
    [BCA_ID, { id: BCA_ID, name: 'BCA', current_balance: 5_000_000 }],
    [SEABANK_ID, { id: SEABANK_ID, name: 'SeaBank', current_balance: 2_000_000 }],
  ]);

  const debts = new Map<
    string,
    {
      id: string;
      user_id: string;
      direction: 'payable' | 'receivable';
      counterparty_name: string;
      total_amount: number;
      paid_amount: number;
      status: 'unpaid' | 'partial' | 'paid';
      source_wallet_id: string | null;
      affects_wallet: boolean;
      due_date: string | null;
      note: string | null;
      created_at: string;
      updated_at: string;
    }
  >();

  const transactions: Array<{
    type: string;
    amount: number;
    categories?: { name: string };
  }> = [];

  let nextId = 1;

  const supabase = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'create_debt_atomic') {
        const direction = args.p_direction as 'payable' | 'receivable';
        const total = Number(args.p_total_amount);
        const affects = Boolean(args.p_affects_wallet);
        const walletId = (args.p_source_wallet_id as string | null) ?? null;

        let updatedWallet: { id: string; name: string; balance: number } | null = null;
        if (affects) {
          if (!walletId) return { data: null, error: { message: 'WALLET_REQUIRED' } };
          const w = wallets.get(walletId);
          if (!w) return { data: null, error: { message: 'WALLET_NOT_FOUND' } };
          w.current_balance += direction === 'receivable' ? -total : total;
          updatedWallet = { id: w.id, name: w.name, balance: w.current_balance };
        }

        const id = `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;
        const now = new Date().toISOString();
        const row = {
          id,
          user_id: String(args.p_user_id),
          direction,
          counterparty_name: String(args.p_counterparty_name),
          total_amount: total,
          paid_amount: 0,
          status: 'unpaid' as const,
          source_wallet_id: affects ? walletId : null,
          affects_wallet: affects,
          due_date: (args.p_due_date as string | null) ?? null,
          note: (args.p_note as string | null) ?? null,
          created_at: now,
          updated_at: now,
        };
        debts.set(id, row);
        return { data: { debt: row, updatedWallet }, error: null };
      }

      if (fn === 'record_debt_payment_atomic') {
        const debt = debts.get(String(args.p_debt_id));
        if (!debt) return { data: null, error: { message: 'DEBT_NOT_FOUND' } };
        const w = wallets.get(String(args.p_wallet_id));
        if (!w) return { data: null, error: { message: 'WALLET_NOT_FOUND' } };
        const amt = Number(args.p_amount);
        if (amt > debt.total_amount - debt.paid_amount) {
          return { data: null, error: { message: 'PAYMENT_EXCEEDS_REMAINING' } };
        }
        debt.paid_amount += amt;
        debt.status = debt.paid_amount >= debt.total_amount ? 'paid' : 'partial';
        w.current_balance += debt.direction === 'payable' ? -amt : amt;
        return {
          data: {
            payment: { id: `pay-${nextId++}`, amount: amt },
            debt,
            walletId: w.id,
            walletName: w.name,
            updatedWalletBalance: w.current_balance,
          },
          error: null,
        };
      }

      if (fn === 'delete_debt_atomic') {
        const debt = debts.get(String(args.p_debt_id));
        if (!debt) {
          return { data: { deleted: false, deletedId: null, updatedWallet: null }, error: null };
        }
        if (debt.paid_amount > 0) {
          return { data: null, error: { message: 'DEBT_HAS_PAYMENTS' } };
        }
        let updatedWallet: { id: string; name: string; balance: number } | null = null;
        if (debt.affects_wallet && debt.source_wallet_id) {
          const w = wallets.get(debt.source_wallet_id);
          if (w) {
            w.current_balance +=
              debt.direction === 'receivable'
                ? debt.total_amount
                : -debt.total_amount;
            updatedWallet = { id: w.id, name: w.name, balance: w.current_balance };
          }
        }
        debts.delete(debt.id);
        return {
          data: { deleted: true, deletedId: debt.id, updatedWallet },
          error: null,
        };
      }

      throw new Error(`Unexpected RPC: ${fn}`);
    }),
    from: vi.fn((table: string) => {
      if (table === 'app_security_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === 'wallets') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: async () => ({
                  data: Array.from(wallets.values()),
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'transactions') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                gte: () => ({
                  lt: async () => ({ data: transactions, error: null }),
                }),
              }),
              eq: () => ({
                is: () => ({
                  gte: () => ({
                    lt: async () => ({
                      data: transactions.filter((t) => t.type === 'expense'),
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'category_budgets') {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: [], error: null }),
            }),
          }),
        };
      }
      if (table === 'debts') {
        return {
          select: () => ({
            eq: () => ({
              in: async () => ({
                data: Array.from(debts.values()).filter((d) => d.status !== 'paid'),
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'receivables') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    }),
  };

  return { supabase, wallets, debts, transactions };
}

describe('Personal Finance Accounting Invariants (Balance Sheet & Cashflow)', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps netWorth constant when lending (receivable affectsWallet=true) and when repaid, with zero expense/income', async () => {
    const ledger = createAccountingLedgerMock();

    const before = await getWebDashboard(ledger.supabase as never, USER_ID, '2026-11');
    expect(before.netWorth).toEqual({
      liquidBalance: 7_000_000,
      totalReceivable: 0,
      totalPayable: 0,
      netWorth: 7_000_000,
    });

    // 1. Lend Rp500.000 from BCA
    const { debt, updatedWallet } = await createDebt(
      ledger.supabase as never,
      USER_ID,
      {
        direction: 'receivable',
        counterpartyName: 'Wisnu',
        totalAmount: 500_000,
        affectsWallet: true,
        walletId: BCA_ID,
      }
    );
    expect(updatedWallet?.balance).toBe(4_500_000);

    const afterLend = await getWebDashboard(ledger.supabase as never, USER_ID, '2026-11');
    expect(afterLend.cashflow.totalExpense).toBe(0);
    expect(afterLend.cashflow.totalIncome).toBe(0);
    expect(afterLend.netWorth).toEqual({
      liquidBalance: 6_500_000,
      totalReceivable: 500_000,
      totalPayable: 0,
      netWorth: 7_000_000,
    });

    // 2. Wisnu repays Rp500.000 into SeaBank
    await recordDebtPayment(ledger.supabase as never, USER_ID, {
      debtId: debt.id,
      walletId: SEABANK_ID,
      amount: 500_000,
    });
    expect(ledger.wallets.get(SEABANK_ID)?.current_balance).toBe(2_500_000);

    const afterRepay = await getWebDashboard(ledger.supabase as never, USER_ID, '2026-11');
    expect(afterRepay.cashflow.totalIncome).toBe(0);
    expect(afterRepay.netWorth).toEqual({
      liquidBalance: 7_000_000,
      totalReceivable: 0,
      totalPayable: 0,
      netWorth: 7_000_000,
    });
  });

  it('keeps netWorth constant for cash borrowing (payable affectsWallet=true) and repayment, with zero income/expense', async () => {
    const ledger = createAccountingLedgerMock();

    // 1. Borrow Rp1.000.000 into SeaBank
    const { debt, updatedWallet } = await createDebt(
      ledger.supabase as never,
      USER_ID,
      {
        direction: 'payable',
        counterpartyName: 'Wisnu',
        totalAmount: 1_000_000,
        affectsWallet: true,
        walletId: SEABANK_ID,
      }
    );
    expect(updatedWallet?.balance).toBe(3_000_000);

    const afterBorrow = await getWebDashboard(ledger.supabase as never, USER_ID, '2026-11');
    expect(afterBorrow.cashflow.totalIncome).toBe(0);
    expect(afterBorrow.netWorth).toEqual({
      liquidBalance: 8_000_000,
      totalReceivable: 0,
      totalPayable: 1_000_000,
      netWorth: 7_000_000,
    });

    // 2. Repay Rp1.000.000 from BCA
    await recordDebtPayment(ledger.supabase as never, USER_ID, {
      debtId: debt.id,
      walletId: BCA_ID,
      amount: 1_000_000,
    });

    const afterRepay = await getWebDashboard(ledger.supabase as never, USER_ID, '2026-11');
    expect(afterRepay.cashflow.totalExpense).toBe(0);
    expect(afterRepay.netWorth).toEqual({
      liquidBalance: 7_000_000,
      totalReceivable: 0,
      totalPayable: 0,
      netWorth: 7_000_000,
    });
  });

  it('rolls back wallet balance when deleting unpaid debt (affectsWallet=true), rejects deleting paid debt with 409, and rejects affectsWallet=true without walletId (400)', async () => {
    const ledger = createAccountingLedgerMock();
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(
      ledger.supabase as never
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      MOCK_USER
    );
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);

    // 1. POST /api/v1/web/debts rejects affectsWallet: true with missing walletId (400)
    const missingWalletRes = await app.request(
      '/api/v1/web/debts',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          direction: 'receivable',
          counterpartyName: 'Andi',
          totalAmount: 250_000,
          affectsWallet: true,
        }),
      },
      TEST_ENV
    );
    expect(missingWalletRes.status).toBe(400);

    // 2. Create unpaid receivable affecting BCA -> BCA drops to 4.750.000
    const { debt: unpaidDebt } = await createDebt(
      ledger.supabase as never,
      USER_ID,
      {
        direction: 'receivable',
        counterpartyName: 'Andi',
        totalAmount: 250_000,
        affectsWallet: true,
        walletId: BCA_ID,
      }
    );
    expect(ledger.wallets.get(BCA_ID)?.current_balance).toBe(4_750_000);

    // 3. Delete unpaid receivable -> BCA restored to 5.000.000
    const delRes = await deleteDebt(ledger.supabase as never, USER_ID, unpaidDebt.id);
    expect(delRes.deleted).toBe(true);
    expect(delRes.updatedWallet?.balance).toBe(5_000_000);

    // 4. Partially paid debt cannot be deleted -> HTTP 409 Conflict
    const { debt: partialDebt } = await createDebt(
      ledger.supabase as never,
      USER_ID,
      {
        direction: 'receivable',
        counterpartyName: 'Budi',
        totalAmount: 300_000,
        affectsWallet: true,
        walletId: BCA_ID,
      }
    );
    await recordDebtPayment(ledger.supabase as never, USER_ID, {
      debtId: partialDebt.id,
      walletId: BCA_ID,
      amount: 100_000,
    });

    const conflictRes = await app.request(
      `/api/v1/web/debts/${partialDebt.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      },
      TEST_ENV
    );
    expect(conflictRes.status).toBe(409);
  });

  it('split bill allocates only Bos portion to expense and friend portion to receivable (affects_wallet=false)', () => {
    const split = calculateSplitBill({
      merchant: 'Ramen House',
      items: [
        { name: 'Ramen', qty: 2, unit_price: 50_000, subtotal: 100_000 },
      ],
      grand_total: 110_000,
      mode: 'equal',
      equal_count: 2,
      people: [
        { name: 'Saya', is_self: true, items: [] },
        { name: 'Hakim', is_self: false, items: [] },
      ],
    });

    // Grand total = 110.000 -> Bos expense = 55.000, Hakim receivable = 55.000
    expect(split.grand_total).toBe(110_000);
    expect(split.my_total).toBe(55_000);
    expect(split.others_total).toBe(55_000);
    expect(split.friends).toHaveLength(1);
    expect(split.friends[0].final_amount).toBe(55_000);
  });
});

describe('OTP Rate-Limit Payload Standardization (200 & 429 with retryAfterSeconds + retryAt + Retry-After)', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns retryAt on 200 OK and returns Retry-After header + OTP_RATE_LIMITED + retryAt on 60s cooldown and hourly 5x limit', async () => {
    const now = Date.UTC(2026, 10, 20, 10, 0, 0);

    // 1. 200 OK includes retryAt = now + 60s
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'email-1' }), { status: 200 })
    );
    const okDb = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            gte: () => ({
              order: async () => ({ data: [], error: null }),
            }),
          }),
        }),
        update: () => ({
          eq: () => ({
            eq: () => ({
              is: async () => ({ error: null }),
            }),
          }),
        }),
        insert: async () => ({ error: null }),
      })),
    };
    const okRes = await requestPinOtp({
      supabase: okDb as never,
      env: TEST_ENV,
      userId: USER_ID,
      purpose: 'reset_pin',
      nowMs: now,
    });
    expect(okRes.cooldownSeconds).toBe(60);
    expect(okRes.retryAt).toBe(new Date(now + 60_000).toISOString());

    // 2. 60s cooldown via HTTP endpoint returns 429 + Retry-After header + code + retryAt
    const recentCreatedAt = new Date(Date.now() - 20_000).toISOString();
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            gte: () => ({
              order: async () => ({
                data: [{ id: 'otp-recent', created_at: recentCreatedAt }],
                error: null,
              }),
            }),
          }),
        }),
      })),
    } as never);

    const cooldownRes = await app.request(
      '/api/v1/auth/pin/reset/request',
      { method: 'POST' },
      TEST_ENV
    );
    expect(cooldownRes.status).toBe(429);
    const retryAfterHdr = Number(cooldownRes.headers.get('Retry-After'));
    expect(retryAfterHdr).toBeGreaterThanOrEqual(38);
    expect(retryAfterHdr).toBeLessThanOrEqual(41);
    const cooldownBody = (await cooldownRes.json()) as {
      code: string;
      retryAfterSeconds: number;
      retryAt: string;
    };
    expect(cooldownBody.code).toBe('OTP_RATE_LIMITED');
    expect(cooldownBody.retryAfterSeconds).toBe(retryAfterHdr);
    expect(Date.parse(cooldownBody.retryAt)).toBeGreaterThan(Date.now());

    // 3. Hourly 5x limit returns 429 with code + retryAfterSeconds + retryAt
    const oldestMs = now - 30 * 60 * 1000; // 30 minutes ago -> 30 minutes remaining
    const hourlyRows = [
      { id: 'o5', created_at: new Date(now - 5 * 60 * 1000).toISOString() },
      { id: 'o4', created_at: new Date(now - 10 * 60 * 1000).toISOString() },
      { id: 'o3', created_at: new Date(now - 15 * 60 * 1000).toISOString() },
      { id: 'o2', created_at: new Date(now - 20 * 60 * 1000).toISOString() },
      { id: 'o1', created_at: new Date(oldestMs).toISOString() },
    ];
    const hourlyDb = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            gte: () => ({
              order: async () => ({ data: hourlyRows, error: null }),
            }),
          }),
        }),
      })),
    };
    await expect(
      requestPinOtp({
        supabase: hourlyDb as never,
        env: TEST_ENV,
        userId: USER_ID,
        purpose: 'reset_pin',
        nowMs: now,
      })
    ).rejects.toMatchObject({
      status: 429,
      code: 'OTP_RATE_LIMITED',
      retryAfterSeconds: 1800,
      retryAt: new Date(oldestMs + 60 * 60 * 1000).toISOString(),
    });
  });
});
