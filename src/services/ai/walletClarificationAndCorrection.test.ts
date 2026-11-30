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
