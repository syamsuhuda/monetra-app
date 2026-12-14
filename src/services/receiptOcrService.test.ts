import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CategoryRecord, WalletRecord } from '../types/domain';
import {
  AI_RETRY_MAX_DELAY_MS,
  AI_RETRY_MIN_DELAY_MS,
  AI_UPSTREAM_BUSY_MESSAGE,
  DEFAULT_GEMINI_FALLBACK_MODELS,
  buildGeminiModelChain,
  computeTransientRetryDelayMs,
  parseGeminiFallbackModels,
} from './aiResilience';
import {
  AI_VISION_FALLBACK_ATTEMPT_TIMEOUT_MS,
  AI_VISION_GEMINI_CHAIN_BUDGET_WITH_FALLBACK_MS,
  AI_VISION_PRIMARY_ATTEMPT_TIMEOUT_MS,
  AI_VISION_TIMEOUT_MS,
  analyzeReceiptImage,
  arrayBufferToBase64,
  buildAdaptiveThinkingConfig,
  hasSplitCaptionIntent,
  mapSplitInstructions,
  parseIndonesianReceiptAmount,
  parseReceiptOcrJson,
  reconcileReceiptOcrMath,
  resolveReceiptOverrides,
} from './receiptOcrService';

const WALLETS: WalletRecord[] = [
  {
    id: 'w-tunai',
    user_id: 'u1',
    name: 'Tunai',
    slug: 'tunai',
    type: 'cash',
    initial_balance: 500000,
    current_balance: 500000,
    is_archived: false,
  },
  {
    id: 'w-bca',
    user_id: 'u1',
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 2000000,
    current_balance: 2000000,
    is_archived: false,
  },
  {
    id: 'w-spay',
    user_id: 'u1',
    name: 'ShopeePay',
    slug: 'shopeepay',
    type: 'ewallet',
    initial_balance: 300000,
    current_balance: 300000,
    is_archived: false,
  },
];

const CATEGORIES: CategoryRecord[] = [
  {
    id: 'c-makanan',
    user_id: null,
    name: 'Makanan & Minuman',
    slug: 'makanan',
    type: 'expense',
    icon: '🍔',
    color: '#F97316',
  },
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
    id: 'c-lainnya',
    user_id: null,
    name: 'Lainnya',
    slug: 'lainnya',
    type: 'expense',
    icon: '📌',
    color: '#64748B',
  },
];

describe('arrayBufferToBase64', () => {
  it('converts small and >64KB buffers safely without stack overflow', () => {
    const size = 100 * 1024;
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      bytes[i] = i % 256;
    }

    const base64 = arrayBufferToBase64(bytes.buffer);
    expect(typeof base64).toBe('string');
    expect(base64.length).toBeGreaterThan(100_000);

    const decoded = atob(base64);
    expect(decoded.length).toBe(size);
    expect(decoded.charCodeAt(0)).toBe(0);
    expect(decoded.charCodeAt(size - 1)).toBe((size - 1) % 256);
  });
});

describe('parseIndonesianReceiptAmount', () => {
  it('parses Indonesian receipt numbers cleanly', () => {
    expect(parseIndonesianReceiptAmount(45000)).toBe(45000);
    expect(parseIndonesianReceiptAmount('15.000')).toBe(15000);
    expect(parseIndonesianReceiptAmount('15,000')).toBe(15000);
    expect(parseIndonesianReceiptAmount('15.000,00')).toBe(15000);
    expect(parseIndonesianReceiptAmount('Rp 125.500')).toBe(125500);
  });
});

describe('Receipt OCR JSON parsing & caption overrides', () => {
  it('parses valid receipt JSON and applies caption wallet & backdate overrides', () => {
    const rawJson = JSON.stringify({
      is_valid_receipt: true,
      rejection_reason: '',
      merchant: 'Indomaret',
      items: [
        { name: 'Roti Tawar', qty: 1, subtotal: '15.000' },
        { name: 'Susu UHT', qty: 2, subtotal: 24000 },
      ],
      total_amount: '39.000,00',
      transaction_date: '2026-11-20',
      suggested_category: 'belanja',
      detected_wallet: 'BCA',
      confidence: 'high',
    });

    const ocr = parseReceiptOcrJson(rawJson);
    expect(ocr.is_valid_receipt).toBe(true);
    expect(ocr.total_amount).toBe(39000);

    const refNow = new Date('2026-11-20T05:00:00.000Z');
    const resolved = resolveReceiptOverrides({
      ocr,
      caption: 'kemarin pakai spay',
      wallets: WALLETS,
      defaultWalletId: 'w-tunai',
      categories: CATEGORIES,
      referenceNow: refNow,
    });

    expect(resolved.wallet?.slug).toBe('shopeepay');
    expect(resolved.isBackdated).toBe(true);
    expect(resolved.occurredAtIso).toBe('2026-11-19T05:00:00.000Z');
    expect(resolved.category?.slug).toBe('belanja');
    expect(resolved.description).toBe('Indomaret - Roti Tawar, Susu UHT');
  });

  it('parses non-receipt rejection JSON cleanly', () => {
    const rawJson = JSON.stringify({
      is_valid_receipt: false,
      rejection_reason: 'Gambar adalah foto pemandangan, bukan struk.',
      merchant: '',
      items: [],
      total_amount: 0,
      transaction_date: '',
      suggested_category: 'lainnya',
      detected_wallet: '',
      confidence: 'low',
    });

    const ocr = parseReceiptOcrJson(rawJson);
    expect(ocr.is_valid_receipt).toBe(false);
    expect(ocr.total_amount).toBe(0);
  });
});

describe('analyzeReceiptImage URL normalization & error logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('strips duplicate models/ prefix from AI_VISION_MODEL and logs URL + body on non-200', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 404, message: 'Model not found' } }), {
        status: 404,
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await analyzeReceiptImage(
      {
        AI_API_KEY: 'secret-key-should-not-log',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'models/gemini-3.8-flash',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/jpeg',
        categories: CATEGORIES,
        wallets: WALLETS,
      }
    );

    expect(result.ok).toBe(false);
    // 404 does NOT retry same model, but walks remaining fallback models:
    // gemini-3.8-flash (1) + gemini-flash-latest (1) = 2 calls
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const calledUrl = fetchMock.mock.calls[0][0] as string;
    expect(calledUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent'
    );
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-vision] Non-200 response:',
      expect.objectContaining({
        status: 404,
        url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
        body: expect.stringContaining('Model not found'),
      })
    );
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-resilience] deprecated or unknown model (404)',
      { model: 'gemini-3.8-flash' }
    );
  });

  it('strips markdown code fences when parsing AI Vision JSON', () => {
    const fenced = '```json\n{"is_valid_receipt":false,"rejection_reason":"blur","merchant":"","items":[],"total_amount":0,"transaction_date":"","suggested_category":"lainnya","detected_wallet":"","confidence":"low"}\n```';
    const ocr = parseReceiptOcrJson(fenced);
    expect(ocr.is_valid_receipt).toBe(false);
    expect(ocr.rejection_reason).toBe('blur');
  });

  it('uses 45000ms timeout and sends clean generationConfig without thinkingConfig or responseSchema', async () => {
    expect(AI_VISION_TIMEOUT_MS).toBe(45_000);

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      is_valid_receipt: true,
                      rejection_reason: '',
                      merchant: 'Alfamart',
                      items: [{ name: 'Aqua', qty: 1, subtotal: 5000 }],
                      total_amount: 5000,
                      transaction_date: '2026-11-20',
                      suggested_category: 'makanan',
                      detected_wallet: 'GoPay',
                      confidence: 'high',
                    }),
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
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await analyzeReceiptImage(
      {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/jpeg',
        categories: CATEGORIES,
        wallets: WALLETS,
        downloadMs: 120,
      }
    );

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const req1 = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(req1.generationConfig).toEqual({
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
    });
    expect(req1.generationConfig.temperature).toBeUndefined();

    expect(logSpy).toHaveBeenCalledWith(
      '[ai-vision] start',
      expect.objectContaining({
        provider: 'google',
        model: 'gemini-flash-lite-latest',
        imageBytes: 3,
        attempt: 1,
      })
    );
    expect(logSpy).toHaveBeenCalledWith(
      '[ai-vision] timing:',
      expect.objectContaining({
        downloadMs: 120,
        imageBytes: 3,
        model: 'gemini-flash-lite-latest',
      })
    );
  });
});

describe('hasSplitCaptionIntent', () => {
  it('distinguishes split bill captions from plain wallet captions', () => {
    expect(hasSplitCaptionIntent('bca')).toBe(false);
    expect(hasSplitCaptionIntent('pakai spay')).toBe(false);
    expect(hasSplitCaptionIntent('kemarin gopay')).toBe(false);

    expect(hasSplitCaptionIntent('split bca: saya 1 kopi, andi sisanya')).toBe(true);
    expect(hasSplitCaptionIntent('bagi rata 3')).toBe(true);
    expect(hasSplitCaptionIntent('patungan sama budi')).toBe(true);
  });
});

describe('buildAdaptiveThinkingConfig', () => {
  it('returns thinkingLevel: low for non-lite models (including gemini-4-hydrogen) and undefined for lite models', () => {
    expect(buildAdaptiveThinkingConfig('gemini-4-hydrogen')).toEqual({
      thinkingLevel: 'low',
    });
    expect(buildAdaptiveThinkingConfig('gemini-3.8-flash')).toEqual({
      thinkingLevel: 'low',
    });
    expect(buildAdaptiveThinkingConfig('gemini-flash-latest')).toEqual({
      thinkingLevel: 'low',
    });
    expect(buildAdaptiveThinkingConfig('gemini-3.5-flash-lite')).toBeUndefined();
    expect(buildAdaptiveThinkingConfig('gemini-flash-lite-latest')).toBeUndefined();
    expect(buildAdaptiveThinkingConfig('gemini-3.8-flash-lite')).toBeUndefined();
  });
});

describe('mapSplitInstructions thinkingConfig & defensive retry', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends thinkingLevel: low without deprecated sampling params on gemini-4-hydrogen and retries without thinkingConfig on HTTP 400 thinking error', async () => {
    const validSplitPayload = {
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  mode: 'equal',
                  equal_count: 2,
                  people: [],
                  unparsed_warning: '',
                }),
              },
            ],
          },
        },
      ],
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 400, message: 'thinkingConfig is not supported by this model' },
          }),
          { status: 400 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(validSplitPayload), { status: 200 })
      );

    vi.stubGlobal('fetch', fetchMock);

    const res = await mapSplitInstructions(
      {
        AI_API_KEY: 'test-key',
        AI_VISION_MODEL: 'gemini-4-hydrogen',
        AI_AGENT_MODEL: 'gemini-4-hydrogen',
        AI_FALLBACK_MODEL: 'gemini-3.8-flash',
      },
      [{ name: 'Gelato Medium', qty: 2, unit_price: 50000, subtotal: 100000 }],
      100000,
      'bagi rata 2'
    );

    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-4-hydrogen:generateContent');
    expect(fetchMock.mock.calls[1][0]).toContain('/models/gemini-4-hydrogen:generateContent');

    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(firstBody.generationConfig).toEqual({
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: 'low' },
    });
    expect(firstBody.generationConfig.temperature).toBeUndefined();

    const retryBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(retryBody.generationConfig).toEqual({
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
    });
    expect(retryBody.generationConfig.thinkingConfig).toBeUndefined();
  });
});

describe('AI Vision Resilience (Retry + Multimodal Fallback Chain)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const validOcrResponse = () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    is_valid_receipt: true,
                    rejection_reason: '',
                    merchant: 'Kopi Kenangan',
                    items: [{ name: 'Kopi Mantan', qty: 1, unit_price: 22000, subtotal: 22000 }],
                    subtotal: 22000,
                    total_amount: 22000,
                    transaction_date: '2026-11-22',
                    suggested_category: 'makanan',
                    detected_wallet: 'BCA',
                    confidence: 'high',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    );

  it('computes jittered retry delay strictly within 600-900 ms', () => {
    expect(computeTransientRetryDelayMs(() => 0)).toBe(AI_RETRY_MIN_DELAY_MS);
    expect(computeTransientRetryDelayMs(() => 0.9999)).toBe(AI_RETRY_MAX_DELAY_MS);
    for (let i = 0; i < 20; i++) {
      const d = computeTransientRetryDelayMs();
      expect(d).toBeGreaterThanOrEqual(600);
      expect(d).toBeLessThanOrEqual(900);
    }
  });

  it('retries primary model once after 600-900ms on HTTP 503, then falls back to backup multimodal model and succeeds', async () => {
    const unavailable503 = () =>
      new Response(
        JSON.stringify({
          error: {
            code: 503,
            status: 'UNAVAILABLE',
            message: 'This model is currently experiencing high demand.',
          },
        }),
        { status: 503 }
      );

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(unavailable503()) // primary attempt 1 -> 503
      .mockResolvedValueOnce(unavailable503()) // primary retry attempt 2 -> 503
      .mockResolvedValueOnce(validOcrResponse()); // fallback gemini-flash-latest -> 200

    vi.stubGlobal('fetch', fetchMock);
    const sleepCalls: number[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await analyzeReceiptImage(
      {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
        mimeType: 'image/jpeg',
        categories: CATEGORIES,
        wallets: WALLETS,
        sleepFn: async (ms) => {
          sleepCalls.push(ms);
        },
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.merchant).toBe('Kopi Kenangan');
    expect(res.data.total_amount).toBe(22000);
    expect(res.modelUsed).toBe('gemini-flash-latest');

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-flash-lite-latest:generateContent');
    expect(fetchMock.mock.calls[1][0]).toContain('/models/gemini-flash-lite-latest:generateContent');
    expect(fetchMock.mock.calls[2][0]).toContain('/models/gemini-flash-latest:generateContent');

    expect(sleepCalls).toHaveLength(1);
    expect(sleepCalls[0]).toBeGreaterThanOrEqual(600);
    expect(sleepCalls[0]).toBeLessThanOrEqual(900);

    expect(warnSpy).toHaveBeenCalledWith(
      '[ai-vision] transient retry scheduled',
      expect.objectContaining({ model: 'gemini-flash-lite-latest', status: 503 })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[ai-vision] fallback triggered',
      expect.objectContaining({
        from: 'gemini-flash-lite-latest',
        to: 'gemini-flash-latest',
        previousStatus: 503,
      })
    );
  });

  it('returns structured 503 transient failure with friendly message when ALL models return HTTP 503', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }),
        { status: 503 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await analyzeReceiptImage(
      {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/webp',
        categories: CATEGORIES,
        wallets: WALLETS,
        sleepFn: async () => {},
      }
    );

    expect(res).toEqual({
      ok: false,
      isTransientUnavailable: true,
      httpStatus: 503,
      userMessage: AI_UPSTREAM_BUSY_MESSAGE,
    });
    // primary (1 + 1 retry) + gemini-flash-latest (1) + gemini-3.8-flash (1) = 4 calls
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3][0]).toContain('/models/gemini-3.8-flash:generateContent');
  });

  it('uses gemini-3.8-flash and gemini-3.5-flash-lite (never deprecated models) in default fallback chain and parses GEMINI_FALLBACK_MODELS override', () => {
    expect(DEFAULT_GEMINI_FALLBACK_MODELS).toEqual([
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
    ]);
    expect(DEFAULT_GEMINI_FALLBACK_MODELS).not.toContain('gemini-2.5-flash');
    expect(DEFAULT_GEMINI_FALLBACK_MODELS).not.toContain('gemini-4-argon');

    expect(
      buildGeminiModelChain({
        primaryModel: 'gemini-4-hydrogen',
        configuredFallbackModel: 'gemini-3.8-flash',
      })
    ).toEqual([
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
    ]);

    expect(
      buildGeminiModelChain({
        primaryModel: 'gemini-flash-lite-latest',
        configuredFallbackModel: 'gemini-flash-latest',
      })
    ).toEqual([
      'gemini-flash-lite-latest',
      'gemini-flash-latest',
      'gemini-3.8-flash',
    ]);

    expect(
      parseGeminiFallbackModels(' models/gemini-flash-latest , gemini-3.8-flash, gemini-flash-latest ')
    ).toEqual(['gemini-flash-latest', 'gemini-3.8-flash']);

    expect(
      buildGeminiModelChain({
        primaryModel: 'gemini-flash-lite-latest',
        configuredFallbackModel: 'gemini-flash-latest',
        configuredFallbackModelsCsv: 'gemini-custom-a, models/gemini-custom-b, gemini-custom-c',
      })
    ).toEqual([
      'gemini-flash-lite-latest',
      'gemini-custom-a',
      'gemini-custom-b',
    ]);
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
      .mockResolvedValueOnce(validOcrResponse()); // gemini-3.8-flash -> 200

    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await analyzeReceiptImage(
      {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
        mimeType: 'image/jpeg',
        categories: CATEGORIES,
        wallets: WALLETS,
        sleepFn: async () => {},
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.modelUsed).toBe('gemini-3.8-flash');
    expect(res.data.merchant).toBe('Kopi Kenangan');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-flash-lite-latest:generateContent');
    expect(fetchMock.mock.calls[1][0]).toContain('/models/gemini-flash-lite-latest:generateContent');
    expect(fetchMock.mock.calls[2][0]).toContain('/models/gemini-flash-latest:generateContent');
    expect(fetchMock.mock.calls[3][0]).toContain('/models/gemini-3.8-flash:generateContent');
  });

  it('anti-error-masking: prioritizes 503 over trailing 404 so UI shows friendly busy message and idempotency stays retryable', async () => {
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
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await analyzeReceiptImage(
      {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/jpeg',
        categories: CATEGORIES,
        wallets: WALLETS,
        sleepFn: async () => {},
      }
    );

    expect(res).toEqual({
      ok: false,
      isTransientUnavailable: true,
      httpStatus: 503,
      userMessage: AI_UPSTREAM_BUSY_MESSAGE,
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[ai-resilience] deprecated or unknown model (404)',
      { model: 'gemini-3.8-flash' }
    );
  });

  it('fast failover: caps Gemini Vision chain at 18s (10s per attempt, <= 400ms retry) and switches early to external fallback', async () => {
    expect(AI_VISION_PRIMARY_ATTEMPT_TIMEOUT_MS).toBe(10_000);
    expect(AI_VISION_FALLBACK_ATTEMPT_TIMEOUT_MS).toBe(10_000);
    expect(AI_VISION_GEMINI_CHAIN_BUDGET_WITH_FALLBACK_MS).toBe(18_000);

    let fakeClock = 1_000;
    const sleepCalls: number[] = [];

    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('generativelanguage.googleapis.com')) {
        // Each Gemini attempt takes 9.5s before failing 503
        fakeClock += 9_500;
        return new Response(
          JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }),
          { status: 503 }
        );
      }
      // External OpenRouter fallback responds quickly with valid receipt
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_valid_receipt: true,
                  rejection_reason: '',
                  merchant: 'Indomaret Cepat',
                  items: [{ name: 'Roti', qty: 1, unit_price: 12000, subtotal: 12000 }],
                  subtotal: 12000,
                  total_amount: 12000,
                  transaction_date: '2026-11-24',
                  suggested_category: 'makanan',
                  detected_wallet: 'Tunai',
                  confidence: 'high',
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    });

    vi.stubGlobal('fetch', fetchMock);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await analyzeReceiptImage(
      {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_VISION_MODEL: 'gemini-flash-lite-latest',
        AI_FALLBACK_MODEL: 'gemini-flash-latest',
        FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
        FALLBACK_AI_API_KEY: 'sk-or-fast',
        FALLBACK_AI_VISION_MODEL: 'fast-vl:free',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      {
        imageBuffer: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
        mimeType: 'image/jpeg',
        categories: CATEGORIES,
        wallets: WALLETS,
        nowFn: () => fakeClock,
        sleepFn: async (ms) => {
          sleepCalls.push(ms);
          fakeClock += ms;
        },
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.modelUsed).toBe('openrouter.ai:fast-vl:free');
    expect(res.data.merchant).toBe('Indomaret Cepat');

    // Primary attempt 1 (9.5s) -> fast retry <= 400ms -> Primary attempt 2 (+9.5s = 19s+ >= 18s budget)
    // -> skips gemini-flash-latest & gemini-3.8-flash immediately and calls OpenRouter (total 3 fetches, not 5!)
    expect(sleepCalls).toHaveLength(1);
    expect(sleepCalls[0]).toBeLessThanOrEqual(400);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(warnSpy).toHaveBeenCalledWith(
      '[ai-vision] gemini chain budget exceeded, switching to external fallback early',
      expect.objectContaining({ budgetMs: 18_000, skippedModel: 'gemini-flash-latest' })
    );
  });

  it('does NOT retry or fallback on non-transient HTTP 400 Bad Request or 401 Unauthorized', async () => {
    for (const status of [400, 401] as const) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: status, message: 'Invalid request payload' } }),
          { status }
        )
      );
      vi.stubGlobal('fetch', fetchMock);
      const sleepSpy = vi.fn(async () => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});

      const res = await analyzeReceiptImage(
        {
          AI_API_KEY: 'test-key',
          AI_PROVIDER: 'google',
          AI_VISION_MODEL: 'gemini-flash-lite-latest',
          AI_FALLBACK_MODEL: 'gemini-flash-latest',
          DEFAULT_TIMEZONE: 'Asia/Jakarta',
        },
        {
          imageBuffer: new Uint8Array([1, 2, 3]).buffer,
          mimeType: 'image/jpeg',
          categories: CATEGORIES,
          wallets: WALLETS,
          sleepFn: sleepSpy,
        }
      );

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.isTransientUnavailable).toBeUndefined();
      expect(res.httpStatus).toBe(status);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sleepSpy).not.toHaveBeenCalled();
    }
  });
});

describe('OCR Math Reconciliation Guardrail (reconcileReceiptOcrMath)', () => {
  it('flags hasDiscrepancy=true with exact discrepancy when OCR misses discount (items 80k + tax 8k - discount 10k = 78k vs ocrGrandTotal 88k)', () => {
    const result = reconcileReceiptOcrMath({
      items: [
        { name: 'Nasi Goreng', qty: 1, unit_price: 50_000, subtotal: 50_000 },
        { name: 'Es Teh', qty: 2, unit_price: 15_000, subtotal: 30_000 },
      ],
      subtotal: 80_000,
      tax_amount: 8_000,
      service_charge: 0,
      discount_amount: 10_000,
      total_amount: 88_000,
    });

    expect(result.hasDiscrepancy).toBe(true);
    expect(result.itemsSum).toBe(80_000);
    expect(result.computedTotal).toBe(78_000);
    expect(result.ocrGrandTotal).toBe(88_000);
    expect(result.discrepancy).toBe(10_000);
  });

  it('passes without discrepancy when difference is within Rp500 rounding tolerance and guards negative/excessive discounts', () => {
    const ok = reconcileReceiptOcrMath({
      items: [{ name: 'Kopi', qty: 1, unit_price: 25_000, subtotal: 25_000 }],
      subtotal: 25_000,
      tax_amount: 2_750,
      service_charge: 0,
      discount_amount: 0,
      total_amount: 27_800, // Rp50 rounding
    });
    expect(ok.hasDiscrepancy).toBe(false);
    expect(ok.discrepancy).toBe(50);

    const negDiscount = reconcileReceiptOcrMath({
      items: [{ name: 'Roti', qty: 1, unit_price: 20_000, subtotal: 20_000 }],
      subtotal: 20_000,
      tax_amount: 0,
      service_charge: 0,
      discount_amount: -5_000,
      total_amount: 25_000,
    });
    expect(negDiscount.hasDiscrepancy).toBe(true);
    expect(negDiscount.normalizedDiscount).toBe(5_000);
    expect(negDiscount.computedTotal).toBe(15_000);
    expect(negDiscount.discountWarning).toBeTruthy();
  });
});
