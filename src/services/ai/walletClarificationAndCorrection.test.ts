import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import * as supabaseModule from '../../lib/supabase';
import { signAuthToken } from '../authService';
import { BotOrchestrator, type BotOrchestratorResult } from '../botOrchestrator';
import * as chatHistoryModule from '../chatHistoryService';
import * as duplicateGuardModule from '../transactions/duplicateGuard';
import type { RecentContextTransactionItem } from '../transactions/financialQueryService';
import { TransactionService } from '../transactionService';
import type { CategoryRecord, UserRecord, WalletRecord } from '../../types/domain';
import type { Env } from '../../types/env';
import { runAiAgent, type AgentExecutionResult } from './agentOrchestrator';
import { executeAgentTool } from './toolExecutors';

function asReply(res: BotOrchestratorResult) {
  expect(res.kind).toBe('reply');
  return res as Extract<BotOrchestratorResult, { kind: 'reply' }>;
}

function asAgentOk(res: AgentExecutionResult) {
  expect(res.status).toBe('ok');
  return res as Extract<AgentExecutionResult, { status: 'ok' }>;
}

const WEBHOOK_SECRET =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: 'test-web-auth-secret-12345',
  APP_USER_ID: 'user-uuid-1',
  WA_GATEWAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  ALLOWED_WA_PHONES: '6281234567890',
  AI_API_KEY: 'test-gemini-key',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
  BOT_NAME: 'Monetra',
  USER_NICKNAME: 'Bos',
};

const TEST_USER: UserRecord = {
  id: 'user-uuid-1',
  phone_number: '6281234567890',
  telegram_chat_id: 1743116200,
  full_name: 'Syamsu Huda',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const WALLETS: WalletRecord[] = [
  {
    id: 'w-bca',
    user_id: 'user-uuid-1',
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 2_000_000,
    current_balance: 2_000_000,
    is_archived: false,
  },
  {
    id: 'w-gopay',
    user_id: 'user-uuid-1',
    name: 'GoPay',
    slug: 'gopay',
    type: 'ewallet',
    initial_balance: 500_000,
    current_balance: 500_000,
    is_archived: false,
  },
  {
    id: 'w-tunai',
    user_id: 'user-uuid-1',
    name: 'Tunai',
    slug: 'tunai',
    type: 'cash',
    initial_balance: 300_000,
    current_balance: 300_000,
    is_archived: false,
  },
];

const CATEGORIES: CategoryRecord[] = [
  {
    id: 'cat-food',
    user_id: null,
    name: 'Makanan & Minuman',
    slug: 'makanan',
    type: 'expense',
    icon: '🍔',
    color: '#F97316',
  },
  {
    id: 'cat-transfer',
    user_id: null,
    name: 'Transfer',
    slug: 'transfer',
    type: 'expense',
    icon: '🔁',
    color: '#3B82F6',
  },
];

function createGeminiTextResponse(text: string) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function createGeminiToolResponse(name: string, args: Record<string, unknown>) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ functionCall: { name, args } }] } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

async function signWaGatewayPayload(
  timestamp: string,
  rawBody: string,
  secret: string = WEBHOOK_SECRET
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${timestamp}.${rawBody}`)
  );
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function createChatMessagesSupabaseMock(
  rowsRef: Array<{
    user_id: string;
    role: 'user' | 'model';
    content: string;
    channel?: string;
    created_at: string;
  }>
) {
  return {
    from: vi.fn((table: string) => {
      if (table === 'chat_messages') {
        return {
          insert: vi.fn(
            async (
              payload:
                | Record<string, unknown>
                | Array<Record<string, unknown>>
            ) => {
              const items = Array.isArray(payload) ? payload : [payload];
              for (const item of items) {
                rowsRef.push({
                  user_id: String(item.user_id ?? TEST_USER.id),
                  role: (item.role as 'user' | 'model') ?? 'user',
                  content: String(item.content ?? ''),
                  channel: item.channel ? String(item.channel) : 'web',
                  created_at: new Date().toISOString(),
                });
              }
              return { data: null, error: null };
            }
          ),
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn(() => ({
                limit: vi.fn(async () => ({
                  data: [...rowsRef]
                    .reverse()
                    .map((r) => ({ role: r.role, content: r.content })),
                  error: null,
                })),
              })),
            })),
          })),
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
      const emptyChain = {
        eq: () => emptyChain,
        neq: () => emptyChain,
        in: () => emptyChain,
        is: () => emptyChain,
        gte: () => emptyChain,
        lt: () => emptyChain,
        order: () => emptyChain,
        limit: () => emptyChain,
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => ({ data: null, error: null }),
        then: (resolve: (val: { data: []; error: null }) => void) =>
          resolve({ data: [], error: null }),
      };
      return {
        select: () => emptyChain,
        insert: async () => ({ data: null, error: null }),
        update: () => emptyChain,
        delete: () => emptyChain,
      };
    }),
  };
}

function buildMockTxService(options?: {
  wallets?: WalletRecord[];
  recentTransactions?: RecentContextTransactionItem[];
  chatRows?: Array<{
    user_id: string;
    role: 'user' | 'model';
    content: string;
    created_at: string;
  }>;
}) {
  const wallets = options?.wallets ?? WALLETS;
  const recentTransactions = options?.recentTransactions ?? [];
  const chatRows = options?.chatRows ?? [];
  const supabaseMock = createChatMessagesSupabaseMock(chatRows);

  const recordTransaction = vi.fn(async (input: {
    amount: number;
    description: string;
    walletId: string;
  }) => {
    const w = wallets.find((item) => item.id === input.walletId) ?? wallets[0];
    return {
      duplicate: false,
      transaction_id: `tx-${recentTransactions.length + 1}`,
      wallet_name: w.name,
      wallet_balance: w.current_balance - input.amount,
      total_balance: 2_800_000 - input.amount,
    };
  });

  const updateTransactionAtomic = vi.fn(async (input: {
    userId: string;
    txId: string;
    description: string;
    amount: number;
    type: 'expense' | 'income' | 'transfer' | 'adjustment' | 'talangan' | 'pelunasan';
    categoryId: string | null;
    walletId: string;
    transactionDate: string;
  }) => {
    const w = wallets.find((item) => item.id === input.walletId) ?? wallets[0];
    return {
      transaction: {
        id: input.txId,
        wallet_id: w.id,
        wallet_name: w.name,
        amount: input.amount,
        description: input.description,
      },
      updatedWallets: [
        {
          id: w.id,
          name: w.name,
          balance: w.current_balance - input.amount,
        },
      ],
    };
  });

  const deleteTransactionAtomic = vi.fn(async () => ({
    deleted: true,
    wallet_balance: 2_000_000,
    total_balance: 2_800_000,
  }));

  const transferBetweenWallets = vi.fn(async () => ({
    duplicate: false,
    outflow_tx_id: 'tx-out-1',
    inflow_tx_id: 'tx-in-1',
    source_wallet_name: 'BCA',
    target_wallet_name: 'GoPay',
    source_wallet_balance: 1_900_000,
    target_wallet_balance: 600_000,
    total_balance: 2_800_000,
  }));

  const txService = {
    getSupabaseClient: vi.fn(() => supabaseMock),
    getUserWallets: vi.fn(async () => wallets),
    resolveWallet: vi.fn(async (_user: UserRecord, slug?: string | null) => {
      if (!slug) {
        return { wallet: wallets[0], availableWallets: wallets };
      }
      const norm = slug.toLowerCase();
      const matched = wallets.find(
        (w) =>
          w.slug.toLowerCase() === norm ||
          w.name.toLowerCase() === norm
      );
      return { wallet: matched ?? null, availableWallets: wallets };
    }),
    getCategoriesByType: vi.fn(async (_userId: string, type: 'expense' | 'income') =>
      CATEGORIES.filter((c) => c.type === type || type === 'expense')
    ),
    resolveCategory: vi.fn(async () => CATEGORIES[0]),
    listUnpaidReceivables: vi.fn(async () => []),
    getActiveReceiptDraft: vi.fn(async () => null),
    getAwaitingSplitReceipt: vi.fn(async () => null),
    getRecentTransactionsForContext: vi.fn(async () => recentTransactions),
    getTransactionDetail: vi.fn(async (_userId: string, txId: string) => {
      const found = recentTransactions.find((tx) => tx.id === txId);
      if (!found) return null;
      return {
        id: found.id,
        type: found.type,
        amount: found.amount,
        description: found.description,
        wallet_id: found.walletId,
        wallet_name: found.walletName,
        category_id: found.categoryId,
        category_name: found.categoryName,
        transaction_date: found.transactionDate,
      };
    }),
    recordTransaction,
    updateTransactionAtomic,
    deleteTransactionAtomic,
    transferBetweenWallets,
  };

  return {
    txService: txService as unknown as TransactionService,
    spies: {
      recordTransaction,
      updateTransactionAtomic,
      deleteTransactionAtomic,
      transferBetweenWallets,
    },
    chatRows,
  };
}

describe('Wallet Clarification & Atomic Transaction Correction (Scenarios A-H)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('Scenario A: refuses auto-default wallet when >= 2 active wallets exist ("74 ribu esteh" and multi-item batch)', async () => {
    const { txService, spies, chatRows } = buildMockTxService();
    const orchestrator = new BotOrchestrator(txService);

    // 1. Single-line ambiguous input without AI env
    const res1 = asReply(
      await orchestrator.processMessage({
        user: TEST_USER,
        text: '74 ribu esteh',
        source: 'whatsapp',
        externalMessageId: 'wa-scen-a-1',
      })
    );

    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(res1.transactionRecorded).toBe(false);
    expect(res1.text).toMatch(/dompet mana/i);
    expect(res1.text).toContain('BCA');
    expect(res1.text).toContain('GoPay');
    expect(res1.text).toContain('Tunai');
    expect(chatRows.length).toBe(2); // Persisted user + clarification model turn

    // 2. Multi-item batch without wallet
    const resBatch = asReply(
      await orchestrator.processMessage({
        user: TEST_USER,
        text: 'makan siang 40rb\nparkir 5rb',
        source: 'web',
        externalMessageId: 'web-scen-a-batch',
      })
    );

    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(resBatch.transactionRecorded).toBe(false);
    expect(resBatch.text).toMatch(/dompet mana/i);
    expect(resBatch.text).toContain('Rp45.000');
  });

  it('Scenario B: Turn-2 follow-up ("gopay" / "pakai gopay") after clarification records ONCE into GoPay', async () => {
    const { txService, spies, chatRows } = buildMockTxService();
    const orchestrator = new BotOrchestrator(txService);

    // Turn 1: asks clarification and stores Turn 1 into chat_messages
    const turn1 = asReply(
      await orchestrator.processMessage({
        user: TEST_USER,
        text: '74 ribu esteh',
        source: 'telegram',
        externalMessageId: 'tg-scen-b-1',
      })
    );
    expect(turn1.transactionRecorded).toBe(false);
    expect(chatRows.length).toBe(2);

    // Turn 2 via BotOrchestrator: user replies only with wallet name "pakai gopay"
    const turn2 = asReply(
      await orchestrator.processMessage({
        user: TEST_USER,
        text: 'pakai gopay',
        source: 'telegram',
        externalMessageId: 'tg-scen-b-2',
      })
    );

    expect(spies.recordTransaction).toHaveBeenCalledTimes(1);
    expect(spies.recordTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 74000,
        walletId: 'w-gopay',
      })
    );
    expect(turn2.transactionRecorded).toBe(true);
    expect(turn2.text).toContain('GoPay');
    expect(turn2.text).not.toContain('Dompet: BCA');

    // Also verify runAiAgent with explicit Turn-1 clarification history
    spies.recordTransaction.mockClear();
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    let capturedPrompts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        capturedPrompts.push(JSON.stringify(body));
        return createGeminiToolResponse('record_transactions', {
          transactions: [
            {
              description: 'Esteh',
              amount: 74000,
              type: 'expense',
              category: 'Makanan & Minuman',
              wallet_name: 'GoPay',
            },
          ],
        });
      })
    );

    const agentTurn2 = asAgentOk(
      await runAiAgent({
        env: BASE_ENV,
        user: TEST_USER,
        text: 'gopay',
        externalMessageId: 'ai-scen-b-2',
        txService,
        historyOverride: [
          { role: 'user', content: '74 ribu esteh' },
          {
            role: 'model',
            content:
              'Untuk Esteh (Rp74.000), mau dicatat pakai dompet mana? Pilihan aktif: BCA, GoPay, Tunai.',
          },
        ],
      })
    );

    expect(capturedPrompts[0]).toContain('74 ribu esteh');
    expect(capturedPrompts[0]).toContain('mau dicatat pakai dompet mana');
    expect(spies.recordTransaction).toHaveBeenCalledTimes(1);
    expect(spies.recordTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 74000,
        walletId: 'w-gopay',
      })
    );
    expect(agentTurn2.plainText).toContain('GoPay');
  });

  it('Scenario C: explicit wallet ("74 ribu esteh pakai gopay") records directly without asking', async () => {
    const { txService, spies } = buildMockTxService();
    const orchestrator = new BotOrchestrator(txService);

    const res = asReply(
      await orchestrator.processMessage({
        user: TEST_USER,
        text: '74 ribu esteh pakai gopay',
        source: 'web',
        externalMessageId: 'web-scen-c-1',
      })
    );

    expect(res.transactionRecorded).toBe(true);
    expect(spies.recordTransaction).toHaveBeenCalledTimes(1);
    expect(spies.recordTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 74000,
        walletId: 'w-gopay',
      })
    );
    expect(res.text).toContain('GoPay');
  });

  it('Scenario D: single active wallet edge case records directly without redundant prompt', async () => {
    const { txService, spies } = buildMockTxService({
      wallets: [WALLETS[0]],
    });
    const orchestrator = new BotOrchestrator(txService);

    const res = asReply(
      await orchestrator.processMessage({
        user: TEST_USER,
        text: '74 ribu esteh',
        source: 'whatsapp',
        externalMessageId: 'wa-scen-d-1',
      })
    );

    expect(res.transactionRecorded).toBe(true);
    expect(spies.recordTransaction).toHaveBeenCalledTimes(1);
    expect(spies.recordTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 74000,
        walletId: 'w-bca',
      })
    );
    expect(res.text).not.toMatch(/dompet mana/i);
  });

  it('Scenario E: corrects wallet ("esteh itu dari dompet gopay") and nominal ("ralat nominal jadi 50rb") via atomic update_transaction (zero duplicate)', async () => {
    const existingTx: RecentContextTransactionItem = {
      id: 'tx-esteh-1',
      type: 'expense',
      amount: 74000,
      description: 'Esteh',
      walletId: 'w-bca',
      walletName: 'BCA',
      categoryId: 'cat-food',
      categoryName: 'Makanan & Minuman',
      transactionDate: '2026-11-30',
      createdAt: new Date().toISOString(),
    };
    const { txService, spies } = buildMockTxService({
      recentTransactions: [existingTx],
    });

    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    // 1. Wallet correction
    let firstSysInstruction = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        firstSysInstruction = JSON.stringify(body.system_instruction ?? '');
        return createGeminiToolResponse('update_transaction', {
          transaction_id: 'tx-esteh-1',
          wallet_name: 'GoPay',
          reason: 'Koreksi dompet dari BCA ke GoPay',
        });
      })
    );

    const walletFix = asAgentOk(
      await runAiAgent({
        env: BASE_ENV,
        user: TEST_USER,
        text: 'esteh itu dari dompet gopay',
        externalMessageId: 'scen-e-wallet',
        txService,
      })
    );

    expect(firstSysInstruction).toContain('[TRANSAKSI TERBARU');
    expect(firstSysInstruction).toContain('tx-esteh-1');
    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(spies.updateTransactionAtomic).toHaveBeenCalledTimes(1);
    expect(spies.updateTransactionAtomic).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: TEST_USER.id,
        txId: 'tx-esteh-1',
        walletId: 'w-gopay',
        amount: 74000,
      })
    );
    expect(walletFix.plainText).toContain('tidak dicatat ganda');
    expect(walletFix.plainText).toContain('GoPay');

    // 2. Nominal correction
    spies.updateTransactionAtomic.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        createGeminiToolResponse('update_transaction', {
          transaction_id: 'tx-esteh-1',
          amount: 50000,
          reason: 'Ralat nominal menjadi 50rb',
        })
      )
    );

    const amountFix = asAgentOk(
      await runAiAgent({
        env: BASE_ENV,
        user: TEST_USER,
        text: 'ralat nominal jadi 50rb',
        externalMessageId: 'scen-e-amount',
        txService,
      })
    );

    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(spies.updateTransactionAtomic).toHaveBeenCalledTimes(1);
    expect(spies.updateTransactionAtomic).toHaveBeenCalledWith(
      expect.objectContaining({
        txId: 'tx-esteh-1',
        amount: 50000,
      })
    );
    expect(amountFix.plainText).toContain('Rp50.000');
  });

  it('Scenario F: adversarial runtime guard blocks stubborn record_transactions on ambiguous wallet, correction intent, and 600s cross-wallet duplicate', async () => {
    const existingTx: RecentContextTransactionItem = {
      id: 'tx-esteh-adv',
      type: 'expense',
      amount: 74000,
      description: 'Esteh',
      walletId: 'w-bca',
      walletName: 'BCA',
      categoryId: 'cat-food',
      categoryName: 'Makanan & Minuman',
      transactionDate: '2026-11-30',
      createdAt: new Date().toISOString(),
    };
    const { txService, spies } = buildMockTxService({
      recentTransactions: [existingTx],
    });

    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    // Case F1: stubborn LLM calls record_transactions with NO wallet_name for "74 ribu esteh"
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        createGeminiToolResponse('record_transactions', {
          transactions: [
            {
              description: 'Esteh',
              amount: 74000,
              type: 'expense',
              category: 'Makanan & Minuman',
            },
          ],
        })
      )
    );

    const f1 = asAgentOk(
      await runAiAgent({
        env: BASE_ENV,
        user: TEST_USER,
        text: '74 ribu esteh',
        externalMessageId: 'scen-f-1',
        txService,
      })
    );

    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(f1.plainText).toMatch(/dompet mana/i);

    // Case F2: stubborn LLM keeps trying record_transactions on "esteh itu dari dompet gopay"
    // Runtime repeat guard rejects 1st attempt with CORRECTION_INTENT_USE_UPDATE and auto-recovers on 2nd stubborn attempt via update_transaction
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        createGeminiToolResponse('record_transactions', {
          transactions: [
            {
              description: 'Esteh',
              amount: 74000,
              type: 'expense',
              category: 'Makanan & Minuman',
              wallet_name: 'GoPay',
            },
          ],
        })
      )
    );
    const f2 = asAgentOk(
      await runAiAgent({
        env: BASE_ENV,
        user: TEST_USER,
        text: 'esteh itu dari dompet gopay',
        externalMessageId: 'scen-f-2',
        txService,
      })
    );

    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(spies.updateTransactionAtomic).toHaveBeenCalledTimes(1);
    expect(spies.updateTransactionAtomic).toHaveBeenCalledWith(
      expect.objectContaining({
        txId: 'tx-esteh-adv',
        walletId: 'w-gopay',
      })
    );
    expect(f2.plainText).toContain('tidak dicatat ganda');

    // Case F3: cross-wallet 600s near-duplicate block directly in executeAgentTool
    const txWithDupSpy = buildMockTxService({ recentTransactions: [existingTx] });
    vi.spyOn(
      duplicateGuardModule,
      'findRecentDuplicateTransaction'
    ).mockResolvedValue({
      id: 'tx-esteh-adv',
      description: 'Esteh',
      amount: 74000,
      walletName: 'BCA',
      createdAtWib: '2026-11-30 14:55 WIB',
    });

    const directGuard = await executeAgentTool({
      fnName: 'record_transactions',
      fnArgs: {
        transactions: [
          {
            description: 'Esteh',
            amount: 74000,
            type: 'expense',
            category: 'Makanan & Minuman',
            wallet_name: 'GoPay',
          },
        ],
      },
      rawUserText: 'esteh barusan salah harusnya gopay',
      user: TEST_USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'scen-f-3',
      timeZone: 'Asia/Jakarta',
      txService: txWithDupSpy.txService,
      recentTransactions: [existingTx],
    });

    const directPayload = directGuard.responsePayload as {
      ok?: boolean;
      code?: string;
    };
    expect(directPayload.ok).toBe(false);
    expect(directPayload.code).toBe('CORRECTION_INTENT_USE_UPDATE');
    expect(txWithDupSpy.spies.recordTransaction).not.toHaveBeenCalled();
  });

  it('Scenario G: ambiguous transfer ("transfer 100rb ke gopay") asks source wallet without deducting BCA', async () => {
    const { txService, spies } = buildMockTxService();
    const orchestrator = new BotOrchestrator(txService);

    // 1. BotOrchestrator path
    const botRes = asReply(
      await orchestrator.processMessage({
        user: TEST_USER,
        text: 'transfer 100rb ke gopay',
        source: 'whatsapp',
        externalMessageId: 'scen-g-1',
      })
    );

    expect(botRes.transactionRecorded).toBe(false);
    expect(spies.transferBetweenWallets).not.toHaveBeenCalled();
    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(botRes.text).toMatch(/dari dompet mana/i);
    expect(botRes.text).toContain('GoPay');

    // 2. executeAgentTool path when AI calls record_transactions with transfer + target only
    const toolRes = await executeAgentTool({
      fnName: 'record_transactions',
      fnArgs: {
        transactions: [
          {
            description: 'Transfer ke GoPay',
            amount: 100000,
            type: 'transfer',
            category: 'Transfer',
            wallet_name: 'GoPay',
          },
        ],
      },
      rawUserText: 'transfer 100rb ke gopay',
      user: TEST_USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'scen-g-2',
      timeZone: 'Asia/Jakarta',
      txService,
    });

    const toolPayload = toolRes.responsePayload as {
      ok?: boolean;
      code?: string;
    };
    expect(toolPayload.ok).toBe(false);
    expect(toolPayload.code).toBe('WALLET_CLARIFICATION_REQUIRED');
    expect(spies.transferBetweenWallets).not.toHaveBeenCalled();
    expect(spies.recordTransaction).not.toHaveBeenCalled();
  });

  it('Scenario H: consistent behavior across HTTP channels (Web PWA /api/v1/web/chat & WA Gateway /api/v1/webhooks/wa-gateway)', async () => {
    const app = createApp();
    const recentTxState: RecentContextTransactionItem[] = [];
    const { txService, spies } = buildMockTxService({
      recentTransactions: recentTxState,
    });

    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockImplementation(
      () => txService.getSupabaseClient() as never
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(
      TEST_USER
    );
    vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue(
      TEST_USER
    );
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockImplementation(
      txService.getUserWallets
    );
    vi.spyOn(TransactionService.prototype, 'resolveWallet').mockImplementation(
      txService.resolveWallet
    );
    vi.spyOn(TransactionService.prototype, 'getCategoriesByType').mockImplementation(
      txService.getCategoriesByType
    );
    vi.spyOn(TransactionService.prototype, 'resolveCategory').mockImplementation(
      txService.resolveCategory
    );
    vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(
      null
    );
    vi.spyOn(TransactionService.prototype, 'getAwaitingSplitReceipt').mockResolvedValue(
      null
    );
    vi.spyOn(
      TransactionService.prototype,
      'getRecentTransactionsForContext'
    ).mockImplementation(txService.getRecentTransactionsForContext);
    vi.spyOn(TransactionService.prototype, 'getTransactionDetail').mockImplementation(
      txService.getTransactionDetail
    );
    vi.spyOn(TransactionService.prototype, 'recordTransaction').mockImplementation(
      spies.recordTransaction
    );
    vi.spyOn(
      TransactionService.prototype,
      'updateTransactionAtomic'
    ).mockImplementation(spies.updateTransactionAtomic);
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        createGeminiToolResponse('record_transactions', {
          transactions: [
            {
              description: 'Esteh',
              amount: 74000,
              type: 'expense',
              category: 'Makanan & Minuman',
            },
          ],
        })
      )
    );

    // 1. Web PWA Chat: Turn 1 ambiguous -> asks wallet (0 DB writes)
    const { token } = await signAuthToken(BASE_ENV.APP_AUTH_SECRET!, TEST_USER.id);
    const webRes1 = await app.fetch(
      new Request('http://localhost/api/v1/web/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text: '74 ribu esteh' }),
      }),
      BASE_ENV
    );
    expect(webRes1.status).toBe(200);
    const webBody1 = (await webRes1.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(webBody1.messages[0].text).toMatch(/dompet mana/i);
    expect(spies.recordTransaction).not.toHaveBeenCalled();

    // 2. WA Gateway: Turn 1 ambiguous -> clean WhatsApp reply (no HTML tags), asks wallet (0 DB writes)
    const waPayload1 = JSON.stringify({
      externalMessageId: 'wa-gw-scen-h-1',
      senderPhone: '6281234567890',
      type: 'text',
      text: '74 ribu esteh',
    });
    const ts1 = String(Math.floor(Date.now() / 1000));
    const waRes1 = await app.fetch(
      new Request('http://localhost/api/v1/webhooks/wa-gateway', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-WA-Gateway-Timestamp': ts1,
          'X-WA-Gateway-Signature': await signWaGatewayPayload(ts1, waPayload1),
        },
        body: waPayload1,
      }),
      BASE_ENV
    );
    expect(waRes1.status).toBe(200);
    const waJson1 = (await waRes1.json()) as { ok: boolean; reply: string };
    expect(waJson1.ok).toBe(true);
    expect(waJson1.reply).toMatch(/dompet mana/i);
    expect(waJson1.reply).not.toMatch(/<\/?(b|i|code|pre)\b/i);
    expect(spies.recordTransaction).not.toHaveBeenCalled();

    // Seed recorded Esteh transaction in BCA for correction verification across channels
    recentTxState.push({
      id: 'tx-esteh-chan',
      type: 'expense',
      amount: 74000,
      description: 'Esteh',
      walletId: 'w-bca',
      walletName: 'BCA',
      categoryId: 'cat-food',
      categoryName: 'Makanan & Minuman',
      transactionDate: '2026-11-30',
      createdAt: new Date().toISOString(),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        createGeminiToolResponse('update_transaction', {
          transaction_id: 'tx-esteh-chan',
          wallet_name: 'GoPay',
          reason: 'Koreksi dompet',
        })
      )
    );

    // 3. Web PWA correction -> atomic update, zero double record
    const webFixRes = await app.fetch(
      new Request('http://localhost/api/v1/web/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text: 'esteh itu dari dompet gopay' }),
      }),
      BASE_ENV
    );
    expect(webFixRes.status).toBe(200);
    const webFixBody = (await webFixRes.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(webFixBody.messages[0].text).toContain('tidak dicatat ganda');
    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(spies.updateTransactionAtomic).toHaveBeenCalledTimes(1);

    // 4. WA Gateway correction -> atomic update, zero HTML leakage, zero double record
    spies.updateTransactionAtomic.mockClear();
    const waPayload2 = JSON.stringify({
      externalMessageId: 'wa-gw-scen-h-2',
      senderPhone: '6281234567890',
      type: 'text',
      text: 'esteh itu dari dompet gopay',
    });
    const ts2 = String(Math.floor(Date.now() / 1000));
    const waRes2 = await app.fetch(
      new Request('http://localhost/api/v1/webhooks/wa-gateway', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-WA-Gateway-Timestamp': ts2,
          'X-WA-Gateway-Signature': await signWaGatewayPayload(ts2, waPayload2),
        },
        body: waPayload2,
      }),
      BASE_ENV
    );
    expect(waRes2.status).toBe(200);
    const waJson2 = (await waRes2.json()) as { ok: boolean; reply: string };
    expect(waJson2.ok).toBe(true);
    expect(waJson2.reply).toContain('tidak dicatat ganda');
    expect(waJson2.reply).toContain('GoPay');
    expect(waJson2.reply).not.toMatch(/<\/?(b|i|code|pre)\b/i);
    expect(spies.recordTransaction).not.toHaveBeenCalled();
    expect(spies.updateTransactionAtomic).toHaveBeenCalledTimes(1);
  });
});

function createProductionSqlContractSupabase(initialBalances?: Record<string, number>) {
  const walletState: WalletRecord[] = [
    {
      id: '11111111-1111-4111-8111-111111111101',
      user_id: TEST_USER.id,
      name: 'BCA',
      slug: 'bca',
      type: 'bank',
      initial_balance: initialBalances?.bca ?? 1_000_000,
      current_balance: initialBalances?.bca ?? 1_000_000,
      is_archived: false,
    },
    {
      id: '11111111-1111-4111-8111-111111111102',
      user_id: TEST_USER.id,
      name: 'Tunai',
      slug: 'tunai',
      type: 'cash',
      initial_balance: initialBalances?.tunai ?? 200_000,
      current_balance: initialBalances?.tunai ?? 200_000,
      is_archived: false,
    },
    {
      id: '11111111-1111-4111-8111-111111111103',
      user_id: TEST_USER.id,
      name: 'GoPay',
      slug: 'gopay',
      type: 'ewallet',
      initial_balance: initialBalances?.gopay ?? 300_000,
      current_balance: initialBalances?.gopay ?? 300_000,
      is_archived: false,
    },
  ];

  const categoriesState = [
    {
      id: '22222222-2222-4222-8222-222222222201',
      user_id: null,
      name: 'Makanan & Minuman',
      slug: 'makanan',
      type: 'expense',
      icon: '🍔',
      color: '#F97316',
    },
  ];

  const txRows: Array<{
    id: string;
    user_id: string;
    wallet_id: string;
    category_id: string | null;
    type: 'expense' | 'income';
    amount: number;
    description: string;
    transaction_date: string;
    created_at: string;
    deleted_at: string | null;
    source: string;
    external_message_id: string | null;
  }> = [];

  const chatRows: Array<{
    id: string;
    user_id: string;
    role: 'user' | 'model';
    content: string;
    created_at: string;
  }> = [];

  const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  const selectErrors: Array<{ table: string; code: string; message: string }> = [];

  const makeTableBuilder = (table: string) => {
    let selectedCols = '';
    const eqFilters: Record<string, unknown> = {};
    const inFilters: Record<string, unknown[]> = {};
    let isDeletedNull = false;
    let gteCreatedAt: string | null = null;
    let gteTxDate: string | null = null;
    let ltTxDate: string | null = null;
    let limitCount = 100;

    const executeSelect = () => {
      // Enforce real production PostgREST PGRST201 behavior if any code re-introduces ambiguous wallets embed!
      if (table === 'transactions' && /\bwallets\s*[(!]/i.test(selectedCols)) {
        const err = {
          code: 'PGRST201',
          message:
            "Could not embed because more than one relationship was found for 'transactions' and 'wallets'",
        };
        selectErrors.push({ table, ...err });
        return { data: null, error: err };
      }

      if (table === 'wallets') {
        const rows = walletState.filter((w) => {
          if (eqFilters.id && w.id !== eqFilters.id) return false;
          if (eqFilters.user_id && w.user_id !== eqFilters.user_id) return false;
          if (eqFilters.is_archived === false && w.is_archived) return false;
          return true;
        });
        return { data: rows, error: null };
      }

      if (table === 'categories') {
        const rows = categoriesState.filter((c) => {
          if (eqFilters.id && c.id !== eqFilters.id) return false;
          if (eqFilters.type && c.type !== eqFilters.type) return false;
          return true;
        });
        return { data: rows, error: null };
      }

      if (table === 'transactions') {
        if (
          typeof eqFilters.id === 'string' &&
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            eqFilters.id
          )
        ) {
          return {
            data: null,
            error: { code: '22P02', message: `invalid input syntax for type uuid: "${eqFilters.id}"` },
          };
        }
        const rows = txRows
          .filter((t) => {
            if (eqFilters.id && t.id !== eqFilters.id) return false;
            if (eqFilters.user_id && t.user_id !== eqFilters.user_id) return false;
            if (isDeletedNull && t.deleted_at !== null) return false;
            if (inFilters.type && !inFilters.type.includes(t.type)) return false;
            if (gteCreatedAt && t.created_at < gteCreatedAt) return false;
            if (gteTxDate && t.transaction_date < gteTxDate) return false;
            if (ltTxDate && t.transaction_date >= ltTxDate) return false;
            return true;
          })
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .slice(0, limitCount);
        return { data: rows, error: null };
      }

      if (table === 'chat_messages') {
        const rows = [...chatRows]
          .filter((r) => (!eqFilters.user_id ? true : r.user_id === eqFilters.user_id))
          .reverse()
          .slice(0, limitCount);
        return { data: rows, error: null };
      }

      return { data: [], error: null };
    };

    const chain = {
      select: (cols: string) => {
        selectedCols = cols;
        return chain;
      },
      eq: (col: string, val: unknown) => {
        eqFilters[col] = val;
        return chain;
      },
      neq: () => chain,
      in: (col: string, vals: unknown[]) => {
        inFilters[col] = vals;
        return chain;
      },
      or: () => chain,
      is: (col: string, val: unknown) => {
        if (col === 'deleted_at' && val === null) isDeletedNull = true;
        return chain;
      },
      gte: (col: string, val: unknown) => {
        if (col === 'created_at') gteCreatedAt = String(val);
        if (col === 'transaction_date') gteTxDate = String(val);
        return chain;
      },
      lt: (col: string, val: unknown) => {
        if (col === 'transaction_date') ltTxDate = String(val);
        return chain;
      },
      order: () => chain,
      limit: (n: number) => {
        limitCount = n;
        return chain;
      },
      range: async (from: number, to: number) => {
        const res = executeSelect();
        if (res.error || !Array.isArray(res.data)) return res;
        return { data: res.data.slice(from, to + 1), error: null };
      },
      maybeSingle: async () => {
        if (table === 'app_security_settings') {
          return { data: null, error: null };
        }
        const res = executeSelect();
        if (res.error) return { data: null, error: res.error };
        const first = Array.isArray(res.data) ? (res.data[0] ?? null) : null;
        return { data: first, error: null };
      },
      single: async () => {
        const res = executeSelect();
        if (res.error) return { data: null, error: res.error };
        const first = Array.isArray(res.data) ? (res.data[0] ?? null) : null;
        return first
          ? { data: first, error: null }
          : { data: null, error: { code: 'PGRST116', message: 'Not found' } };
      },
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === 'chat_messages') {
          const items = Array.isArray(payload) ? payload : [payload];
          for (const item of items) {
            chatRows.push({
              id: crypto.randomUUID(),
              user_id: String(item.user_id ?? TEST_USER.id),
              role: (item.role as 'user' | 'model') ?? 'user',
              content: String(item.content ?? ''),
              created_at: new Date().toISOString(),
            });
          }
        }
        return chain;
      },
      upsert: () => chain,
      update: () => chain,
      delete: () => chain,
      then: (
        resolve: (val: { data: unknown[] | null; error: unknown }) => void
      ) => resolve(executeSelect()),
    };
    return chain;
  };

  const supabase = {
    from: vi.fn((table: string) => makeTableBuilder(table)),
    rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
      rpcCalls.push({ fn, params });
      if (fn === 'record_transaction') {
        const wallet = walletState.find(
          (w) => w.id === params.p_wallet_id && w.user_id === params.p_user_id
        );
        if (!wallet) {
          return { data: null, error: { message: 'WALLET_NOT_FOUND' } };
        }
        const amt = Number(params.p_amount);
        const type = params.p_type as 'expense' | 'income';
        wallet.current_balance += type === 'expense' ? -amt : amt;
        const txId = `33333333-3333-4333-8333-${String(txRows.length + 1).padStart(12, '0')}`;
        const nowIso = new Date().toISOString();
        txRows.push({
          id: txId,
          user_id: String(params.p_user_id),
          wallet_id: wallet.id,
          category_id: params.p_category_id ? String(params.p_category_id) : null,
          type,
          amount: amt,
          description: String(params.p_description),
          transaction_date: nowIso,
          created_at: nowIso,
          deleted_at: null,
          source: String(params.p_source ?? 'web'),
          external_message_id: params.p_external_message_id
            ? String(params.p_external_message_id)
            : null,
        });
        const totalBalance = walletState.reduce((s, w) => s + w.current_balance, 0);
        return {
          data: {
            duplicate: false,
            transaction_id: txId,
            wallet_name: wallet.name,
            wallet_balance: wallet.current_balance,
            total_balance: totalBalance,
          },
          error: null,
        };
      }

      if (fn === 'update_transaction_atomic') {
        // Verify exact SQL signature from 030_integrity_and_rpc_hardening.sql
        const requiredKeys = [
          'p_user_id',
          'p_tx_id',
          'p_description',
          'p_amount',
          'p_type',
          'p_category_id',
          'p_wallet_id',
          'p_tx_date',
        ];
        for (const key of requiredKeys) {
          if (!(key in params)) {
            return { data: null, error: { message: `MISSING_RPC_PARAM_${key}` } };
          }
        }

        const tx = txRows.find(
          (t) =>
            t.id === params.p_tx_id &&
            t.user_id === params.p_user_id &&
            t.deleted_at === null
        );
        if (!tx) {
          return { data: null, error: { message: 'TX_NOT_FOUND' } };
        }
        const oldWallet = walletState.find((w) => w.id === tx.wallet_id);
        const newWallet = walletState.find(
          (w) => w.id === params.p_wallet_id && w.user_id === params.p_user_id
        );
        if (!oldWallet || !newWallet) {
          return { data: null, error: { message: 'WALLET_NOT_FOUND' } };
        }

        const newAmt = Number(params.p_amount);
        const newType = params.p_type as 'expense' | 'income';
        oldWallet.current_balance += tx.type === 'expense' ? tx.amount : -tx.amount;
        newWallet.current_balance += newType === 'expense' ? -newAmt : newAmt;
        tx.description = String(params.p_description);
        tx.amount = newAmt;
        tx.type = newType;
        tx.category_id = params.p_category_id
          ? String(params.p_category_id)
          : tx.category_id;
        tx.wallet_id = newWallet.id;

        // Matches 030_integrity_and_rpc_hardening.sql return shape (current_balance!)
        return {
          data: {
            transaction: { ...tx },
            updatedWallets: walletState.map((w) => ({
              id: w.id,
              name: w.name,
              slug: w.slug,
              current_balance: w.current_balance,
            })),
          },
          error: null,
        };
      }

      if (fn === 'claim_idempotency_key') {
        return { data: [{ outcome: 'claimed' }], error: null };
      }
      return { data: null, error: { message: `Unhandled RPC ${fn}` } };
    }),
  };

  return { supabase, walletState, txRows, chatRows, rpcCalls, selectErrors };
}

describe('Production Incident Regression: 3-Turn Nasi Goreng Correction & PGRST201 SQL Contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reproduces 3-turn incident ("nasi goreng 5k" -> "bca" -> "salah maksud saya tunai") with real TransactionService & SQL contract (zero PGRST201, drift = 0, consistent bold across Web & WA)', async () => {
    const db = createProductionSqlContractSupabase({
      bca: 1_000_000,
      tunai: 200_000,
      gopay: 300_000,
    });
    const realTxService = new TransactionService(db.supabase as never);
    const app = createApp();

    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(
      db.supabase as never
    );
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue({
      ...TEST_USER,
      default_wallet_id: db.walletState[0].id,
    });
    vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue({
      ...TEST_USER,
      default_wallet_id: db.walletState[0].id,
    });

    const capturedSystemPrompts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const sysText = String(body.system_instruction?.parts?.[0]?.text ?? '');
        capturedSystemPrompts.push(sysText);

        // Turn 2 ("bca") -> LLM records nasi goreng 5.000 to BCA
        if (!sysText.includes('[TRANSAKSI TERBARU —')) {
          return createGeminiToolResponse('record_transactions', {
            transactions: [
              {
                type: 'expense',
                description: 'nasi goreng',
                amount: 5000,
                wallet_name: 'BCA',
                category: 'Makanan & Minuman',
              },
            ],
          });
        }

        // Turn 3 ("salah maksud saya tunai") -> [TRANSAKSI TERBARU] IS populated with exact UUID!
        const uuidMatch = sysText.match(
          /id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
        );
        return createGeminiToolResponse('update_transaction', {
          transaction_id: uuidMatch?.[1] ?? '',
          wallet_name: 'Tunai',
        });
      })
    );

    const { token } = await signAuthToken(BASE_ENV.APP_AUTH_SECRET!, TEST_USER.id);
    const webPost = async (text: string) =>
      app.fetch(
        new Request('http://localhost/api/v1/web/chat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ text }),
        }),
        BASE_ENV
      );

    // Turn 1: "nasi goreng 5k" -> must clarify wallet using **bold** (no single italic asterisks), 0 DB writes
    const t1 = await webPost('nasi goreng 5k');
    expect(t1.status).toBe(200);
    const t1Body = (await t1.json()) as { messages: Array<{ text: string }> };
    expect(t1Body.messages[0].text).toContain('**nasi goreng Rp5.000**');
    expect(t1Body.messages[0].text).not.toMatch(/(?<!\*)\*(?!\*)/);
    expect(db.txRows.length).toBe(0);

    // Turn 2: "bca" -> records once into BCA (BCA = 995.000)
    const t2 = await webPost('bca');
    expect(t2.status).toBe(200);
    expect(db.txRows.length).toBe(1);
    expect(db.walletState[0].current_balance).toBe(995_000);

    // Turn 3: "salah maksud saya tunai" -> moves atomically BCA (+5.000) -> Tunai (-5.000), total tx stays 1!
    const t3 = await webPost('salah maksud saya tunai');
    expect(t3.status).toBe(200);
    const t3Body = (await t3.json()) as { messages: Array<{ text: string }> };

    expect(db.selectErrors).toEqual([]);
    expect(capturedSystemPrompts[capturedSystemPrompts.length - 1]).toContain(
      '[TRANSAKSI TERBARU'
    );
    expect(capturedSystemPrompts[capturedSystemPrompts.length - 1]).toContain(
      db.txRows[0].id
    );
    expect(db.txRows.length).toBe(1);
    expect(db.txRows[0].wallet_id).toBe(db.walletState[1].id); // Tunai
    expect(db.walletState[0].current_balance).toBe(1_000_000); // BCA restored!
    expect(db.walletState[1].current_balance).toBe(195_000); // Tunai deducted!
    const totalBalance = db.walletState.reduce((s, w) => s + w.current_balance, 0);
    expect(totalBalance).toBe(1_495_000); // Exact 1.500.000 - 5.000 (drift = 0!)

    expect(t3Body.messages[0].text).toContain('**nasi goreng Rp5.000**');
    expect(t3Body.messages[0].text).toContain('**BCA**');
    expect(t3Body.messages[0].text).toContain('**Tunai**');
    expect(t3Body.messages[0].text).toContain('saldo BCA dikembalikan, tidak dicatat ganda');
    expect(t3Body.messages[0].text).not.toContain('RpNaN');

    const updateRpc = db.rpcCalls.find((c) => c.fn === 'update_transaction_atomic');
    expect(updateRpc?.params).toEqual(
      expect.objectContaining({
        p_user_id: TEST_USER.id,
        p_tx_id: db.txRows[0].id,
        p_description: 'nasi goreng',
        p_amount: 5000,
        p_type: 'expense',
        p_wallet_id: db.walletState[1].id,
      })
    );

    // Also verify WA Gateway outputs native WhatsApp *bold* cleanly on the same correction path
    const waPayload = JSON.stringify({
      externalMessageId: 'wa-gw-nasigoreng-fix',
      senderPhone: '6281234567890',
      type: 'text',
      text: 'nasi goreng maksudnya bca',
    });
    const ts = String(Math.floor(Date.now() / 1000));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        createGeminiToolResponse('update_transaction', {
          transaction_id: db.txRows[0].id,
          wallet_name: 'BCA',
        })
      )
    );
    const waRes = await app.fetch(
      new Request('http://localhost/api/v1/webhooks/wa-gateway', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-WA-Gateway-Timestamp': ts,
          'X-WA-Gateway-Signature': await signWaGatewayPayload(ts, waPayload),
        },
        body: waPayload,
      }),
      BASE_ENV
    );
    expect(waRes.status).toBe(200);
    const waJson = (await waRes.json()) as { ok: boolean; reply: string };
    expect(waJson.ok).toBe(true);
    expect(waJson.reply).toContain('*nasi goreng Rp5.000*');
    expect(waJson.reply).toContain('*Tunai*');
    expect(waJson.reply).toContain('*BCA*');
    expect(waJson.reply).not.toContain('**');
    expect(waJson.reply).not.toMatch(/<\/?(b|i|code|pre)\b/i);
    expect(realTxService).toBeDefined();
  });

  it('handles empty/malformed transaction_id on "salah maksud saya tunai" (auto-resolves single fresh tx and flags AMBIGUOUS_TARGET on >= 2)', async () => {
    const db = createProductionSqlContractSupabase({
      bca: 1_000_000,
      tunai: 200_000,
      gopay: 300_000,
    });
    const realTxService = new TransactionService(db.supabase as never);

    await realTxService.recordTransaction({
      userId: TEST_USER.id,
      walletId: db.walletState[0].id, // BCA
      categoryId: '22222222-2222-4222-8222-222222222201',
      type: 'expense',
      amount: 5000,
      description: 'nasi goreng',
      source: 'web',
    });

    // 1. LLM sends malformed non-UUID transaction_id -> safely resolves single recent tx without 22P02 DB crash
    const outcomeSingle = await executeAgentTool({
      fnName: 'update_transaction',
      fnArgs: {
        transaction_id: 'not-a-uuid',
        wallet_name: 'Tunai',
      },
      rawUserText: 'salah maksud saya tunai',
      user: TEST_USER,
      wallets: db.walletState,
      activeDraft: null,
      externalMessageId: 'fix-malformed-id',
      timeZone: 'Asia/Jakarta',
      txService: realTxService,
    });

    expect(outcomeSingle.mutated).toBe(true);
    expect(outcomeSingle.shortCircuit?.plainText).toContain('**Tunai**');
    expect(db.walletState[0].current_balance).toBe(1_000_000);
    expect(db.walletState[1].current_balance).toBe(195_000);

    // 2. Now user has 2 distinct recent transactions -> generic "salah maksud saya gopay" with empty id must return AMBIGUOUS_TARGET
    await realTxService.recordTransaction({
      userId: TEST_USER.id,
      walletId: db.walletState[0].id, // BCA
      categoryId: '22222222-2222-4222-8222-222222222201',
      type: 'expense',
      amount: 18000,
      description: 'es kopi',
      source: 'web',
    });

    const outcomeAmbiguous = await executeAgentTool({
      fnName: 'update_transaction',
      fnArgs: {
        transaction_id: '',
        wallet_name: 'GoPay',
      },
      rawUserText: 'salah maksud saya gopay',
      user: TEST_USER,
      wallets: db.walletState,
      activeDraft: null,
      externalMessageId: 'fix-ambiguous',
      timeZone: 'Asia/Jakarta',
      txService: realTxService,
    });

    expect(outcomeAmbiguous.mutated).toBeFalsy();
    expect(outcomeAmbiguous.responsePayload).toMatchObject({
      ok: false,
      error: 'AMBIGUOUS_TARGET',
      needs_clarification: true,
    });
    const ambPayload = outcomeAmbiguous.responsePayload as {
      candidates?: Array<unknown>;
    };
    expect(ambPayload.candidates?.length).toBe(2);
  });

  it('handles parallel [update_transaction, query_financial_data] multi-tool response 1:1 without PGRST201 or status Error', async () => {
    const db = createProductionSqlContractSupabase({
      bca: 1_000_000,
      tunai: 200_000,
      gopay: 300_000,
    });
    const realTxService = new TransactionService(db.supabase as never);
    const txRec = await realTxService.recordTransaction({
      userId: TEST_USER.id,
      walletId: db.walletState[0].id,
      categoryId: '22222222-2222-4222-8222-222222222201',
      type: 'expense',
      amount: 5000,
      description: 'nasi goreng',
      source: 'web',
    });

    let callCount = 0;
    const sentSecondTurnBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        callCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (callCount === 1) {
          // Simulates Gemini returning BOTH update_transaction (referencing stale UUID so it returns TX_NOT_FOUND) AND query_financial_data together
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: {
                          name: 'update_transaction',
                          args: {
                            transaction_id: '99999999-9999-4999-8999-999999999999',
                            wallet_name: 'Tunai',
                          },
                        },
                      },
                      {
                        functionCall: {
                          name: 'query_financial_data',
                          args: { period: 'today', search_keyword: 'nasi goreng' },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        sentSecondTurnBodies.push(body);
        return createGeminiToolResponse('update_transaction', {
          transaction_id: txRec.transaction_id,
          wallet_name: 'Tunai',
        });
      })
    );

    // Clear recentTransactions only for first check? Wait: to test 2-tool iteration even with fresh fallback,
    // use a second tx so stale UUID triggers AMBIGUOUS_TARGET + query_financial_data returns real match!
    await realTxService.recordTransaction({
      userId: TEST_USER.id,
      walletId: db.walletState[0].id,
      categoryId: '22222222-2222-4222-8222-222222222201',
      type: 'expense',
      amount: 15000,
      description: 'bakso',
      source: 'web',
    });

    const res = asAgentOk(
      await runAiAgent({
        env: BASE_ENV,
        user: TEST_USER,
        text: 'salah maksud saya tunai',
        externalMessageId: 'multi-tool-incident',
        txService: realTxService,
        historyOverride: [],
      })
    );

    expect(db.selectErrors).toEqual([]);
    expect(callCount).toBe(2);
    expect(res.toolCalls).toEqual([
      'update_transaction',
      'query_financial_data',
      'update_transaction',
    ]);
    expect(res.plainText).toContain('**Tunai**');

    // Verify 1:1 functionResponse parts sent to Gemini on turn 2
    const lastUserContent = (
      sentSecondTurnBodies[0].contents as Array<{
        role: string;
        parts: Array<{ functionResponse?: { name: string } }>;
      }>
    ).slice(-1)[0];
    expect(lastUserContent.role).toBe('user');
    expect(lastUserContent.parts.map((p) => p.functionResponse?.name)).toEqual([
      'update_transaction',
      'query_financial_data',
    ]);
  });

  it('logs diagnostic fields safely on real runtime exception and prevents BotOrchestrator from masking it as parse_error', async () => {
    const db = createProductionSqlContractSupabase();
    const realTxService = new TransactionService(db.supabase as never);
    const errorLogSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Force an unexpected synchronous throw inside getUserWallets AFTER LLM request starts?
    // Simulate unexpected exception during persist/getUserWallets mid-run (outside per-tool catch):
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        createGeminiToolResponse('query_financial_data', { period: 'today' })
      )
    );
    vi.spyOn(realTxService, 'queryFinancialData').mockRejectedValue(
      new Error('DB crash with Bearer secret-jwt-token-123 and key=AIzaSyDummySecretValue123456')
    );

    // Direct executeAgentTool test shows query_financial_data wraps DB error gracefully:
    const wrappedTool = await executeAgentTool({
      fnName: 'query_financial_data',
      fnArgs: { period: 'today' },
      rawUserText: 'cek hari ini',
      user: TEST_USER,
      wallets: db.walletState,
      activeDraft: null,
      externalMessageId: 'err-wrap-1',
      timeZone: 'Asia/Jakarta',
      txService: realTxService,
    });
    expect(wrappedTool.responsePayload).toMatchObject({
      ok: false,
      error: 'QUERY_FINANCIAL_DATA_FAILED',
    });

    // Now force an outer exception inside runAiAgent (`getUserWallets` rejecting inside context_load)
    // and verify BotOrchestrator does NOT lie "format pesan belum dikenali"!
    vi.spyOn(realTxService, 'getUserWallets').mockRejectedValue(
      new Error('Unexpected Bearer top-secret-token failure on wallets')
    );

    const orchestrator = new BotOrchestrator(realTxService);
    const botOut = asReply(
      await orchestrator.processMessage({
        user: TEST_USER,
        text: 'salah maksud saya tunai',
        source: 'web',
        externalMessageId: 'bot-err-mask-check',
        env: BASE_ENV,
      })
    );

    expect(botOut.text).not.toContain('format pesan belum dikenali');
    expect(botOut.text).toContain('Saldo belum berubah');
    expect(errorLogSpy).toHaveBeenCalledWith(
      '[ai-agent]',
      expect.objectContaining({
        phase: 'context_load',
        errorName: 'Error',
        errorMessage: expect.stringContaining('Bearer [REDACTED]'),
      })
    );
  });
});
