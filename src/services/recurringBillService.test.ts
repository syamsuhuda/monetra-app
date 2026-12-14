import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InsufficientBalanceError,
  WalletArchivedError,
} from '../lib/insufficientBalance';
import type { UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';
import { validateBackupSnapshotPreview } from './backupService';
import { BotOrchestrator } from './botOrchestrator';
import {
  RecurringBillServiceError,
  computeNextDueDate,
  defaultReminderDaysForInterval,
  diffCalendarDays,
  formatCycleLabel,
  normalizeReminderDays,
  payRecurringBill,
} from './recurringBillService';
import type { TransactionService } from './transactionService';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const WALLET_BCA_ID = '22222222-2222-4222-8222-222222222222';
const WALLET_GOPAY_ID = '33333333-3333-4333-8333-333333333333';
const CAT_ID = '44444444-4444-4444-8444-444444444444';
const BILL_ID = '55555555-5555-4555-8555-555555555555';
const PAYMENT_ID = '66666666-6666-4666-8666-666666666666';
const TX_ID = '77777777-7777-4777-8777-777777777777';

describe('recurringBillService — WIB anchor-day calendar & reminders', () => {
  it('preserves anchor due_day=31 without date drift across short months (non-leap & leap)', () => {
    // Non-leap 2026: Jan 31 -> Feb 28 -> Mar 31 -> Apr 30 -> May 31
    expect(computeNextDueDate('2026-01-31', 31, 1)).toBe('2026-02-28');
    expect(computeNextDueDate('2026-02-28', 31, 1)).toBe('2026-03-31');
    expect(computeNextDueDate('2026-03-31', 31, 1)).toBe('2026-04-30');
    expect(computeNextDueDate('2026-04-30', 31, 1)).toBe('2026-05-31');

    // Leap year 2028: Jan 31 -> Feb 29 -> Mar 31
    expect(computeNextDueDate('2028-01-31', 31, 1)).toBe('2028-02-29');
    expect(computeNextDueDate('2028-02-29', 31, 1)).toBe('2028-03-31');
  });

  it('handles multi-month (3m, 6m) and annual (12m) cycles with leap-day anchor', () => {
    expect(computeNextDueDate('2026-01-31', 31, 3)).toBe('2026-04-30');
    expect(computeNextDueDate('2026-04-30', 31, 3)).toBe('2026-07-31');
    expect(computeNextDueDate('2026-06-15', 15, 6)).toBe('2026-12-15');
    expect(computeNextDueDate('2024-02-29', 29, 12)).toBe('2025-02-28');
    expect(computeNextDueDate('2027-02-28', 29, 12)).toBe('2028-02-29');
  });

  it('computes exact calendar day difference and default reminder offsets', () => {
    expect(diffCalendarDays('2026-05-01', '2026-04-30')).toBe(1);
    expect(diffCalendarDays('2026-05-01', '2026-05-01')).toBe(0);
    expect(diffCalendarDays('2026-04-28', '2026-05-01')).toBe(-3);

    expect(defaultReminderDaysForInterval(1)).toEqual([1, 0]);
    expect(defaultReminderDaysForInterval(2)).toEqual([7, 1, 0]);
    expect(defaultReminderDaysForInterval(3)).toEqual([7, 1, 0]);
    expect(defaultReminderDaysForInterval(12)).toEqual([7, 1, 0]);

    expect(normalizeReminderDays([0, 7, 1, 7], 3)).toEqual([7, 1, 0]);
    expect(normalizeReminderDays(null, 1)).toEqual([1, 0]);
    expect(formatCycleLabel(1)).toBe('Bulanan');
    expect(formatCycleLabel(3)).toBe('Per 3 Bulan');
    expect(formatCycleLabel(12)).toBe('Tahunan');
  });
});

describe('recurringBillService — payRecurringBill RPC contract & error mapping', () => {
  it('calls pay_recurring_bill_atomic with exact parameters and maps response', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        payment_id: PAYMENT_ID,
        transaction_id: TX_ID,
        bill_id: BILL_ID,
        bill_name: 'Sewa VPS',
        cycle_due_date: '2026-05-01',
        next_due_date: '2026-08-01',
        paid_date: '2026-05-01',
        amount_paid: 155000,
        wallet_id: WALLET_BCA_ID,
        wallet_name: 'BCA',
        wallet_balance: 845000,
        total_balance: 1345000,
        transaction_date: '2026-05-01T05:00:00.000Z',
      },
      error: null,
    });
    const supabase = { rpc } as unknown as SupabaseClient;

    const result = await payRecurringBill(supabase, USER_ID, {
      billId: BILL_ID,
      walletId: WALLET_BCA_ID,
      actualAmount: 155000,
      paidDate: '2026-05-01',
      source: 'whatsapp',
      externalMessageId: 'wa_bill_1',
    });

    expect(rpc).toHaveBeenCalledWith(
      'pay_recurring_bill_atomic',
      expect.objectContaining({
        p_user_id: USER_ID,
        p_bill_id: BILL_ID,
        p_wallet_id: WALLET_BCA_ID,
        p_actual_amount: 155000,
        p_paid_date: '2026-05-01',
        p_source: 'whatsapp',
        p_external_message_id: 'wa_bill_1',
      })
    );
    expect(result).toEqual({
      paymentId: PAYMENT_ID,
      transactionId: TX_ID,
      billId: BILL_ID,
      billName: 'Sewa VPS',
      cycleDueDate: '2026-05-01',
      nextDueDate: '2026-08-01',
      paidDate: '2026-05-01',
      amountPaid: 155000,
      walletId: WALLET_BCA_ID,
      walletName: 'BCA',
      walletBalance: 845000,
      totalBalance: 1345000,
      transactionDate: '2026-05-01T05:00:00.000Z',
    });
  });

  it('maps INSUFFICIENT_BALANCE to InsufficientBalanceError (422)', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: {
        message:
          'INSUFFICIENT_BALANCE|wallet=GoPay|current=20000|required=55000|shortfall=35000|op=outflow',
      },
    });
    const supabase = { rpc } as unknown as SupabaseClient;

    await expect(
      payRecurringBill(supabase, USER_ID, {
        billId: BILL_ID,
        walletId: WALLET_GOPAY_ID,
        actualAmount: 55000,
      })
    ).rejects.toBeInstanceOf(InsufficientBalanceError);
  });

  it('maps WALLET_ARCHIVED and BILL_CYCLE_ALREADY_PAID to structured errors', async () => {
    const archivedSupabase = {
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { message: 'WALLET_ARCHIVED' },
      }),
    } as unknown as SupabaseClient;

    await expect(
      payRecurringBill(archivedSupabase, USER_ID, {
        billId: BILL_ID,
        walletId: WALLET_BCA_ID,
      })
    ).rejects.toBeInstanceOf(WalletArchivedError);

    const dupSupabase = {
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { message: 'BILL_CYCLE_ALREADY_PAID' },
      }),
    } as unknown as SupabaseClient;

    await expect(
      payRecurringBill(dupSupabase, USER_ID, {
        billId: BILL_ID,
        walletId: WALLET_BCA_ID,
      })
    ).rejects.toMatchObject({
      code: 'BILL_CYCLE_ALREADY_PAID',
      status: 409,
    } satisfies Partial<RecurringBillServiceError>);
  });
});

describe('BotOrchestrator fast-path bypass for recurring bill payment chat', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const USER: UserRecord = {
    id: USER_ID,
    phone_number: '6285236020003',
    telegram_chat_id: 1743116200,
    full_name: 'Owner',
    default_wallet_id: WALLET_BCA_ID,
    currency: 'IDR',
    timezone: 'Asia/Jakarta',
  };

  const WALLETS: WalletRecord[] = [
    {
      id: WALLET_BCA_ID,
      user_id: USER_ID,
      name: 'BCA',
      slug: 'bca',
      type: 'bank',
      initial_balance: 2_000_000,
      current_balance: 2_000_000,
      is_archived: false,
    },
    {
      id: WALLET_GOPAY_ID,
      user_id: USER_ID,
      name: 'GoPay',
      slug: 'gopay',
      type: 'ewallet',
      initial_balance: 500_000,
      current_balance: 500_000,
      is_archived: false,
    },
  ];

  const ENV: Env = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    AI_PROVIDER: 'google',
    AI_API_KEY: 'test-ai-key',
    AI_AGENT_MODEL: 'gemini-4-hydrogen',
    AI_VISION_MODEL: 'gemini-4-hydrogen',
    AI_FALLBACK_MODEL: 'gemini-3.8-flash',
    DEFAULT_TIMEZONE: 'Asia/Jakarta',
    BOT_NAME: 'Monetra',
    USER_FULL_NAME: 'Owner',
    USER_NICKNAME: 'Owner',
    META_GRAPH_API_VERSION: 'v21.0',
  };

  function createOrchestratorHarness() {
    const recordSingleTransaction = vi.fn();
    const txService = {
      getClient: () => ({
        from: () => ({
          select: () => {
            const chain = {
              eq: () => chain,
              order: () => chain,
              limit: async () => ({ data: [], error: null }),
              maybeSingle: async () => ({ data: null, error: null }),
              then: (resolve: (val: unknown) => void) =>
                resolve({ data: [], error: null }),
            };
            return chain;
          },
          insert: async () => ({ data: null, error: null }),
        }),
      }),
      isDuplicateExternalMessage: vi.fn().mockResolvedValue(false),
      getOrCreateUserByPhone: vi.fn().mockResolvedValue(USER),
      getUserWallets: vi.fn().mockResolvedValue(WALLETS),
      getCategoriesByType: vi.fn().mockResolvedValue([]),
      listUnpaidReceivables: vi.fn().mockResolvedValue([]),
      getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
      getLatestPendingAdjustment: vi.fn().mockResolvedValue(null),
      recordSingleTransaction,
    } as unknown as TransactionService;

    return {
      orchestrator: new BotOrchestrator(txService),
      recordSingleTransaction,
    };
  }

  it.each([
    'sudah bayar tagihan vps 150rb bca',
    'bayar spotify 55rb pakai gopay',
    'udah bayar domain 215rb bca',
  ])(
    'bypasses plain-expense fast-path and routes "%s" to AI Agent instead of recordSingleTransaction',
    async (text) => {
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: 'Tagihan rutin mana yang ingin dibayar? Belum ada tagihan rutin aktif.',
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        )
      );
      vi.stubGlobal('fetch', fetchMock);

      const { orchestrator, recordSingleTransaction } = createOrchestratorHarness();
      const result = await orchestrator.processMessage({
        user: USER,
        source: 'whatsapp',
        externalMessageId: `wa_${text.replace(/\s+/g, '_')}`,
        text,
        env: ENV,
      });

      expect(recordSingleTransaction).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.kind).toBe('reply');
    }
  );
});

describe('backupService — backward-compatible recurringBills & recurringBillPayments validation', () => {
  function createMockCountSupabase(): SupabaseClient {
    return {
      from: (table: string) => {
        if (table === 'users') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { payment_accounts: [] }, error: null }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: async () => ({ count: 0, error: null }),
          }),
        };
      },
    } as unknown as SupabaseClient;
  }

  const BASE_SNAPSHOT = {
    schemaVersion: 1,
    exportedAt: '2026-11-24T07:00:00.000Z',
    userPreferences: { defaultWalletId: WALLET_BCA_ID },
    systemCategoryRefs: [
      { id: CAT_ID, name: 'Tagihan', slug: 'tagihan', type: 'expense' },
    ],
    counts: {
      wallets: 1,
      categories: 0,
      paymentAccounts: 0,
      savingsGoals: 0,
      budgets: 0,
      receivables: 0,
      debts: 0,
      transactions: 0,
      debtPayments: 0,
      walletReconciliations: 0,
    },
    data: {
      wallets: [
        {
          id: WALLET_BCA_ID,
          name: 'BCA',
          slug: 'bca',
          type: 'bank',
          initial_balance: 1_000_000,
          current_balance: 1_000_000,
          is_archived: false,
        },
      ],
      categories: [],
      paymentAccounts: [],
      savingsGoals: [],
      budgets: [],
      receivables: [],
      debts: [],
      transactions: [],
      debtPayments: [],
      walletReconciliations: [],
    },
  };

  it('accepts legacy backup snapshots that omit recurringBills & recurringBillPayments', async () => {
    const res = await validateBackupSnapshotPreview(
      createMockCountSupabase(),
      USER_ID,
      BASE_SNAPSHOT
    );
    expect(res.valid).toBe(true);
    expect(res.backupCounts.recurringBills).toBe(0);
    expect(res.backupCounts.recurringBillPayments).toBe(0);
  });

  it('accepts new backup snapshots containing valid recurringBills & recurringBillPayments', async () => {
    const res = await validateBackupSnapshotPreview(
      createMockCountSupabase(),
      USER_ID,
      {
        ...BASE_SNAPSHOT,
        counts: {
          ...BASE_SNAPSHOT.counts,
          recurringBills: 1,
          recurringBillPayments: 1,
        },
        data: {
          ...BASE_SNAPSHOT.data,
          recurringBills: [
            {
              id: BILL_ID,
              name: 'Spotify',
              amount: 54990,
              category_id: CAT_ID,
              default_wallet_id: WALLET_BCA_ID,
              interval_months: 1,
              due_day: 15,
              next_due_date: '2026-12-15',
              reminder_days_before: [1, 0],
              is_active: true,
            },
          ],
          recurringBillPayments: [
            {
              id: PAYMENT_ID,
              recurring_bill_id: BILL_ID,
              cycle_due_date: '2026-11-15',
              paid_date: '2026-11-15',
              amount_paid: 54990,
              wallet_id: WALLET_BCA_ID,
              transaction_id: null,
            },
          ],
        },
      }
    );
    expect(res.backupCounts.recurringBills).toBe(1);
    expect(res.backupCounts.recurringBillPayments).toBe(1);
  });

  it('rejects backup snapshots whose recurringBills reference an unknown wallet', async () => {
    await expect(
      validateBackupSnapshotPreview(createMockCountSupabase(), USER_ID, {
        ...BASE_SNAPSHOT,
        data: {
          ...BASE_SNAPSHOT.data,
          recurringBills: [
            {
              id: BILL_ID,
              name: 'VPS',
              amount: 150000,
              category_id: CAT_ID,
              default_wallet_id: '99999999-9999-4999-8999-999999999999',
              interval_months: 3,
              due_day: 1,
              next_due_date: '2026-12-01',
              reminder_days_before: [7, 1, 0],
              is_active: true,
            },
          ],
        },
      })
    ).rejects.toThrow(/dompet yang tidak ditemukan/i);
  });
});
