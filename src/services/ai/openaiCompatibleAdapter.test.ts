import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CategoryRecord, UserRecord, WalletRecord } from '../../types/domain';
import { AI_UPSTREAM_BUSY_MESSAGE } from './aiResilience';
import { runAiAgent } from './agentOrchestrator';
import {
  OPENAI_FALLBACK_VISION_MAX_TOKENS,
  OPENAI_FALLBACK_VISION_STRICT_SYSTEM_PREFIX,
  convertGeminiToolsToOpenAi,
  extractJsonObject,
  normalizeFallbackBaseUrl,
  parseFallbackModelList,
  resolveTextFallbackConfig,
  resolveTextFallbackConfigs,
  resolveVisionFallbackConfig,
  resolveVisionFallbackConfigs,
  sanitizeFallbackAssistantText,
} from './openaiCompatibleAdapter';
import { AI_AGENT_TOOLS } from './toolDeclarations';
import { analyzeReceiptImage } from '../receiptOcrService';
import type { TransactionService } from '../transactionService';

const USER: UserRecord = {
  id: 'u-fallback-1',
  phone_number: '628123456789',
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

const EXPENSE_CATEGORIES: CategoryRecord[] = [
  {
    id: 'c-makan',
    user_id: USER.id,
    name: 'Makanan & Minuman',
    slug: 'makanan',
    type: 'expense',
    icon: '🍔',
    color: '#F97316',
  },
  {
    id: 'c-lain',
    user_id: USER.id,
    name: 'Lainnya',
    slug: 'lainnya',
    type: 'expense',
    icon: '📦',
    color: '#64748B',
  },
];

const INCOME_CATEGORIES: CategoryRecord[] = [
  {
    id: 'c-gaji',
    user_id: USER.id,
    name: 'Gaji',
    slug: 'gaji',
    type: 'income',
    icon: '💰',
    color: '#10B981',
  },
];

function createMockTxService() {
  const recordTransaction = vi.fn(async () => ({
    status: 'recorded',
    transaction_id: 'tx-fallback-1',
    wallet_name: 'BCA',
    new_balance: 4_975_000,
  }));

  const txService = {
    getUserWallets: vi.fn(async () => WALLETS),
    getCategoriesByType: vi.fn(async (_uid: string, type: 'expense' | 'income') =>
      type === 'expense' ? EXPENSE_CATEGORIES : INCOME_CATEGORIES
    ),
    resolveCategory: vi.fn(async () => EXPENSE_CATEGORIES[0]),
    listUnpaidReceivables: vi.fn(async () => []),
    getActiveReceiptDraft: vi.fn(async () => null),
    recordTransaction,
    getClient: vi.fn(() => ({})),
  } as unknown as TransactionService;

  return { txService, recordTransaction };
}

const gemini503 = () =>
  new Response(
    JSON.stringify({
      error: { code: 503, status: 'UNAVAILABLE', message: 'High demand' },
    }),
    { status: 503 }
  );

describe('OpenAI-Compatible Fallback Adapter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('converts all 17 Gemini AI_AGENT_TOOLS deterministically into lowercase OpenAI JSON Schema without losing required, enum, or nested items', () => {
    expect(AI_AGENT_TOOLS).toHaveLength(17);
    const converted = convertGeminiToolsToOpenAi(AI_AGENT_TOOLS);
    expect(converted).toHaveLength(17);

    const reconcileTool = converted.find(
      (t) => t.function.name === 'prepare_wallet_reconciliation'
    );
    expect(reconcileTool).toBeDefined();
    expect(reconcileTool!.function.parameters).toMatchObject({
      type: 'object',
      required: ['walletName', 'actualBalance'],
      properties: {
        walletName: { type: 'string' },
        actualBalance: { type: 'number' },
      },
    });

    const assertLowercaseTypes = (node: unknown) => {
      if (Array.isArray(node)) {
        node.forEach(assertLowercaseTypes);
        return;
      }
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      if (typeof obj.type === 'string') {
        expect(obj.type).toBe(obj.type.toLowerCase());
      }
      Object.values(obj).forEach(assertLowercaseTypes);
    };

    for (let i = 0; i < converted.length; i++) {
      const tool = converted[i];
      expect(tool.type).toBe('function');
      expect(tool.function.name).toBe(AI_AGENT_TOOLS[i].name);
      expect(tool.function.description).toBe(AI_AGENT_TOOLS[i].description);
      assertLowercaseTypes(tool.function.parameters);
    }

    const recordTool = converted.find((t) => t.function.name === 'record_transactions')!;
    const params = recordTool.function.parameters as {
      type: string;
      required: string[];
      properties: {
        transactions: {
          type: string;
          items: {
            type: string;
            required: string[];
            properties: {
              type: { type: string; enum: string[] };
              amount: { type: string };
              category: { type: string; enum: string[] };
            };
          };
        };
        confirm_duplicate: { type: string };
      };
    };

    expect(params.type).toBe('object');
    expect(params.required).toEqual(['transactions']);
    expect(params.properties.transactions.type).toBe('array');
    expect(params.properties.transactions.items.type).toBe('object');
    expect(params.properties.transactions.items.required).toEqual([
      'type',
      'description',
      'amount',
      'wallet_name',
    ]);
    expect(params.properties.transactions.items.properties.type).toEqual({
      type: 'string',
      enum: ['expense', 'income', 'transfer'],
    });
    expect(params.properties.transactions.items.properties.amount.type).toBe('number');
    expect(params.properties.transactions.items.properties.category.enum.length).toBeGreaterThan(5);
    expect(params.properties.confirm_duplicate.type).toBe('boolean');
  });

  it('sanitizes Qwen <think> blocks and extracts JSON objects from fenced or prose-wrapped output', () => {
    const withThink = `<think>
User wants to record coffee 25k from BCA.
Let's reply politely.
</think>

Siap Bos! Kopi Rp25.000 dari BCA sudah dicatat.`;
    expect(sanitizeFallbackAssistantText(withThink)).toBe(
      'Siap Bos! Kopi Rp25.000 dari BCA sudah dicatat.'
    );

    const fencedVision = `<think>Extracting receipt fields...</think>
Berikut hasil OCR struknya:
\`\`\`json
{"is_valid_receipt":true,"merchant":"Kopi Kenangan","total_amount":25000}
\`\`\`
Semoga membantu!`;
    expect(JSON.parse(extractJsonObject(fencedVision))).toEqual({
      is_valid_receipt: true,
      merchant: 'Kopi Kenangan',
      total_amount: 25000,
    });
  });

  it('validates FALLBACK_AI_BASE_URL defensively and builds OpenRouter/custom provider configs', () => {
    expect(normalizeFallbackBaseUrl('http://insecure.example.com/v1')).toBeNull();
    expect(normalizeFallbackBaseUrl('https://api.groq.com/openai/v1///')).toBe(
      'https://api.groq.com/openai/v1'
    );
    expect(
      resolveTextFallbackConfig({
        FALLBACK_AI_BASE_URL: 'https://api.groq.com/openai/v1',
        FALLBACK_AI_API_KEY: 'secret',
      })
    ).toBeNull();

    const openRouter = resolveTextFallbackConfig({
      FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1/',
      FALLBACK_AI_API_KEY: 'sk-or-test',
      FALLBACK_AI_TEXT_MODEL: 'qwen/qwen-2.5-72b-instruct',
    });
    expect(openRouter).toEqual({
      baseUrl: 'https://openrouter.ai/api/v1',
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: 'sk-or-test',
      model: 'qwen/qwen-2.5-72b-instruct',
      providerName: 'openrouter.ai',
      isOpenRouter: true,
    });

    const dashscopeVision = resolveVisionFallbackConfig({
      FALLBACK_AI_BASE_URL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      FALLBACK_AI_API_KEY: 'sk-dash-test',
      FALLBACK_AI_VISION_MODEL: 'qwen-vl-max',
      FALLBACK_AI_PROVIDER_NAME: 'dashscope-qwen',
    });
    expect(dashscopeVision?.providerName).toBe('dashscope-qwen');
    expect(dashscopeVision?.isOpenRouter).toBe(false);
  });

  it('switches to OpenAI-compatible chat fallback when all Gemini models return 503, executes record_transactions through guardrails, and succeeds', async () => {
    const { txService, recordTransaction } = createMockTxService();
    const fetchMock = vi
      .fn()
      // 4 Gemini calls: primary (1 + 1 retry) + fallback1 + fallback2 -> all 503
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      // External OpenAI-compatible fallback returns tool_call record_transactions
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_tx_1',
                      type: 'function',
                      function: {
                        name: 'record_transactions',
                        arguments: JSON.stringify({
                          transactions: [
                            {
                              type: 'expense',
                              description: 'Kopi Kenangan',
                              amount: 25000,
                              wallet_name: 'BCA',
                              category: 'Makanan & Minuman',
                            },
                          ],
                        }),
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
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://api.groq.com/openai/v1/',
        FALLBACK_AI_API_KEY: 'gsk-super-secret-key',
        FALLBACK_AI_TEXT_MODEL: 'qwen-qwq-32b',
        FALLBACK_AI_PROVIDER_NAME: 'groq',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'kopi kenangan 25rb bca',
      externalMessageId: 'web_ext_chat_ok',
      txService,
      historyOverride: [],
      sleepFn: async () => {},
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.toolCalls).toEqual(['record_transactions']);
    expect(recordTransaction).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls[4][0]).toBe(
      'https://api.groq.com/openai/v1/chat/completions'
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[ai-agent] switching to external OpenAI-compatible fallback',
      expect.objectContaining({
        provider: 'groq',
        model: 'qwen-qwq-32b',
        geminiStatus: 'http_503',
      })
    );
  });

  it('enforces semanticGuardrails (WALLET_MISMATCH & AMOUNT_MISMATCH) on fallback model tool calls before touching DB', async () => {
    const { txService, recordTransaction } = createMockTxService();
    const fetchMock = vi
      .fn()
      // All Gemini 503
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      // Iteration 1: fallback model hallucinates wrong wallet ("Tunai" instead of "BCA") AND 10x amount (250000 instead of 25000)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_bad_1',
                      type: 'function',
                      function: {
                        name: 'record_transactions',
                        arguments: JSON.stringify({
                          transactions: [
                            {
                              type: 'expense',
                              description: 'Kopi',
                              amount: 250000,
                              wallet_name: 'Tunai',
                              category: 'Makanan & Minuman',
                            },
                          ],
                        }),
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
      // Iteration 2: after receiving guardrail error as tool response, model asks clarification (with <think> tag stripped)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content:
                    '<think>Guardrail rejected wallet and amount.</think>Mohon konfirmasi ulang nominal dan dompetnya ya Bos.',
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        FALLBACK_AI_API_KEY: 'sk-dash-secret',
        FALLBACK_AI_TEXT_MODEL: 'qwen-plus',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'kopi 25rb pakai bca',
      externalMessageId: 'web_ext_guardrail',
      txService,
      historyOverride: [],
      sleepFn: async () => {},
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(recordTransaction).not.toHaveBeenCalled();
    expect(res.plainText).toBe('Mohon konfirmasi ulang nominal dan dompetnya ya Bos.');
    expect(res.plainText).not.toContain('<think>');

    // Verify tool response sent back on iteration 2 contained the semantic guardrail rejection
    const iter2Body = JSON.parse(fetchMock.mock.calls[5][1].body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    const toolMsg = iter2Body.messages.find((m) => m.role === 'tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.content).toMatch(/WALLET_MISMATCH|AMOUNT_MISMATCH/);
  });

  it('handles malformed JSON in fallback tool_calls arguments gracefully without crashing', async () => {
    const { txService, recordTransaction } = createMockTxService();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      // Broken JSON arguments
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_broken_json',
                      type: 'function',
                      function: {
                        name: 'record_transactions',
                        arguments: '{"transactions": [invalid json',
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
      // Model recovers with clean text reply
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Maaf Bos, boleh ulangi nominalnya?',
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://api.groq.com/openai/v1',
        FALLBACK_AI_API_KEY: 'gsk-secret',
        FALLBACK_AI_TEXT_MODEL: 'llama-3.3-70b-versatile',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'kopi 25rb',
      externalMessageId: 'web_ext_malformed_args',
      txService,
      historyOverride: [],
      sleepFn: async () => {},
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(recordTransaction).not.toHaveBeenCalled();
    expect(res.plainText).toBe('Maaf Bos, boleh ulangi nominalnya?');

    const iter2Body = JSON.parse(fetchMock.mock.calls[5][1].body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    const toolMsg = iter2Body.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('INVALID_TOOL_ARGUMENTS_JSON');
  });

  it('switches to OpenAI-compatible Vision OCR when all Gemini Vision models return 503, omits response_format, uses max_tokens=1500, and runs OCR math reconciliation', async () => {
    const fetchMock = vi
      .fn()
      // 4 Gemini Vision calls -> all 503
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      // External Vision call -> 200 with array content parts + <think> + markdown fence + math discrepancy (> Rp500)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: [
                    {
                      type: 'text',
                      text: `<think>Reading receipt...</think>
\`\`\`json
{
  "is_valid_receipt": true,
  "rejection_reason": "",
  "merchant": "Warung Bakso",
  "items": [
    {"name": "Bakso Urat", "qty": 1, "unit_price": 30000, "subtotal": 30000},
    {"name": "Es Teh", "qty": 1, "unit_price": 8000, "subtotal": 8000}
  ],
  "subtotal": 38000,
  "tax_amount": 0,
  "service_charge": 0,
  "discount_amount": 0,
  "total_amount": 45000,
  "transaction_date": "2026-11-24",
  "suggested_category": "makanan",
  "detected_wallet": "BCA",
  "confidence": "high"
}
\`\`\``,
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
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await analyzeReceiptImage(
      {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        FALLBACK_AI_API_KEY: 'sk-dash-vision-secret',
        FALLBACK_AI_VISION_MODEL: 'qwen-vl-max',
        FALLBACK_AI_PROVIDER_NAME: 'dashscope',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
        mimeType: 'image/jpeg',
        categories: EXPENSE_CATEGORIES,
        wallets: WALLETS,
        sleepFn: async () => {},
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.modelUsed).toBe('dashscope:qwen-vl-max');
    expect(res.data.merchant).toBe('Warung Bakso');
    expect(res.data.total_amount).toBe(45000);
    // Reconciliation caught 38,000 vs 45,000 (Rp7,000 > Rp500 tolerance)
    expect(res.mathWarning?.hasDiscrepancy).toBe(true);
    expect(res.mathWarning?.discrepancy).toBe(7000);
    expect(fetchMock).toHaveBeenCalledTimes(5);

    const visionReqBody = JSON.parse(fetchMock.mock.calls[4][1].body as string) as Record<string, unknown>;
    expect(visionReqBody.response_format).toBeUndefined();
    expect(visionReqBody.max_tokens).toBe(4096);
    expect(OPENAI_FALLBACK_VISION_MAX_TOKENS).toBe(4096);
    expect(logSpy).toHaveBeenCalledWith(
      '[ai-fallback] start',
      expect.objectContaining({ stage: 'vision', provider: 'dashscope', model: 'qwen-vl-max' })
    );
    expect(logSpy).toHaveBeenCalledWith(
      '[ai-fallback] succeeded',
      expect.objectContaining({ stage: 'vision', provider: 'dashscope', model: 'qwen-vl-max' })
    );
  });

  it('sends max_tokens=4096, strict JSON system prompt, and reasoning:{effort:"none",exclude:true} on OpenRouter Vision, retries 1x without reasoning on HTTP 400, and prioritizes message.content over message.reasoning', async () => {
    const fetchMock = vi
      .fn()
      // 4 Gemini Vision calls -> 503
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      // OpenRouter Attempt 1: HTTP 400 rejecting reasoning parameter
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: 'Unsupported parameter: reasoning.effort is not allowed for this model' },
          }),
          { status: 400 }
        )
      )
      // OpenRouter Attempt 2 (auto-retry without reasoning): 200 with BOTH long reasoning (with decoy JSON) AND valid content JSON
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  reasoning:
                    'The user wants me to extract data... **1. Analyze the Image:** maybe {"merchant":"WRONG_FROM_REASONING","total_amount":999999} ...',
                  content: JSON.stringify({
                    is_valid_receipt: true,
                    rejection_reason: '',
                    merchant: 'Kopi Tuku Asli',
                    items: [{ name: 'Es Kopi Susu Tetangga', qty: 1, unit_price: 23000, subtotal: 23000 }],
                    subtotal: 23000,
                    tax_amount: 0,
                    service_charge: 0,
                    discount_amount: 0,
                    total_amount: 23000,
                    transaction_date: '2026-11-24',
                    suggested_category: 'makanan',
                    detected_wallet: 'BCA',
                    confidence: 'high',
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    vi.stubGlobal('fetch', fetchMock);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await analyzeReceiptImage(
      {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'sk-or-nemotron-secret',
        FALLBACK_AI_VISION_MODEL: 'nvidia/nemotron-3.5-super-vl:free',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
        mimeType: 'image/jpeg',
        categories: EXPENSE_CATEGORIES,
        wallets: WALLETS,
        sleepFn: async () => {},
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Strictly extracted from message.content, NOT from message.reasoning decoy!
    expect(res.data.merchant).toBe('Kopi Tuku Asli');
    expect(res.data.total_amount).toBe(23000);
    // Attempt 1 (Gemini 503) + Attempt 2 (Gemini 503) + OpenRouter attempt 1 (400) + OpenRouter attempt 2 (200) = 4 calls
    expect(fetchMock).toHaveBeenCalledTimes(6);

    // Attempt 1 sent max_tokens=4096, strict system prompt, and reasoning:{effort:'none',exclude:true}
    const req1Body = JSON.parse(fetchMock.mock.calls[4][1].body as string) as {
      max_tokens: number;
      reasoning?: { effort: string; exclude: boolean };
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(req1Body.max_tokens).toBe(4096);
    expect(req1Body.reasoning).toEqual({ effort: 'none', exclude: true });
    expect(req1Body.messages[0].role).toBe('system');
    expect(String(req1Body.messages[0].content)).toContain(
      OPENAI_FALLBACK_VISION_STRICT_SYSTEM_PREFIX
    );

    // Attempt 2 retried cleanly WITHOUT reasoning while keeping max_tokens=4096
    const req2Body = JSON.parse(fetchMock.mock.calls[5][1].body as string) as {
      max_tokens: number;
      reasoning?: unknown;
    };
    expect(req2Body.max_tokens).toBe(4096);
    expect(req2Body.reasoning).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      '[ai-fallback] retrying vision without reasoning parameter',
      expect.objectContaining({
        provider: 'openrouter.ai',
        model: 'nvidia/nemotron-3.5-super-vl:free',
        status: 400,
      })
    );
  });

  it('logs full truncation diagnostics (finishReason, contentLength, reasoningLength, previews) when vision reasoning truncates at finish_reason=length, and retries OpenRouter chat without reasoning on HTTP 400', async () => {
    const truncatedReasoning =
      'The user wants me to extract data... **1. Analyze the Image:** '.repeat(10) +
      'TAIL_CUT_OFF_BEFORE_JSON';

    const visionFetchMock = vi
      .fn()
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content: '',
                  reasoning: truncatedReasoning,
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    vi.stubGlobal('fetch', visionFetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const visionRes = await analyzeReceiptImage(
      {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'sk-or-trunc',
        FALLBACK_AI_VISION_MODEL: 'nvidia/nemotron-3.5-super-vl:free',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/jpeg',
        categories: EXPENSE_CATEGORIES,
        wallets: WALLETS,
        sleepFn: async () => {},
      }
    );

    // Anti error masking still returns 503 to client
    expect(visionRes).toEqual({
      ok: false,
      isTransientUnavailable: true,
      httpStatus: 503,
      userMessage: AI_UPSTREAM_BUSY_MESSAGE,
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-fallback] invalid vision json',
      expect.objectContaining({
        provider: 'openrouter.ai',
        model: 'nvidia/nemotron-3.5-super-vl:free',
        finishReason: 'length',
        contentLength: 0,
        reasoningLength: truncatedReasoning.length,
        contentPreview: '',
        reasoningPreview: expect.stringContaining('TAIL_CUT_OFF_BEFORE_JSON'),
      })
    );

    // OpenRouter Chat: sends reasoning:{effort:'low',exclude:true} and auto-retries on HTTP 400
    const { txService } = createMockTxService();
    const chatFetchMock = vi
      .fn()
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: 'Invalid field: reasoning' } }),
          { status: 400 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Halo Bos, chat OpenRouter sukses setelah retry tanpa reasoning!',
                },
              },
            ],
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', chatFetchMock);

    const chatRes = await runAiAgent({
      env: {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'sk-or-chat-retry',
        FALLBACK_AI_TEXT_MODEL: 'qwen/qwen-2.5-72b-instruct:free',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo monetra',
      externalMessageId: 'web_or_chat_reasoning_retry',
      txService,
      historyOverride: [],
      sleepFn: async () => {},
    });

    expect(chatRes.status).toBe('ok');
    if (chatRes.status !== 'ok') return;
    expect(chatRes.plainText).toBe(
      'Halo Bos, chat OpenRouter sukses setelah retry tanpa reasoning!'
    );

    const chatReq1 = JSON.parse(chatFetchMock.mock.calls[4][1].body as string) as {
      reasoning?: { effort: string; exclude: boolean };
    };
    const chatReq2 = JSON.parse(chatFetchMock.mock.calls[5][1].body as string) as {
      reasoning?: unknown;
    };
    expect(chatReq1.reasoning).toEqual({ effort: 'low', exclude: true });
    expect(chatReq2.reasoning).toBeUndefined();
  });

  it('supports multi-model comma-separated FALLBACK_AI_VISION_MODEL (429 -> invalid json -> reasoning_content JSON succeeds) with full structured observability logs', async () => {
    expect(
      parseFallbackModelList(' model-a:free , model-b:free, model-a:free , model-c:free ')
    ).toEqual(['model-a:free', 'model-b:free', 'model-c:free']);

    const visionConfigs = resolveVisionFallbackConfigs({
      FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
      FALLBACK_AI_API_KEY: 'sk-or-multi',
      FALLBACK_AI_VISION_MODEL: 'model-a:free, model-b:free, model-c:free',
    });
    expect(visionConfigs.map((c) => c.model)).toEqual([
      'model-a:free',
      'model-b:free',
      'model-c:free',
    ]);

    const fetchMock = vi
      .fn()
      // 4 Gemini Vision calls -> 503
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      // Fallback model-a:free -> HTTP 429 rate limited
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Provider rate limited' } }), {
          status: 429,
        })
      )
      // Fallback model-b:free -> HTTP 200 but non-JSON prose (invalid vision json)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Sorry, I cannot read this image clearly.' } }],
          }),
          { status: 200 }
        )
      )
      // Fallback model-c:free -> HTTP 200 with content: null, valid JSON inside reasoning_content
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  reasoning_content:
                    'Extracted receipt JSON: {"is_valid_receipt":true,"rejection_reason":"","merchant":"Alfamart","items":[{"name":"Air Mineral","qty":2,"unit_price":4000,"subtotal":8000}],"subtotal":8000,"tax_amount":0,"service_charge":0,"discount_amount":0,"total_amount":8000,"transaction_date":"2026-11-24","suggested_category":"makanan","detected_wallet":"Tunai","confidence":"high"}',
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await analyzeReceiptImage(
      {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'sk-or-multi-secret',
        FALLBACK_AI_VISION_MODEL: 'model-a:free, model-b:free, model-c:free',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
        mimeType: 'image/jpeg',
        categories: EXPENSE_CATEGORIES,
        wallets: WALLETS,
        sleepFn: async () => {},
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.modelUsed).toBe('openrouter.ai:model-c:free');
    expect(res.data.merchant).toBe('Alfamart');
    expect(res.data.total_amount).toBe(8000);
    expect(fetchMock).toHaveBeenCalledTimes(7);

    // Full observability logs verified
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-fallback] non-200 response',
      expect.objectContaining({
        stage: 'vision',
        provider: 'openrouter.ai',
        model: 'model-a:free',
        status: 429,
        bodySnippet: expect.stringContaining('Provider rate limited'),
      })
    );
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-fallback] invalid vision json',
      expect.objectContaining({
        provider: 'openrouter.ai',
        model: 'model-b:free',
        rawPreview: expect.stringContaining('Sorry, I cannot read this image'),
      })
    );
    expect(logSpy).toHaveBeenCalledWith(
      '[ai-fallback] succeeded',
      expect.objectContaining({
        stage: 'vision',
        provider: 'openrouter.ai',
        model: 'model-c:free',
      })
    );
  });

  it('supports multi-model comma-separated FALLBACK_AI_TEXT_MODEL when first fallback times out (AbortError) and logs exception', async () => {
    const textConfigs = resolveTextFallbackConfigs({
      FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
      FALLBACK_AI_API_KEY: 'sk-or-text',
      FALLBACK_AI_TEXT_MODEL: 'text-a:free, text-b:free',
    });
    expect(textConfigs.map((c) => c.model)).toEqual(['text-a:free', 'text-b:free']);

    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';

    const { txService } = createMockTxService();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      // First external text model times out
      .mockRejectedValueOnce(abortErr)
      // Second external text model succeeds
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Halo Bos, berhasil via model fallback kedua!',
                },
              },
            ],
          }),
          { status: 200 }
        )
      );

    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await runAiAgent({
      env: {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'sk-or-text-secret',
        FALLBACK_AI_TEXT_MODEL: 'text-a:free, text-b:free',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo monetra',
      externalMessageId: 'web_ext_multi_text',
      txService,
      historyOverride: [],
      sleepFn: async () => {},
    });

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.plainText).toBe('Halo Bos, berhasil via model fallback kedua!');
    // Attempt 1 (Gemini 503) + Attempt 2 (Gemini 503) + OpenRouter attempt 1 (400) + OpenRouter attempt 2 (200) = 4 calls
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-fallback] exception',
      expect.objectContaining({
        stage: 'chat',
        provider: 'openrouter.ai',
        model: 'text-a:free',
        errorName: 'AbortError',
      })
    );
  });

  it('makes ZERO external calls when FALLBACK_AI_* is unconfigured, and applies Anti Error Masking (keeps 503 when Gemini 503 + external 401/404) without leaking API key in logs', async () => {
    // Part A: Unconfigured fallback -> exact 4 Gemini calls only
    const unconfiguredFetch = vi.fn().mockImplementation(async () => gemini503());
    vi.stubGlobal('fetch', unconfiguredFetch);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { txService } = createMockTxService();
    const unconfRes = await runAiAgent({
      env: {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo',
      externalMessageId: 'web_no_ext',
      txService,
      historyOverride: [],
      sleepFn: async () => {},
    });
    expect(unconfRes).toEqual({
      status: 'fallback',
      reason: 'http_503',
      transientUnavailable: true,
    });
    expect(unconfiguredFetch).toHaveBeenCalledTimes(4);

    // Part B: Anti Error Masking (Gemini 503 + External 401 on chat, External 404 on vision)
    const secretKey = 'sk-never-log-this-secret-999';
    const loggedChunks: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => {
      loggedChunks.push(JSON.stringify(args));
    });
    vi.spyOn(console, 'warn').mockImplementation((...args) => {
      loggedChunks.push(JSON.stringify(args));
    });
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      loggedChunks.push(JSON.stringify(args));
    });

    const chatMaskedFetch = vi
      .fn()
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
          status: 401,
        })
      );
    vi.stubGlobal('fetch', chatMaskedFetch);

    const chatMaskedRes = await runAiAgent({
      env: {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: secretKey,
        FALLBACK_AI_TEXT_MODEL: 'qwen/qwen-2.5-72b-instruct',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'halo',
      externalMessageId: 'web_ext_mask_401',
      txService,
      historyOverride: [],
      sleepFn: async () => {},
    });

    expect(chatMaskedRes).toEqual({
      status: 'fallback',
      reason: 'http_503',
      transientUnavailable: true,
    });

    const visionMaskedFetch = vi
      .fn()
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(gemini503())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Model not found' } }), {
          status: 404,
        })
      );
    vi.stubGlobal('fetch', visionMaskedFetch);

    const visionMaskedRes = await analyzeReceiptImage(
      {
        AI_API_KEY: 'gemini-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: secretKey,
        FALLBACK_AI_VISION_MODEL: 'qwen/qwen2.5-vl-72b-instruct',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/jpeg',
        categories: EXPENSE_CATEGORIES,
        wallets: WALLETS,
        sleepFn: async () => {},
      }
    );

    expect(visionMaskedRes).toEqual({
      ok: false,
      isTransientUnavailable: true,
      httpStatus: 503,
      userMessage: AI_UPSTREAM_BUSY_MESSAGE,
    });

    // Ensure secret API key was NEVER logged
    expect(loggedChunks.join('\n')).not.toContain(secretKey);
  });
});
