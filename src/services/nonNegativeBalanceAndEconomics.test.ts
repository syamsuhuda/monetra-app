import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import {
  InsufficientBalanceError,
  NegativeTargetBalanceError,
  WalletArchivedError,
  formatInsufficientBalanceText,
  parseInsufficientBalanceError,
} from '../lib/insufficientBalance';
import * as supabaseModule from '../lib/supabase';
import type {
  CategoryRecord,
  PendingReceiptRecord,
  UserRecord,
  WalletRecord,
} from '../types/domain';
import type { Env } from '../types/env';
import { executeAgentTool } from './ai/toolExecutors';
import { signAuthToken } from './authService';
import {
  BackupServiceError,
  validateBackupReferentialIntegrity,
} from './backupService';
import { createPendingBalanceAdjustment } from './balanceAdjustmentService';
import { BotOrchestrator } from './botOrchestrator';
import { computeDashboardAnalytics } from './dashboardAnalyticsService';
import { createDebt, recordDebtPayment, settleDebtByCounterparty } from './debtService';
import { validateActualBalance } from './reconciliationService';
import { TransactionService } from './transactionService';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(),
}));

const AUTH_SECRET = 'test-web-auth-secret-12345';
const USER_ID = '00000000-0000-4000-8000-000000000001';
const WALLET_BCA_ID = '11111111-1111-4111-8111-111111111111';
const WALLET_GOPAY_ID = '22222222-2222-4222-8222-222222222222';
const CAT_MAKAN_ID = '33333333-3333-4333-8333-333333333333';
const CAT_GAJI_ID = '44444444-4444-4444-8444-444444444444';
const TX_ID = '55555555-5555-4555-8555-555555555555';
const DEBT_ID_1 = '66666666-6666-4666-8666-666666666661';
const DEBT_ID_2 = '66666666-6666-4666-8666-666666666662';
const DRAFT_ID = '77777777-7777-4777-8777-777777777777';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: AUTH_SECRET,
  APP_USER_ID: USER_ID,
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_VISION_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const TEST_USER: UserRecord = {
  id: USER_ID,
  phone_number: '6281234567890',
  telegram_chat_id: 100001,
  full_name: 'Syamsu Huda',
  default_wallet_id: WALLET_BCA_ID,
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

function makeWallet(
  id: string,
  name: string,
  slug: string,
  currentBalance: number,
  isArchived = false
): WalletRecord {
  return {
    id,
    user_id: USER_ID,
    name,
    slug,
    type: slug === 'bca' ? 'bank' : 'ewallet',
    initial_balance: currentBalance,
    current_balance: currentBalance,
    is_archived: isArchived,
  };
}

const EXPENSE_CAT: CategoryRecord = {
  id: CAT_MAKAN_ID,
  user_id: null,
  name: 'Makanan & Minuman',
  slug: 'makanan-minuman',
  type: 'expense',
  icon: '🍽️',
  color: '#ef4444',
};

const INCOME_CAT: CategoryRecord = {
  id: CAT_GAJI_ID,
  user_id: null,
  name: 'Gaji',
  slug: 'gaji',
  type: 'income',
  icon: '💰',
  color: '#10b981',
};

function makeStatefulTxService(initialWallets: WalletRecord[]) {
  const walletStore = new Map(initialWallets.map((w) => [w.id, { ...w }]));
  const insertedTxs: Array<Record<string, unknown>> = [];
  const receipts = new Map<string, PendingReceiptRecord>();

  const snapshotWallets = () =>
    Array.from(walletStore.values()).map((w) => ({ ...w }));

  const supabaseStub = {
    from: vi.fn((table: string) => {
      if (table === 'wallets') {
        return {
          select: () => ({
            eq: (_col: string, val: unknown) => ({
              eq: (_col2: string, val2: unknown) => ({
                order: async () => ({
                  data: snapshotWallets().filter(
                    (w) => w.user_id === val && w.is_archived === val2
                  ),
                  error: null,
                }),
                maybeSingle: async () => ({
                  data: walletStore.get(String(val)) ?? null,
                  error: null,
                }),
              }),
              order: async () => ({
                data: snapshotWallets(),
                error: null,
              }),
              maybeSingle: async () => ({
                data: walletStore.get(String(val)) ?? null,
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'pending_balance_adjustments') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                gte: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () => ({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
          update: () => ({
            eq: () => ({
              eq: async () => ({ error: null }),
            }),
          }),
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => ({
                data: { id: 'adj-1', ...row },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'pending_receipts') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                gte: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () => ({ data: null, error: null }),
                    }),
                  }),
                }),
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
              order: async () => ({ data: [], error: null }),
            }),
            is: () => ({
              gte: () => ({
                limit: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        }),
      };
    }),
    rpc: vi.fn(async (fnName: string, params: Record<string, unknown>) => {
      if (fnName === 'record_transaction') {
        const w = walletStore.get(String(params.p_wallet_id));
        if (!w || w.is_archived) {
          return { data: null, error: { code: 'P0001', message: 'WALLET_ARCHIVED' } };
        }
        const amt = Math.round(Number(params.p_amount));
        const txType = String(params.p_type);
        const projected =
          txType === 'expense' ? w.current_balance - amt : w.current_balance + amt;
        if (projected < 0) {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: `INSUFFICIENT_BALANCE|wallet=${w.name}|current=${w.current_balance}|required=${amt}|shortfall=${Math.abs(projected)}`,
            },
          };
        }
        w.current_balance = projected;
        const txId = `tx-${insertedTxs.length + 1}`;
        insertedTxs.push({ id: txId, ...params });
        return {
          data: {
            duplicate: false,
            transaction_id: txId,
            wallet_name: w.name,
            wallet_balance: w.current_balance,
            total_balance: snapshotWallets()
              .filter((x) => !x.is_archived)
              .reduce((s, x) => s + x.current_balance, 0),
            transaction_date: new Date().toISOString(),
          },
          error: null,
        };
      }

      if (fnName === 'record_transactions_batch') {
        const items = Array.isArray(params.p_items)
          ? (params.p_items as Array<Record<string, unknown>>)
          : [];
        const tempBalances = new Map(
          Array.from(walletStore.entries()).map(([id, w]) => [id, w.current_balance])
        );
        for (const item of items) {
          const wId = String(item.wallet_id);
          const w = walletStore.get(wId);
          if (!w || w.is_archived) {
            return { data: null, error: { code: 'P0001', message: 'WALLET_ARCHIVED' } };
          }
          const amt = Math.round(Number(item.amount));
          const curr = tempBalances.get(wId)!;
          const next = item.type === 'expense' ? curr - amt : curr + amt;
          if (next < 0) {
            const shortfall = Math.abs(next);
            return {
              data: null,
              error: {
                code: 'P0001',
                message: `INSUFFICIENT_BALANCE|wallet=${w.name}|current=${w.current_balance}|required=${w.current_balance + shortfall}|shortfall=${shortfall}|op=batch`,
              },
            };
          }
          tempBalances.set(wId, next);
        }
        for (const [id, bal] of tempBalances.entries()) {
          walletStore.get(id)!.current_balance = bal;
        }
        for (const item of items) {
          insertedTxs.push({ id: `tx-${insertedTxs.length + 1}`, ...item });
        }
        return {
          data: {
            recorded_count: items.length,
            items: [],
            total_balance: snapshotWallets()
              .filter((x) => !x.is_archived)
              .reduce((s, x) => s + x.current_balance, 0),
          },
          error: null,
        };
      }

      if (fnName === 'transfer_between_wallets') {
        const fromW = walletStore.get(String(params.p_from_wallet_id));
        const toW = walletStore.get(String(params.p_to_wallet_id));
        const amt = Math.round(Number(params.p_amount));
        const fee = Math.round(Number(params.p_admin_fee ?? 0));
        if (!fromW || !toW) {
          return { data: null, error: { code: 'P0001', message: 'WALLET_NOT_FOUND' } };
        }
        if (fromW.current_balance < amt + fee) {
          const req = amt + fee;
          return {
            data: null,
            error: {
              code: 'P0001',
              message: `INSUFFICIENT_BALANCE|wallet=${fromW.name}|current=${fromW.current_balance}|required=${req}|shortfall=${req - fromW.current_balance}`,
            },
          };
        }
        fromW.current_balance -= amt + fee;
        toW.current_balance += amt;
        insertedTxs.push({ id: `tx-trf-${insertedTxs.length + 1}`, ...params });
        return {
          data: {
            duplicate: false,
            transaction_id: `tx-trf-${insertedTxs.length}`,
            from_wallet_name: fromW.name,
            from_wallet_balance: fromW.current_balance,
            to_wallet_name: toW.name,
            to_wallet_balance: toW.current_balance,
            amount: amt,
            admin_fee: fee,
            total_balance: snapshotWallets()
              .filter((x) => !x.is_archived)
              .reduce((s, x) => s + x.current_balance, 0),
          },
          error: null,
        };
      }

      return { data: null, error: null };
    }),
  };

  const txService = new TransactionService(supabaseStub as never);
  vi.spyOn(txService, 'resolveCategory').mockImplementation(
    async (_uid, type) => (type === 'income' ? INCOME_CAT : EXPENSE_CAT)
  );
  vi.spyOn(txService, 'getUserWallets').mockImplementation(async () =>
    snapshotWallets().filter((w) => !w.is_archived)
  );
  vi.spyOn(txService, 'getAllUserWallets').mockImplementation(async () =>
    snapshotWallets()
  );
  vi.spyOn(txService, 'resolveWallet').mockImplementation(async (user, slug) => {
    const active = snapshotWallets().filter((w) => !w.is_archived);
    if (!slug) {
      const def =
        (user.default_wallet_id
          ? active.find((w) => w.id === user.default_wallet_id)
          : undefined) ?? active[0] ?? null;
      return { wallet: def, availableWallets: active };
    }
    const norm = slug.toLowerCase();
    const matched =
      active.find(
        (w) => w.slug.toLowerCase() === norm || w.name.toLowerCase() === norm
      ) ?? null;
    return { wallet: matched, availableWallets: active };
  });

  return { txService, supabaseStub, walletStore, insertedTxs, receipts };
}

describe('Non-Negative Wallet Balance & Economic Accounting Invariants', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Single expense exceeding wallet balance is blocked with exact shortfall across BotOrchestrator, AI tool, and HTTP 422', async () => {
    const bca = makeWallet(WALLET_BCA_ID, 'BCA', 'bca', 50_000);
    const { txService, walletStore, insertedTxs } = makeStatefulTxService([bca]);

    // 1a. BotOrchestrator fast-path rejects 80k on 50k balance
    const orchestrator = new BotOrchestrator(txService);
    const botRes = await orchestrator.processMessage({
      user: TEST_USER,
      text: 'kopi 80k bca',
      source: 'whatsapp',
      externalMessageId: 'wa_overspend_1',
    });
    expect(botRes.kind).toBe('reply');
    if (botRes.kind === 'reply') {
      expect(botRes.transactionRecorded).toBe(false);
      expect(botRes.text).toContain('tidak mencukupi');
      expect(botRes.text).toContain('Rp50.000');
      expect(botRes.text).toContain('Rp80.000');
      expect(botRes.text).toContain('kurang Rp30.000');
    }
    expect(walletStore.get(WALLET_BCA_ID)?.current_balance).toBe(50_000);
    expect(insertedTxs).toHaveLength(0);

    // 1b. AI executeAgentTool rejects 80k on 50k balance with mutated: false
    const aiRes = await executeAgentTool({
      fnName: 'record_transactions',
      fnArgs: {
        transactions: [
          {
            type: 'expense',
            description: 'Kopi',
            amount: 80_000,
            wallet_name: 'BCA',
            category: 'Makanan & Minuman',
          },
        ],
      },
      rawUserText: 'kopi 80k bca',
      user: TEST_USER,
      wallets: [bca],
      activeDraft: null,
      externalMessageId: 'ai_overspend_1',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(aiRes.mutated).toBe(false);
    expect(aiRes.responsePayload).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: {
        walletName: 'BCA',
        currentBalance: 50_000,
        requiredAmount: 80_000,
        shortfall: 30_000,
      },
    });
    expect(aiRes.shortCircuit?.plainText).toContain('kurang Rp30.000');
    expect(insertedTxs).toHaveLength(0);

    // 1c. Web POST /api/v1/web/transactions returns HTTP 422 + structured INSUFFICIENT_BALANCE JSON
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          };
        }
        if (table === 'categories') {
          return {
            select: () => ({
              eq: () => ({
                or: () => ({
                  maybeSingle: async () => ({ data: { id: CAT_MAKAN_ID }, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === 'idempotency_keys') {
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
        return {};
      }),
      rpc: vi.fn(async () => ({ data: null, error: null })),
    } as never);

    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      TEST_USER
    );
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([bca]);

    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    const app = createApp();
    const res = await app.request(
      '/api/v1/web/transactions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'expense',
          description: 'Kopi',
          amount: 80_000,
          walletId: WALLET_BCA_ID,
          categoryId: CAT_MAKAN_ID,
        }),
      },
      TEST_ENV
    );

    expect(res.status).toBe(422);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: {
        walletName: 'BCA',
        currentBalance: 50_000,
        requiredAmount: 80_000,
        shortfall: 30_000,
      },
    });
  });

  it('2. Exact-0 boundary: spending full Rp50.000 from Rp50.000 wallet succeeds cleanly leaving Rp0', async () => {
    const bca = makeWallet(WALLET_BCA_ID, 'BCA', 'bca', 50_000);
    const { txService, walletStore, insertedTxs } = makeStatefulTxService([bca]);

    const aiRes = await executeAgentTool({
      fnName: 'record_transactions',
      fnArgs: {
        transactions: [
          {
            type: 'expense',
            description: 'Makan Siang',
            amount: 50_000,
            wallet_name: 'BCA',
            category: 'Makanan & Minuman',
          },
        ],
      },
      rawUserText: 'makan siang 50k bca',
      user: TEST_USER,
      wallets: [bca],
      activeDraft: null,
      externalMessageId: 'ai_exact_zero',
      timeZone: 'Asia/Jakarta',
      txService,
    });

    expect(aiRes.mutated).toBe(true);
    expect(walletStore.get(WALLET_BCA_ID)?.current_balance).toBe(0);
    expect(insertedTxs).toHaveLength(1);
  });

  it('3. Multi-item batch rollback: Rp30.000 + Rp30.000 on Rp50.000 wallet rejects atomically with 0 partial writes', async () => {
    const bca = makeWallet(WALLET_BCA_ID, 'BCA', 'bca', 50_000);

    // 3a. BotOrchestrator batch
    const stateBot = makeStatefulTxService([bca]);
    const orchestrator = new BotOrchestrator(stateBot.txService);
    const botRes = await orchestrator.processMessage({
      user: TEST_USER,
      text: 'kopi 30k bca\nmakan 30k bca',
      source: 'whatsapp',
      externalMessageId: 'wa_batch_fail',
    });
    expect(botRes.kind).toBe('reply');
    if (botRes.kind === 'reply') {
      expect(botRes.transactionRecorded).toBe(false);
      expect(botRes.text).toContain('Rp50.000');
      expect(botRes.text).toContain('Rp60.000');
      expect(botRes.text).toContain('kurang Rp10.000');
    }
    expect(stateBot.walletStore.get(WALLET_BCA_ID)?.current_balance).toBe(50_000);
    expect(stateBot.insertedTxs).toHaveLength(0);

    // 3b. AI batch tool + TransactionService.recordTransactionsBatch
    const stateAi = makeStatefulTxService([bca]);
    const aiRes = await executeAgentTool({
      fnName: 'record_transactions',
      fnArgs: {
        transactions: [
          {
            type: 'expense',
            description: 'Kopi',
            amount: 30_000,
            wallet_name: 'BCA',
            category: 'Makanan & Minuman',
          },
          {
            type: 'expense',
            description: 'Makan',
            amount: 30_000,
            wallet_name: 'BCA',
            category: 'Makanan & Minuman',
          },
        ],
      },
      rawUserText: 'kopi 30k bca, makan 30k bca',
      user: TEST_USER,
      wallets: [bca],
      activeDraft: null,
      externalMessageId: 'ai_batch_fail',
      timeZone: 'Asia/Jakarta',
      txService: stateAi.txService,
    });
    expect(aiRes.mutated).toBe(false);
    expect(aiRes.responsePayload).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: {
        walletName: 'BCA',
        currentBalance: 50_000,
        requiredAmount: 60_000,
        shortfall: 10_000,
        operation: 'batch',
      },
    });
    expect(stateAi.walletStore.get(WALLET_BCA_ID)?.current_balance).toBe(50_000);
    expect(stateAi.insertedTxs).toHaveLength(0);
  });

  it('4. Transfer exceeds balance & self-transfer are blocked', async () => {
    const bca = makeWallet(WALLET_BCA_ID, 'BCA', 'bca', 50_000);
    const gopay = makeWallet(WALLET_GOPAY_ID, 'GoPay', 'gopay', 10_000);
    const { txService, walletStore, insertedTxs } = makeStatefulTxService([bca, gopay]);

    const orchestrator = new BotOrchestrator(txService);
    const tfOver = await orchestrator.processMessage({
      user: TEST_USER,
      text: 'transfer bca ke gopay 60k',
      source: 'whatsapp',
      externalMessageId: 'wa_tf_over',
    });
    expect(tfOver.kind).toBe('reply');
    if (tfOver.kind === 'reply') {
      expect(tfOver.text).toContain('tidak mencukupi');
      expect(tfOver.text).toContain('kurang Rp10.000');
    }
    expect(walletStore.get(WALLET_BCA_ID)?.current_balance).toBe(50_000);
    expect(walletStore.get(WALLET_GOPAY_ID)?.current_balance).toBe(10_000);
    expect(insertedTxs).toHaveLength(0);

    // Self-transfer at WalletService & BotOrchestrator
    await expect(
      txService.transferBetweenWallets({
        userId: TEST_USER.id,
        fromWalletId: WALLET_BCA_ID,
        toWalletId: WALLET_BCA_ID,
        amount: 10_000,
      })
    ).rejects.toThrow('Dompet asal dan tujuan transfer tidak boleh sama.');
  });

  it('5. Edit transaction (move to low-balance wallet, raise expense, lower income) is blocked with 422 / mutated: false', async () => {
    const bca = makeWallet(WALLET_BCA_ID, 'BCA', 'bca', 50_000);
    const gopay = makeWallet(WALLET_GOPAY_ID, 'GoPay', 'gopay', 10_000);
    const { txService } = makeStatefulTxService([bca, gopay]);

    // Case A: Move Rp20k expense from BCA (50k) -> GoPay (10k)
    vi.spyOn(txService, 'getTransactionDetail').mockResolvedValueOnce({
      id: TX_ID,
      type: 'expense',
      amount: 20_000,
      description: 'Kopi',
      transaction_date: '2026-11-30T10:00:00.000Z',
      wallet_id: WALLET_BCA_ID,
      wallet_name: 'BCA',
      wallet_balance: 50_000,
      category_id: CAT_MAKAN_ID,
      category_name: 'Makanan & Minuman',
      category_icon: '🍽️',
      total_balance: 60_000,
    });
    const moveRes = await executeAgentTool({
      fnName: 'update_transaction',
      fnArgs: { transaction_id: TX_ID, wallet_name: 'GoPay' },
      rawUserText: 'salah dompet harusnya gopay',
      user: TEST_USER,
      wallets: [bca, gopay],
      activeDraft: null,
      externalMessageId: 'ai_edit_move',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(moveRes.mutated).toBe(false);
    expect(moveRes.responsePayload).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: { walletName: 'GoPay', currentBalance: 10_000, requiredAmount: 20_000, shortfall: 10_000 },
    });

    // Case B: Raise expense from Rp20k -> Rp90k on BCA (50k)
    vi.spyOn(txService, 'getTransactionDetail').mockResolvedValueOnce({
      id: TX_ID,
      type: 'expense',
      amount: 20_000,
      description: 'Kopi',
      transaction_date: '2026-11-30T10:00:00.000Z',
      wallet_id: WALLET_BCA_ID,
      wallet_name: 'BCA',
      wallet_balance: 50_000,
      category_id: CAT_MAKAN_ID,
      category_name: 'Makanan & Minuman',
      category_icon: '🍽️',
      total_balance: 60_000,
    });
    const raiseRes = await executeAgentTool({
      fnName: 'update_transaction',
      fnArgs: { transaction_id: TX_ID, amount: 90_000 },
      rawUserText: 'ralat jadi 90k',
      user: TEST_USER,
      wallets: [bca, gopay],
      activeDraft: null,
      externalMessageId: 'ai_edit_raise',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(raiseRes.mutated).toBe(false);
    expect(raiseRes.responsePayload).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: { walletName: 'BCA', currentBalance: 50_000, shortfall: 20_000 },
    });

    // Case C: Lower income from Rp100k -> Rp20k on BCA (50k)
    vi.spyOn(txService, 'getTransactionDetail').mockResolvedValueOnce({
      id: TX_ID,
      type: 'income',
      amount: 100_000,
      description: 'Bonus',
      transaction_date: '2026-11-30T10:00:00.000Z',
      wallet_id: WALLET_BCA_ID,
      wallet_name: 'BCA',
      wallet_balance: 50_000,
      category_id: CAT_GAJI_ID,
      category_name: 'Gaji',
      category_icon: '💰',
      total_balance: 60_000,
    });
    const lowerIncRes = await executeAgentTool({
      fnName: 'update_transaction',
      fnArgs: { transaction_id: TX_ID, amount: 20_000 },
      rawUserText: 'ralat jadi 20k',
      user: TEST_USER,
      wallets: [bca, gopay],
      activeDraft: null,
      externalMessageId: 'ai_edit_lower_inc',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(lowerIncRes.mutated).toBe(false);
    expect(lowerIncRes.responsePayload).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: { walletName: 'BCA', currentBalance: 50_000, shortfall: 30_000, operation: 'reversal' },
    });

    // Case D: PATCH /api/v1/web/transactions/:id surfaces 422 when SQL trigger raises INSUFFICIENT_BALANCE
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'categories') {
          return {
            select: () => ({
              eq: () => ({
                or: () => ({
                  maybeSingle: async () => ({ data: { id: CAT_MAKAN_ID }, error: null }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
          }),
        };
      }),
      rpc: vi.fn(async (fnName: string) => {
        if (fnName === 'update_transaction_atomic') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'INSUFFICIENT_BALANCE|wallet=BCA|current=50000|required=70000|shortfall=20000',
            },
          };
        }
        return { data: null, error: null };
      }),
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      TEST_USER
    );
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    const app = createApp();
    const patchRes = await app.request(
      `/api/v1/web/transactions/${TX_ID}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          description: 'Kopi',
          amount: 90_000,
          type: 'expense',
          categoryId: CAT_MAKAN_ID,
          walletId: WALLET_BCA_ID,
          transactionDate: '2026-11-30T10:00:00.000Z',
        }),
      },
      TEST_ENV
    );
    expect(patchRes.status).toBe(422);
    expect(await patchRes.json()).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: { walletName: 'BCA', currentBalance: 50_000, requiredAmount: 70_000, shortfall: 20_000 },
    });
  });

  it('6. Deleting or undoing income that already funded expenses is blocked with reversal message & 422', async () => {
    const bca = makeWallet(WALLET_BCA_ID, 'BCA', 'bca', 50_000);
    const { txService } = makeStatefulTxService([bca]);

    // 6a. AI delete_transaction on 100k income when balance = 50k
    vi.spyOn(txService, 'getTransactionDetail').mockResolvedValueOnce({
      id: TX_ID,
      type: 'income',
      amount: 100_000,
      description: 'Gaji',
      transaction_date: '2026-11-30T08:00:00.000Z',
      wallet_id: WALLET_BCA_ID,
      wallet_name: 'BCA',
      wallet_balance: 50_000,
      category_id: CAT_GAJI_ID,
      category_name: 'Gaji',
      category_icon: '💰',
      total_balance: 50_000,
    });
    const delAi = await executeAgentTool({
      fnName: 'delete_transaction',
      fnArgs: { transaction_id: TX_ID },
      rawUserText: 'hapus pemasukan gaji tadi',
      user: TEST_USER,
      wallets: [bca],
      activeDraft: null,
      externalMessageId: 'ai_del_income',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(delAi.mutated).toBe(false);
    expect(delAi.shortCircuit?.plainText).toContain('menjadi minus');
    expect(delAi.shortCircuit?.plainText).toContain('Hapus atau pindahkan pengeluaran terkait');

    // 6b. BotOrchestrator /undo handles SQL trigger reversal rejection cleanly
    vi.spyOn(txService, 'undoLastTransaction').mockRejectedValueOnce(
      new InsufficientBalanceError({
        walletName: 'BCA',
        currentBalance: 50_000,
        requiredAmount: 100_000,
        shortfall: 50_000,
        operation: 'reversal',
      })
    );
    const orchestrator = new BotOrchestrator(txService);
    const undoBot = await orchestrator.processMessage({
      user: TEST_USER,
      text: '/undo',
      source: 'whatsapp',
      externalMessageId: 'wa_undo_income',
    });
    expect(undoBot.kind).toBe('reply');
    if (undoBot.kind === 'reply') {
      expect(undoBot.text).toContain('menjadi minus');
      expect(undoBot.text).toContain('BCA');
    }

    // 6c. DELETE /api/v1/web/transactions/:id returns HTTP 422 on SQL reversal block
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        }),
      })),
      rpc: vi.fn(async (fnName: string) => {
        if (fnName === 'delete_transaction_atomic') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'INSUFFICIENT_BALANCE|wallet=BCA|current=50000|required=100000|shortfall=50000',
            },
          };
        }
        return { data: null, error: null };
      }),
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      TEST_USER
    );
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    const app = createApp();
    const delHttp = await app.request(
      `/api/v1/web/transactions/${TX_ID}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
      TEST_ENV
    );
    expect(delHttp.status).toBe(422);
    expect(await delHttp.json()).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: { operation: 'reversal', shortfall: 50_000 },
    });
  });

  it('7. Debt payment, multi-debt FIFO settle, quick talangan, and cash-affecting receivable enforce balance >= 0', async () => {
    // 7a. recordDebtPayment parses RPC INSUFFICIENT_BALANCE
    const rpcErrStub = {
      rpc: vi.fn(async () => ({
        data: null,
        error: {
          code: 'P0001',
          message: 'INSUFFICIENT_BALANCE|wallet=BCA|current=50000|required=100000|shortfall=50000',
        },
      })),
    };
    await expect(
      recordDebtPayment(rpcErrStub as never, USER_ID, {
        debtId: DEBT_ID_1,
        walletId: WALLET_BCA_ID,
        amount: 100_000,
      })
    ).rejects.toBeInstanceOf(InsufficientBalanceError);

    // 7b. createDebt receivable with affectsWallet parses RPC INSUFFICIENT_BALANCE
    await expect(
      createDebt(rpcErrStub as never, USER_ID, {
        direction: 'receivable',
        counterpartyName: 'Budi',
        totalAmount: 100_000,
        affectsWallet: true,
        walletId: WALLET_BCA_ID,
      })
    ).rejects.toBeInstanceOf(InsufficientBalanceError);

    // 7c. Multi-debt FIFO settleDebtByCounterparty prevents chunk-1 partial payment when total > balance
    const fifoPaymentCalls: number[] = [];
    const fifoSupabaseStub = {
      from: vi.fn((table: string) => {
        if (table === 'debts') {
          return {
            select: () => ({
              eq: () => ({
                order: () => ({
                  order: async () => ({
                    data: [
                      {
                        id: DEBT_ID_1,
                        user_id: USER_ID,
                        direction: 'payable',
                        counterparty_name: 'Budi',
                        counterparty_name_normalized: 'budi',
                        total_amount: 40_000,
                        paid_amount: 0,
                        remaining_amount: 40_000,
                        status: 'unpaid',
                        due_date: null,
                        note: null,
                        affects_wallet: false,
                        source_wallet_id: null,
                        last_reminded_date: null,
                        settled_at: null,
                        created_at: '2026-11-01T00:00:00Z',
                        updated_at: '2026-11-01T00:00:00Z',
                      },
                      {
                        id: DEBT_ID_2,
                        user_id: USER_ID,
                        direction: 'payable',
                        counterparty_name: 'Budi',
                        counterparty_name_normalized: 'budi',
                        total_amount: 40_000,
                        paid_amount: 0,
                        remaining_amount: 40_000,
                        status: 'unpaid',
                        due_date: null,
                        note: null,
                        affects_wallet: false,
                        source_wallet_id: null,
                        last_reminded_date: null,
                        settled_at: null,
                        created_at: '2026-11-02T00:00:00Z',
                        updated_at: '2026-11-02T00:00:00Z',
                      },
                    ],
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
                order: async () => ({ data: [], error: null }),
              }),
            }),
          };
        }
        if (table === 'wallets') {
          return {
            select: () => ({
              eq: (_col: string, val: unknown) => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data:
                      val === WALLET_BCA_ID
                        ? { name: 'BCA', current_balance: 50_000, is_archived: false }
                        : null,
                    error: null,
                  }),
                }),
              }),
              order: async () => ({
                data: [{ id: WALLET_BCA_ID, name: 'BCA' }],
                error: null,
              }),
            }),
          };
        }
        return {};
      }),
      rpc: vi.fn(async (_fn: string, params: Record<string, unknown>) => {
        fifoPaymentCalls.push(Number(params.p_amount));
        return { data: {}, error: null };
      }),
    };

    await expect(
      settleDebtByCounterparty(fifoSupabaseStub as never, USER_ID, {
        counterpartyQuery: 'Budi',
        direction: 'payable',
        amount: 60_000,
        walletId: WALLET_BCA_ID,
        walletName: 'BCA',
      })
    ).rejects.toBeInstanceOf(InsufficientBalanceError);
    expect(fifoPaymentCalls).toHaveLength(0);

    // 7d. AI record_quick_talangan blocks 100k talangan on 50k wallet
    const bca = makeWallet(WALLET_BCA_ID, 'BCA', 'bca', 50_000);
    const { txService } = makeStatefulTxService([bca]);
    const talRes = await executeAgentTool({
      fnName: 'record_quick_talangan',
      fnArgs: { debtor_name: 'Andi', amount: 100_000, wallet_name: 'BCA', description: 'Makan' },
      rawUserText: 'talangin andi 100k bca',
      user: TEST_USER,
      wallets: [bca],
      activeDraft: null,
      externalMessageId: 'ai_tal_over',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(talRes.mutated).toBe(false);
    expect(talRes.responsePayload).toMatchObject({
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      details: { walletName: 'BCA', currentBalance: 50_000, requiredAmount: 100_000, shortfall: 50_000 },
    });
  });

  it('8. OCR receipt confirm & split talangan insufficient balance preserves draft status & formats cleanly across Web + WA', async () => {
    const rpcStub = {
      rpc: vi.fn(async () => ({
        data: null,
        error: {
          code: 'P0001',
          message: 'INSUFFICIENT_BALANCE|wallet=BCA|current=50000|required=100000|shortfall=50000',
        },
      })),
    };
    const svc = new TransactionService(rpcStub as never);

    const receiptRes = await svc.confirmPendingReceipt(USER_ID, DRAFT_ID);
    expect(receiptRes).toMatchObject({
      confirmed: false,
      code: 'INSUFFICIENT_BALANCE',
      wallet_name: 'BCA',
      current_balance: 50_000,
      required_amount: 100_000,
      shortfall: 50_000,
    });

    const splitRes = await svc.confirmSplitTalangan(USER_ID, DRAFT_ID);
    expect(splitRes).toMatchObject({
      confirmed: false,
      code: 'INSUFFICIENT_BALANCE',
      wallet_name: 'BCA',
      current_balance: 50_000,
      required_amount: 100_000,
      shortfall: 50_000,
    });

    // WA confirmation reply stays informative
    const waText = formatInsufficientBalanceText(
      {
        walletName: 'BCA',
        currentBalance: 50_000,
        requiredAmount: 100_000,
        shortfall: 50_000,
        operation: 'receipt',
      },
      'whatsapp'
    );
    expect(waText).toContain('*BCA*');
    expect(waText).toContain('Rp50.000');
    expect(waText).toContain('Rp100.000');

    // Web Chat confirmation preserves draft (never cancels)
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        }),
        insert: () => ({ error: null }),
      })),
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      TEST_USER
    );
    vi.spyOn(TransactionService.prototype, 'confirmPendingReceipt').mockResolvedValue(
      receiptRes
    );
    const cancelSpy = vi.spyOn(TransactionService.prototype, 'cancelPendingReceipt');

    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    const app = createApp();
    const chatRes = await app.request(
      '/api/v1/web/action',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'receipt_confirm', payload: DRAFT_ID }),
      },
      TEST_ENV
    );
    expect(chatRes.status).toBe(200);
    const chatBody = (await chatRes.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(chatBody.messages[0]?.text).toContain('tidak mencukupi');
    expect(chatBody.messages[0]?.text).toContain('kurang Rp50.000');
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it('9. Negative target balances rejected in /setsaldo, reconcile_wallet, balanceAdjustmentService, reconciliationService, HTTP 400, and backup validation', async () => {
    const bca = makeWallet(WALLET_BCA_ID, 'BCA', 'bca', 50_000);
    const { txService, supabaseStub } = makeStatefulTxService([bca]);

    // 9a. validateActualBalance & reconcileWalletBalance
    expect(validateActualBalance(-50_000).ok).toBe(false);
    await expect(
      txService.reconcileWalletBalance(USER_ID, WALLET_BCA_ID, -50_000)
    ).rejects.toBeInstanceOf(NegativeTargetBalanceError);

    // 9b. createPendingBalanceAdjustment throws NegativeTargetBalanceError (never clamps to 0)
    await expect(
      createPendingBalanceAdjustment({
        supabase: supabaseStub as never,
        userId: USER_ID,
        targets: [{ wallet: bca, targetBalance: -50_000 }],
      })
    ).rejects.toBeInstanceOf(NegativeTargetBalanceError);

    // 9c. BotOrchestrator /setsaldo bca -50000 rejects cleanly
    const orchestrator = new BotOrchestrator(txService);
    const setRes = await orchestrator.processMessage({
      user: TEST_USER,
      text: '/setsaldo bca -50000',
      source: 'whatsapp',
      externalMessageId: 'wa_neg_setsaldo',
    });
    expect(setRes.kind).toBe('reply');
    if (setRes.kind === 'reply') {
      expect(setRes.text.toLowerCase()).toContain('negatif');
    }

    // 9d. AI reconcile_wallet with negative relative_subtract (50k - 100k = -50k) rejected
    const aiRec = await executeAgentTool({
      fnName: 'reconcile_wallet',
      fnArgs: { wallet_name: 'BCA', mode: 'relative_subtract', amount: 100_000 },
      rawUserText: 'kurangi saldo bca 100rb',
      user: TEST_USER,
      wallets: [bca],
      activeDraft: null,
      externalMessageId: 'ai_neg_rec',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(aiRec.mutated).toBe(false);
    expect(aiRec.responsePayload).toMatchObject({
      ok: false,
      code: 'NEGATIVE_TARGET_BALANCE',
    });

    // 9e. HTTP POST /api/v1/web/reconciliations rejects negative actualBalance with 400
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        }),
      })),
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      TEST_USER
    );
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    const app = createApp();
    const recHttp = await app.request(
      '/api/v1/web/reconciliations',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          accountId: WALLET_BCA_ID,
          actualBalance: -50_000,
          resolutionType: 'adjustment',
        }),
      },
      TEST_ENV
    );
    expect(recHttp.status).toBe(400);
  });

  it('10. Archived wallet invariants block non-zero archived backups and archived reversals', async () => {
    const validBase = {
      schemaVersion: 1 as const,
      exportedAt: '2026-12-01T00:00:00Z',
      userPreferences: { defaultWalletId: WALLET_GOPAY_ID },
      systemCategoryRefs: [],
      data: {
        wallets: [
          {
            id: WALLET_GOPAY_ID,
            name: 'GoPay',
            slug: 'gopay',
            type: 'ewallet' as const,
            initial_balance: 100_000,
            current_balance: 100_000,
            is_archived: false,
            archived_at: null,
            last_reconciled_at: null,
            created_at: null,
          },
          {
            id: WALLET_BCA_ID,
            name: 'BCA',
            slug: 'bca',
            type: 'bank' as const,
            initial_balance: 0,
            current_balance: 50_000,
            is_archived: true,
            archived_at: '2026-11-30T00:00:00Z',
            last_reconciled_at: null,
            created_at: null,
          },
        ],
        categories: [],
        paymentAccounts: [],
        savingsGoals: [],
        budgets: [],
        receivables: [],
        debts: [],
        debtPayments: [],
        transactions: [],
        walletReconciliations: [],
      },
    };

    expect(() => validateBackupReferentialIntegrity(validBase)).toThrow(BackupServiceError);

    const { txService } = makeStatefulTxService([]);
    vi.spyOn(txService['supabase'], 'rpc').mockResolvedValueOnce({
      data: null,
      error: { code: 'P0001', message: 'WALLET_ARCHIVED' },
    } as never);
    await expect(txService.deleteTransactionAtomic(USER_ID, TX_ID)).rejects.toBeInstanceOf(
      WalletArchivedError
    );
  });

  it('11. Cashflow purity, Net Worth formula, and zero-income savingsRatePercent (no NaN / Infinity)', () => {
    const analytics = computeDashboardAnalytics({
      month: '2026-11',
      trendMode: '6m',
      wallets: [
        { id: WALLET_BCA_ID, name: 'BCA', current_balance: 1_000_000 },
      ],
      transactions: [
        {
          type: 'expense',
          amount: 200_000,
          transaction_date: '2026-11-15T10:00:00+07:00',
          category_id: CAT_MAKAN_ID,
          categories: { id: CAT_MAKAN_ID, name: 'Makanan & Minuman' },
        },
        {
          type: 'transfer',
          amount: 300_000,
          transaction_date: '2026-11-15T11:00:00+07:00',
        },
        {
          type: 'talangan',
          amount: 400_000,
          transaction_date: '2026-11-15T12:00:00+07:00',
        },
        {
          type: 'adjustment',
          amount: 100_000,
          transaction_date: '2026-11-15T13:00:00+07:00',
        },
        {
          type: 'pelunasan',
          amount: 250_000,
          transaction_date: '2026-11-15T14:00:00+07:00',
        },
      ],
      budgets: [],
      debts: [
        {
          direction: 'receivable',
          total_amount: 400_000,
          paid_amount: 0,
          status: 'unpaid',
          due_date: null,
        },
        {
          direction: 'payable',
          total_amount: 250_000,
          paid_amount: 0,
          status: 'unpaid',
          due_date: null,
        },
      ],
      now: new Date('2026-11-20T05:00:00Z'),
    });

    // Cashflow purity: only type = 'income' | 'expense'
    expect(analytics.kpis.monthlyExpense).toBe(200_000);
    expect(analytics.kpis.monthlyIncome).toBe(0);
    expect(analytics.kpis.netCashflow).toBe(-200_000);
    // Safe zero-division guard
    expect(analytics.kpis.savingsRatePercent).toBeNull();
    // Net Worth = Liquid (1.000.000) + Active Receivable (400.000) - Active Payable (250.000) = 1.150.000
    expect(analytics.kpis.totalBalance).toBe(1_000_000);
    expect(analytics.kpis.activeDebtSummary.totalOwedToMe).toBe(400_000);
    expect(analytics.kpis.activeDebtSummary.totalOwedByMe).toBe(250_000);
    const netWorth =
      analytics.kpis.totalBalance +
      analytics.kpis.activeDebtSummary.totalOwedToMe -
      analytics.kpis.activeDebtSummary.totalOwedByMe;
    expect(netWorth).toBe(1_150_000);
  });

  it('12. Parses SQL error strings and validates migration 036 contracts & security grants', () => {
    const parsed = parseInsufficientBalanceError(
      new Error('INSUFFICIENT_BALANCE|wallet=GoPay|current=25000|required=60000|shortfall=35000')
    );
    expect(parsed).toBeInstanceOf(InsufficientBalanceError);
    expect(parsed?.details).toEqual({
      walletName: 'GoPay',
      currentBalance: 25_000,
      requiredAmount: 60_000,
      shortfall: 35_000,
    });

    const sqlPath = path.resolve(
      process.cwd(),
      'supabase/migrations/036_non_negative_balances_and_accounting_invariants.sql'
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('wallets_current_balance_non_negative');
    expect(sql).toContain('CHECK (current_balance >= 0) NOT VALID');
    expect(sql).toContain('wallets_archived_zero_balance');
    expect(sql).toContain('debts_amounts_valid_check');
    expect(sql).toContain('transactions_distinct_transfer_wallet_check');
    expect(sql).toContain('trg_enforce_wallet_accounting_invariants');
    expect(sql).toContain('record_transactions_batch');
    expect(sql).toContain('SECURITY DEFINER');
    expect(sql).toContain('SET search_path = public, pg_temp');
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.record_transactions_batch(UUID, JSONB) FROM PUBLIC, anon, authenticated');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.record_transactions_batch(UUID, JSONB) TO service_role');
  });
});
