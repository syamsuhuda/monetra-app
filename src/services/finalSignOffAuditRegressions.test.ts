import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import { parseNaturalBalanceQuery } from '../parser/messageParser';
import { runAiAgent } from './ai/agentOrchestrator';
import {
  detectHallucinatedMutationClaim,
  extractRupiahAmountsFromReply,
  verifyNumericGrounding,
} from './ai/outputGroundingGuard';
import { sanitizeHistoryForAgent } from './ai/promptBuilder';
import { executeAgentTool } from './ai/toolExecutors';
import * as authServiceModule from './authService';
import { signAuthToken } from './authService';
import { fetchCurrentBackupCounts } from './backupService';
import { BotOrchestrator } from './botOrchestrator';
import * as chatHistoryModule from './chatHistoryService';
import * as debtServiceModule from './debtService';
import { deleteDebt } from './debtService';
import { buildFinancialReportSnapshot } from './exportReportService';
import * as securityAlertModule from './securityAlertService';
import { TransactionService } from './transactionService';
import { ReceiptDraftService } from './transactions/receiptDraftService';
import { runWaGatewayWatchdog } from './waWatchdogService';
import type { CategoryRecord, UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const USER: UserRecord = {
  id: '11111111-1111-4111-8111-111111111111',
  phone_number: '6281234567890',
  full_name: 'Syamsu Huda',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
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
  },
];

const EXP_CAT: CategoryRecord = {
  id: 'c-food',
  user_id: null,
  name: 'Makanan & Minuman',
  slug: 'makanan-minuman',
  type: 'expense',
  icon: '🍔',
  color: '#10b981',
};

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  AI_API_KEY: 'test-gemini-key',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  APP_AUTH_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
  APP_ACCESS_PIN: '123456',
  APP_USER_ID: USER.id,
  WA_GATEWAY_WEBHOOK_SECRET:
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  ALLOWED_WA_PHONES: '6281234567890',
  WA_GATEWAY_HEALTH_URL: 'https://wa.example.com/health',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

async function computeHmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

describe('Final Sign-Off Zero-Tolerance Audit Regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('Pilar 1: AI Grounding, Anti-Hallucination & Multi-Channel Parity', () => {
    it('[F-01] blocks non-Rp shorthand numbers, bare grouped/large numbers, Rp1.5jt dot-decimals, and Rp0 aggregate claims without read tool', () => {
      // Dot-decimal "Rp1.5jt" must parse as 1_500_000, NOT 1 (which previously matched 0 ± 1)
      expect(extractRupiahAmountsFromReply('Total belanja Rp1.5jt bulan ini.')).toEqual([
        1_500_000,
      ]);

      const dotDecimalCheck = verifyNumericGrounding({
        userText: 'cek saldo ovo',
        replyText: 'Saldo OVO saat ini Rp1.5jt.',
        executedTools: [],
        toolPayloads: [],
        wallets: WALLETS,
        activeDebts: [],
        receivables: [],
        activeDraft: null,
        recentReceiptMemories: [],
        recentTransactions: [],
      });
      expect(dotDecimalCheck.ok).toBe(false);

      // Non-Rp Indonesian shorthand ("1,5jt", "500rb", "200k") must NOT bypass grounding
      const nonRpShorthand = verifyNumericGrounding({
        userText: 'bulan lalu habis berapa?',
        replyText: 'Total pengeluaran bulan lalu 1,5jt (makan 500rb, kopi 200k).',
        executedTools: [],
        toolPayloads: [],
        wallets: WALLETS,
        activeDebts: [],
        receivables: [],
        activeDraft: null,
        recentReceiptMemories: [],
        recentTransactions: [],
      });
      expect(nonRpShorthand.ok).toBe(false);
      expect(nonRpShorthand.reason).toBe('UNGROUNDED_AGGREGATE_NO_READ_TOOL');

      // Bare grouped / large integers ("75.000", "125000") must NOT bypass grounding
      const bareNumbers = verifyNumericGrounding({
        userText: 'cek pengeluaran kopi',
        replyText: 'Total kopi 75.000, sisa 125000.',
        executedTools: [],
        toolPayloads: [],
        wallets: WALLETS,
        activeDebts: [],
        receivables: [],
        activeDraft: null,
        recentReceiptMemories: [],
        recentTransactions: [],
      });
      expect(bareNumbers.ok).toBe(false);

      // Claiming "Rp0" on aggregate query without calling read tool must be blocked
      const zeroAggregate = verifyNumericGrounding({
        userText: 'bulan lalu habis berapa?',
        replyText: 'Pengeluaran bulan lalu Rp0.',
        executedTools: [],
        toolPayloads: [],
        wallets: WALLETS,
        activeDebts: [],
        receivables: [],
        activeDraft: null,
        recentReceiptMemories: [],
        recentTransactions: [],
      });
      expect(zeroAggregate.ok).toBe(false);
      expect(zeroAggregate.reason).toBe('UNGROUNDED_AGGREGATE_NO_READ_TOOL');
    });

    it('[F-04] blocks sycophantic confirmation when query_financial_data returns empty, while allowing truthful denial', () => {
      const sycophantic = verifyNumericGrounding({
        userText: 'tadi aku catat sepatu 500rb kan?',
        replyText: 'Benar, sepatu Rp500.000 ada di catatan hari ini.',
        executedTools: ['query_financial_data'],
        toolPayloads: [{ is_empty: true, tx_count: 0, transactions: [] }],
        wallets: WALLETS,
        activeDebts: [],
        receivables: [],
        activeDraft: null,
        recentReceiptMemories: [],
        recentTransactions: [],
      });
      expect(sycophantic.ok).toBe(false);

      const truthfulDenial = verifyNumericGrounding({
        userText: 'tadi aku catat sepatu 500rb kan?',
        replyText: 'Belum ada catatan sepatu Rp500.000 di transaksi hari ini.',
        executedTools: ['query_financial_data'],
        toolPayloads: [{ is_empty: true, tx_count: 0, transactions: [] }],
        wallets: WALLETS,
        activeDebts: [],
        receivables: [],
        activeDraft: null,
        recentReceiptMemories: [],
        recentTransactions: [],
      });
      expect(truthfulDenial.ok).toBe(true);
    });

    it('[F-02 & F-03] prevents false positives on duplicate warnings/read queries/rejections AND catches bold-split, contrastive, cross-sentence, and active-voice hallucinations', () => {
      // F-02: Legitimate non-mutation texts must NOT be wiped
      expect(
        detectHallucinatedMutationClaim(
          'Transaksi Kopi Rp25.000 di BCA baru saja tercatat pada 12:00 WIB. Apakah ingin tetap dicatat lagi?'
        )
      ).toBe(false);
      expect(
        detectHallucinatedMutationClaim(
          'Total pengeluaran tercatat bulan ini sebesar Rp150.000 dari 3 transaksi.'
        )
      ).toBe(false);
      expect(
        detectHallucinatedMutationClaim(
          'Saldo BCA saat ini tercatat Rp1.500.000 (bukan Rp500.000).'
        )
      ).toBe(false);
      expect(
        detectHallucinatedMutationClaim(
          'Transaksi dibatalkan karena saldo dompet BCA belum cukup.'
        )
      ).toBe(false);

      // F-03: Adversarial mutation hallucinations MUST be caught
      expect(
        detectHallucinatedMutationClaim('Kopi Rp25.000 sudah **dicatat** ke BCA.')
      ).toBe(true);
      expect(
        detectHallucinatedMutationClaim('Bukan pakai GoPay tapi sudah dicatat ke BCA.')
      ).toBe(true);
      expect(
        detectHallucinatedMutationClaim(
          'Untuk kopi 25rb sudah dicatat ke BCA. Ada lagi yang perlu dibantu?'
        )
      ).toBe(true);
      expect(
        detectHallucinatedMutationClaim('Siap Bos, saya catat kopi Rp25.000 di BCA ya.')
      ).toBe(true);
      expect(detectHallucinatedMutationClaim('Beres! Utang Wisnu lunas.')).toBe(true);
    });

    it('[F-05] prevents duplicate DB responses in record_transactions from claiming mutated: true', async () => {
      const txService = {
        getUserWallets: vi.fn().mockResolvedValue(WALLETS),
        resolveCategory: vi.fn().mockResolvedValue(EXP_CAT),
        recordTransaction: vi.fn().mockResolvedValue({
          duplicate: true,
          transaction_id: 'tx-prev-1',
        }),
        getSupabaseClient: vi.fn().mockReturnValue({}),
      } as unknown as TransactionService;

      const outcome = await executeAgentTool({
        fnName: 'record_transactions',
        fnArgs: {
          transactions: [
            {
              type: 'expense',
              amount: 25000,
              description: 'Kopi',
              wallet_name: 'BCA',
              category: 'Makanan & Minuman',
            },
          ],
        },
        rawUserText: 'kopi 25rb bca',
        user: USER,
        userNickname: 'Bos',
        wallets: WALLETS,
        activeDraft: null,
        externalMessageId: 'msg-dup-1',
        timeZone: 'Asia/Jakarta',
        txService,
      });

      expect(outcome.mutated).toBe(false);
      expect(outcome.shortCircuit).toBeUndefined();
      expect(outcome.responsePayload).toMatchObject({ ok: false, duplicate: true });
    });

    it('[F-06] Telegram /piutang returns htmlText containing public.debts even when legacy receivables is empty', async () => {
      vi.spyOn(debtServiceModule, 'listDebts').mockResolvedValue({
        debts: [
          {
            id: 'd-wisnu',
            direction: 'receivable',
            counterpartyName: 'Wisnu',
            totalAmount: 500_000,
            paidAmount: 0,
            remainingAmount: 500_000,
            dueDate: null,
            note: null,
            status: 'unpaid',
            affectsWallet: true,
            sourceWalletId: 'w-bca',
            lastRemindedDate: null,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            payments: [],
          },
        ],
        summary: {
          totalPayableRemaining: 0,
          totalReceivableRemaining: 500_000,
          activePayableCount: 0,
          activeReceivableCount: 1,
        },
      });

      const txService = {
        listUnpaidReceivables: vi.fn().mockResolvedValue([]),
        getAwaitingSplitReceipt: vi.fn().mockResolvedValue(null),
        getClient: vi.fn().mockReturnValue({}),
        getSupabaseClient: vi.fn().mockReturnValue({}),
      } as unknown as TransactionService;

      const orch = new BotOrchestrator(txService);
      const res = await orch.processMessage({
        user: USER,
        text: '/piutang',
        source: 'telegram',
        externalMessageId: 'tg-piutang-1',
      });

      expect(res.kind).toBe('reply');
      if (res.kind === 'reply') {
        expect(res.htmlText).toBeDefined();
        expect(res.htmlText).toContain('Wisnu');
        expect(res.htmlText).toContain('Rp500.000');
      }
    });

    it('[F-07] parseNaturalBalanceQuery strips "kan" for non-aliased wallets/total balance and parses Rp0 challenges', () => {
      expect(parseNaturalBalanceQuery('saldo BRI 500rb kan?')).toEqual({
        kind: 'balance_challenge',
        walletQuery: 'bri',
        claimedAmount: 500_000,
      });
      expect(parseNaturalBalanceQuery('saldo saya 500rb kan?')).toEqual({
        kind: 'balance_challenge',
        walletQuery: null,
        claimedAmount: 500_000,
      });
      expect(parseNaturalBalanceQuery('saldo BCA 0 kan?')).toEqual({
        kind: 'balance_challenge',
        walletQuery: 'bca',
        claimedAmount: 0,
      });
    });

    it('[F-08] WA webhook appends confirmation prompt for AI apply_split_bill and avoids contradictory prompt on awaiting_split', async () => {
      const app = createApp();
      vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue(USER);
      vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(null);
      vi.spyOn(BotOrchestrator.prototype, 'processMessage').mockResolvedValue({
        kind: 'reply',
        text: 'Split bill siap',
        htmlText: '<b>Hasil Split Bill</b>',
        transactionRecorded: false,
        webButtons: [
          { label: 'Bayar Semua', action: 'split_talangan', payload: 'draft-1' },
        ],
        event: { type: 'agent_reply', htmlText: '<b>Hasil Split Bill</b>' },
      });

      const body = JSON.stringify({
        externalMessageId: 'wa-split-confirm-1',
        senderPhone: '6281234567890',
        type: 'text',
        text: 'bagi rata 2 dengan hakim',
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await computeHmacSha256Hex(
        BASE_ENV.WA_GATEWAY_WEBHOOK_SECRET!,
        `${ts}.${body}`
      );
      const res = await app.fetch(
        new Request('http://localhost/api/v1/webhooks/wa-gateway', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-WA-Gateway-Timestamp': ts,
            'X-WA-Gateway-Signature': sig,
          },
          body,
        }),
        BASE_ENV
      );

      expect(res.status).toBe(200);
      const json = (await res.json()) as { reply: string };
      expect(json.reply).toContain('Balas *ya* untuk menyimpan ke catatan keuangan');
    });

    it('[F-09] findPendingReceiptIdByPrefix matches split_ready drafts for Telegram edit buttons', async () => {
      const inSpy = vi.fn().mockReturnValue({
        order: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue({
            data: [{ id: 'abcdef12-0000-4000-8000-000000000001' }],
            error: null,
          }),
        }),
      });
      const supabaseStub = {
        from: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({ in: inSpy }),
          }),
        }),
      };
      const service = new ReceiptDraftService(supabaseStub as never);
      const found = await service.findPendingReceiptIdByPrefix(USER.id, 'abcdef12');
      expect(found).toBe('abcdef12-0000-4000-8000-000000000001');
      expect(inSpy).toHaveBeenCalledWith('status', ['pending', 'split_ready']);
    });

    it('[F-10] sanitizeHistoryForAgent tags bold-formatted confirmed balance adjustments and other mutation cards', () => {
      const sanitized = sanitizeHistoryForAgent([
        { role: 'model', content: '✅ **Saldo Berhasil Diperbarui**\n\n• BCA: Rp1.000.000' },
        { role: 'model', content: '🔄 **Transfer Antar-Dompet Berhasil**' },
        { role: 'model', content: '🤝 **Talangan Teman Tercatat**' },
        { role: 'model', content: '📒 **Piutang Wisnu** sebesar **Rp500.000** tercatat.' },
      ]);
      for (const entry of sanitized) {
        expect(entry.content.startsWith('[SUDAH TERCATAT - JANGAN CATAT ULANG]')).toBe(
          true
        );
      }
    });

    it('[F-11] Gemini agent never leaks thought: true parts and joins multiple non-thought text parts', async () => {
      vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
      vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();
      vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);
      vi.spyOn(debtServiceModule, 'listDebts').mockResolvedValue({
        debts: [],
        summary: {
          totalReceivableRemaining: 0,
          totalPayableRemaining: 0,
          activePayableCount: 0,
          activeReceivableCount: 0,
        },
      });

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
      const txService = {
        getUserWallets: vi.fn().mockResolvedValue(WALLETS),
        getCategoriesByType: vi.fn().mockResolvedValue([EXP_CAT]),
        listUnpaidReceivables: vi.fn().mockResolvedValue([]),
        getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
        getRecentTransactionsForContext: vi.fn().mockResolvedValue([]),
        getSupabaseClient: () => mockSupabase as never,
        getClient: () => mockSupabase as never,
      } as unknown as TransactionService;

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ thought: true, text: 'INTERNAL_SECRET_REASONING' }],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
      );

      const res = await runAiAgent({
        env: BASE_ENV,
        user: USER,
        text: 'halo',
        externalMessageId: 'gem-thought-1',
        txService,
      });
      expect(res.status).toBe('ok');
      if (res.status === 'ok') {
        expect(res.plainText).not.toContain('INTERNAL_SECRET_REASONING');
      }
    });
  });

  describe('Pilar 2: Accounting, Export Parity & SQL<->TS Contracts', () => {
    it('[P2-F1] deleteDebt blocks deleting split-bill/talangan receivables linked in public.receivables', async () => {
      const rpcSpy = vi.fn();
      const supabaseStub = {
        from: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: '22222222-2222-4222-8222-222222222222' },
                  error: null,
                }),
              }),
            }),
          }),
        }),
        rpc: rpcSpy,
      };

      await expect(
        deleteDebt(supabaseStub as never, USER.id, '22222222-2222-4222-8222-222222222222')
      ).rejects.toThrow('TALANGAN_DELETE_UNSUPPORTED');
      expect(rpcSpy).not.toHaveBeenCalled();
    });

    it('[P2-F2 & F5] web transactions reject cross-type category and slice 128-char transfer Idempotency-Key <= 120', async () => {
      const app = createApp();
      const { token } = await signAuthToken(BASE_ENV.APP_AUTH_SECRET!, USER.id);
      vi.spyOn(authServiceModule, 'getSecuritySettingsStrict').mockResolvedValue({
        tokenVersion: 1,
        pinHash: null,
        recoveryEmail: null,
        failedPinAttempts: 0,
        pinLockedUntil: null,
        pinLockoutCount: 0,
        lastFailedPinAt: null,
        lockoutLevel: 0,
        isHardLocked: false,
        hardLockedAt: null,
        lastAlertLevel: 0,
        lastAlertSentAt: null,
      });
      vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
        USER
      );

      const supabaseStub = {
        rpc: vi.fn().mockResolvedValue({
          data: { action: 'claimed' },
          error: null,
        }),
        from: vi.fn((table: string) => {
          if (table === 'app_security_settings') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                }),
              }),
            };
          }
          if (table === 'categories') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  or: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: { id: '33333333-3333-4333-8333-333333333333', type: 'income' },
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockResolvedValue({ error: null }),
                }),
              }),
            }),
          };
        }),
      };
      vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(supabaseStub as never);

      // P2-F2: expense with income category -> 400
      const resMismatch = await app.fetch(
        new Request('http://localhost/api/v1/web/transactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'Idempotency-Key': 'tx-mismatch-key-001',
          },
          body: JSON.stringify({
            description: 'Salah kategori',
            amount: 10000,
            type: 'expense',
            walletId: '44444444-4444-4444-8444-444444444444',
            categoryId: '33333333-3333-4333-8333-333333333333',
            allowDuplicate: true,
          }),
        }),
        BASE_ENV
      );
      expect(resMismatch.status).toBe(400);
      const mismatchBody = (await resMismatch.json()) as { error: string };
      expect(mismatchBody.error).toContain('tidak sesuai dengan tipe transaksi');

      // P2-F5: 128-char Idempotency-Key on transfer gets sliced <= 120 chars
      vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([
        { ...WALLETS[0], id: '44444444-4444-4444-8444-444444444444' },
        { ...WALLETS[1], id: '55555555-5555-4555-8555-555555555555' },
      ]);
      const transferSpy = vi
        .spyOn(TransactionService.prototype, 'transferBetweenWallets')
        .mockResolvedValue({
          duplicate: false,
          transaction_id: 'tx-trf-ok',
          from_wallet_name: 'BCA',
          to_wallet_name: 'GoPay',
          amount: 50_000,
          admin_fee: 2_500,
          from_wallet_balance: 4_947_500,
          to_wallet_balance: 800_000,
          total_balance: 5_747_500,
        });

      const longKey = 'k'.repeat(128);
      const resTrf = await app.fetch(
        new Request('http://localhost/api/v1/web/transactions/transfer', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'Idempotency-Key': longKey,
          },
          body: JSON.stringify({
            fromWalletId: '44444444-4444-4444-8444-444444444444',
            toWalletId: '55555555-5555-4555-8555-555555555555',
            amount: 50_000,
            adminFee: 2_500,
          }),
        }),
        BASE_ENV
      );
      expect(resTrf.status).toBe(201);
      expect(transferSpy).toHaveBeenCalledTimes(1);
      const passedExtId = transferSpy.mock.calls[0][0].externalMessageId;
      expect(passedExtId).toBeDefined();
      expect(passedExtId!.length).toBeLessThanOrEqual(120);
    });

    it('[P2-F3] exportReportService folds wallet-affecting debts and debt_payments into wallets[].periodNetMutation', async () => {
      const makeChain = (rows: unknown[]) => {
        const result = { data: rows, error: null };
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          is: () => chain,
          gte: () => chain,
          lt: () => chain,
          or: () => chain,
          order: () => chain,
          range: () => Promise.resolve(result),
          maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
          then: (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve),
        };
        return chain;
      };

      const supabaseStub = {
        rpc: vi.fn().mockResolvedValue({
          data: [{ wallet_id: 'w-bca', drift: 0 }],
          error: null,
        }),
        from: vi.fn((table: string) => {
          if (table === 'users') return makeChain([{ display_name: 'Syamsu', default_wallet_id: 'w-bca' }]);
          if (table === 'wallets') {
            return makeChain([
              {
                id: 'w-bca',
                name: 'BCA',
                type: 'bank',
                initial_balance: 1_000_000,
                current_balance: 750_000,
                is_archived: false,
                created_at: '2026-01-01T00:00:00.000Z',
              },
            ]);
          }
          if (table === 'debts') {
            return makeChain([
              {
                id: 'debt-1',
                direction: 'receivable',
                counterparty_name: 'Budi',
                total_amount: 400_000,
                paid_amount: 150_000,
                due_date: null,
                note: null,
                status: 'partial',
                affects_wallet: true,
                source_wallet_id: 'w-bca',
                created_at: '2026-11-10T05:00:00.000Z',
              },
            ]);
          }
          if (table === 'debt_payments') {
            return makeChain([
              {
                id: 'dp-1',
                debt_id: 'debt-1',
                wallet_id: 'w-bca',
                amount: 150_000,
                note: null,
                paid_at: '2026-11-20T05:00:00.000Z',
              },
            ]);
          }
          return makeChain([]);
        }),
      };

      const report = await buildFinancialReportSnapshot(supabaseStub as never, {
        userId: USER.id,
        defaultWalletId: 'w-bca',
        period: { scope: 'all' },
      });
      const bca = report.wallets.find((w) => w.id === 'w-bca');
      expect(bca).toBeDefined();
      // -400.000 (lent from BCA) + 150.000 (repaid to BCA) = -250.000 -> 1.000.000 + (-250.000) = 750.000!
      expect(bca?.periodNetMutation).toBe(-250_000);
      expect((bca?.initialBalance ?? 0) + (bca?.periodNetMutation ?? 0)).toBe(
        bca?.currentBalance
      );
    });
  });

  describe('Pilar 3: Fail-Closed Watchdog & Backup Count Safety', () => {
    it('[P3-5] waWatchdogService fails closed (no alert storm, no state overwrite) when service_health_state read fails', async () => {
      const dispatchSpy = vi.spyOn(securityAlertModule, 'dispatchMultiChannelAlert');
      const upsertSpy = vi.fn();

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ ok: false, status: 'logged_out' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      );

      const supabaseStub = {
        from: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: null,
                error: { code: '08006', message: 'connection failed' },
              }),
            }),
          }),
          upsert: upsertSpy,
        }),
      };

      const res = await runWaGatewayWatchdog(BASE_ENV, {
        supabaseOverride: supabaseStub as never,
      });

      expect(res.skipped).toBe(true);
      expect(res.reason).toBe('state_read_failed');
      expect(res.alertSent).toBeNull();
      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(upsertSpy).not.toHaveBeenCalled();
    });

    it('[P3-6] fetchCurrentBackupCounts fails closed (throws) when any Supabase count query returns error', async () => {
      const supabaseStub = {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue(
              table === 'users'
                ? {
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: { payment_accounts: [] },
                      error: null,
                    }),
                  }
                : Promise.resolve(
                    table === 'transactions'
                      ? { count: null, error: { code: '57014', message: 'statement timeout' } }
                      : { count: 2, error: null }
                  )
            ),
          }),
        })),
      };

      await expect(
        fetchCurrentBackupCounts(supabaseStub as never, USER.id)
      ).rejects.toThrow(/Gagal membaca ringkasan data saat ini.*transactions/);
    });
  });
});
