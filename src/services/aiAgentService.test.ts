import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CategoryRecord, PendingReceiptRecord, UserRecord, WalletRecord } from '../types/domain';
import { buildAgentSystemInstruction, runAiAgent } from './aiAgentService';
import { BotOrchestrator } from './botOrchestrator';
import { isSelfReference } from './receiptOcrService';
import { type FinancialQueryRow, TransactionService, aggregateFinancialRows } from './transactionService';

const USER: UserRecord = {
  id: 'u-1',
  phone_number: '6285236020003',
  telegram_chat_id: 1743116200,
  full_name: 'Owner',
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
    current_balance: 2000000,
    is_archived: false,
  },
];

const EXPENSE_CATS: CategoryRecord[] = [
  {
    id: 'c-makanan',
    user_id: null,
    name: 'Makanan & Minuman',
    slug: 'makanan',
    type: 'expense',
    icon: '🍔',
    color: '#F97316',
  },
];

const HOT_SLICE_DRAFT: PendingReceiptRecord = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  user_id: 'u-1',
  external_message_id: 'tg_555',
  merchant: 'Hot Slice Pizza',
  description: 'Hot Slice Pizza',
  amount: 392000,
  type: 'expense',
  category_id: 'c-makanan',
  wallet_id: 'w-bca',
  occurred_at: '2026-11-20T05:00:00.000Z',
  items_json: [
    { name: 'Pie Smoked Beef', qty: 1, unit_price: 260000, subtotal: 260000 },
    { name: 'Slice White Creamy', qty: 2, unit_price: 30000, subtotal: 60000 },
    { name: 'Soda 1 - Coke BESAR', qty: 2, unit_price: 18182, subtotal: 36364 },
  ],
  payment_hint: null,
  status: 'awaiting_split',
  created_at: '2026-11-20T05:00:00.000Z',
  expires_at: '2026-11-21T05:00:00.000Z',
};

function createMockTxService(overrides: Partial<TransactionService> = {}): TransactionService {
  return {
    getClient: () => ({}),
    getUserWallets: vi.fn().mockResolvedValue(WALLETS),
    getCategoriesByType: vi.fn().mockResolvedValue(EXPENSE_CATS),
    listUnpaidReceivables: vi.fn().mockResolvedValue([]),
    getActiveReceiptDraft: vi.fn().mockResolvedValue(HOT_SLICE_DRAFT),
    updatePendingReceiptStatus: vi.fn().mockResolvedValue({
      ...HOT_SLICE_DRAFT,
      status: 'split_ready',
    }),
    ...overrides,
  } as unknown as TransactionService;
}

describe('Full AI Agent Service', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('omits thinkingConfig and responseMimeType on lite model when tools are sent', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Halo! Ada yang bisa dibantu?' }] } },
          ],
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-3.5-flash-lite',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo',
      externalMessageId: 'tg_1_1',
      txService: createMockTxService(),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    const reqBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(reqBody.tools?.[0]?.functionDeclarations).toHaveLength(19);
    expect(reqBody.generationConfig).toEqual({
      maxOutputTokens: 2048,
    });
    expect(reqBody.generationConfig.temperature).toBeUndefined();
    expect(reqBody.generationConfig.topP).toBeUndefined();
    expect(reqBody.generationConfig.thinkingConfig).toBeUndefined();
    expect(reqBody.generationConfig.responseMimeType).toBeUndefined();
  });

  it('handles multi-turn Hot Slice Pizza split bill (Turn 1 clarification -> Turn 2 complete Rp392.000)', async () => {
    const txService = createMockTxService();

    const fetchTurn1 = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'apply_split_bill',
                        args: {
                          draft_id: HOT_SLICE_DRAFT.id,
                          mode: 'by_item',
                          assignments: [
                            {
                              person_name: 'Saya',
                              is_self: true,
                              items: [
                                { item_index: 2, qty: 2 },
                                { item_index: 1, qty: 1, share_ratio: 0.5 },
                              ],
                            },
                            {
                              person_name: 'Hakim',
                              is_self: false,
                              items: [{ item_index: 1, qty: 1, share_ratio: 0.5 }],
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
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: '2x Soda 1 - Coke BESAR (Rp36.364) belum dibagi nih. Mau dibagi ke siapa?',
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    vi.stubGlobal('fetch', fetchTurn1);

    const turn1Res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-3.5-flash-lite',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'saya 2 slice, pie dibagi 2 dengan hakim',
      externalMessageId: 'tg_1_10',
      txService,
      historyOverride: [],
    });

    expect(turn1Res.status).toBe('ok');
    if (turn1Res.status !== 'ok') return;
    expect(turn1Res.plainText).toContain('Soda');
    expect(turn1Res.replyMarkup).toBeUndefined();

    const secondFetchBody = JSON.parse(fetchTurn1.mock.calls[1][1].body as string);
    const fnRespPart = secondFetchBody.contents[secondFetchBody.contents.length - 1].parts[0];
    expect(fnRespPart.functionResponse.response.result.status).toBe('needs_clarification');
    expect(fnRespPart.functionResponse.response.result.code).toBe('UNASSIGNED_ITEMS');

    const fetchTurn2 = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'apply_split_bill',
                      args: {
                        draft_id: HOT_SLICE_DRAFT.id,
                        mode: 'by_item',
                        assignments: [
                          {
                            person_name: 'Saya',
                            is_self: true,
                            items: [
                              { item_index: 2, qty: 2 },
                              { item_index: 1, qty: 1, share_ratio: 0.5 },
                              { item_index: 3, qty: 1 },
                            ],
                          },
                          {
                            person_name: 'Hakim',
                            is_self: false,
                            items: [
                              { item_index: 1, qty: 1, share_ratio: 0.5 },
                              { item_index: 3, qty: 1 },
                            ],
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
    vi.stubGlobal('fetch', fetchTurn2);

    const turn2Res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-3.5-flash-lite',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'sodanya masing-masing 1',
      externalMessageId: 'tg_1_11',
      txService,
      historyOverride: [
        { role: 'user', content: 'saya 2 slice, pie dibagi 2 dengan hakim' },
        { role: 'model', content: turn1Res.plainText },
      ],
    });

    expect(turn2Res.status).toBe('ok');
    if (turn2Res.status !== 'ok') return;
    expect(turn2Res.htmlText).toContain('Rp229.000');
    expect(turn2Res.htmlText).toContain('Rp163.000');
    expect(turn2Res.htmlText).toContain('Rp392.000');
    expect(turn2Res.replyMarkup?.inline_keyboard[0][0].callback_data).toBe(
      `rss:${HOT_SLICE_DRAFT.id}`
    );
  });

  it('falls back seamlessly to local messageParser when AI provider returns HTTP 500', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 500 } }), { status: 500 })
    );
    vi.stubGlobal('fetch', fetchMock);

    const recordSpy = vi.fn().mockResolvedValue({
      duplicate: false,
      transaction_id: 'tx-fallback-1',
      wallet_name: 'BCA',
      wallet_balance: 1982000,
      total_balance: 1982000,
    });

    const txService = {
      ...createMockTxService(),
      getAwaitingSplitReceipt: vi.fn().mockResolvedValue(null),
      resolveWallet: vi.fn().mockResolvedValue({
        wallet: WALLETS[0],
        availableWallets: WALLETS,
      }),
      resolveCategory: vi.fn().mockResolvedValue(EXPENSE_CATS[0]),
      recordTransaction: recordSpy,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(txService);
    const result = await orchestrator.processMessage({
      user: USER,
      text: 'kopi 18k bca',
      source: 'telegram',
      externalMessageId: 'tg_1_20',
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-3.5-flash-lite',
      },
    });

    expect(result.kind).toBe('reply');
    if (result.kind !== 'reply') return;
    expect(result.transactionRecorded).toBe(true);
    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 18000,
        description: 'kopi',
      })
    );
  });
});

describe('aggregateFinancialRows (query_financial_data)', () => {
  it('strictly excludes talangan, pelunasan, transfer, and adjustment from expense/income totals', () => {
    const rows: FinancialQueryRow[] = [
      {
        id: '1',
        type: 'expense',
        amount: 50000,
        description: 'Kopi',
        transaction_date: '2026-11-20T05:00:00Z',
        wallet_name: 'BCA',
        wallet_slug: 'bca',
        category_name: 'Makanan',
        category_slug: 'makanan',
        category_icon: '🍔',
      },
      {
        id: '2',
        type: 'income',
        amount: 5000000,
        description: 'Gaji',
        transaction_date: '2026-11-20T05:00:00Z',
        wallet_name: 'BCA',
        wallet_slug: 'bca',
        category_name: 'Gaji',
        category_slug: 'gaji',
        category_icon: '💼',
      },
      {
        id: '3',
        type: 'talangan',
        amount: 163000,
        description: 'Talangan Pizza',
        transaction_date: '2026-11-20T05:00:00Z',
        wallet_name: 'BCA',
        wallet_slug: 'bca',
        category_name: 'Lainnya',
        category_slug: 'lainnya',
        category_icon: '📌',
      },
      {
        id: '4',
        type: 'pelunasan',
        amount: 163000,
        description: 'Pelunasan Hakim',
        transaction_date: '2026-11-20T05:00:00Z',
        wallet_name: 'BCA',
        wallet_slug: 'bca',
        category_name: 'Pemasukan Lain',
        category_slug: 'lainnya-in',
        category_icon: '💰',
      },
      {
        id: '5',
        type: 'transfer',
        amount: 200000,
        description: 'Transfer BCA -> GoPay',
        transaction_date: '2026-11-20T05:00:00Z',
        wallet_name: 'BCA',
        wallet_slug: 'bca',
        category_name: 'Lainnya',
        category_slug: 'lainnya',
        category_icon: '📌',
      },
      {
        id: '6',
        type: 'adjustment',
        amount: 25000,
        description: 'Rekonsiliasi saldo',
        transaction_date: '2026-11-20T05:00:00Z',
        wallet_name: 'BCA',
        wallet_slug: 'bca',
        category_name: 'Lainnya',
        category_slug: 'lainnya',
        category_icon: '📌',
      },
    ];

    const summary = aggregateFinancialRows(rows, {
      periodLabel: 'bulan ini',
      startIso: '2026-11-01T00:00:00Z',
      endIso: '2026-11-20T23:59:59Z',
    });

    expect(summary.total_expense).toBe(50000);
    expect(summary.total_income).toBe(5000000);
    expect(summary.net_cashflow).toBe(4950000);
    expect(summary.expense_by_category).toEqual([
      { category: 'Makanan', icon: '🍔', total: 50000 },
    ]);
  });
});

describe('Dual-Model & Auto-Fallback (AI_AGENT_MODEL -> AI_FALLBACK_MODEL)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends thinkingLevel: "low" on gemini-3.8-flash and omits responseMimeType', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Halo dari 3.8!' }] } },
          ],
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-3.8-flash',
        AI_FALLBACK_MODEL: 'gemini-flash-lite-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo',
      externalMessageId: 'tg_1_30',
      txService: createMockTxService(),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-3.8-flash:generateContent');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 2048,
      thinkingConfig: { thinkingLevel: 'low' },
    });
    expect(body.generationConfig.temperature).toBeUndefined();
    expect(body.generationConfig.topP).toBeUndefined();
    expect(body.generationConfig.responseMimeType).toBeUndefined();
  });

  it('sends thinkingLevel: "low" on gemini-4-hydrogen without deprecated sampling params or responseMimeType', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Halo dari 4 Hydrogen!' }] } },
          ],
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-4-hydrogen',
        AI_FALLBACK_MODEL: 'gemini-3.8-flash',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo',
      externalMessageId: 'tg_1_30_h4',
      txService: createMockTxService(),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-4-hydrogen:generateContent');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 2048,
      thinkingConfig: { thinkingLevel: 'low' },
    });
    expect(body.generationConfig.temperature).toBeUndefined();
    expect(body.generationConfig.topP).toBeUndefined();
    expect(body.generationConfig.responseMimeType).toBeUndefined();
  });

  it('auto-fallbacks to AI_FALLBACK_MODEL on HTTP 429 and logs fallback triggered', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 429 } }), { status: 429 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              { content: { role: 'model', parts: [{ text: 'Berhasil lewat fallback!' }] } },
            ],
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => { });

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-3.8-flash',
        AI_FALLBACK_MODEL: 'gemini-flash-lite-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo',
      externalMessageId: 'tg_1_31',
      txService: createMockTxService(),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.plainText).toBe('Berhasil lewat fallback!');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-3.8-flash:generateContent');
    expect(fetchMock.mock.calls[1][0]).toContain('/models/gemini-flash-lite-latest:generateContent');

    const fallbackBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(fallbackBody.generationConfig.thinkingConfig).toBeUndefined();

    expect(logSpy).toHaveBeenCalledWith(
      '[ai-agent] fallback triggered',
      expect.objectContaining({
        provider: 'google',
        from: 'gemini-3.8-flash',
        to: 'gemini-flash-lite-latest',
        reason: 'http_429',
      })
    );
  });

  it('auto-fallbacks to AI_FALLBACK_MODEL on timeout', async () => {
    const timeoutErr = new Error('The operation timed out');
    timeoutErr.name = 'TimeoutError';

    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(timeoutErr)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              { content: { role: 'model', parts: [{ text: 'Fallback setelah timeout!' }] } },
            ],
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-3.8-flash',
        AI_FALLBACK_MODEL: 'gemini-flash-lite-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo',
      externalMessageId: 'tg_1_32',
      txService: createMockTxService(),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.plainText).toBe('Fallback setelah timeout!');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('User Identity ("Syamsu Huda" / "Bos") & Self References', () => {
  it('injects botName Monetra, userFullName Syamsu Huda and nickname Bos into systemInstruction', () => {
    const instruction = buildAgentSystemInstruction({
      now: new Date('2026-11-20T05:00:00.000Z'),
      timeZone: 'Asia/Jakarta',
      wallets: WALLETS,
      expenseCategories: EXPENSE_CATS,
      incomeCategories: [],
      receivables: [],
      activeDraft: null,
      botName: 'Monetra',
      userFullName: 'Syamsu Huda',
      userNickname: 'Bos',
    });

    expect(instruction).toContain('Monetra');
    expect(instruction).toContain('Syamsu Huda');
    expect(instruction).toContain('Bos');
    expect(instruction).toContain('hindari kata sapaan "Anda", "Kamu", "Kak", atau "Bro"');
  });

  it('recognizes bos, syamsu, and huda as self references for split bill', () => {
    expect(isSelfReference('bos')).toBe(true);
    expect(isSelfReference('Syamsu')).toBe(true);
    expect(isSelfReference('HUDA')).toBe(true);
    expect(isSelfReference('saya')).toBe(true);
    expect(isSelfReference('Hakim')).toBe(false);
  });
});

describe('AI Agent Resilience (503/502/504 Retry + Fallback Chain & Non-Retry on 400)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('retries primary model once on HTTP 503 then falls back to gemini-flash-latest and succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }), {
          status: 503,
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }), {
          status: 503,
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              { content: { role: 'model', parts: [{ text: 'Halo Bos, berhasil via cadangan!' }] } },
            ],
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);
    const sleepCalls: number[] = [];
    vi.spyOn(console, 'warn').mockImplementation(() => { });
    vi.spyOn(console, 'log').mockImplementation(() => { });

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo monetra',
      externalMessageId: 'web_retry_503',
      txService: createMockTxService(),
      historyOverride: [],
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.plainText).toBe('Halo Bos, berhasil via cadangan!');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-flash-lite-latest:generateContent');
    expect(fetchMock.mock.calls[1][0]).toContain('/models/gemini-flash-lite-latest:generateContent');
    expect(fetchMock.mock.calls[2][0]).toContain('/models/gemini-flash-latest:generateContent');
    expect(sleepCalls).toHaveLength(1);
    expect(sleepCalls[0]).toBeGreaterThanOrEqual(600);
    expect(sleepCalls[0]).toBeLessThanOrEqual(900);
  });

  it('does NOT retry or fallback on HTTP 400 Bad Request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 400, message: 'Invalid argument' } }), {
        status: 400,
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const sleepSpy = vi.fn(async () => { });
    vi.spyOn(console, 'warn').mockImplementation(() => { });

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo',
      externalMessageId: 'web_400',
      txService: createMockTxService(),
      historyOverride: [],
      sleepFn: sleepSpy,
    });

    expect(res).toEqual({
      status: 'fallback',
      reason: 'http_400',
      transientUnavailable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleepSpy).not.toHaveBeenCalled();
  });

  it('falls back through gemini-flash-lite-latest (503) -> gemini-flash-latest (503) -> gemini-3.8-flash (200) and succeeds', async () => {
    const unavailable503 = () =>
      new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }), {
        status: 503,
      });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(unavailable503()) // gemini-flash-lite-latest attempt 1
      .mockResolvedValueOnce(unavailable503()) // gemini-flash-lite-latest retry
      .mockResolvedValueOnce(unavailable503()) // gemini-flash-latest
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              { content: { role: 'model', parts: [{ text: 'Berhasil lewat gemini-3.8-flash!' }] } },
            ],
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => { });
    vi.spyOn(console, 'log').mockImplementation(() => { });

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo monetra',
      externalMessageId: 'web_3_model_fallback',
      txService: createMockTxService(),
      historyOverride: [],
      sleepFn: async () => { },
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.plainText).toBe('Berhasil lewat gemini-3.8-flash!');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2][0]).toContain('/models/gemini-flash-latest:generateContent');
    expect(fetchMock.mock.calls[3][0]).toContain('/models/gemini-3.8-flash:generateContent');
  });

  it('anti-error-masking: prioritizes 503 over trailing 404 in AI Agent fallback chain', async () => {
    const unavailable503 = () =>
      new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }), {
        status: 503,
      });
    const notFound404 = () =>
      new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND' } }), {
        status: 404,
      });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(unavailable503()) // gemini-flash-lite-latest attempt 1
      .mockResolvedValueOnce(unavailable503()) // gemini-flash-lite-latest retry
      .mockResolvedValueOnce(unavailable503()) // gemini-flash-latest
      .mockResolvedValueOnce(notFound404()); // gemini-3.8-flash -> 404
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => { });
    vi.spyOn(console, 'warn').mockImplementation(() => { });
    vi.spyOn(console, 'log').mockImplementation(() => { });

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo monetra',
      externalMessageId: 'web_503_masked_by_404',
      txService: createMockTxService(),
      historyOverride: [],
      sleepFn: async () => { },
    });

    expect(res).toEqual({
      status: 'fallback',
      reason: 'http_503',
      transientUnavailable: true,
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-resilience] deprecated or unknown model (404)',
      { model: 'gemini-3.8-flash' }
    );
  });

  it('does NOT retry same model on 404 but proceeds to next fallback model and honors GEMINI_FALLBACK_MODELS override', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND' } }), {
          status: 404,
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              { content: { role: 'model', parts: [{ text: 'Fallback kustom sukses!' }] } },
            ],
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);
    const sleepSpy = vi.fn(async () => { });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => { });
    vi.spyOn(console, 'log').mockImplementation(() => { });

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-deprecated-test',
        GEMINI_FALLBACK_MODELS: 'gemini-custom-override-1, gemini-custom-override-2',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo monetra',
      externalMessageId: 'web_404_custom_override',
      txService: createMockTxService(),
      historyOverride: [],
      sleepFn: sleepSpy,
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.plainText).toBe('Fallback kustom sukses!');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-deprecated-test:generateContent');
    expect(fetchMock.mock.calls[1][0]).toContain('/models/gemini-custom-override-1:generateContent');
    expect(sleepSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-resilience] deprecated or unknown model (404)',
      { model: 'gemini-deprecated-test' }
    );
  });

  it('cuts off Gemini fallback chain when geminiChainBudgetMs is exhausted and switches immediately to OpenRouter fallback', async () => {
    let fakeNow = 1_000;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        // Simulate first Gemini model consuming 21.5s of the 22s Gemini chain budget
        fakeNow += 21_500;
        return new Response(
          JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }),
          { status: 503 }
        );
      }
      if (String(url).includes('openrouter.ai')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Halo Bos, ini balasan cepat dari OpenRouter fallback!',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { });
    vi.spyOn(console, 'log').mockImplementation(() => { });

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'sk-or-test',
        FALLBACK_AI_TEXT_MODEL: 'qwen/qwen3-32b:free',
        FALLBACK_AI_PROVIDER_NAME: 'openrouter',
      },
      user: USER,
      text: 'halo monetra',
      externalMessageId: 'web_budget_cutoff_1',
      txService: createMockTxService(),
      historyOverride: [],
      sleepFn: async () => { },
      geminiChainBudgetMs: 22_000,
      externalFallbackBudgetMs: 18_000,
      nowFn: () => fakeNow,
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.plainText).toContain('OpenRouter fallback');

    // Only 1 Gemini attempt (skipped retry & remaining Gemini fallback models due to budget) + 1 OpenRouter attempt
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u.includes('generativelanguage.googleapis.com'))).toHaveLength(1);
    expect(urls.filter((u) => u.includes('openrouter.ai'))).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(
      '[ai-agent] gemini chain budget exceeded',
      expect.objectContaining({
        budgetMs: 22_000,
        hasExternalFallback: true,
      })
    );
  });
});

describe('Recurring Bills AI Agent & Anti-Ambiguity Guardrails (Gemini + OpenAI parity)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const BILL_SPOTIFY_ID = '55555555-5555-4555-8555-555555555551';
  const BILL_VPS_ID = '55555555-5555-4555-8555-555555555552';

  function createRecurringBillsTxService(rpcMock: ReturnType<typeof vi.fn>) {
    const billsRows = [
      {
        id: BILL_SPOTIFY_ID,
        user_id: USER.id,
        name: 'Spotify',
        amount: 55000,
        category_id: 'c-makanan',
        default_wallet_id: 'w-bca',
        interval_months: 1,
        due_day: 16,
        next_due_date: '2026-05-16',
        reminder_days_before: [1, 0],
        is_active: true,
        notes: null,
        created_at: '2026-04-01T00:00:00.000Z',
        updated_at: '2026-04-01T00:00:00.000Z',
      },
      {
        id: BILL_VPS_ID,
        user_id: USER.id,
        name: 'Sewa VPS',
        amount: 150000,
        category_id: 'c-makanan',
        default_wallet_id: 'w-bca',
        interval_months: 3,
        due_day: 20,
        next_due_date: '2026-05-20',
        reminder_days_before: [7, 1, 0],
        is_active: true,
        notes: null,
        created_at: '2026-04-01T00:00:00.000Z',
        updated_at: '2026-04-01T00:00:00.000Z',
      },
    ];

    const fakeSupabase = {
      rpc: rpcMock,
      from: (table: string) => {
        if (table === 'recurring_bills') {
          const chain = {
            select: () => chain,
            eq: () => chain,
            order: () => chain,
            then: (resolve: (val: unknown) => void) =>
              resolve({ data: billsRows, error: null }),
          };
          return chain;
        }
        if (table === 'wallets') {
          return {
            select: () => ({
              eq: async () => ({
                data: WALLETS.map((w) => ({ id: w.id, name: w.name })),
                error: null,
              }),
            }),
          };
        }
        if (table === 'categories') {
          return {
            select: () => ({
              or: async () => ({
                data: EXPENSE_CATS.map((c) => ({ id: c.id, name: c.name })),
                error: null,
              }),
            }),
          };
        }
        return {
          select: () => {
            const fallbackChain = {
              eq: () => fallbackChain,
              order: () => fallbackChain,
              limit: async () => ({ data: [], error: null }),
              maybeSingle: async () => ({ data: null, error: null }),
              then: (resolve: (val: unknown) => void) =>
                resolve({ data: [], error: null }),
            };
            return fallbackChain;
          },
          insert: async () => ({ data: null, error: null }),
          update: () => ({
            eq: async () => ({ data: null, error: null }),
          }),
        };
      },
    };

    return createMockTxService({
      getClient: () => fakeSupabase as never,
      getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
    });
  }

  it('pays recurring bill atomically with actual amount variance when user names bill explicitly', async () => {
    const rpcMock = vi.fn().mockResolvedValue({
      data: {
        payment_id: 'pay-1',
        transaction_id: 'tx-1',
        bill_id: BILL_VPS_ID,
        bill_name: 'Sewa VPS',
        cycle_due_date: '2026-05-20',
        next_due_date: '2026-08-20',
        paid_date: '2026-05-15',
        amount_paid: 165000,
        wallet_id: 'w-bca',
        wallet_name: 'BCA',
        wallet_balance: 1835000,
        total_balance: 1835000,
        transaction_date: '2026-05-15T05:00:00.000Z',
      },
      error: null,
    });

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
                      name: 'pay_recurring_bill',
                      args: {
                        bill_name: 'Sewa VPS',
                        wallet_name: 'BCA',
                        actual_amount: 165000,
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

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-4-hydrogen',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'sudah bayar tagihan vps 165rb pakai bca',
      externalMessageId: 'wa_bill_pay_1',
      source: 'whatsapp',
      txService: createRecurringBillsTxService(rpcMock),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.toolCalls).toContain('pay_recurring_bill');
    expect(rpcMock).toHaveBeenCalledWith(
      'pay_recurring_bill_atomic',
      expect.objectContaining({
        p_bill_id: BILL_VPS_ID,
        p_wallet_id: 'w-bca',
        p_actual_amount: 165000,
        p_source: 'whatsapp',
      })
    );
    expect(res.plainText).toContain('Sewa VPS');
    expect(res.plainText).toContain('Rp165.000');
    expect(res.plainText).toContain('Rp1.835.000');
  });

  it('resolves recurring bill 1:1 when user replies "sudah bayar" directly to a reminder message', async () => {
    const rpcMock = vi.fn().mockResolvedValue({
      data: {
        payment_id: 'pay-2',
        transaction_id: 'tx-2',
        bill_id: BILL_SPOTIFY_ID,
        bill_name: 'Spotify',
        cycle_due_date: '2026-05-16',
        next_due_date: '2026-06-16',
        paid_date: '2026-05-15',
        amount_paid: 55000,
        wallet_id: 'w-bca',
        wallet_name: 'BCA',
        wallet_balance: 1945000,
        total_balance: 1945000,
        transaction_date: '2026-05-15T05:00:00.000Z',
      },
      error: null,
    });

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
                      name: 'pay_recurring_bill',
                      args: {
                        bill_name: 'Spotify',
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

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-4-hydrogen',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'sudah bayar',
      replyTarget: {
        id: 'msg-reminder-1',
        role: 'model',
        content:
          '🔔 *Pengingat Tagihan — Spotify*\n\n• Nominal estimasi: *Rp55.000*\n• Jatuh tempo: *Besok* (16 Mei 2026)',
        created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        image_path: null,
        receipt_memory: null,
      },
      externalMessageId: 'wa_bill_reply_1',
      source: 'whatsapp',
      txService: createRecurringBillsTxService(rpcMock),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.toolCalls).toContain('pay_recurring_bill');
    expect(rpcMock).toHaveBeenCalledWith(
      'pay_recurring_bill_atomic',
      expect.objectContaining({ p_bill_id: BILL_SPOTIFY_ID, p_wallet_id: 'w-bca' })
    );
    expect(res.plainText).toContain('Spotify');
  });

  it('BLOCKS ambiguous "sudah bayar" without bill name or reminder reply (0 RPC call) and asks for clarification', async () => {
    const rpcMock = vi.fn();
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
                      name: 'pay_recurring_bill',
                      args: {
                        bill_id: BILL_SPOTIFY_ID,
                        bill_name: 'Spotify',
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

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-4-hydrogen',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'sudah bayar',
      externalMessageId: 'wa_bill_ambig_1',
      source: 'whatsapp',
      txService: createRecurringBillsTxService(rpcMock),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.plainText).toContain('Spotify');
    expect(res.plainText).toContain('Sewa VPS');
  });

  it('enforces the exact same anti-ambiguity & pay_recurring_bill guardrails on OpenAI-compatible fallback', async () => {
    const rpcMock = vi.fn();
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }),
          { status: 503 }
        );
      }
      if (String(url).includes('openrouter.ai')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_bill_1',
                      type: 'function',
                      function: {
                        name: 'pay_recurring_bill',
                        arguments: JSON.stringify({
                          bill_id: BILL_SPOTIFY_ID,
                          bill_name: 'Spotify',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-4-hydrogen',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'sk-or-test',
        FALLBACK_AI_TEXT_MODEL: 'qwen/qwen3-32b:free',
        FALLBACK_AI_PROVIDER_NAME: 'openrouter',
      },
      user: USER,
      text: 'oke sudah',
      externalMessageId: 'wa_bill_openrouter_ambig',
      source: 'whatsapp',
      txService: createRecurringBillsTxService(rpcMock),
      historyOverride: [],
      sleepFn: async () => {},
      geminiChainBudgetMs: 1,
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.plainText).toContain('Spotify');
    expect(res.plainText).toContain('Sewa VPS');
  });

  it('rejects INSUFFICIENT_BALANCE on pay_recurring_bill with shortfall message and zero mutation', async () => {
    const rpcMock = vi.fn().mockResolvedValue({
      data: null,
      error: {
        message:
          'INSUFFICIENT_BALANCE|wallet=BCA|current=10000|required=55000|shortfall=45000|op=outflow',
      },
    });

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
                      name: 'pay_recurring_bill',
                      args: {
                        bill_name: 'Spotify',
                        wallet_name: 'BCA',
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

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-4-hydrogen',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'sudah bayar tagihan spotify pakai bca',
      externalMessageId: 'wa_bill_low_bal',
      source: 'whatsapp',
      txService: createRecurringBillsTxService(rpcMock),
      historyOverride: [],
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.plainText).toMatch(/tidak cukup|belum cukup|saldo/i);
    expect(res.plainText).toContain('Rp45.000');
  });
});
