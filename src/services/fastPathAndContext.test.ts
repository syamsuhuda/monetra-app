import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseNaturalBalanceQuery } from '../parser/messageParser';
import type { UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';
import * as aiAgentModule from './aiAgentService';
import { sanitizeHistoryForAgent, sanitizeMathFormatting } from './aiAgentService';
import { BotOrchestrator } from './botOrchestrator';
import * as chatHistoryModule from './chatHistoryService';
import {
  AI_CONTEXT_MAX_MESSAGES,
  appendConversationTurn,
  getRecentHistory,
  prepareAiContextHistory,
} from './chatHistoryService';
import type { TransactionService } from './transactionService';

const USER: UserRecord = {
  id: 'u-1',
  phone_number: '6285236020003',
  telegram_chat_id: 1743116200,
  full_name: 'Syamsu Huda',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const WALLETS: WalletRecord[] = [
  {
    id: 'w-bca',
    user_id: 'u-1',
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 2000000,
    current_balance: 1500000,
    is_archived: false,
  },
  {
    id: 'w-gopay',
    user_id: 'u-1',
    name: 'GoPay',
    slug: 'gopay',
    type: 'ewallet',
    initial_balance: 500000,
    current_balance: 250000,
    is_archived: false,
  },
];

const AGENT_ENV: Pick<
  Env,
  | 'AI_API_KEY'
  | 'AI_PROVIDER'
  | 'AI_AGENT_MODEL'
  | 'AI_VISION_MODEL'
  | 'AI_FALLBACK_MODEL'
  | 'BOT_NAME'
  | 'USER_FULL_NAME'
  | 'USER_NICKNAME'
> = {
  AI_API_KEY: 'test-ai-key',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
};

describe('Consistent Fast-Path Commands & AI Context Window', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('routes "saldo", "Cek saldo", and "💰 Saldo" to the exact same fast-path with 0 AI calls and identical output', async () => {
    const aiSpy = vi.spyOn(aiAgentModule, 'runAiAgent');
    const mockTxService = {
      getUserWallets: vi.fn().mockResolvedValue(WALLETS),
      getPeriodSummary: vi.fn().mockResolvedValue({
        total_income: 5000000,
        total_expense: 350000,
        net_cashflow: 4650000,
        tx_count: 4,
        recent_transactions: [],
      }),
      listUnpaidReceivables: vi.fn().mockResolvedValue([]),
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);

    const variants = ['saldo', 'Cek saldo', '💰 Saldo', '  info saldo! '];
    const outputs: string[] = [];

    for (let i = 0; i < variants.length; i++) {
      const res = await orchestrator.processMessage({
        user: USER,
        text: variants[i],
        source: 'web',
        externalMessageId: `web_fast_${i}`,
        env: AGENT_ENV,
      });
      expect(res.kind).toBe('reply');
      if (res.kind === 'reply') {
        expect(res.event.type).toBe('balance');
        outputs.push(res.text);
      }
    }

    expect(aiSpy).not.toHaveBeenCalled();
    expect(new Set(outputs).size).toBe(1);

    // Verify balance wording uses clear everyday phrasing without jargon
    expect(outputs[0]).toContain('Saldo Dompet Saat Ini');
    expect(outputs[0]).toContain('\n\n');

    // Also verify ringkasan, rekap, pinjaman, /piutang, bantuan, and /help bypass AI consistently
    const rekapVariants = ['rekap', 'ringkasan', '📊 Rekap', 'bulan ini'];
    const rekapOutputs: string[] = [];
    for (let i = 0; i < rekapVariants.length; i++) {
      const res = await orchestrator.processMessage({
        user: USER,
        text: rekapVariants[i],
        source: 'web',
        externalMessageId: `web_rekap_${i}`,
        env: AGENT_ENV,
      });
      expect(res.kind).toBe('reply');
      if (res.kind === 'reply') {
        expect(res.event.type).toBe('summary');
        expect(res.text).toContain('Pemasukan');
        expect(res.text).toContain('Pengeluaran');
        expect(res.text).toContain('Selisih:');
        rekapOutputs.push(res.text);
      }
    }
    expect(new Set(rekapOutputs).size).toBe(1);

    const loanVariants = ['pinjaman', 'piutang', '/piutang', '🤝 Piutang'];
    const loanOutputs: string[] = [];
    for (let i = 0; i < loanVariants.length; i++) {
      const piutangRes = await orchestrator.processMessage({
        user: USER,
        text: loanVariants[i],
        source: 'web',
        externalMessageId: `web_piutang_${i}`,
        env: AGENT_ENV,
      });
      expect(piutangRes.kind).toBe('reply');
      if (piutangRes.kind === 'reply') {
        expect(piutangRes.event.type).toBe('receivables_list');
        loanOutputs.push(piutangRes.text);
      }
    }
    expect(new Set(loanOutputs).size).toBe(1);

    const helpVariants = ['bantuan', 'help', '/help', '❓ Help'];
    const helpOutputs: string[] = [];
    for (let i = 0; i < helpVariants.length; i++) {
      const helpRes = await orchestrator.processMessage({
        user: USER,
        text: helpVariants[i],
        source: 'web',
        externalMessageId: `web_help_${i}`,
        env: AGENT_ENV,
      });
      expect(helpRes.kind).toBe('reply');
      if (helpRes.kind === 'reply') {
        expect(helpRes.event.type).toBe('help');
        helpOutputs.push(helpRes.text);
      }
    }
    expect(new Set(helpOutputs).size).toBe(1);

    expect(aiSpy).not.toHaveBeenCalled();
  });

  it('retains full session history beyond 30 minutes and >6 messages (up to 30 messages) without time cutoff', async () => {
    const now = Date.UTC(2026, 10, 20, 8, 30, 0);
    const entries = Array.from({ length: 12 }).map((_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'model') as 'user' | 'model',
      content: `pesan sesi #${idx + 1}`,
      // Spans 2 hours ago up to 10 minutes ago
      created_at: new Date(now - (120 - idx * 10) * 60 * 1000).toISOString(),
    }));

    expect(AI_CONTEXT_MAX_MESSAGES).toBe(30);
    const prepared = prepareAiContextHistory(entries);
    expect(prepared).toHaveLength(12);
    expect(prepared[0].content).toBe('pesan sesi #1');
    expect(prepared[11].content).toBe('pesan sesi #12');

    // Verify getRecentHistory queries without a 30-minute gte cutoff and defaults limit to 30
    const limitMock = vi.fn().mockResolvedValue({
      data: [...entries].reverse(),
      error: null,
    });
    const orderMock = vi.fn().mockReturnValue({ limit: limitMock });
    const eqMock = vi.fn().mockReturnValue({ order: orderMock });
    const selectMock = vi.fn().mockReturnValue({ eq: eqMock });
    const fromMock = vi.fn().mockReturnValue({ select: selectMock });

    const dbHistory = await getRecentHistory({ from: fromMock } as never, 'u-1');

    expect(limitMock).toHaveBeenCalledWith(30);
    expect(dbHistory).toHaveLength(12);
    expect(dbHistory[0].content).toBe('pesan sesi #1');
    expect(dbHistory[11].content).toBe('pesan sesi #12');
  });

  it('fast-paths "sepatu 3 juta seabank" locally with 0 AI calls and prevents AI duplicate history replay', async () => {
    const aiSpy = vi.spyOn(aiAgentModule, 'runAiAgent');
    const seabank: WalletRecord = {
      id: 'w-seabank',
      user_id: 'u-1',
      name: 'SeaBank',
      slug: 'seabank',
      type: 'bank',
      initial_balance: 5000000,
      current_balance: 5000000,
      is_archived: false,
    };

    const recordSpy = vi.fn().mockResolvedValue({
      duplicate: false,
      transaction_id: 'tx-sepatu-1',
      wallet_name: 'SeaBank',
      wallet_balance: 2000000,
      total_balance: 3750000,
    });

    const mockTxService = {
      getAwaitingSplitReceipt: vi.fn().mockResolvedValue(null),
      resolveWallet: vi.fn().mockResolvedValue({
        wallet: seabank,
        availableWallets: [...WALLETS, seabank],
      }),
      resolveCategory: vi.fn().mockResolvedValue({
        id: 'c-belanja',
        user_id: null,
        name: 'Belanja',
        slug: 'belanja',
        type: 'expense',
        icon: '🛒',
        color: '#EC4899',
      }),
      recordTransaction: recordSpy,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const res = await orchestrator.processMessage({
      user: USER,
      text: 'sepatu 3 juta seabank',
      source: 'web',
      externalMessageId: 'web_sepatu_1',
      env: AGENT_ENV,
    });

    expect(aiSpy).not.toHaveBeenCalled();
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 3000000,
        description: 'sepatu',
        walletId: 'w-seabank',
      })
    );
    expect(res.kind).toBe('reply');
    if (res.kind === 'reply') {
      expect(res.transactionRecorded).toBe(true);
      expect(res.text).toContain('Rp3.000.000');
      expect(res.text).toContain('SeaBank');
    }

    // Verify sanitizeHistoryForAgent tags completed transactions while preserving context details (e.g. wallet name)
    const sanitized = sanitizeHistoryForAgent(
      [
        { role: 'user', content: 'kopi 20k seabank' },
        { role: 'model', content: 'Tercatat Kopi Rp20.000 (Makanan & Minuman, SeaBank).' },
      ],
      'beli kado ibu 250rb pakai dompet yang sama'
    );
    expect(sanitized[1].content).toContain('[SUDAH TERCATAT - JANGAN CATAT ULANG]');
    expect(sanitized[1].content).toContain('SeaBank');

    const sysInstruction = aiAgentModule.buildAgentSystemInstruction({
      now: new Date(),
      timeZone: 'Asia/Jakarta',
      wallets: WALLETS,
      expenseCategories: [],
      incomeCategories: [],
      receivables: [],
      activeDraft: null,
    });
    expect(sysInstruction).toContain('NOL HALUSINASI DATA KEUANGAN');
    expect(sysInstruction).toContain('ANTI-DUPLIKASI MUTLAK');
  });

  it('formats batch transaction reply with itemized breakdown, total amount, and Undo Batch button', async () => {
    const seabank: WalletRecord = {
      id: 'w-seabank',
      user_id: 'u-1',
      name: 'SeaBank',
      slug: 'seabank',
      type: 'bank',
      initial_balance: 5000000,
      current_balance: 5000000,
      is_archived: false,
    };

    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendMessage').mockResolvedValue();

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'record_transactions',
                      args: {
                        transactions: [
                          {
                            type: 'expense',
                            description: 'Sepatu',
                            amount: 3000000,
                            wallet_name: 'seabank',
                            category_name: 'Belanja',
                          },
                          {
                            type: 'expense',
                            description: 'Kopi',
                            amount: 20000,
                            wallet_name: 'seabank',
                            category_name: 'Makanan & Minuman',
                          },
                        ],
                      },
                    },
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

    const recordSpy = vi.fn().mockResolvedValue({
      duplicate: false,
      transaction_id: 'tx-b1',
      wallet_name: 'SeaBank',
      wallet_balance: 1980000,
      total_balance: 1980000,
    });

    const mockTxService = {
      getClient: () => ({}),
      getUserWallets: vi.fn().mockResolvedValue([seabank]),
      getCategoriesByType: vi.fn().mockResolvedValue([
        {
          id: 'c-belanja',
          user_id: null,
          name: 'Belanja',
          slug: 'belanja',
          type: 'expense',
          icon: '🛒',
          color: '#EC4899',
        },
        {
          id: 'c-makanan',
          user_id: null,
          name: 'Makanan & Minuman',
          slug: 'makanan',
          type: 'expense',
          icon: '🍔',
          color: '#F97316',
        },
      ]),
      resolveCategory: vi.fn(async (_uid, _type, catName) => ({
        id: catName === 'Belanja' ? 'c-belanja' : 'c-makanan',
        user_id: null,
        name: catName === 'Belanja' ? 'Belanja' : 'Makanan & Minuman',
        slug: catName === 'Belanja' ? 'belanja' : 'makanan',
        type: 'expense',
        icon: catName === 'Belanja' ? '🛒' : '🍔',
        color: '#EC4899',
      })),
      recordTransaction: recordSpy,
      listUnpaidReceivables: vi.fn().mockResolvedValue([]),
      getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
    } as unknown as TransactionService;

    const result = await aiAgentModule.runAiAgent({
      env: { ...AGENT_ENV, DEFAULT_TIMEZONE: 'Asia/Jakarta' },
      user: USER,
      text: 'tadi beli sepatu 3 juta dan kopi 20 ribu pakai seabank',
      externalMessageId: 'web_batch_abc',
      txService: mockTxService,
    });

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.plainText).toBe(
      [
        '📦 **2 Catatan Tersimpan**',
        '',
        '• Sepatu — Rp3.000.000 (Belanja, SeaBank)',
        '• Kopi — Rp20.000 (Makanan & Minuman, SeaBank)',
        '',
        'Total: **Rp3.020.000**',
      ].join('\n')
    );
    expect(result.replyMarkup?.inline_keyboard[0][0]).toEqual({
      text: '❌ Batalkan Semua',
      callback_data: 'ub:web_batch_abc',
    });
  });

  it('sanitizeMathFormatting converts LaTeX math to plain text while preserving currency', () => {
    expect(sanitizeMathFormatting('$45 \\times 34 = 1.530$, Bos!')).toBe(
      '45 × 34 = 1.530, Bos!'
    );
    expect(sanitizeMathFormatting('$\\frac{100}{4} = 25$')).toBe('100/4 = 25');
    expect(sanitizeMathFormatting('$$50 \\div 2 = 25$$')).toBe('50 ÷ 2 = 25');
    expect(sanitizeMathFormatting('Harga kopi $10 dan teh $20, total Rp450.000.')).toBe(
      'Harga kopi $10 dan teh $20, total Rp450.000.'
    );
  });

  it('/reset clears chat_messages, cancels pending sessions, and leaves AI context empty ([]) on next message', async () => {
    const storedMessages: Array<{
      user_id: string;
      role: 'user' | 'model';
      content: string;
      created_at: string;
    }> = [
      {
        user_id: USER.id,
        role: 'user',
        content: 'halo',
        created_at: new Date().toISOString(),
      },
      {
        user_id: USER.id,
        role: 'model',
        content: 'Halo Bos!',
        created_at: new Date().toISOString(),
      },
    ];
    const pendingReceipts = [{ user_id: USER.id, status: 'awaiting_split' }];
    const pendingAdjustments = [{ user_id: USER.id, status: 'pending' }];

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'chat_messages') {
          return {
            delete: () => ({
              eq: async (_col: string, val: string) => {
                for (let i = storedMessages.length - 1; i >= 0; i--) {
                  if (storedMessages[i].user_id === val) storedMessages.splice(i, 1);
                }
                return { error: null };
              },
            }),
            select: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({
                    data: [...storedMessages].reverse(),
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'pending_receipts') {
          return {
            update: (patch: { status: string }) => ({
              eq: (_c: string, uid: string) => ({
                in: async (_c2: string, statuses: string[]) => {
                  for (const r of pendingReceipts) {
                    if (r.user_id === uid && statuses.includes(r.status)) {
                      r.status = patch.status;
                    }
                  }
                  return { error: null };
                },
              }),
            }),
          };
        }
        return {
          update: (patch: { status: string }) => ({
            eq: (_c: string, uid: string) => ({
              eq: async (_c2: string, status: string) => {
                for (const a of pendingAdjustments) {
                  if (a.user_id === uid && a.status === status) {
                    a.status = patch.status;
                  }
                }
                return { error: null };
              },
            }),
          }),
        };
      }),
    };

    const mockTxService = {
      getClient: () => mockSupabase,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const resetRes = await orchestrator.processMessage({
      user: USER,
      text: '/reset',
      source: 'web',
      externalMessageId: 'web_reset_1',
      env: AGENT_ENV,
    });

    expect(resetRes.kind).toBe('reply');
    if (resetRes.kind === 'reply') {
      expect(resetRes.event.type).toBe('reset_history');
    }
    expect(storedMessages).toHaveLength(0);
    expect(pendingReceipts[0].status).toBe('cancelled');
    expect(pendingAdjustments[0].status).toBe('cancelled');

    const nextHistory = await getRecentHistory(mockSupabase as never, USER.id);
    expect(nextHistory).toEqual([]);
  });

  it('appendConversationTurn always stores user.created_at strictly earlier than model.created_at', async () => {
    let insertedRows: Array<{ role: string; created_at: string }> = [];
    const mockSupabase = {
      from: vi.fn(() => ({
        insert: async (rows: Array<{ role: string; created_at: string }>) => {
          insertedRows = rows;
          return { error: null };
        },
      })),
    };

    await appendConversationTurn(
      mockSupabase as never,
      USER.id,
      '45x83',
      '45 × 83 = 3.735, Bos.'
    );

    expect(insertedRows).toHaveLength(2);
    expect(insertedRows[0].role).toBe('user');
    expect(insertedRows[1].role).toBe('model');
    expect(Date.parse(insertedRows[0].created_at)).toBeLessThan(
      Date.parse(insertedRows[1].created_at)
    );
  });

  it('routes "dikasih uang saku orang tua 5 juta tunai" to AI Agent as income (+5.000.000 Tunai), never local expense fast-path', async () => {
    const walletsWithCash: WalletRecord[] = [
      ...WALLETS,
      {
        id: 'w-tunai',
        user_id: 'u-1',
        name: 'Tunai',
        slug: 'tunai',
        type: 'cash',
        initial_balance: 0,
        current_balance: 0,
        is_archived: false,
      },
    ];

    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    const recordCalls: Array<{ type: string; amount: number; walletId: string }> = [];
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'record_transactions',
                      args: {
                        transactions: [
                          {
                            type: 'income',
                            description: 'Uang saku dari orang tua',
                            amount: 5000000,
                            wallet_name: 'Tunai',
                            category_name: 'Bonus & Hadiah',
                          },
                        ],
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
    );
    vi.stubGlobal('fetch', fetchMock);

    const mockTxService = {
      getClient: () => ({}),
      getSupabaseClient: () => null,
      getUserWallets: vi.fn().mockResolvedValue(walletsWithCash),
      getCategoriesByType: vi.fn().mockImplementation(async (_uid: string, type: 'expense' | 'income') =>
        type === 'income'
          ? [{ id: 'c-bonus', user_id: null, name: 'Bonus & Hadiah', slug: 'bonus-hadiah', type: 'income', icon: '🎁', color: null }]
          : [{ id: 'c-lainnya', user_id: null, name: 'Lainnya', slug: 'lainnya', type: 'expense', icon: '📌', color: null }]
      ),
      listUnpaidReceivables: vi.fn().mockResolvedValue([]),
      getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
      getAwaitingSplitReceipt: vi.fn().mockResolvedValue(null),
      resolveCategory: vi.fn().mockResolvedValue({
        id: 'c-bonus',
        user_id: null,
        name: 'Bonus & Hadiah',
        slug: 'bonus-hadiah',
        type: 'income',
        icon: '🎁',
        color: null,
      }),
      recordTransaction: vi.fn().mockImplementation(async (args: { type: string; amount: number; walletId: string }) => {
        recordCalls.push({ type: args.type, amount: args.amount, walletId: args.walletId });
        return {
          duplicate: false,
          transaction_id: 'tx-income-1',
          wallet_name: 'Tunai',
          wallet_balance: 5000000,
          total_balance: 6750000,
        };
      }),
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const res = await orchestrator.processMessage({
      user: USER,
      text: 'dikasih uang saku orang tua 5 juta tunai',
      source: 'web',
      externalMessageId: 'web_pocket_money_1',
      env: AGENT_ENV,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recordCalls).toEqual([
      { type: 'income', amount: 5000000, walletId: 'w-tunai' },
    ]);
    expect(res.kind).toBe('reply');
    if (res.kind === 'reply') {
      expect(res.persistedByAgent).toBe(true);
      expect(res.htmlText).toContain('Pemasukan Tercatat');
      expect(res.htmlText).not.toContain('Pengeluaran Tercatat');
    }
  });

  it('routes "ngasih adik 200k tunai" to AI Agent and records as expense (-200.000 Tunai)', async () => {
    const walletsWithCash: WalletRecord[] = [
      ...WALLETS,
      {
        id: 'w-tunai',
        user_id: 'u-1',
        name: 'Tunai',
        slug: 'tunai',
        type: 'cash',
        initial_balance: 1000000,
        current_balance: 1000000,
        is_archived: false,
      },
    ];

    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    const recordCalls: Array<{ type: string; amount: number; walletId: string }> = [];
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'record_transactions',
                      args: {
                        transactions: [
                          {
                            type: 'expense',
                            description: 'Ngasih adik',
                            amount: 200000,
                            wallet_name: 'Tunai',
                            category: 'Lainnya',
                          },
                        ],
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
    );
    vi.stubGlobal('fetch', fetchMock);

    const mockTxService = {
      getClient: () => ({}),
      getSupabaseClient: () => null,
      getUserWallets: vi.fn().mockResolvedValue(walletsWithCash),
      getCategoriesByType: vi.fn().mockResolvedValue([
        { id: 'c-lainnya', user_id: null, name: 'Lainnya', slug: 'lainnya', type: 'expense', icon: '📌', color: null },
      ]),
      listUnpaidReceivables: vi.fn().mockResolvedValue([]),
      getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
      getAwaitingSplitReceipt: vi.fn().mockResolvedValue(null),
      resolveCategory: vi.fn().mockResolvedValue({
        id: 'c-lainnya',
        user_id: null,
        name: 'Lainnya',
        slug: 'lainnya',
        type: 'expense',
        icon: '📌',
        color: null,
      }),
      recordTransaction: vi.fn().mockImplementation(async (args: { type: string; amount: number; walletId: string }) => {
        recordCalls.push({ type: args.type, amount: args.amount, walletId: args.walletId });
        return {
          duplicate: false,
          transaction_id: 'tx-exp-1',
          wallet_name: 'Tunai',
          wallet_balance: 800000,
          total_balance: 2550000,
        };
      }),
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const res = await orchestrator.processMessage({
      user: USER,
      text: 'ngasih adik 200k tunai',
      source: 'web',
      externalMessageId: 'web_give_1',
      env: AGENT_ENV,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recordCalls).toEqual([
      { type: 'expense', amount: 200000, walletId: 'w-tunai' },
    ]);
    expect(res.kind).toBe('reply');
    if (res.kind === 'reply') {
      expect(res.persistedByAgent).toBe(true);
      expect(res.htmlText).toContain('Pengeluaran Tercatat');
    }
  });

  it('keeps "kopi 20k seabank" on local fast-path as expense (-20.000 SeaBank) with "Total Uang di Dompet"', async () => {
    const seabankWallet: WalletRecord = {
      id: 'w-seabank',
      user_id: 'u-1',
      name: 'SeaBank',
      slug: 'seabank',
      type: 'bank',
      initial_balance: 500000,
      current_balance: 500000,
      is_archived: false,
    };

    const aiSpy = vi.spyOn(aiAgentModule, 'runAiAgent');
    const recordCalls: Array<{ type: string; amount: number; walletId: string }> = [];

    const mockTxService = {
      getClient: () => ({}),
      getSupabaseClient: () => null,
      getAwaitingSplitReceipt: vi.fn().mockResolvedValue(null),
      resolveWallet: vi.fn().mockResolvedValue({
        wallet: seabankWallet,
        availableWallets: [seabankWallet],
      }),
      resolveCategory: vi.fn().mockResolvedValue({
        id: 'c-food',
        user_id: null,
        name: 'Makanan & Minuman',
        slug: 'makanan-minuman',
        type: 'expense',
        icon: '🍔',
        color: null,
      }),
      recordTransaction: vi.fn().mockImplementation(async (args: { type: string; amount: number; walletId: string }) => {
        recordCalls.push({ type: args.type, amount: args.amount, walletId: args.walletId });
        return {
          duplicate: false,
          transaction_id: 'tx-fast-kopi',
          wallet_name: 'SeaBank',
          wallet_balance: 480000,
          total_balance: 480000,
        };
      }),
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const res = await orchestrator.processMessage({
      user: USER,
      text: 'kopi 20k seabank',
      source: 'web',
      externalMessageId: 'web_fast_kopi_1',
      env: AGENT_ENV,
    });

    expect(aiSpy).not.toHaveBeenCalled();
    expect(recordCalls).toEqual([
      { type: 'expense', amount: 20000, walletId: 'w-seabank' },
    ]);
    expect(res.kind).toBe('reply');
    if (res.kind === 'reply') {
      expect(res.text).toContain('Pengeluaran Tercatat');
      expect(res.text).toContain('Total saldo dompet');
      expect(res.text).not.toContain('Total Semua Dompet');
    }
  });

  it('keeps pure "saldo" / "saldo BCA" fast-path while routing natural balance disputes to AI Agent', async () => {
    // 1. Parser-level checks: natural complaints/disputes must return null
    expect(parseNaturalBalanceQuery('saldo saya salah, cek lagi')).toBeNull();
    expect(parseNaturalBalanceQuery('kok saldo BCA beda ya')).toBeNull();
    expect(parseNaturalBalanceQuery('saldo kayaknya kurang nih')).toBeNull();
    expect(parseNaturalBalanceQuery('saldo bca tidak sesuai')).toBeNull();
    expect(parseNaturalBalanceQuery('saldo bca gak cocok')).toBeNull();

    // Pure balance queries remain supported
    expect(parseNaturalBalanceQuery('saldo BCA')).toEqual({
      kind: 'balance_query',
      walletQuery: 'bca',
    });
    expect(parseNaturalBalanceQuery('cek saldo dong')).toEqual({
      kind: 'balance_query',
      walletQuery: null,
    });

    const mockTxService = {
      getClient: () => ({}),
      getUserWallets: vi.fn().mockResolvedValue(WALLETS),
      getAwaitingSplitReceipt: vi.fn().mockResolvedValue(null),
    } as unknown as TransactionService;

    const aiSpy = vi.spyOn(aiAgentModule, 'runAiAgent').mockResolvedValue({
      status: 'ok',
      plainText: 'Dompet mana yang terasa berbeda, Bos? Mau dicek catatan terakhir atau cocokkan saldo?',
      htmlText: 'Dompet mana yang terasa berbeda, Bos? Mau dicek catatan terakhir atau cocokkan saldo?',
      toolCalls: [],
    });

    const orchestrator = new BotOrchestrator(mockTxService);

    // 2. Pure "saldo" and "saldo BCA" stay fast-path (0 AI calls)
    const fastAll = await orchestrator.processMessage({
      user: USER,
      text: 'saldo',
      source: 'web',
      externalMessageId: 'web_bal_1',
      env: AGENT_ENV,
    });
    expect(aiSpy).not.toHaveBeenCalled();
    expect(fastAll.kind).toBe('reply');
    if (fastAll.kind === 'reply') {
      expect(fastAll.text).toContain('BCA');
    }

    const fastBca = await orchestrator.processMessage({
      user: USER,
      text: 'saldo BCA',
      source: 'web',
      externalMessageId: 'web_bal_2',
      env: AGENT_ENV,
    });
    expect(aiSpy).not.toHaveBeenCalled();
    expect(fastBca.kind).toBe('reply');
    if (fastBca.kind === 'reply') {
      expect(fastBca.text).toContain('Saldo BCA Saat Ini');
      expect(fastBca.text).not.toContain('tidak ditemukan');
    }

    // 3. Natural complaints/disputes must fall through to AI Agent (NEVER "Dompet ... tidak ditemukan")
    const naturalDisputes = [
      'saldo saya salah, cek lagi',
      'kok saldo BCA beda ya',
      'saldo kayaknya kurang nih',
      'cek saldo rekening utama kemarin',
      'saldo tabungan rahasia',
    ];

    for (let i = 0; i < naturalDisputes.length; i++) {
      aiSpy.mockClear();
      const res = await orchestrator.processMessage({
        user: USER,
        text: naturalDisputes[i],
        source: 'web',
        externalMessageId: `web_bal_dispute_${i}`,
        env: AGENT_ENV,
      });

      expect(aiSpy).toHaveBeenCalledTimes(1);
      expect(res.kind).toBe('reply');
      if (res.kind === 'reply') {
        expect(res.text).not.toMatch(/Dompet ".*" tidak ditemukan/i);
        expect(res.text).toContain('Dompet mana yang terasa berbeda');
      }
    }

    // 4. Verify AI system prompt includes natural balance-dispute guidance + zero-hallucination guardrail
    const sysInstruction = aiAgentModule.buildAgentSystemInstruction({
      now: new Date(),
      timeZone: 'Asia/Jakarta',
      wallets: WALLETS,
      expenseCategories: [],
      incomeCategories: [],
      receivables: [],
      activeDraft: null,
    });
    expect(sysInstruction).toContain('BANTAHAN, KERAGUAN & CHAT NATURAL SEHARI-HARI');
    expect(sysInstruction).toContain('NOL HALUSINASI DATA KEUANGAN');
  });
});
