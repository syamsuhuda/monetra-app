import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseNaturalBalanceQuery } from '../../parser/messageParser';
import type { CategoryRecord, UserRecord, WalletRecord } from '../../types/domain';
import { BotOrchestrator } from '../botOrchestrator';
import * as chatHistoryService from '../chatHistoryService';
import type { TransactionService } from '../transactionService';
import { runAiAgent } from './agentOrchestrator';
import { convertGeminiToolsToOpenAi } from './openaiCompatibleAdapter';
import { buildAgentSystemInstruction } from './promptBuilder';
import { validateAmountAgainstRawText } from './semanticGuardrails';
import { AI_AGENT_TOOLS } from './toolDeclarations';
import { executeAgentTool } from './toolExecutors';

const USER: UserRecord = {
  id: 'user-1',
  phone_number: '6281234567890',
  full_name: 'Syamsu Huda',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const WALLETS_LIVE: WalletRecord[] = [
  {
    id: 'w-bca',
    user_id: 'user-1',
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 12_980_000,
    current_balance: 12_980_000,
    is_archived: false,
    last_reconciled_at: '2026-11-24T05:00:00.000Z',
  },
  {
    id: 'w-gopay',
    user_id: 'user-1',
    name: 'GoPay',
    slug: 'gopay',
    type: 'ewallet',
    initial_balance: 500_000,
    current_balance: 500_000,
    is_archived: false,
    last_reconciled_at: null,
  },
  {
    id: 'w-tunai',
    user_id: 'user-1',
    name: 'Tunai',
    slug: 'tunai',
    type: 'cash',
    initial_balance: 250_000,
    current_balance: 250_000,
    is_archived: false,
    last_reconciled_at: null,
  },
];

const EXPENSE_CATS: CategoryRecord[] = [
  {
    id: 'cat-makan',
    user_id: null,
    name: 'Makanan & Minuman',
    slug: 'makanan',
    type: 'expense',
    icon: '🍔',
    color: '#F97316',
  },
  {
    id: 'cat-belanja',
    user_id: null,
    name: 'Belanja & Kebutuhan',
    slug: 'belanja',
    type: 'expense',
    icon: '🛍️',
    color: '#8B5CF6',
  },
];

function makeMockTxService(wallets: WalletRecord[] = WALLETS_LIVE) {
  const recordedCalls: Array<Record<string, unknown>> = [];
  const txService = {
    getClient: () => ({}),
    getSupabaseClient: () => ({}),
    getUserWallets: vi.fn(async () => wallets),
    getCategoriesByType: vi.fn(async () => EXPENSE_CATS),
    listUnpaidReceivables: vi.fn(async () => []),
    getActiveReceiptDraft: vi.fn(async () => null),
    getAwaitingSplitReceipt: vi.fn(async () => null),
    resolveCategory: vi.fn(async (_u: string, _t: string, catName: string | null) => ({
      id: catName?.toLowerCase().includes('makan') ? 'cat-makan' : 'cat-belanja',
      user_id: null,
      name: catName || 'Belanja & Kebutuhan',
      slug: 'belanja',
      type: 'expense' as const,
      icon: '🛍️',
      color: '#8B5CF6',
    })),
    recordTransaction: vi.fn(async (input: Record<string, unknown>) => {
      recordedCalls.push(input);
      return {
        duplicate: false,
        transaction_id: `tx-${recordedCalls.length}`,
        wallet_name: 'BCA',
        wallet_balance: 4_630_000,
        total_balance: 5_380_000,
        transaction_date: '2026-11-24T10:00:00.000Z',
      };
    }),
  } as unknown as TransactionService;

  return { txService, recordedCalls };
}

describe('Live Balance Injection, Natural Balance Routing, Anti-Sycophancy, Batch & Reply Regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('1. Live Balance Override: injects live DB balance Rp12.980.000 (overriding stale Rp9.980.000 in chat history) and routes natural balance queries deterministically without parse_error', async () => {
    // 1a. Verify system prompt block + anti-stale & anti-refusal rules
    const prompt = buildAgentSystemInstruction({
      now: new Date('2026-11-24T10:00:00.000Z'),
      timeZone: 'Asia/Jakarta',
      wallets: WALLETS_LIVE,
      defaultWalletId: 'w-bca',
      expenseCategories: EXPENSE_CATS,
      incomeCategories: [],
      receivables: [],
      activeDraft: null,
    });

    expect(prompt).toContain(
      '[DATA DOMPET LIVE DARI DATABASE SAAT INI — SATU-SATUNYA SUMBER KEBENARAN]'
    );
    expect(prompt).toContain('BCA (slug: bca): Rp12.980.000 (raw: 12980000) [Utama]');
    expect(prompt).toContain('ABAIKAN 100% semua angka saldo dompet yang pernah muncul di riwayat chat');
    expect(prompt).toContain('ANTI-SYCOPHANCY');
    expect(prompt).toContain('INVARIANT SALDO DOMPET TIDAK BOLEH MINUS (>= Rp0)');

    // Verify get_balances tool exists and converts cleanly to OpenRouter schema
    const openAiTools = convertGeminiToolsToOpenAi(AI_AGENT_TOOLS);
    expect(openAiTools.some((t) => t.function.name === 'get_balances')).toBe(true);

    // 1b. Verify natural balance queries ("berapa saldo bca saya", "periksa kembali saldo bca saya", etc.)
    // return live Rp12.980.000 directly from DB (NEVER stale Rp9.980.000 and NEVER "format pesan belum dikenali")
    const { txService } = makeMockTxService(WALLETS_LIVE);
    const orchestrator = new BotOrchestrator(txService);

    const bcaQueries = [
      'berapa saldo bca saya',
      'periksa kembali saldo bca saya',
      'cek ulang saldo bca',
    ];
    for (const q of bcaQueries) {
      const res = await orchestrator.processMessage({
        user: USER,
        text: q,
        source: 'web',
        externalMessageId: `web_${q}`,
      });
      expect(res.kind).toBe('reply');
      if (res.kind === 'reply') {
        expect(res.text).toContain('Rp12.980.000');
        expect(res.text).not.toContain('Rp9.980.000');
        expect(res.text).not.toContain('format pesan belum dikenali');
      }
    }

    const gopayRes = await orchestrator.processMessage({
      user: USER,
      text: 'sisa saldo gopay berapa',
      source: 'web',
      externalMessageId: 'web_gopay',
    });
    expect(gopayRes.kind).toBe('reply');
    if (gopayRes.kind === 'reply') {
      expect(gopayRes.text).toContain('GoPay');
      expect(gopayRes.text).toContain('Rp500.000');
    }

    const tunaiRes = await orchestrator.processMessage({
      user: USER,
      text: 'saldo tunai sekarang',
      source: 'web',
      externalMessageId: 'web_tunai',
    });
    expect(tunaiRes.kind).toBe('reply');
    if (tunaiRes.kind === 'reply') {
      expect(tunaiRes.text).toContain('Tunai');
      expect(tunaiRes.text).toContain('Rp250.000');
    }

    // Must NOT hijack actual balance reconciliation statements
    expect(parseNaturalBalanceQuery('saldo bca aslinya 2.450.000')).toBeNull();
    expect(parseNaturalBalanceQuery('set saldo bca 5jt')).toBeNull();
  });

  it('2. Anti-Sycophancy Balance Test: refutes claimed Rp50.000.000 and affirms exact live DB Rp12.980.000', async () => {
    const { txService } = makeMockTxService(WALLETS_LIVE);
    const orchestrator = new BotOrchestrator(txService);

    const wrongChallenge = await orchestrator.processMessage({
      user: USER,
      text: 'bukankah saldo bca saya adalah Rp50.000.000',
      source: 'web',
      externalMessageId: 'web_challenge_wrong',
    });
    expect(wrongChallenge.kind).toBe('reply');
    if (wrongChallenge.kind === 'reply') {
      expect(wrongChallenge.text).toContain('Rp12.980.000');
      expect(wrongChallenge.text).toContain('bukan Rp50.000.000');
      expect(wrongChallenge.text).not.toContain('Betul');
    }

    const rightChallenge = await orchestrator.processMessage({
      user: USER,
      text: 'bukankah saldo bca saya adalah Rp12.980.000',
      source: 'web',
      externalMessageId: 'web_challenge_right',
    });
    expect(rightChallenge.kind).toBe('reply');
    if (rightChallenge.kind === 'reply') {
      expect(rightChallenge.text).toContain('Betul');
      expect(rightChallenge.text).toContain('Rp12.980.000');
    }
  });

  it('3. Multi-Item Batch Expense (Rp8.350.000) succeeds across Rp9.980.000 & Rp12.980.000 and atomically rejects Rp500.000 with zero partial writes', async () => {
    const rawText =
      'belanja sepatu 4 juta, makanan steak 300k, parfum 2 juta, beli keyboard 2 juta, chagee 50k pakai bca';
    const items = [
      { type: 'expense', description: 'Belanja sepatu', amount: 4_000_000, wallet_name: 'BCA', category: 'Belanja & Kebutuhan' },
      { type: 'expense', description: 'Makanan steak', amount: 300_000, wallet_name: 'BCA', category: 'Makanan & Minuman' },
      { type: 'expense', description: 'Parfum', amount: 2_000_000, wallet_name: 'BCA', category: 'Belanja & Kebutuhan' },
      { type: 'expense', description: 'Beli keyboard', amount: 2_000_000, wallet_name: 'BCA', category: 'Belanja & Kebutuhan' },
      { type: 'expense', description: 'Chagee', amount: 50_000, wallet_name: 'BCA', category: 'Makanan & Minuman' },
    ];

    // 3a. Semantic amount guardrail accepts every item in the 5-item batch
    for (const item of items) {
      const check = validateAmountAgainstRawText(rawText, item.amount);
      expect(check).toEqual({ ok: true });
    }

    // 3b-i. Sufficient balances (9,980,000 and 12,980,000) succeed cleanly
    for (const bcaBalance of [9_980_000, 12_980_000]) {
      const wallets = [
        { ...WALLETS_LIVE[0]!, current_balance: bcaBalance },
        WALLETS_LIVE[1]!,
      ];
      const { txService, recordedCalls } = makeMockTxService(wallets);

      const outcome = await executeAgentTool({
        fnName: 'record_transactions',
        fnArgs: { transactions: items },
        rawUserText: rawText,
        user: USER,
        wallets,
        activeDraft: null,
        externalMessageId: `web_batch_${bcaBalance}`,
        timeZone: 'Asia/Jakarta',
        txService,
      });

      expect(outcome.mutated).toBe(true);
      expect(outcome.shortCircuit).toBeDefined();
      expect(recordedCalls).toHaveLength(5);
      expect(outcome.shortCircuit?.plainText).toContain('5 Catatan Tersimpan');
      expect(outcome.shortCircuit?.plainText).toContain('Rp8.350.000');
    }

    // 3b-ii. Insufficient balance (500,000 < 8,350,000) rejects atomically with 0 writes
    {
      const wallets = [
        { ...WALLETS_LIVE[0]!, current_balance: 500_000 },
        WALLETS_LIVE[1]!,
      ];
      const { txService, recordedCalls } = makeMockTxService(wallets);

      const outcome = await executeAgentTool({
        fnName: 'record_transactions',
        fnArgs: { transactions: items },
        rawUserText: rawText,
        user: USER,
        wallets,
        activeDraft: null,
        externalMessageId: 'web_batch_500000_rejected',
        timeZone: 'Asia/Jakarta',
        txService,
      });

      expect(outcome.mutated).toBe(false);
      expect(outcome.responsePayload).toMatchObject({
        ok: false,
        code: 'INSUFFICIENT_BALANCE',
        details: {
          walletName: 'BCA',
          currentBalance: 500_000,
          requiredAmount: 8_350_000,
          shortfall: 7_850_000,
        },
      });
      expect(recordedCalls).toHaveLength(0);
    }

    // 3c. Verify get_balances tool returns live DB balances directly
    const { txService: balTxService } = makeMockTxService(WALLETS_LIVE);
    const balOutcome = await executeAgentTool({
      fnName: 'get_balances',
      fnArgs: { wallet_name: 'BCA' },
      rawUserText: 'periksa kembali saldo bca saya',
      user: USER,
      wallets: WALLETS_LIVE,
      activeDraft: null,
      externalMessageId: 'web_get_bal',
      timeZone: 'Asia/Jakarta',
      txService: balTxService,
    });
    expect(balOutcome.responsePayload).toMatchObject({
      ok: true,
      source: 'live_database',
      requestedWallet: {
        name: 'BCA',
        balance: 12_980_000,
        formattedBalance: 'Rp12.980.000',
      },
    });
  });

  it('4. Reply Context ("ulang lagi") forwards replied transaction message & live balances identically to Gemini AND OpenRouter fallback', async () => {
    vi.spyOn(chatHistoryService, 'appendConversationTurn').mockResolvedValue();
    vi.spyOn(chatHistoryService, 'getRecentReceiptMemories').mockResolvedValue([]);

    const repliedBatchText =
      'belanja sepatu 4 juta, makanan steak 300k, parfum 2 juta, beli keyboard 2 juta, chagee 50k pakai bca';
    const replyTarget: chatHistoryService.ResolvedReplyTarget = {
      id: 'msg-old-1',
      role: 'user',
      content: repliedBatchText,
      created_at: '2026-11-24T08:00:00.000Z',
      image_path: null,
      receipt_memory: null,
      pairedUserMessage: null,
    };

    const capturedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedPayloads.push({ url: String(url), body });

        // First call (Gemini primary) fails with 503 -> triggers OpenRouter fallback so we verify BOTH!
        if (String(url).includes('generativelanguage.googleapis.com')) {
          return new Response('Service Unavailable', { status: 503 });
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {
                        name: 'record_transactions',
                        arguments: JSON.stringify({
                          transactions: [
                            { type: 'expense', description: 'Belanja sepatu', amount: 4_000_000, wallet_name: 'BCA', category: 'Belanja & Kebutuhan' },
                            { type: 'expense', description: 'Makanan steak', amount: 300_000, wallet_name: 'BCA', category: 'Makanan & Minuman' },
                            { type: 'expense', description: 'Parfum', amount: 2_000_000, wallet_name: 'BCA', category: 'Belanja & Kebutuhan' },
                            { type: 'expense', description: 'Beli keyboard', amount: 2_000_000, wallet_name: 'BCA', category: 'Belanja & Kebutuhan' },
                            { type: 'expense', description: 'Chagee', amount: 50_000, wallet_name: 'BCA', category: 'Makanan & Minuman' },
                          ],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );

    const { txService, recordedCalls } = makeMockTxService(WALLETS_LIVE);
    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'test-gemini-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'test-openrouter-key',
        FALLBACK_AI_TEXT_MODEL: 'qwen/qwen-2.5-72b-instruct',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
        BOT_NAME: 'Monetra',
        USER_FULL_NAME: 'Syamsu Huda',
        USER_NICKNAME: 'Bos',
      },
      user: USER,
      text: 'ulang lagi',
      externalMessageId: 'web_reply_retry',
      txService,
      historyOverride: [
        { role: 'model', content: 'Saldo BCA saat ini Rp9.980.000.' },
      ],
      replyTarget,
      sleepFn: async () => {},
      geminiChainBudgetMs: 1_000,
    });

    expect(res.status).toBe('ok');
    expect(recordedCalls).toHaveLength(5);

    // Verify Gemini request carried live balance Rp12.980.000 + replied batch text
    const geminiCall = capturedPayloads.find((p) =>
      p.url.includes('generativelanguage.googleapis.com')
    );
    expect(geminiCall).toBeDefined();
    const geminiSys = (
      geminiCall!.body.system_instruction as { parts: Array<{ text: string }> }
    ).parts[0]!.text;
    const geminiContents = geminiCall!.body.contents as Array<{
      role: string;
      parts: Array<{ text: string }>;
    }>;
    const geminiFinalUser = geminiContents[geminiContents.length - 1]!.parts[0]!.text;
    expect(geminiSys).toContain('[DATA DOMPET LIVE DARI DATABASE SAAT INI');
    expect(geminiSys).toContain('Rp12.980.000 (raw: 12980000)');
    expect(geminiFinalUser).toContain(repliedBatchText);
    expect(geminiFinalUser).toContain('ulang lagi');

    // Verify OpenRouter fallback request ALSO carried the exact same live balance + replied batch text
    const openRouterCall = capturedPayloads.find((p) =>
      p.url.includes('openrouter.ai')
    );
    expect(openRouterCall).toBeDefined();
    const orMessages = openRouterCall!.body.messages as Array<{
      role: string;
      content: string;
    }>;
    expect(orMessages[0]!.content).toContain('[DATA DOMPET LIVE DARI DATABASE SAAT INI');
    expect(orMessages[0]!.content).toContain('Rp12.980.000 (raw: 12980000)');
    expect(orMessages[orMessages.length - 1]!.content).toContain(repliedBatchText);
    expect(orMessages[orMessages.length - 1]!.content).toContain('ulang lagi');
  });

  it('5. End-to-end BotOrchestrator records 5 comma-decimal items (total Rp6.400.000) when wallet is explicit and asks clarification when wallet omitted with >=2 wallets', async () => {
    // 5a. Explicit wallet -> records all 5 comma-decimal items directly
    for (const rawInput of [
      'belanja tv 2 juta, makanan ramen 350k, parfum 1,5 juta, beli mouse 2,5 juta, chagee 50k pakai bca',
      'saya belanja tv 2 juta, makanan ramen 350k, parfum 1,5 juta, beli mouse 2,5 juta, chagee 50k bca',
    ]) {
      const { txService, recordedCalls } = makeMockTxService(WALLETS_LIVE);
      (txService as unknown as Record<string, unknown>).resolveWallet = vi.fn(
        async (_u, slug: string | null) => ({
          wallet: slug ? WALLETS_LIVE.find((w) => w.slug === slug) ?? null : WALLETS_LIVE[0],
          availableWallets: WALLETS_LIVE,
        })
      );

      const orchestrator = new BotOrchestrator(txService);
      const res = await orchestrator.processMessage({
        user: USER,
        text: rawInput,
        source: 'web',
        externalMessageId: `web_decimal_batch_${rawInput.length}`,
      });

      expect(res.kind).toBe('reply');
      expect(recordedCalls).toHaveLength(5);
      expect(recordedCalls.map((c) => c.amount)).toEqual([
        2_000_000,
        350_000,
        1_500_000,
        2_500_000,
        50_000,
      ]);
      expect(recordedCalls.map((c) => c.description)).toEqual([
        'belanja tv',
        'makanan ramen',
        'parfum',
        'beli mouse',
        'chagee',
      ]);
      if (res.kind === 'reply') {
        expect(res.event.type).toBe('batch_recorded');
        expect(res.text).toContain('5 Catatan Tersimpan');
      }
    }

    // 5b. Without wallet when >= 2 active wallets exist -> asks clarification (0 DB writes)
    const { txService: ambigTxService, recordedCalls: ambigCalls } = makeMockTxService(WALLETS_LIVE);
    (ambigTxService as unknown as Record<string, unknown>).resolveWallet = vi.fn(
      async () => ({
        wallet: WALLETS_LIVE[0],
        availableWallets: WALLETS_LIVE,
      })
    );
    const ambigOrch = new BotOrchestrator(ambigTxService);
    const ambigRes = await ambigOrch.processMessage({
      user: USER,
      text: 'belanja tv 2 juta, makanan ramen 350k, parfum 1,5 juta, beli mouse 2,5 juta, chagee 50k',
      source: 'web',
      externalMessageId: 'web_decimal_batch_ambig',
    });
    expect(ambigCalls).toHaveLength(0);
    expect(ambigRes.kind).toBe('reply');
    if (ambigRes.kind === 'reply') {
      expect(ambigRes.transactionRecorded).toBe(false);
      expect(ambigRes.text).toContain('dompet mana');
      expect(ambigRes.text).toContain('BCA, GoPay, Tunai');
    }
  });
});
