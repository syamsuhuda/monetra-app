import { afterEach, describe, expect, it, vi } from 'vitest';
import { getWibPeriodRange } from '../lib/formatter';
import {
  InsufficientBalanceError,
  WalletArchivedError,
} from '../lib/insufficientBalance';
import { formatReplyForWhatsApp } from '../lib/whatsappFormatter';
import type { UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';
import { runAiAgent } from './ai/agentOrchestrator';
import {
  detectHallucinatedMutationClaim,
  HALLUCINATED_MUTATION_FALLBACK_TEXT,
  UNGROUNDED_DATA_FALLBACK_TEXT,
  verifyNumericGrounding,
} from './ai/outputGroundingGuard';
import {
  extractNumericCandidatesFromText,
  validateTransactionDateWib,
  validateWalletSelection,
} from './ai/semanticGuardrails';
import * as chatHistoryModule from './chatHistoryService';
import { computeDashboardAnalytics } from './dashboardAnalyticsService';
import * as debtServiceModule from './debtService';
import { buildFinancialReportSnapshot } from './exportReportService';
import {
  confirmPinWithVerificationToken,
  PinOtpError,
  signVerificationToken,
} from './pinOtpService';
import {
  parseIndonesianReceiptAmount,
  reconcileReceiptOcrMath,
} from './receiptOcrService';
import { TransactionService } from './transactionService';
import { CategoryService } from './transactions/categoryService';
import { computeWibQueryRange } from './transactions/financialQueryService';
import { resolveWebAuthnRpAndOrigin } from './webauthnService';

const USER: UserRecord = {
  id: '00000000-0000-4000-8000-000000000001',
  phone_number: '628123456789',
  telegram_chat_id: 123456,
  full_name: 'Syamsu Huda',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
  default_wallet_id: 'w-bca',
};

const WALLETS: WalletRecord[] = [
  {
    id: 'w-bca',
    user_id: USER.id,
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 5_000_000,
    current_balance: 5_000_000,
    is_archived: false,
    last_reconciled_at: null,
  },
  {
    id: 'w-gopay',
    user_id: USER.id,
    name: 'GoPay',
    slug: 'gopay',
    type: 'ewallet',
    initial_balance: 750_000,
    current_balance: 750_000,
    is_archived: false,
    last_reconciled_at: null,
  },
];

const AI_ENV = {
  AI_API_KEY: 'test-gemini-key',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1/chat/completions',
  FALLBACK_AI_API_KEY: 'test-fallback-key',
  FALLBACK_AI_TEXT_MODEL: 'qwen/qwen-2.5-72b-instruct',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
} as unknown as Env;

function makeMockTxService(): TransactionService {
  const mockSupabase = {
    from: vi.fn(() => ({
      select: () => ({
        eq: () => ({
          is: () => ({
            order: () => ({
              limit: async () => ({ data: [], error: null }),
            }),
          }),
        }),
      }),
    })),
  };

  return {
    getUserWallets: vi.fn().mockResolvedValue(WALLETS),
    getCategoriesByType: vi.fn().mockResolvedValue([
      {
        id: 'cat-food',
        user_id: null,
        name: 'Makanan & Minuman',
        slug: 'makanan',
        type: 'expense',
        icon: '🍔',
        color: '#10b981',
      },
    ]),
    listUnpaidReceivables: vi.fn().mockResolvedValue([]),
    getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
    getRecentTransactionsForContext: vi.fn().mockResolvedValue([]),
    getSupabaseClient: () => mockSupabase as never,
    getClient: () => mockSupabase as never,
  } as unknown as TransactionService;
}

describe('Zero-Tolerance Forensic Audit Regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('1. AI Grounding & Multi-Channel Parity (Gemini + OpenAI Fallback)', () => {
    it('blocks hallucinated aggregate Rupiah numbers without read tools AND blocks fabricated Rupiah identically on Gemini and OpenAI fallback', async () => {
      const noToolAggregate = verifyNumericGrounding({
        userText: 'total pengeluaran minggu ini berapa?',
        replyText: 'Total pengeluaran minggu ini adalah Rp4.250.000, Bos.',
        executedTools: [],
        toolPayloads: [],
        wallets: WALLETS,
        activeDebts: [],
        receivables: [],
        activeDraft: null,
        recentReceiptMemories: [],
        recentTransactions: [],
      });
      expect(noToolAggregate.ok).toBe(false);
      expect(noToolAggregate.reason).toBe('UNGROUNDED_AGGREGATE_NO_READ_TOOL');

      vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
      vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();
      vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);
      vi.spyOn(debtServiceModule, 'listDebts').mockResolvedValue({
        debts: [],
        summary: { totalReceivableRemaining: 0, totalPayableRemaining: 0 },
      } as never);

      const txService = makeMockTxService();

      // A) Gemini fabricates ungrounded wallet figure Rp999.000 without tool call
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: 'Saldo OVO kamu saat ini Rp999.000, Bos.' }],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
      );

      const geminiRes = await runAiAgent({
        env: AI_ENV,
        user: USER,
        text: 'cek saldo ovo dong',
        externalMessageId: 'aud_gem_fab_1',
        txService,
      });
      expect(geminiRes.status).toBe('ok');
      if (geminiRes.status === 'ok') {
        expect(geminiRes.plainText).toBe(UNGROUNDED_DATA_FALLBACK_TEXT);
      }

      // B) Gemini HTTP 503 -> OpenAI-compatible fallback also fabricates ungrounded Rp888.000 -> blocked identically
      let callCount = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
          const url = String(input);
          callCount += 1;
          if (url.includes('generativelanguage.googleapis.com')) {
            return new Response('Upstream Overloaded', { status: 503 });
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: 'Saldo OVO saat ini Rp888.000 ya Bos.',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        })
      );

      const fallbackRes = await runAiAgent({
        env: AI_ENV,
        user: USER,
        text: 'cek saldo ovo dong',
        externalMessageId: 'aud_oai_fab_1',
        txService,
      });
      expect(callCount).toBeGreaterThanOrEqual(2);
      expect(fallbackRes.status).toBe('ok');
      if (fallbackRes.status === 'ok') {
        expect(fallbackRes.plainText).toBe(UNGROUNDED_DATA_FALLBACK_TEXT);
      }
    });

    it('detects per-clause hallucinated mutations (defeating global negation bypass) identically on Gemini and OpenAI fallback', async () => {
      // Previously, "Transaksi lama tidak dihapus" would suppress detecting "transaksi baru sudah dicatat"
      expect(
        detectHallucinatedMutationClaim(
          'Transaksi lama tidak dihapus, tapi transaksi baru sudah dicatat ke BCA.'
        )
      ).toBe(true);
      expect(detectHallucinatedMutationClaim('Tercatat Rp50.000 ke GoPay.')).toBe(
        true
      );
      expect(
        detectHallucinatedMutationClaim(
          'Belum ada perubahan yang tersimpan, saldo tidak dipotong. Mau dicatat ke BCA?'
        )
      ).toBe(false);

      vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
      vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();
      vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);
      vi.spyOn(debtServiceModule, 'listDebts').mockResolvedValue({
        debts: [],
        summary: { totalReceivableRemaining: 0, totalPayableRemaining: 0 },
      } as never);

      const txService = makeMockTxService();

      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('generativelanguage.googleapis.com')) {
            return new Response('Busy', { status: 503 });
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content:
                      'Transaksi lama tidak dihapus, tapi kopi sudah tercatat di GoPay!',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        })
      );

      const res = await runAiAgent({
        env: AI_ENV,
        user: USER,
        text: 'halo monetra',
        externalMessageId: 'aud_hal_mut_1',
        txService,
      });
      expect(res.status).toBe('ok');
      if (res.status === 'ok') {
        expect(res.plainText).toBe(HALLUCINATED_MUTATION_FALLBACK_TEXT);
      }
    });

    it('permits legitimate grounded replies with live wallets, pairwise sum, and net worth without false positives', () => {
      const res = verifyNumericGrounding({
        userText: 'total saldo bca + gopay berapa?',
        replyText:
          'Saldo BCA Rp5.000.000 + GoPay Rp750.000 = total Rp5.750.000, Bos.',
        executedTools: ['get_balances'],
        toolPayloads: [],
        wallets: WALLETS,
        activeDebts: [],
        receivables: [],
        activeDraft: null,
        recentReceiptMemories: [],
        recentTransactions: [],
      });
      expect(res.ok).toBe(true);
    });
  });

  describe('2. Semantic Guardrails, Multi-Word Wallet Hints & Receipt OCR Math', () => {
    it('flags unknown bank/e-wallet hint ("blu") and matches 3-word wallet names instead of silent fallback', () => {
      const unknownSelection = validateWalletSelection({
        rawUserText: 'bayar kopi 35rb pakai blu',
        llmWalletName: 'BCA',
        wallets: WALLETS,
        defaultWallet: WALLETS[0],
      });
      expect(unknownSelection.ok).toBe(false);
      if (!unknownSelection.ok) {
        expect(unknownSelection.code).toBe('WALLET_MISMATCH');
      }
      const explicitUnknownLlm = validateWalletSelection({
        rawUserText: 'bayar kopi 35rb pakai blu',
        llmWalletName: 'Blu',
        wallets: WALLETS,
        defaultWallet: WALLETS[0],
      });
      expect(explicitUnknownLlm.ok).toBe(false);
      if (!explicitUnknownLlm.ok) {
        expect(explicitUnknownLlm.code).toBe('UNKNOWN_WALLET');
      }

      const threeWordWallet: WalletRecord = {
        id: 'w-jago',
        user_id: USER.id,
        name: 'Bank Jago Syariah',
        slug: 'bank-jago-syariah',
        type: 'bank',
        initial_balance: 1_000_000,
        current_balance: 1_000_000,
        is_archived: false,
        last_reconciled_at: null,
      };
      const threeWordMatch = validateWalletSelection({
        rawUserText: 'beli kopi 35rb pakai bank jago syariah',
        llmWalletName: 'Bank Jago Syariah',
        wallets: [...WALLETS, threeWordWallet],
        defaultWallet: WALLETS[0],
      });
      expect(threeWordMatch.ok).toBe(true);
      if (threeWordMatch.ok) {
        expect(threeWordMatch.wallet.id).toBe('w-jago');
      }
    });

    it('parses Indonesian decimals, zero-cents (,00 / ,50), negative discounts, and per-line qty*unit_price mismatches accurately', () => {
      expect(
        extractNumericCandidatesFromText('kopi 150000,00').validDerivedAmounts.has(
          150_000
        )
      ).toBe(true);
      expect(parseIndonesianReceiptAmount('25.500,50')).toBe(25_501);
      expect(parseIndonesianReceiptAmount('-10.000')).toBe(-10_000);

      const lineMismatch = reconcileReceiptOcrMath({
        items: [{ name: 'Nasi Goreng', qty: 2, unit_price: 25_000, subtotal: 60_000 }],
        subtotal: 60_000,
        tax_amount: 0,
        service_charge: 0,
        discount_amount: 0,
        total_amount: 60_000,
      });
      expect(lineMismatch.hasDiscrepancy).toBe(true);
      expect(lineMismatch.discountWarning).toContain('berbeda dengan subtotal terbaca');

      const emptyItemSubtotalMismatch = reconcileReceiptOcrMath({
        items: [],
        subtotal: 50_000,
        tax_amount: 0,
        service_charge: 0,
        discount_amount: 0,
        total_amount: 100_000,
      });
      expect(emptyItemSubtotalMismatch.hasDiscrepancy).toBe(true);
    });

    it('normalizes naive ISO datetimes to WIB (+07:00) and blocks future WIB dates', () => {
      const nowWib = new Date('2026-12-01T10:00:00+07:00');
      const validPast = validateTransactionDateWib({
        rawUserText: 'kopi kemarin malam jam 22:00',
        dateIso: '2026-11-30T22:00:00',
        now: nowWib,
      });
      expect(validPast.ok).toBe(true);
      if (validPast.ok) {
        expect(validPast.dateIso).toBe('2026-11-30T22:00:00+07:00');
      }

      const future = validateTransactionDateWib({
        rawUserText: 'kopi besok pagi',
        dateIso: '2099-01-01T10:00:00+07:00',
        now: nowWib,
      });
      expect(future.ok).toBe(false);
    });
  });

  describe('3. WIB Midnight Boundaries, Cashflow Purity & Fail-Closed Analytics/Export', () => {
    it('places 2026-12-01 00:30 WIB (2026-11-30T17:30Z) strictly in 2026-12 half-open bounds across getWibPeriodRange & last_week query', () => {
      const decMidnightWib = new Date('2026-11-30T17:30:00.000Z'); // Tuesday 01 Dec 2026 00:30 WIB
      const daily = getWibPeriodRange('today', decMidnightWib);
      expect(daily.startIso).toBe('2026-11-30T17:00:00.000Z');
      expect(daily.endIso).toBe('2026-12-01T17:00:00.000Z');
      expect(decMidnightWib.toISOString() >= daily.startIso).toBe(true);
      expect(decMidnightWib.toISOString() < daily.endIso).toBe(true);

      const lastWeek = computeWibQueryRange({ period: 'last_week' }, decMidnightWib);
      // 1 Dec 2026 is Tuesday -> this week Mon = 30 Nov -> last_week Mon 23 Nov .. Mon 30 Nov (exclusive)
      expect(lastWeek.startIso).toBe('2026-11-22T17:00:00.000Z');
      expect(lastWeek.endExclusiveIso).toBe('2026-11-29T17:00:00.000Z');
    });

    it('unifies Dashboard warning >=80% threshold and excludes non-organic transfers/debts/adjustments from cashflow KPIs', () => {
      const analytics = computeDashboardAnalytics({
        month: '2026-11',
        trendMode: '6m',
        wallets: [{ id: 'w-bca', name: 'BCA', current_balance: 5_000_000 }],
        transactions: [
          {
            type: 'expense',
            amount: 800_000, // exactly 80% of 1_000_000 budget
            transaction_date: '2026-11-10T05:00:00Z',
            categories: { id: 'cat-1', name: 'Makanan & Minuman' },
          },
          {
            type: 'transfer',
            amount: 3_000_000,
            transaction_date: '2026-11-11T05:00:00Z',
          },
          {
            type: 'talangan',
            amount: 500_000,
            transaction_date: '2026-11-12T05:00:00Z',
          },
          {
            type: 'debt_disbursement',
            amount: 2_000_000,
            transaction_date: '2026-11-13T05:00:00Z',
          },
        ],
        budgets: [
          { id: 'b-1', category: 'Makanan & Minuman', monthly_limit: 1_000_000 },
        ],
        debts: [],
        now: new Date('2026-11-20T05:00:00Z'),
      });

      expect(analytics.kpis.monthlyExpense).toBe(800_000);
      expect(analytics.kpis.topBudgetAlerts[0]?.status).toBe('warning');
      expect(analytics.kpis.topBudgetAlerts[0]?.usagePercent).toBe(80);
    });

    it('fails closed in buildFinancialReportSnapshot if check_ledger_integrity_for_user returns an error (never reports fake ledgerHealthy: true)', async () => {
      const mockSupabase = {
        from: vi.fn((table: string) => {
          if (table === 'wallets') {
            return {
              select: () => ({
                eq: () => ({
                  order: () => ({
                    order: async () => ({
                      data: WALLETS,
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          }
          if (table === 'transactions') {
            const chain = {
              select: () => chain,
              eq: () => chain,
              is: () => chain,
              gte: () => chain,
              lt: () => chain,
              order: () => ({
                range: async () => ({ data: [], error: null }),
              }),
            };
            return chain;
          }
          if (table === 'debts' || table === 'category_budgets' || table === 'wallet_reconciliations') {
            const chain = {
              select: () => chain,
              eq: () => chain,
              gte: () => chain,
              lt: () => chain,
              order: async () => ({ data: [], error: null }),
              then: (resolve: (val: unknown) => void) => resolve({ data: [], error: null }),
            };
            return chain;
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        rpc: vi.fn(async () => ({
          data: null,
          error: { message: 'rpc timeout' },
        })),
      };

      await expect(
        buildFinancialReportSnapshot(mockSupabase as never, {
          userId: USER.id,
          defaultWalletId: USER.default_wallet_id,
          period: { scope: 'month', month: '2026-11' },
        })
      ).rejects.toThrow();
    });
  });

  describe('4. Fail-Closed Security, WhatsApp Sanitizer & Wallet Errors', () => {
    it('ignores untrusted Origin header on WebAuthn RP/Origin resolution instead of spoofing expectedOrigin', () => {
      const evilReq = new Request('https://monetra-app.syamsu.workers.dev/api/v1/auth/webauthn/login/verify', {
        method: 'POST',
        headers: {
          Host: 'monetra-app.syamsu.workers.dev',
          Origin: 'https://evil-phishing.example.com',
        },
      });
      const resolved = resolveWebAuthnRpAndOrigin(evilReq);
      expect(resolved.expectedOrigin).toBe('https://monetra-app.syamsu.workers.dev');
      expect(resolved.rpID).toBe('monetra-app.syamsu.workers.dev');
    });

    it('fails closed in confirmPinWithVerificationToken when app_security_settings fails rather than resetting token_version', async () => {
      const env = {
        APP_AUTH_SECRET: 'test-secret-key-32-chars-minimum-1234',
        PIN_PEPPER: 'test-zero-tol-pin-pepper-0123456789abcd',
        APP_RECOVERY_EMAIL: 'owner@example.com',
      } as unknown as Env;
      const token = await signVerificationToken(
        {
          otpId: 'otp-1',
          userId: USER.id,
          purpose: 'reset_pin',
        },
        env.APP_AUTH_SECRET!
      );

      const mockSupabase = {
        from: vi.fn((table: string) => {
          if (table === 'pin_otp_codes') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      maybeSingle: async () => ({
                        data: {
                          id: 'otp-1',
                          verified_at: new Date().toISOString(),
                          consumed_at: null,
                        },
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
              update: () => ({
                eq: () => ({
                  is: () => ({
                    select: () => ({
                      maybeSingle: async () => ({
                        data: { id: 'otp-1' },
                        error: null,
                      }),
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
                  maybeSingle: async () => ({
                    data: null,
                    error: { message: 'connection reset' },
                  }),
                }),
              }),
            };
          }
          throw new Error(`Unexpected table: ${table}`);
        }),
      };

      await expect(
        confirmPinWithVerificationToken({
          supabase: mockSupabase as never,
          env,
          userId: USER.id,
          purpose: 'reset_pin',
          verificationToken: token,
          newPin: '654321',
        })
      ).rejects.toThrow(PinOtpError);
    });

    it('resolves CategoryService.resolveCategory using single query without .or() overwrite', async () => {
      const orSpy = vi.fn().mockReturnValue({
        order: async () => ({
          data: [
            {
              id: 'cat-food',
              user_id: null,
              name: 'Makanan & Minuman',
              slug: 'makanan',
              type: 'expense',
              icon: '🍔',
              color: '#10b981',
            },
          ],
          error: null,
        }),
      });
      const svc = new CategoryService({
        from: () => ({
          select: () => ({
            eq: () => ({
              or: orSpy,
            }),
          }),
        }),
      } as never);

      const cat = await svc.resolveCategory(USER.id, 'expense', 'makanan', 'kopi');
      expect(cat.slug).toBe('makanan');
      expect(orSpy).toHaveBeenCalledTimes(1);
    });

    it('strips dangerous HTML like <script> in WhatsApp formatter while preserving plain <aktif> angle-brackets', () => {
      const out = formatReplyForWhatsApp(
        '<b>Saldo</b>: &lt;aktif&gt; <script>alert(1)</script>'
      );
      expect(out).not.toContain('<script');
      expect(out).toContain('<aktif>');
      expect(out).toContain('*Saldo*');
    });

    it('maps PostgreSQL WALLET_ARCHIVED and INSUFFICIENT_BALANCE errors cleanly in updateTransactionWallet', async () => {
      const archivedTxSvc = new TransactionService({
        rpc: async () => ({
          data: null,
          error: { message: 'WALLET_ARCHIVED: Wallet is archived' },
        }),
      } as never);
      await expect(
        archivedTxSvc.updateTransactionWallet(USER.id, 'tx-1', 'w-arch')
      ).rejects.toThrow(WalletArchivedError);

      const insuffTxSvc = new TransactionService({
        rpc: async () => ({
          data: null,
          error: {
            message:
              'INSUFFICIENT_BALANCE|wallet=BCA|current=100000|required=250000|shortfall=150000|op=edit',
          },
        }),
      } as never);
      await expect(
        insuffTxSvc.updateTransactionWallet(USER.id, 'tx-1', 'w-bca')
      ).rejects.toThrow(InsufficientBalanceError);
    });
  });
});
