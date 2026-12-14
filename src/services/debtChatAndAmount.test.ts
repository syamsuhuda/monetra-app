import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractExplicitAmountsFromText,
  parseIndonesianAmount,
  parseMessage,
  reconcileAmountWithUserText,
} from '../parser/messageParser';
import type { UserRecord, WalletRecord } from '../types/domain';
import { runAiAgent } from './aiAgentService';
import { BotOrchestrator } from './botOrchestrator';
import * as chatHistoryModule from './chatHistoryService';
import type { TransactionService } from './transactionService';

const USER: UserRecord = {
  id: 'u-1',
  phone_number: '628123456789',
  telegram_chat_id: 123456,
  full_name: 'Syamsu Huda',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

interface InMemoryDebtRow {
  id: string;
  user_id: string;
  direction: 'receivable' | 'payable';
  counterparty_name: string;
  total_amount: number;
  paid_amount: number;
  due_date: string | null;
  last_reminded_date: string | null;
  note: string | null;
  status: 'unpaid' | 'partial' | 'paid';
  source_wallet_id: string | null;
  affects_wallet: boolean;
  created_at: string;
  updated_at: string;
}

function createDebtChatHarness() {
  const wallets: WalletRecord[] = [
    {
      id: 'w-bca',
      user_id: USER.id,
      name: 'BCA',
      slug: 'bca',
      type: 'bank',
      initial_balance: 1_000_000,
      current_balance: 1_000_000,
      is_archived: false,
    },
    {
      id: 'w-tunai',
      user_id: USER.id,
      name: 'Tunai',
      slug: 'tunai',
      type: 'cash',
      initial_balance: 500_000,
      current_balance: 500_000,
      is_archived: false,
    },
  ];

  const debts: InMemoryDebtRow[] = [
    {
      id: 'd-syamsu-1',
      user_id: USER.id,
      direction: 'receivable',
      counterparty_name: 'Syamsu',
      total_amount: 350_000_000,
      paid_amount: 0,
      due_date: null,
      last_reminded_date: null,
      note: null,
      status: 'unpaid',
      source_wallet_id: null,
      affects_wallet: false,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-11-01T08:00:00.000Z',
    },
    {
      id: 'd-budi-1',
      user_id: USER.id,
      direction: 'payable',
      counterparty_name: 'Budi',
      total_amount: 200_000,
      paid_amount: 0,
      due_date: null,
      last_reminded_date: null,
      note: null,
      status: 'unpaid',
      source_wallet_id: null,
      affects_wallet: false,
      created_at: '2026-11-02T08:00:00.000Z',
      updated_at: '2026-11-02T08:00:00.000Z',
    },
  ];

  const payments: Array<{
    id: string;
    debt_id: string;
    wallet_id: string;
    amount: number;
    note: string | null;
    paid_at: string;
  }> = [];

  const mockSupabase = {
    from: vi.fn((table: string) => {
      if (table === 'debts') {
        return {
          select: () => ({
            eq: (_c: string, uid: string) => ({
              order: () => ({
                order: async () => ({
                  data: debts
                    .filter((d) => d.user_id === uid)
                    .map((d) => ({ ...d })),
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'debt_payments') {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: payments, error: null }),
            }),
          }),
        };
      }
      if (table === 'wallets') {
        return {
          select: () => ({
            eq: (_c: string, uid: string) =>
              Promise.resolve({
                data: wallets
                  .filter((w) => w.user_id === uid)
                  .map((w) => ({ id: w.id, name: w.name })),
                error: null,
              }),
          }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    }),
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'record_debt_payment_atomic') {
        const debt = debts.find(
          (d) => d.id === args.p_debt_id && d.user_id === args.p_user_id
        );
        if (!debt) return { data: null, error: { message: 'DEBT_NOT_FOUND' } };
        if (debt.status === 'paid') {
          return { data: null, error: { message: 'DEBT_ALREADY_PAID' } };
        }
        const amt = Number(args.p_amount);
        const remaining = debt.total_amount - debt.paid_amount;
        if (amt <= 0) return { data: null, error: { message: 'INVALID_AMOUNT' } };
        if (amt > remaining) {
          return { data: null, error: { message: 'PAYMENT_EXCEEDS_REMAINING' } };
        }
        const wallet = wallets.find((w) => w.id === args.p_wallet_id);
        if (!wallet) return { data: null, error: { message: 'WALLET_NOT_FOUND' } };

        debt.paid_amount += amt;
        debt.status = debt.paid_amount >= debt.total_amount ? 'paid' : 'partial';
        debt.updated_at = new Date().toISOString();

        // Receivable repayment increases wallet; payable repayment decreases wallet
        if (debt.direction === 'receivable') {
          wallet.current_balance += amt;
        } else {
          wallet.current_balance -= amt;
        }

        const pRow = {
          id: `pay-${payments.length + 1}`,
          debt_id: debt.id,
          wallet_id: wallet.id,
          amount: amt,
          note: (args.p_note as string | null) ?? null,
          paid_at: new Date().toISOString(),
        };
        payments.push(pRow);

        return {
          data: {
            payment: pRow,
            debt: { ...debt },
            updatedWalletBalance: wallet.current_balance,
          },
          error: null,
        };
      }
      throw new Error(`Unexpected RPC: ${fn}`);
    }),
  };

  const mockTxService = {
    getClient: () => mockSupabase,
    getSupabaseClient: () => mockSupabase,
    getUserWallets: vi.fn(async () => wallets.map((w) => ({ ...w }))),
    resolveWallet: vi.fn(async (user: UserRecord, slug: string | null) => {
      if (slug) {
        const w = wallets.find(
          (x) => x.slug === slug.toLowerCase() || x.name.toLowerCase() === slug.toLowerCase()
        );
        return { wallet: w ?? null, availableWallets: wallets };
      }
      const def =
        wallets.find((x) => x.id === user.default_wallet_id) ?? wallets[0] ?? null;
      return { wallet: def, availableWallets: wallets };
    }),
    getCategoriesByType: vi.fn(async () => []),
    listUnpaidReceivables: vi.fn(async () => []),
    getActiveReceiptDraft: vi.fn(async () => null),
    getAwaitingSplitReceipt: vi.fn(async () => null),
    settleReceivable: vi.fn(async () => ({
      settled: false,
      message: 'Tidak ada piutang aktif yang cocok untuk dilunasi.',
    })),
  } as unknown as TransactionService;

  return { mockSupabase, mockTxService, wallets, debts, payments };
}

describe('Strict Literal Rupiah Nominal Parser', () => {
  it('parses plain integers and literal Rupiah units without implicit x1000 multiplication', () => {
    expect(parseIndonesianAmount('100')).toBe(100);
    expect(parseIndonesianAmount('100 perak')).toBe(100);
    expect(parseIndonesianAmount('500')).toBe(500);
    expect(parseIndonesianAmount('2.000')).toBe(2000);
    expect(parseIndonesianAmount('Rp 2.500')).toBe(2500);
    expect(parseIndonesianAmount('350.000.000')).toBe(350_000_000);
  });

  it('parses explicit k/rb/ribu, jt/juta, and m/miliar units with dot or comma decimals', () => {
    expect(parseIndonesianAmount('25k')).toBe(25_000);
    expect(parseIndonesianAmount('25rb')).toBe(25_000);
    expect(parseIndonesianAmount('25 ribu')).toBe(25_000);
    expect(parseIndonesianAmount('2,5rb')).toBe(2_500);
    expect(parseIndonesianAmount('2 juta')).toBe(2_000_000);
    expect(parseIndonesianAmount('2jt')).toBe(2_000_000);
    expect(parseIndonesianAmount('1,5 juta')).toBe(1_500_000);
    expect(parseIndonesianAmount('1.5jt')).toBe(1_500_000);
    expect(parseIndonesianAmount('1m')).toBe(1_000_000_000);
    expect(parseIndonesianAmount('1 miliar')).toBe(1_000_000_000);
  });

  it('parses expense shorthands literally ("parkir 500" -> 500, "parkir 100 perak" -> 100)', () => {
    expect(parseMessage('parkir 500')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 500,
    });
    expect(parseMessage('parkir 100 perak')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 100,
    });
  });

  it('reconcileAmountWithUserText blocks LLM implicit x1000 hallucination ("100" -> 100, not 100000)', () => {
    expect(extractExplicitAmountsFromText('syamsu membayar hutang 100')).toEqual([100]);
    expect(reconcileAmountWithUserText(100_000, 'syamsu membayar hutang 100')).toBe(100);
    expect(reconcileAmountWithUserText(2_000_000, 'syamsu bayar hutang 2 juta')).toBe(2_000_000);
  });
});

describe('Chat Debt Installments & Settlements (Single Source of Truth on public.debts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('handles partial installments ("syamsu bayar hutang 2 juta" -> "syamsu membayar hutang 100"), exceeds-remaining, and payable ("aku bayar hutang ke budi 50rb")', async () => {
    const { mockTxService, wallets, debts } = createDebtChatHarness();
    const orchestrator = new BotOrchestrator(mockTxService);

    // 1. "syamsu bayar hutang 2 juta bca" -> receivable partial payment (-2jt remaining, +2jt BCA)
    const r1 = await orchestrator.processMessage({
      user: USER,
      text: 'syamsu bayar hutang 2 juta bca',
      source: 'web',
      externalMessageId: 'web_debt_1',
    });
    expect(r1.kind).toBe('reply');
    if (r1.kind === 'reply') {
      expect(r1.text).toContain('Syamsu');
      expect(r1.text).toContain('+Rp2.000.000');
      expect(r1.text).toContain('Rp348.000.000');
      expect(r1.text).toContain('BCA');
    }
    expect(debts[0].paid_amount).toBe(2_000_000);
    expect(debts[0].status).toBe('partial');
    expect(wallets[0].current_balance).toBe(3_000_000);

    // 2. "syamsu membayar hutang 100 bca" -> literal Rp100 (NOT Rp100.000), remaining Rp347.999.900
    const r2 = await orchestrator.processMessage({
      user: USER,
      text: 'syamsu membayar hutang 100 bca',
      source: 'web',
      externalMessageId: 'web_debt_2',
    });
    expect(r2.kind).toBe('reply');
    if (r2.kind === 'reply') {
      expect(r2.text).toContain('+Rp100');
      expect(r2.text).toContain('Rp347.999.900');
    }
    expect(debts[0].paid_amount).toBe(2_000_100);
    expect(debts[0].status).toBe('partial');
    expect(wallets[0].current_balance).toBe(3_000_100);

    // 3. "syamsu bayar hutang 500 juta bca" -> rejected cleanly with remaining amount
    const r3 = await orchestrator.processMessage({
      user: USER,
      text: 'syamsu bayar hutang 500 juta bca',
      source: 'web',
      externalMessageId: 'web_debt_3',
    });
    expect(r3.kind).toBe('reply');
    if (r3.kind === 'reply') {
      expect(r3.text).toContain('melebihi sisa pinjaman Syamsu');
      expect(r3.text).toContain('Rp347.999.900');
      expect(r3.text).not.toContain('Tidak ada piutang aktif');
    }
    expect(debts[0].paid_amount).toBe(2_000_100);

    // 4. "aku bayar hutang ke budi 50rb bca" -> targets payable ("Utangku"), decreases BCA by -50rb
    const r4 = await orchestrator.processMessage({
      user: USER,
      text: 'aku bayar hutang ke budi 50rb bca',
      source: 'web',
      externalMessageId: 'web_debt_4',
    });
    expect(r4.kind).toBe('reply');
    if (r4.kind === 'reply') {
      expect(r4.text).toContain('Utangku');
      expect(r4.text).toContain('Budi');
      expect(r4.text).toContain('-Rp50.000');
      expect(r4.text).toContain('Rp150.000');
    }
    expect(debts[1].paid_amount).toBe(50_000);
    expect(debts[1].status).toBe('partial');
    expect(wallets[0].current_balance).toBe(2_950_100);
  });

  it('AI Agent pay_debt / settle_receivable tools use public.debts and guard against LLM x1000 hallucination', async () => {
    const { mockTxService, debts, wallets } = createDebtChatHarness();
    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    // Simulate LLM calling legacy settle_receivable AND hallucinating 100 -> 100000
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'settle_receivable',
                        args: {
                          debtor_name: 'syamsu',
                          amount: 100000,
                          wallet_name: 'BCA',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    const agentRes = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
        BOT_NAME: 'Monetra',
        USER_FULL_NAME: 'Syamsu Huda',
        USER_NICKNAME: 'Bos',
      },
      user: USER,
      text: 'tolong catat barusan syamsu balikin 100 ya bca',
      externalMessageId: 'web_ai_debt_1',
      txService: mockTxService,
    });

    expect(agentRes.status).toBe('ok');
    if (agentRes.status === 'ok') {
      expect(agentRes.plainText).toContain('Syamsu');
      expect(agentRes.plainText).toContain('+Rp100');
      expect(agentRes.plainText).toContain('Rp349.999.900');
    }
    expect(debts[0].paid_amount).toBe(100);
    expect(wallets[0].current_balance).toBe(1_000_100);
  });
});
