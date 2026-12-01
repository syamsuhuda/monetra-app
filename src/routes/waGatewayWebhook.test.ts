import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { formatInsufficientBalanceText } from '../lib/insufficientBalance';
import { formatRecordReply } from '../lib/replyFormatter';
import * as supabaseModule from '../lib/supabase';
import { formatReplyForWhatsApp } from '../lib/whatsappFormatter';
import * as balanceAdjustmentModule from '../services/balanceAdjustmentService';
import { buildWalletClarificationPrompt } from '../services/ai/semanticGuardrails';
import { BotOrchestrator } from '../services/botOrchestrator';
import * as budgetWarningModule from '../services/budgetWarningService';
import * as receiptOcrModule from '../services/receiptOcrService';
import { formatReceiptPreviewHtml, formatSplitResultHtml } from '../services/telegramService';
import { TransactionService } from '../services/transactionService';
import type {
  CategoryRecord,
  PendingReceiptRecord,
  UserRecord,
  WalletRecord,
} from '../types/domain';
import type { Env } from '../types/env';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const WEBHOOK_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  WA_GATEWAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  ALLOWED_WA_PHONES: '6281234567890, 089876543210',
  AI_API_KEY: 'test-gemini-key',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_VISION_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  GEMINI_FALLBACK_MODELS: 'gemini-flash-latest,gemini-3.8-flash',
  FALLBACK_AI_BASE_URL: 'https://openrouter.ai/api/v1',
  FALLBACK_AI_API_KEY: 'test-openrouter-key',
  FALLBACK_AI_TEXT_MODEL: 'qwen/qwen-2.5-72b-instruct',
  FALLBACK_AI_VISION_MODEL: 'qwen/qwen2.5-vl-72b-instruct',
  FALLBACK_AI_PROVIDER_NAME: 'openrouter.ai',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER: UserRecord = {
  id: 'user-uuid-1',
  phone_number: '6281234567890',
  telegram_chat_id: 1743116200,
  full_name: 'Syamsu Huda',
  default_wallet_id: 'wallet-uuid-1',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const MOCK_WALLET: WalletRecord = {
  id: 'wallet-uuid-1',
  user_id: 'user-uuid-1',
  name: 'BCA',
  slug: 'bca',
  type: 'bank',
  initial_balance: 1000000,
  current_balance: 1000000,
  is_archived: false,
};

const MOCK_CATEGORY: CategoryRecord = {
  id: 'cat-uuid-1',
  user_id: null,
  name: 'Makanan & Minuman',
  slug: 'makanan',
  type: 'expense',
  icon: '🍔',
  color: '#F97316',
};

const VALID_JPEG_BASE64 = (() => {
  // Minimal valid JPEG magic bytes header FF D8 FF E0 ... FF D9
  const bytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0xff, 0xd9,
  ]);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
})();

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

async function buildSignedRequest(
  bodyObj: unknown,
  options?: {
    timestamp?: string;
    signature?: string;
    omitHeaders?: boolean;
  }
): Promise<Request> {
  const rawBody =
    typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
  const ts = options?.timestamp ?? String(Math.floor(Date.now() / 1000));
  const sig =
    options?.signature ?? (await signWaGatewayPayload(ts, rawBody));

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (!options?.omitHeaders) {
    if (ts !== '') headers['X-WA-Gateway-Timestamp'] = ts;
    if (sig !== '') headers['X-WA-Gateway-Signature'] = sig;
  }

  return new Request('http://localhost/api/v1/webhooks/wa-gateway', {
    method: 'POST',
    headers,
    body: rawBody,
  });
}

describe('formatReplyForWhatsApp', () => {
  it('converts Telegram HTML tags and markdown double asterisks into clean WhatsApp formatting', () => {
    const input = [
      '<b>Ringkasan Saldo</b> &amp; <i>Catatan</i>',
      '**Dompet Utama**: <code>BCA</code> &lt;aktif&gt;',
      '<pre>line 1\nline 2</pre>',
      '<a href="https://monetra.app">Buka App</a><br/>Selesai <script>alert(1)</script>',
    ].join('\n');

    const output = formatReplyForWhatsApp(input);
    expect(output).not.toMatch(/<\/?(b|i|code|pre|strong|em|script|a|br)\b/i);
    expect(output).toContain('*Ringkasan Saldo* & _Catatan_');
    expect(output).toContain('*Dompet Utama*: `BCA` <aktif>');
    expect(output).toContain('```\nline 1\nline 2\n```');
    expect(output).toContain('Buka App (https://monetra.app)\nSelesai alert(1)');
  });
});

describe('POST /api/v1/webhooks/wa-gateway', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects with 503 and Cache-Control: no-store when WA_GATEWAY_WEBHOOK_SECRET is not configured', async () => {
    const req = await buildSignedRequest({
      externalMessageId: 'msg-503',
      senderPhone: '6281234567890',
      type: 'text',
      text: 'saldo',
    });

    const res = await app.fetch(req, {
      ...BASE_ENV,
      WA_GATEWAY_WEBHOOK_SECRET: '',
    });

    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      ok: false,
      error: 'WA gateway integration disabled',
    });
  });

  it('rejects with 401 when signature is wrong, headers are missing, or timestamp is expired (>5 min)', async () => {
    const payload = {
      externalMessageId: 'msg-401',
      senderPhone: '6281234567890',
      type: 'text',
      text: 'saldo',
    };

    // 1. Missing headers
    const missingHeadersReq = await buildSignedRequest(payload, {
      omitHeaders: true,
    });
    const resMissing = await app.fetch(missingHeadersReq, BASE_ENV);
    expect(resMissing.status).toBe(401);
    expect(resMissing.headers.get('Cache-Control')).toBe('no-store');

    // 2. Wrong HMAC signature
    const badSigReq = await buildSignedRequest(payload, {
      signature: 'a'.repeat(64),
    });
    const resBadSig = await app.fetch(badSigReq, BASE_ENV);
    expect(resBadSig.status).toBe(401);

    // 3. Expired timestamp (> 300 seconds ago)
    const expiredTs = String(Math.floor(Date.now() / 1000) - 360);
    const expiredReq = await buildSignedRequest(payload, {
      timestamp: expiredTs,
    });
    const resExpired = await app.fetch(expiredReq, BASE_ENV);
    expect(resExpired.status).toBe(401);
  });

  it('rejects with 403 when senderPhone is not in ALLOWED_WA_PHONES', async () => {
    const req = await buildSignedRequest({
      externalMessageId: 'msg-403',
      senderPhone: '6281111111111',
      type: 'text',
      text: 'saldo',
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(403);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Forbidden sender',
    });
  });

  it('rejects with 413 when raw body exceeds 6 MB and 400 when image magic bytes are invalid', async () => {
    // 1. > 6 MB raw body
    const oversizedBody = 'x'.repeat(6 * 1024 * 1024 + 10);
    const req413 = await buildSignedRequest(oversizedBody);
    const res413 = await app.fetch(req413, BASE_ENV);
    expect(res413.status).toBe(413);
    expect(res413.headers.get('Cache-Control')).toBe('no-store');

    // 2. Invalid magic bytes pretending to be image/jpeg
    const fakeImageBase64 = btoa('NOT_A_JPEG_FILE_PAYLOAD');
    const req400 = await buildSignedRequest({
      externalMessageId: 'msg-bad-img',
      senderPhone: '0812-3456-7890',
      type: 'image',
      image: {
        base64: fakeImageBase64,
        mimeType: 'image/jpeg',
      },
    });
    const res400 = await app.fetch(req400, BASE_ENV);
    expect(res400.status).toBe(400);
    expect(res400.headers.get('Cache-Control')).toBe('no-store');
  });

  it('deduplicates repeated externalMessageId via idempotency store and returns duplicate: true without re-running orchestrator', async () => {
    const seenKeys = new Set<string>();
    const savedResponses = new Map<string, { status: number; body: unknown }>();

    const mockSupabase = {
      rpc: vi.fn(async (fnName: string, args: Record<string, unknown>) => {
        if (fnName === 'claim_idempotency_key') {
          const key = String(args.p_key);
          if (seenKeys.has(key) && savedResponses.has(key)) {
            const saved = savedResponses.get(key)!;
            return {
              data: [
                {
                  outcome: 'replayed',
                  response_status: saved.status,
                  response_body: saved.body,
                },
              ],
              error: null,
            };
          }
          seenKeys.add(key);
          return { data: [{ outcome: 'claimed' }], error: null };
        }
        return { data: null, error: null };
      }),
      from: vi.fn((table: string) => {
        if (table === 'idempotency_keys') {
          return {
            update: (patch: {
              status?: string;
              response_status?: number;
              response_body?: unknown;
            }) => ({
              eq: () => ({
                eq: async () => {
                  if (patch.status === 'completed') {
                    for (const key of seenKeys) {
                      savedResponses.set(key, {
                        status: patch.response_status ?? 200,
                        body: patch.response_body,
                      });
                    }
                  }
                  return { error: null };
                },
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }),
    };

    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(
      mockSupabase as never
    );
    vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue(
      MOCK_USER
    );
    vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(
      null
    );
    const processSpy = vi
      .spyOn(BotOrchestrator.prototype, 'processMessage')
      .mockResolvedValue({
        kind: 'reply',
        text: 'Saldo BCA: Rp1.000.000',
        transactionRecorded: false,
        event: { type: 'balance', wallets: [MOCK_WALLET] },
      });

    const payload = {
      externalMessageId: '3EB0DUPLICATE123',
      senderPhone: '+62 812-3456-7890',
      senderJid: '6281234567890@s.whatsapp.net',
      timestamp: 1764441234,
      type: 'text',
      text: 'saldo',
    };

    const res1 = await app.fetch(await buildSignedRequest(payload), BASE_ENV);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      ok: true,
      ignored: false,
      duplicate: false,
      reply: 'Saldo BCA: Rp1.000.000',
    });
    expect(processSpy).toHaveBeenCalledTimes(1);
    expect(processSpy.mock.calls[0][0].externalMessageId).toBe(
      'wa_gw:3EB0DUPLICATE123'
    );

    const res2 = await app.fetch(await buildSignedRequest(payload), BASE_ENV);
    expect(res2.status).toBe(200);
    expect(res2.headers.get('Cache-Control')).toBe('no-store');
    expect(await res2.json()).toEqual({
      ok: true,
      ignored: false,
      duplicate: true,
      reply: null,
    });
    expect(processSpy).toHaveBeenCalledTimes(1);
  });

  it('forwards full AI env and quotedText on type="text" and strips HTML tags into WhatsApp format', async () => {
    vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue(
      MOCK_USER
    );
    vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(
      null
    );

    const processSpy = vi
      .spyOn(BotOrchestrator.prototype, 'processMessage')
      .mockResolvedValue({
        kind: 'reply',
        text: 'Kopi 18rb tercatat',
        htmlText:
          '💸 <b>Uang Keluar Tercatat</b>\n• Item: <b>Kopi &amp; Roti</b>\n• Catatan: <i>ulang</i> (<code>BCA</code>)',
        transactionRecorded: true,
        transactionId: 'tx-1',
        event: {
          type: 'transaction_recorded',
          transactionId: 'tx-1',
          txType: 'expense',
          description: 'Kopi & Roti',
          amount: 18000,
          category: MOCK_CATEGORY,
          walletName: 'BCA',
          walletBalance: 982000,
          totalBalance: 982000,
          occurredAt: new Date('2026-11-30T01:00:00Z'),
          isBackdated: false,
        },
      });

    const req = await buildSignedRequest({
      externalMessageId: 'msg-text-1',
      senderPhone: '0898-7654-3210',
      timestamp: 1764441234,
      type: 'text',
      text: 'ulang lagi',
      quotedText: 'Kopi & Roti 18k bca',
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');

    expect(processSpy).toHaveBeenCalledTimes(1);
    const callArg = processSpy.mock.calls[0][0];
    expect(callArg.source).toBe('whatsapp');
    expect(callArg.externalMessageId).toBe('wa_gw:msg-text-1');
    expect(callArg.replyTarget?.content).toBe('Kopi & Roti 18k bca');
    expect(callArg.env).toMatchObject({
      AI_API_KEY: BASE_ENV.AI_API_KEY,
      AI_PROVIDER: BASE_ENV.AI_PROVIDER,
      AI_AGENT_MODEL: BASE_ENV.AI_AGENT_MODEL,
      AI_VISION_MODEL: BASE_ENV.AI_VISION_MODEL,
      AI_FALLBACK_MODEL: BASE_ENV.AI_FALLBACK_MODEL,
      GEMINI_FALLBACK_MODELS: BASE_ENV.GEMINI_FALLBACK_MODELS,
      FALLBACK_AI_BASE_URL: BASE_ENV.FALLBACK_AI_BASE_URL,
      FALLBACK_AI_API_KEY: BASE_ENV.FALLBACK_AI_API_KEY,
      FALLBACK_AI_TEXT_MODEL: BASE_ENV.FALLBACK_AI_TEXT_MODEL,
      FALLBACK_AI_VISION_MODEL: BASE_ENV.FALLBACK_AI_VISION_MODEL,
      FALLBACK_AI_PROVIDER_NAME: BASE_ENV.FALLBACK_AI_PROVIDER_NAME,
      BOT_NAME: BASE_ENV.BOT_NAME,
      USER_FULL_NAME: BASE_ENV.USER_FULL_NAME,
      USER_NICKNAME: BASE_ENV.USER_NICKNAME,
    });

    const body = (await res.json()) as {
      ok: boolean;
      ignored: boolean;
      duplicate: boolean;
      reply: string;
    };
    expect(body.ok).toBe(true);
    expect(body.ignored).toBe(false);
    expect(body.duplicate).toBe(false);
    expect(body.reply).not.toMatch(/<\/?(b|i|code|pre)\b/i);
    expect(body.reply).toContain('*Uang Keluar Tercatat*');
    expect(body.reply).toContain('*Kopi & Roti*');
    expect(body.reply).toContain('_ulang_ (`BCA`)');
  });

  it('processes type="image" via OCR service, saves pending_receipts, and appends text confirmation prompt', async () => {
    vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue(
      MOCK_USER
    );
    vi.spyOn(
      TransactionService.prototype,
      'findPendingReceiptByExternalId'
    ).mockResolvedValue(null);
    vi.spyOn(
      TransactionService.prototype,
      'getCategoriesByType'
    ).mockResolvedValue([MOCK_CATEGORY]);
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([
      MOCK_WALLET,
    ]);

    const analyzeSpy = vi
      .spyOn(receiptOcrModule, 'analyzeReceiptImage')
      .mockResolvedValue({
        ok: true,
        data: {
          is_valid_receipt: true,
          rejection_reason: '',
          merchant: 'Kopi Kenangan',
          transaction_date: '2026-11-30',
          receipt_time: '09:15',
          total_amount: 45000,
          subtotal: 45000,
          tax_amount: 0,
          service_charge: 0,
          discount_amount: 0,
          payment_method: 'QRIS BCA',
          detected_wallet: 'bca',
          suggested_category: 'makanan',
          confidence: 'high',
          items: [
            { name: 'Kopi Susu Mantan', qty: 2, unit_price: 22500, subtotal: 45000 },
          ],
        },
        mathWarning: {
          hasDiscrepancy: false,
          itemsSum: 45000,
          computedTotal: 45000,
          ocrGrandTotal: 45000,
          discrepancy: 0,
          normalizedDiscount: 0,
        },
      });

    const createDraftSpy = vi
      .spyOn(TransactionService.prototype, 'createPendingReceipt')
      .mockResolvedValue({
        id: 'draft-uuid-1',
        user_id: MOCK_USER.id,
        external_message_id: 'wa_gw:msg-img-1',
        merchant: 'Kopi Kenangan',
        description: 'Kopi Kenangan',
        amount: 45000,
        subtotal: 45000,
        extra_amount: 0,
        type: 'expense',
        category_id: MOCK_CATEGORY.id,
        wallet_id: MOCK_WALLET.id,
        occurred_at: '2026-11-30T02:15:00.000Z',
        items_json: [
          { name: 'Kopi Susu Mantan', qty: 2, unit_price: 22500, subtotal: 45000 },
        ],
        payment_hint: 'bca',
        status: 'pending',
        created_at: '2026-11-30T02:15:00.000Z',
        expires_at: '2026-12-01T02:15:00.000Z',
      });

    const req = await buildSignedRequest({
      externalMessageId: 'msg-img-1',
      senderPhone: '6281234567890',
      type: 'image',
      text: 'pakai BCA',
      image: {
        base64: VALID_JPEG_BASE64,
        mimeType: 'image/jpeg',
        bytes: 14,
      },
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(200);
    expect(analyzeSpy).toHaveBeenCalledTimes(1);
    expect(analyzeSpy.mock.calls[0][1].caption).toBe('pakai BCA');
    expect(createDraftSpy).toHaveBeenCalledTimes(1);
    expect(createDraftSpy.mock.calls[0][0].externalMessageId).toBe(
      'wa_gw:msg-img-1'
    );

    const body = (await res.json()) as {
      ok: boolean;
      duplicate: boolean;
      reply: string;
    };
    expect(body.ok).toBe(true);
    expect(body.duplicate).toBe(false);
    expect(body.reply).toContain('*Kopi Kenangan*');
    expect(body.reply).toContain('Kopi Susu Mantan');
    expect(body.reply).toContain('BCA');
    expect(body.reply).toContain(
      'Balas *ya* untuk menyimpan ke catatan keuangan, atau *batal* untuk membatalkan.'
    );
    expect(body.reply).toContain('• Tempat:');
    expect(body.reply).toContain('*Total Bayar:');
    expect(body.reply).toContain('\n\n');
    expect(body.reply).not.toContain('ledger');
    expect(body.reply).not.toContain('Merchant');
    expect(body.reply).not.toContain('Grand Total');
    expect(body.reply).not.toMatch(/<\/?(b|i|code|pre)\b/i);
  });

  it('handles text confirmation ("ya") and cancellation ("batal") for active pending_receipts without invoking BotOrchestrator', async () => {
    const activeDraft: PendingReceiptRecord = {
      id: 'draft-uuid-active',
      user_id: MOCK_USER.id,
      external_message_id: 'wa_gw:msg-img-prev',
      merchant: 'Alfamart',
      description: 'Belanja Alfamart',
      amount: 55000,
      subtotal: 55000,
      extra_amount: 0,
      type: 'expense',
      category_id: MOCK_CATEGORY.id,
      wallet_id: MOCK_WALLET.id,
      occurred_at: '2026-11-30T02:00:00.000Z',
      items_json: [],
      payment_hint: 'bca',
      status: 'pending',
      created_at: '2026-11-30T02:00:00.000Z',
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };

    vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue(
      MOCK_USER
    );
    vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(
      activeDraft
    );
    vi.spyOn(
      budgetWarningModule,
      'checkExpenseBudgetWarnings'
    ).mockResolvedValue([]);
    const orchestratorSpy = vi.spyOn(
      BotOrchestrator.prototype,
      'processMessage'
    );

    const confirmSpy = vi
      .spyOn(TransactionService.prototype, 'confirmPendingReceipt')
      .mockResolvedValue({
        confirmed: true,
        transaction_id: 'tx-rcpt-1',
        description: 'Belanja Alfamart',
        amount: 55000,
        type: 'expense',
        wallet_name: 'BCA',
        wallet_balance: 945000,
        total_balance: 945000,
        category_name: 'Makanan & Minuman',
        category_icon: '🍔',
        transaction_date: '2026-11-30T02:00:00.000Z',
      });

    const resConfirm = await app.fetch(
      await buildSignedRequest({
        externalMessageId: 'msg-confirm-1',
        senderPhone: '6281234567890',
        type: 'text',
        text: '  ya  ',
      }),
      BASE_ENV
    );
    expect(resConfirm.status).toBe(200);
    expect(confirmSpy).toHaveBeenCalledWith(MOCK_USER.id, activeDraft.id);
    expect(orchestratorSpy).not.toHaveBeenCalled();
    const confirmBody = (await resConfirm.json()) as { reply: string };
    expect(confirmBody.reply).toContain('*Pengeluaran Tercatat*');
    expect(confirmBody.reply).toContain('*Belanja Alfamart*');

    const cancelSpy = vi
      .spyOn(TransactionService.prototype, 'cancelPendingReceipt')
      .mockResolvedValue(true);

    const resCancel = await app.fetch(
      await buildSignedRequest({
        externalMessageId: 'msg-cancel-1',
        senderPhone: '6281234567890',
        type: 'text',
        text: 'batal',
      }),
      BASE_ENV
    );
    expect(resCancel.status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledWith(MOCK_USER.id, activeDraft.id);
    expect(orchestratorSpy).not.toHaveBeenCalled();
    const cancelBody = (await resCancel.json()) as { reply: string };
    expect(cancelBody.reply).toContain('dibatalkan');
  });

  it('handles text confirmation ("simpan") and cancellation ("gak") for active pending_balance_adjustments', async () => {
    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue({
      from: vi.fn(() => ({
        update: () => ({
          eq: () => ({
            eq: async () => ({ error: null }),
          }),
        }),
      })),
    } as never);
    vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue(
      MOCK_USER
    );
    vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(
      null
    );
    vi.spyOn(
      balanceAdjustmentModule,
      'getActivePendingBalanceAdjustment'
    ).mockResolvedValue({
      id: 'adj-uuid-1',
      user_id: MOCK_USER.id,
      changes: [
        {
          walletId: MOCK_WALLET.id,
          walletName: 'BCA',
          previousBalance: 1000000,
          targetBalance: 1200000,
          delta: 200000,
        },
      ],
      reason: 'Rekonsiliasi',
      status: 'pending',
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      created_at: new Date().toISOString(),
    });

    const confirmAdjSpy = vi
      .spyOn(balanceAdjustmentModule, 'confirmBalanceAdjustment')
      .mockResolvedValue({
        ok: true,
        status: 'confirmed',
        plainText: '✅ Saldo Berhasil Diperbarui, Bos',
        htmlText: '✅ <b>Saldo Berhasil Diperbarui, Bos</b>',
      });

    const resConfirm = await app.fetch(
      await buildSignedRequest({
        externalMessageId: 'msg-adj-ok',
        senderPhone: '6281234567890',
        type: 'text',
        text: 'simpan',
      }),
      BASE_ENV
    );
    expect(resConfirm.status).toBe(200);
    expect(confirmAdjSpy).toHaveBeenCalledTimes(1);
    const bodyOk = (await resConfirm.json()) as { reply: string };
    expect(bodyOk.reply).toBe('✅ *Saldo Berhasil Diperbarui, Bos*');

    const cancelAdjSpy = vi
      .spyOn(balanceAdjustmentModule, 'cancelBalanceAdjustment')
      .mockResolvedValue({
        ok: true,
        status: 'cancelled',
        plainText: 'Siap, Bos. Perubahan saldo dibatalkan.',
        htmlText: 'Siap, Bos. Perubahan saldo dibatalkan.',
      });

    const resCancel = await app.fetch(
      await buildSignedRequest({
        externalMessageId: 'msg-adj-no',
        senderPhone: '6281234567890',
        type: 'text',
        text: 'gak',
      }),
      BASE_ENV
    );
    expect(resCancel.status).toBe(200);
    expect(cancelAdjSpy).toHaveBeenCalledTimes(1);
    const bodyNo = (await resCancel.json()) as { reply: string };
    expect(bodyNo.reply).toContain('dibatalkan');
  });

  it('does not lock user when non-confirmation text arrives while a pending receipt draft is active', async () => {
    const activeDraft: PendingReceiptRecord = {
      id: 'draft-uuid-nonblocking',
      user_id: MOCK_USER.id,
      external_message_id: 'wa_gw:msg-img-old',
      merchant: 'Indomaret',
      description: 'Indomaret',
      amount: 25000,
      subtotal: 25000,
      extra_amount: 0,
      type: 'expense',
      category_id: MOCK_CATEGORY.id,
      wallet_id: MOCK_WALLET.id,
      occurred_at: '2026-11-30T02:00:00.000Z',
      items_json: [],
      payment_hint: 'bca',
      status: 'pending',
      created_at: '2026-11-30T02:00:00.000Z',
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };

    vi.spyOn(TransactionService.prototype, 'findWhitelistedUser').mockResolvedValue(
      MOCK_USER
    );
    vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(
      activeDraft
    );
    const processSpy = vi
      .spyOn(BotOrchestrator.prototype, 'processMessage')
      .mockResolvedValue({
        kind: 'reply',
        text: '💸 Uang Keluar Tercatat\n• Item: *Kopi*\n• Nominal: *-Rp18.000*',
        transactionRecorded: true,
        transactionId: 'tx-normal-1',
        event: {
          type: 'transaction_recorded',
          transactionId: 'tx-normal-1',
          txType: 'expense',
          description: 'Kopi',
          amount: 18000,
          category: MOCK_CATEGORY,
          walletName: 'BCA',
          walletBalance: 982000,
          totalBalance: 982000,
          occurredAt: new Date('2026-11-30T02:05:00.000Z'),
          isBackdated: false,
        },
      });

    const res = await app.fetch(
      await buildSignedRequest({
        externalMessageId: 'msg-nonblocking-1',
        senderPhone: '6281234567890',
        type: 'text',
        text: 'kopi 18k bca',
      }),
      BASE_ENV
    );

    expect(res.status).toBe(200);
    expect(processSpy).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as { reply: string };
    expect(body.reply).toContain('*Kopi*');
  });
});

describe('UX Copywriting & Paragraph Spacing Formatting', () => {
  const FORBIDDEN_JARGON = [
    /\bledger\b/i,
    /\bby_item\b/i,
    /\(equal\)/i,
    /\brecorded_mutation\b/i,
    /\baffects_wallet\b/i,
    /\bMerchant:/i,
    /\bGrand Total:/i,
    /\bconfidence rendah\b/i,
    /\bAset likuid\b/i,
  ];

  it('preserves double-newline block spacing and converts bold markers cleanly for WhatsApp across core templates', () => {
    const previewWa = formatReplyForWhatsApp(
      formatReceiptPreviewHtml({
        merchant: 'Fore Coffee',
        items: [{ name: 'Aren Latte', qty: 1, unit_price: 29000, subtotal: 29000 }],
        amount: 29000,
        occurredAt: '2026-12-01T03:00:00.000Z',
        categoryIcon: '🍔',
        categoryName: 'Makanan & Minuman',
        walletName: 'BCA',
        timeZone: 'Asia/Jakarta',
        lowConfidence: true,
      })
    );

    const splitWa = formatReplyForWhatsApp(
      formatSplitResultHtml({
        merchant: 'Warung Mba Yanti',
        occurredAt: '2026-12-01T03:00:00.000Z',
        walletName: 'Tunai',
        categoryIcon: '🍽️',
        categoryName: 'Makanan & Minuman',
        timeZone: 'Asia/Jakarta',
        split: {
          merchant: 'Warung Mba Yanti',
          grand_total: 60000,
          assigned_subtotal: 60000,
          extra_delta: 0,
          my_total: 30000,
          others_total: 30000,
          unassigned_items: [],
          share_text: 'Split Bill Warung Mba Yanti (Total Rp60.000):\n- Saya: Rp30.000\n- Budi: Rp30.000',
          people: [
            {
              name: 'Saya',
              is_self: true,
              items_subtotal: 30000,
              extra_share: 0,
              final_amount: 30000,
              items_summary: '1x Ayam Bakar',
            },
            {
              name: 'Budi',
              is_self: false,
              items_subtotal: 30000,
              extra_share: 0,
              final_amount: 30000,
              items_summary: '1x Soto',
            },
          ],
          friends: [],
        },
      })
    );

    const txWa = formatReplyForWhatsApp(
      formatRecordReply({
        type: 'expense',
        description: 'Nasi Goreng',
        amount: 25000,
        category: MOCK_CATEGORY,
        rpcResult: {
          duplicate: false,
          transaction_id: 'tx-ux-1',
          wallet_name: 'Tunai',
          wallet_balance: 225000,
          total_balance: 1225000,
        },
        timeZone: 'Asia/Jakarta',
      })
    );

    const insuffWa = formatInsufficientBalanceText(
      {
        walletName: 'Tunai',
        currentBalance: 20000,
        requiredAmount: 50000,
        shortfall: 30000,
        operation: 'outflow',
      },
      'whatsapp'
    );

    const clarifWa = formatReplyForWhatsApp(
      buildWalletClarificationPrompt({
        itemSummary: 'esteh Rp74.000',
        wallets: [
          MOCK_WALLET,
          { ...MOCK_WALLET, id: 'w-tunai', name: 'Tunai', slug: 'tunai' },
        ],
      })
    );

    for (const msg of [previewWa, splitWa, txWa, insuffWa, clarifWa]) {
      expect(msg).toContain('\n\n');
      expect(msg).not.toMatch(/\n{3,}/);
      expect(msg).not.toContain(' | ');
      for (const rx of FORBIDDEN_JARGON) {
        expect(msg).not.toMatch(rx);
      }
    }

    expect(previewWa).toContain('• Tempat: *Fore Coffee*');
    expect(previewWa).toContain('*Total Bayar: Rp29.000*');
    expect(splitWa).not.toMatch(/• Dompet:.*\|/);
    expect(insuffWa).toContain('• Kurang: Rp30.000');
    expect(clarifWa).toContain('*Dompet aktif:*\nBCA, Tunai');
  });
});
