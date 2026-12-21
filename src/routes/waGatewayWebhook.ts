import type { SupabaseClient } from '@supabase/supabase-js';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { verifyWaGatewaySignature } from '../lib/crypto';
import { formatRupiah } from '../lib/formatter';
import { formatInsufficientBalanceText } from '../lib/insufficientBalance';
import { createSupabaseAdmin } from '../lib/supabase';
import { formatReplyForWhatsApp } from '../lib/whatsappFormatter';
import {
  cancelBalanceAdjustment,
  confirmBalanceAdjustment,
  getActivePendingBalanceAdjustment,
} from '../services/balanceAdjustmentService';
import { BotOrchestrator } from '../services/botOrchestrator';
import { checkExpenseBudgetWarnings } from '../services/budgetWarningService';
import type { ResolvedReplyTarget } from '../services/chatHistoryService';
import { computeSha256Hex, executeIdempotent } from '../services/idempotencyService';
import {
  analyzeReceiptImage,
  reconcileReceiptOcrMath,
  resolveReceiptOverrides,
} from '../services/receiptOcrService';
import {
  computeSplitDraftProgress,
  extractDraftPeople,
  formatSplitOpeningText,
  formatSplitPartialProgressText,
  normalizeReceiptItemsForSplit,
  resolveInitialSplitFromCaption,
} from '../services/splitBillSession';
import {
  formatReceiptPreviewHtml,
  formatSplitResultHtml,
  formatTalanganConfirmedHtml,
  formatTelegramTransactionCard,
} from '../services/telegramService';
import { TransactionService } from '../services/transactionService';
import type {
  PendingReceiptItem,
  PendingReceiptRecord,
  UserRecord,
} from '../types/domain';
import type { Env } from '../types/env';

export const waGatewayWebhookRoutes = new Hono<{ Bindings: Env }>();

const MAX_RAW_BODY_BYTES = 6 * 1024 * 1024; // 6 MB
const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB
const MAX_TIMESTAMP_SKEW_SECONDS = 300; // 5 minutes
const MIN_SECRET_LENGTH = 32;
const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

const POSITIVE_CONFIRM_REGEX = /^(?:ya|iya|y|simpan|ok|oke|lanjut|setuju)$/i;
const CANCEL_CONFIRM_REGEX = /^(?:batal|tidak|no|cancel|gak|enggak)$/i;

const WA_TEXT_CONFIRM_PROMPT =
  'Balas *ya* untuk menyimpan ke catatan keuangan, atau *batal* untuk membatalkan.';
const WA_BALANCE_CONFIRM_PROMPT =
  'Balas *ya* untuk menyimpan perubahan saldo, atau *batal* untuk membatalkan.';

const WaGatewayPayloadSchema = z
  .object({
    externalMessageId: z.string().trim().min(1).max(128),
    senderPhone: z.string().trim().min(1).max(32),
    senderJid: z.string().trim().max(128).nullable().optional(),
    timestamp: z.number().int().nonnegative().optional(),
    type: z.enum(['text', 'image']),
    text: z.string().max(4000).nullable().optional(),
    quotedText: z.string().max(1000).nullable().optional(),
    image: z
      .object({
        base64: z.string().min(1),
        mimeType: z.enum(ALLOWED_MIME_TYPES),
        bytes: z.number().int().nonnegative().optional(),
      })
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.type === 'text') {
      if (!data.text || !data.text.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['text'],
          message: 'Field text wajib diisi untuk type="text"',
        });
      }
      return;
    }

    if (!data.image || !data.image.base64.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['image'],
        message: 'Field image wajib diisi untuk type="image"',
      });
    }
  });

type WaGatewayPayload = z.infer<typeof WaGatewayPayloadSchema>;
type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];

const textEncoder = new TextEncoder();

function jsonNoStore(
  c: Context<{ Bindings: Env }>,
  body: Record<string, unknown>,
  status: 200 | 400 | 401 | 403 | 409 | 413 | 500 | 503
) {
  c.header('Cache-Control', 'no-store');
  return c.json(body, status);
}

export function normalizeWaPhone(raw: string): string {
  const digits = raw.replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.startsWith('08')) {
    return `62${digits.slice(1)}`;
  }
  if (digits.startsWith('8')) {
    return `62${digits}`;
  }
  return digits;
}

function parseAllowedWaPhones(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  const phones = new Set<string>();
  for (const part of raw.split(',')) {
    const normalized = normalizeWaPhone(part.trim());
    if (normalized) {
      phones.add(normalized);
    }
  }
  return phones;
}

function hasValidImageMagicBytes(
  bytes: Uint8Array,
  mimeType: AllowedMimeType
): boolean {
  if (mimeType === 'image/jpeg') {
    return (
      bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    );
  }
  if (mimeType === 'image/png') {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  // image/webp: RIFF....WEBP
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function decodeAndValidateImage(
  base64Raw: string,
  mimeType: AllowedMimeType
): Uint8Array | null {
  const trimmed = base64Raw.trim();
  if (!trimmed || /^data:/i.test(trimmed)) {
    return null;
  }

  const compact = trimmed.replace(/\s+/g, '');
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return null;
  }

  // Quick decoded upper-bound check before allocating full Uint8Array
  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes <= 0 || estimatedBytes > MAX_IMAGE_BYTES + 3) {
    return null;
  }

  let binary: string;
  try {
    binary = atob(compact);
  } catch {
    return null;
  }

  if (binary.length === 0 || binary.length > MAX_IMAGE_BYTES) {
    return null;
  }

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  if (!hasValidImageMagicBytes(bytes, mimeType)) {
    return null;
  }

  return bytes;
}

async function resolveVerifiedWaUser(params: {
  supabase: SupabaseClient;
  txService: TransactionService;
  normalizedPhone: string;
  env: Env;
}): Promise<UserRecord | null> {
  const { supabase, txService, normalizedPhone, env } = params;

  const direct = await txService.findWhitelistedUser(normalizedPhone);
  if (direct) return direct;

  if (normalizedPhone.startsWith('628')) {
    const localPhone = `0${normalizedPhone.slice(2)}`;
    const localMatch = await txService.findWhitelistedUser(localPhone);
    if (localMatch) return localMatch;
  }

  const appUserId = env.APP_USER_ID?.trim();
  if (appUserId && typeof supabase?.from === 'function') {
    const { data, error } = await supabase
      .from('users')
      .select(
        'id, phone_number, telegram_chat_id, full_name, default_wallet_id, currency, timezone'
      )
      .eq('id', appUserId)
      .maybeSingle();

    if (!error && data) {
      return data as UserRecord;
    }
  }

  const ownerFallback = await txService.findWhitelistedUser('monetra-owner');
  if (ownerFallback) return ownerFallback;

  return null;
}

function isReceiptDraftActive(draft: PendingReceiptRecord | null): draft is PendingReceiptRecord {
  if (!draft) return false;
  if (draft.expires_at) {
    const expMs = Date.parse(draft.expires_at);
    if (!Number.isNaN(expMs) && expMs <= Date.now()) {
      return false;
    }
  }
  return (
    draft.status === 'pending' ||
    draft.status === 'split_ready' ||
    draft.status === 'awaiting_split'
  );
}

async function handlePendingTextConfirmation(params: {
  text: string;
  user: UserRecord;
  supabase: SupabaseClient;
  txService: TransactionService;
  timeZone: string;
  externalId: string;
}): Promise<{ handled: false } | { handled: true; reply: string }> {
  const { text, user, supabase, txService, timeZone, externalId } = params;
  const trimmed = text.trim();
  const isPositive = POSITIVE_CONFIRM_REGEX.test(trimmed);
  const isCancel = CANCEL_CONFIRM_REGEX.test(trimmed);

  if (!isPositive && !isCancel) {
    return { handled: false };
  }

  // 1. Prioritize active pending receipt drafts
  const activeDraft =
    typeof txService.getActiveReceiptDraft === 'function'
      ? await txService.getActiveReceiptDraft(user.id)
      : null;

  if (isReceiptDraftActive(activeDraft)) {
    if (isCancel) {
      await txService.cancelPendingReceipt(user.id, activeDraft.id);
      return {
        handled: true,
        reply: '❌ Pencatatan struk dibatalkan. Saldo dompet tidak berubah.',
      };
    }

    if (activeDraft.status === 'awaiting_split') {
      const existingPeople = extractDraftPeople(activeDraft.split_json);
      if (existingPeople.length > 0) {
        const progress = computeSplitDraftProgress(
          normalizeReceiptItemsForSplit(activeDraft.items_json ?? []),
          Number(activeDraft.amount),
          existingPeople
        );
        if (progress.remaining.length > 0) {
          return {
            handled: true,
            reply: formatReplyForWhatsApp(
              `${formatSplitPartialProgressText(activeDraft.merchant, progress)}\n\nLengkapi sisa pembagian dulu sebelum menyimpan, atau balas *batal* untuk membatalkan.`
            ),
          };
        }
      }
      return {
        handled: true,
        reply:
          'ℹ️ Struk ini sedang menunggu rincian pembagian split bill.\n\nKirim rincian pembagiannya, atau balas *batal* untuk membatalkan.',
      };
    }

    if (activeDraft.status === 'split_ready') {
      const splitRes = await txService.confirmSplitTalangan(user.id, activeDraft.id);
      if (!splitRes.confirmed) {
        return {
          handled: true,
          reply:
            splitRes.code === 'INSUFFICIENT_BALANCE'
              ? formatInsufficientBalanceText(
                  {
                    walletName: splitRes.wallet_name ?? 'Dompet',
                    currentBalance: splitRes.current_balance ?? 0,
                    requiredAmount: splitRes.required_amount ?? 0,
                    shortfall: splitRes.shortfall ?? 0,
                    operation: 'split_bill',
                  },
                  'whatsapp'
                )
              : formatReplyForWhatsApp(
                  `⚠️ ${splitRes.message ?? 'Gagal menyimpan hasil split bill.'}`
                ),
        };
      }
      return {
        handled: true,
        reply: formatReplyForWhatsApp(formatTalanganConfirmedHtml(splitRes)),
      };
    }

    const confirmed = await txService.confirmPendingReceipt(user.id, activeDraft.id);
    if (!confirmed.confirmed || !confirmed.transaction_id) {
      return {
        handled: true,
        reply:
          confirmed.code === 'INSUFFICIENT_BALANCE'
            ? formatInsufficientBalanceText(
                {
                  walletName: confirmed.wallet_name ?? 'Dompet',
                  currentBalance: confirmed.current_balance ?? 0,
                  requiredAmount: confirmed.required_amount ?? 0,
                  shortfall: confirmed.shortfall ?? 0,
                  operation: 'receipt',
                },
                'whatsapp'
              )
            : formatReplyForWhatsApp(
                `⚠️ ${confirmed.message ?? 'Struk tidak dapat dikonfirmasi.'}`
              ),
      };
    }

    const budgetWarnings =
      (confirmed.type ?? 'expense') === 'expense'
        ? await checkExpenseBudgetWarnings(
            supabase,
            user.id,
            [confirmed.category_name ?? 'Lainnya'],
            confirmed.transaction_date ?? null
          )
        : [];

    const cardHtml = formatTelegramTransactionCard({
      txType: confirmed.type ?? 'expense',
      description: confirmed.description ?? '-',
      amount: confirmed.amount ?? 0,
      categoryIcon: confirmed.category_icon ?? '📌',
      categoryName: confirmed.category_name ?? 'Lainnya',
      walletName: confirmed.wallet_name ?? '-',
      walletBalance: confirmed.wallet_balance ?? 0,
      totalBalance: confirmed.total_balance ?? 0,
      occurredAt: confirmed.transaction_date ?? new Date(),
      timeZone,
    });

    const combined =
      budgetWarnings.length > 0
        ? `${cardHtml}\n\n${budgetWarnings.join('\n')}`
        : cardHtml;

    return {
      handled: true,
      reply: formatReplyForWhatsApp(combined),
    };
  }

  // 2. Fallback to active pending balance adjustments (e.g. /setsaldo confirmation)
  const activeAdj =
    typeof supabase?.from === 'function'
      ? await getActivePendingBalanceAdjustment(supabase, user.id)
      : null;

  if (activeAdj) {
    if (isPositive) {
      const res = await confirmBalanceAdjustment({
        txService,
        userId: user.id,
        adjustmentId: activeAdj.id,
        externalMessageIdPrefix: externalId,
      });
      return {
        handled: true,
        reply: formatReplyForWhatsApp(res.htmlText || res.plainText),
      };
    }

    const res = await cancelBalanceAdjustment({
      supabase,
      userId: user.id,
      adjustmentId: activeAdj.id,
    });
    return {
      handled: true,
      reply: formatReplyForWhatsApp(res.htmlText || res.plainText),
    };
  }

  return { handled: false };
}

async function handleWaReceiptImage(params: {
  env: Env;
  user: UserRecord;
  txService: TransactionService;
  imageBytes: Uint8Array;
  mimeType: AllowedMimeType;
  caption?: string;
  externalId: string;
  timeZone: string;
}): Promise<{ duplicate: boolean; reply: string | null; transientUnavailable?: boolean }> {
  const {
    env,
    user,
    txService,
    imageBytes,
    mimeType,
    caption,
    externalId,
    timeZone,
  } = params;

  const existingDraft = await txService.findPendingReceiptByExternalId(
    user.id,
    externalId
  );
  if (existingDraft) {
    return { duplicate: true, reply: null };
  }

  const [categories, wallets] = await Promise.all([
    txService.getCategoriesByType(user.id, 'expense'),
    txService.getUserWallets(user.id),
  ]);

  const analysis = await analyzeReceiptImage(env, {
    imageBuffer: imageBytes.buffer as ArrayBuffer,
    mimeType,
    caption,
    categories,
    wallets,
  });

  if (!analysis.ok) {
    return {
      duplicate: false,
      reply: formatReplyForWhatsApp(analysis.userMessage),
      ...(analysis.isTransientUnavailable ? { transientUnavailable: true } : {}),
    };
  }

  const ocr = analysis.data;
  if (!ocr.is_valid_receipt || ocr.total_amount <= 0) {
    return {
      duplicate: false,
      reply:
        '⚠️ Gambar ini sepertinya bukan struk atau total pembayaran tidak terbaca jelas. Coba foto lebih terang/dekat atau catat manual via teks.',
    };
  }

  const resolved = resolveReceiptOverrides({
    ocr,
    caption,
    wallets,
    defaultWalletId: user.default_wallet_id,
    categories,
  });

  const items: PendingReceiptItem[] = ocr.items.slice(0, 50).map((it) => {
    const qty = it.qty || 1;
    const unitPrice =
      it.unit_price && it.unit_price > 0
        ? it.unit_price
        : Math.round(it.subtotal / Math.max(qty, 1));
    return {
      name: it.name,
      qty,
      unit_price: unitPrice,
      subtotal: it.subtotal,
    };
  });

  const subtotalVal = ocr.subtotal > 0 ? ocr.subtotal : null;
  const extraVal = subtotalVal ? ocr.total_amount - subtotalVal : 0;

  const splitOutcome = await resolveInitialSplitFromCaption({
    env,
    merchant: ocr.merchant.trim() || 'Struk Belanja',
    items,
    grandTotal: ocr.total_amount,
    caption,
    walletNames: wallets.map((w) => w.name),
  });
  const splitResult = splitOutcome.splitResult;
  const initialStatus: PendingReceiptRecord['status'] = splitOutcome.status;

  const draft = await txService.createPendingReceipt({
    userId: user.id,
    externalMessageId: externalId,
    merchant: ocr.merchant.trim() || 'Struk Belanja',
    description: resolved.description,
    amount: ocr.total_amount,
    subtotal: subtotalVal,
    extraAmount: extraVal,
    type: 'expense',
    categoryId: resolved.category?.id ?? null,
    walletId: resolved.wallet?.id ?? null,
    occurredAt: resolved.occurredAtIso,
    items,
    paymentHint: ocr.detected_wallet || ocr.payment_method || null,
    status: initialStatus,
    splitJson: splitResult ?? splitOutcome.draftState ?? null,
  });

  const mathWarning = analysis.mathWarning ?? reconcileReceiptOcrMath(ocr);
  const warningLines = mathWarning.hasDiscrepancy
    ? [
        '',
        '⚠️ *Catatan Selisih Hitung Struk:*',
        `• Hitungan item: ${formatRupiah(mathWarning.computedTotal)} vs struk: ${formatRupiah(mathWarning.ocrGrandTotal)} (selisih ${formatRupiah(mathWarning.discrepancy)})`,
        ...(mathWarning.discountWarning
          ? [`• Catatan diskon: ${mathWarning.discountWarning}`]
          : []),
      ]
    : [];

  if (initialStatus === 'awaiting_split') {
    const bodyText = splitOutcome.partialProgress
      ? formatSplitPartialProgressText(draft.merchant, splitOutcome.partialProgress)
      : formatSplitOpeningText({
          merchant: draft.merchant,
          items,
          grandTotal: Number(draft.amount),
          subtotal: draft.subtotal,
          extraAmount: draft.extra_amount,
          occurredAt: draft.occurred_at,
          walletName: resolved.wallet?.name ?? 'Tunai',
          timeZone,
          lowConfidence: ocr.confidence === 'low',
        });
    const fullReply = [
      formatReplyForWhatsApp(bodyText),
      ...(splitOutcome.validationError
        ? ['', formatReplyForWhatsApp(splitOutcome.validationError)]
        : []),
      ...warningLines,
    ].join('\n');
    return {
      duplicate: false,
      reply: fullReply,
    };
  }

  const previewHtml =
    initialStatus === 'split_ready' && splitResult
      ? formatSplitResultHtml({
          merchant: draft.merchant,
          occurredAt: draft.occurred_at,
          walletName: resolved.wallet?.name ?? 'Tunai',
          categoryIcon: resolved.category?.icon ?? '📌',
          categoryName: resolved.category?.name ?? 'Lainnya',
          split: splitResult,
          timeZone,
        })
      : formatReceiptPreviewHtml({
          merchant: draft.merchant,
          items,
          amount: Number(draft.amount),
          subtotal: draft.subtotal,
          extraAmount: draft.extra_amount,
          occurredAt: draft.occurred_at,
          categoryIcon: resolved.category?.icon ?? '📌',
          categoryName: resolved.category?.name ?? 'Lainnya',
          walletName: resolved.wallet?.name ?? 'Tunai',
          timeZone,
          lowConfidence: ocr.confidence === 'low',
        });

  const formattedPreview = formatReplyForWhatsApp(previewHtml);
  const fullReply = [
    formattedPreview,
    ...warningLines,
    '',
    WA_TEXT_CONFIRM_PROMPT,
  ].join('\n');

  return {
    duplicate: false,
    reply: fullReply,
  };
}

/**
 * Self-hosted WhatsApp Gateway 2-way Inbound Webhook (POST /api/v1/webhooks/wa-gateway)
 */
waGatewayWebhookRoutes.post('/webhooks/wa-gateway', async (c) => {
  const secret = c.env.WA_GATEWAY_WEBHOOK_SECRET?.trim();
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    return jsonNoStore(
      c,
      { ok: false, error: 'WA gateway integration disabled' },
      503
    );
  }

  const contentLengthHeader = c.req.header('Content-Length');
  if (contentLengthHeader) {
    const declaredSize = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_RAW_BODY_BYTES) {
      return jsonNoStore(c, { ok: false, error: 'Payload Too Large' }, 413);
    }
  }

  const rawBody = await c.req.text();
  if (textEncoder.encode(rawBody).byteLength > MAX_RAW_BODY_BYTES) {
    return jsonNoStore(c, { ok: false, error: 'Payload Too Large' }, 413);
  }

  const timestampHeader = c.req.header('X-WA-Gateway-Timestamp')?.trim();
  const signatureHeader = c.req.header('X-WA-Gateway-Signature')?.trim();

  if (!timestampHeader || !/^\d+$/.test(timestampHeader)) {
    return jsonNoStore(c, { ok: false, error: 'Unauthorized' }, 401);
  }

  const requestTsSec = Number.parseInt(timestampHeader, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !Number.isSafeInteger(requestTsSec) ||
    Math.abs(nowSec - requestTsSec) > MAX_TIMESTAMP_SKEW_SECONDS
  ) {
    return jsonNoStore(c, { ok: false, error: 'Unauthorized' }, 401);
  }

  const validSig = await verifyWaGatewaySignature(
    timestampHeader,
    rawBody,
    signatureHeader,
    secret
  );
  if (!validSig) {
    return jsonNoStore(c, { ok: false, error: 'Unauthorized' }, 401);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return jsonNoStore(c, { ok: false, error: 'Invalid JSON payload' }, 400);
  }

  const parsedResult = WaGatewayPayloadSchema.safeParse(parsedJson);
  if (!parsedResult.success) {
    return jsonNoStore(
      c,
      { ok: false, error: 'Invalid webhook payload' },
      400
    );
  }

  const payload: WaGatewayPayload = parsedResult.data;
  const normalizedPhone = normalizeWaPhone(payload.senderPhone);
  const allowedPhones = parseAllowedWaPhones(c.env.ALLOWED_WA_PHONES);

  if (!normalizedPhone || !allowedPhones.has(normalizedPhone)) {
    return jsonNoStore(c, { ok: false, error: 'Forbidden sender' }, 403);
  }

  let decodedImage: Uint8Array | null = null;
  if (payload.type === 'image') {
    decodedImage = decodeAndValidateImage(
      payload.image!.base64,
      payload.image!.mimeType
    );
    if (!decodedImage) {
      return jsonNoStore(
        c,
        { ok: false, error: 'Invalid image payload' },
        400
      );
    }
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const txService = new TransactionService(supabase);
    const user = await resolveVerifiedWaUser({
      supabase,
      txService,
      normalizedPhone,
      env: c.env,
    });

    if (!user) {
      return jsonNoStore(c, { ok: false, error: 'Forbidden sender' }, 403);
    }

    const namespacedId = `wa_gw:${payload.externalMessageId}`;
    const dbExternalId =
      namespacedId.length <= 128
        ? namespacedId
        : `wa_gw_${(await computeSha256Hex(namespacedId)).slice(0, 122)}`;
    const requestHash = await computeSha256Hex(
      JSON.stringify({
        id: namespacedId,
        type: payload.type,
        text: payload.text ?? null,
      })
    );
    const timeZone = c.env.DEFAULT_TIMEZONE || user.timezone || 'Asia/Jakarta';

    const idemRes = await executeIdempotent({
      supabase,
      userId: user.id,
      key: dbExternalId,
      endpoint: 'POST /api/v1/webhooks/wa-gateway',
      requestHash,
      staleSeconds: 120,
      execute: async () => {
        if (payload.type === 'image') {
          const ocrRes = await handleWaReceiptImage({
            env: c.env,
            user,
            txService,
            imageBytes: decodedImage!,
            mimeType: payload.image!.mimeType,
            caption: payload.text?.trim() || undefined,
            externalId: dbExternalId,
            timeZone,
          });

          if (ocrRes.duplicate) {
            return {
              status: 200,
              body: { ok: true, ignored: false, duplicate: true, reply: null },
            };
          }

          if (ocrRes.transientUnavailable) {
            return {
              status: 503,
              body: {
                ok: false,
                ignored: false,
                duplicate: false,
                retryable: true,
                reply: ocrRes.reply,
              },
            };
          }

          return {
            status: 200,
            body: {
              ok: true,
              ignored: false,
              duplicate: false,
              reply: ocrRes.reply,
            },
          };
        }

        const textBody = payload.text!.trim();

        const pendingRes = await handlePendingTextConfirmation({
          text: textBody,
          user,
          supabase,
          txService,
          timeZone,
          externalId: dbExternalId,
        });

        if (pendingRes.handled) {
          return {
            status: 200,
            body: {
              ok: true,
              ignored: false,
              duplicate: false,
              reply: pendingRes.reply,
            },
          };
        }

        const quotedContent = payload.quotedText?.trim();
        const replyTarget: ResolvedReplyTarget | null = quotedContent
          ? {
              id: `wa_quoted_${dbExternalId}`,
              role: 'model',
              content: quotedContent,
              created_at: new Date(
                (payload.timestamp ?? nowSec) * 1000
              ).toISOString(),
              image_path: null,
              receipt_memory: null,
            }
          : null;

        const orchestrator = new BotOrchestrator(txService);
        const result = await orchestrator.processMessage({
          user,
          text: textBody,
          source: 'whatsapp',
          externalMessageId: dbExternalId,
          timeZone,
          replyTarget,
          env: {
            SUPABASE_URL: c.env.SUPABASE_URL,
            SUPABASE_SERVICE_ROLE_KEY: c.env.SUPABASE_SERVICE_ROLE_KEY,
            AI_API_KEY: c.env.AI_API_KEY,
            AI_PROVIDER: c.env.AI_PROVIDER,
            AI_AGENT_MODEL: c.env.AI_AGENT_MODEL,
            AI_VISION_MODEL: c.env.AI_VISION_MODEL,
            AI_FALLBACK_MODEL: c.env.AI_FALLBACK_MODEL,
            GEMINI_FALLBACK_MODELS: c.env.GEMINI_FALLBACK_MODELS,
            FALLBACK_AI_BASE_URL: c.env.FALLBACK_AI_BASE_URL,
            FALLBACK_AI_API_KEY: c.env.FALLBACK_AI_API_KEY,
            FALLBACK_AI_TEXT_MODEL: c.env.FALLBACK_AI_TEXT_MODEL,
            FALLBACK_AI_VISION_MODEL: c.env.FALLBACK_AI_VISION_MODEL,
            FALLBACK_AI_PROVIDER_NAME: c.env.FALLBACK_AI_PROVIDER_NAME,
            BOT_NAME: c.env.BOT_NAME,
            USER_FULL_NAME: c.env.USER_FULL_NAME,
            USER_NICKNAME: c.env.USER_NICKNAME,
          },
        });

        if (result.kind === 'duplicate') {
          return {
            status: 200,
            body: { ok: true, ignored: false, duplicate: true, reply: null },
          };
        }

        let replyText = formatReplyForWhatsApp(result.htmlText ?? result.text);
        const needsBalanceConfirmPrompt = result.webButtons?.some(
          (btn) => btn.action === 'confirm_balance_adjustment'
        );
        const needsReceiptOrSplitConfirmPrompt =
          result.event.type === 'split_ready' ||
          result.webButtons?.some(
            (btn) => btn.action === 'split_talangan' || btn.action === 'receipt_confirm'
          );
        const alreadyHasConfirmPrompt =
          /(?:balas\s+\*?ya\*?|ketik\s+\*?simpan\*?)\s+untuk\s+(?:menyimpan|mencatat)/i.test(
            replyText
          );
        if (needsBalanceConfirmPrompt) {
          replyText = `${replyText}\n\n${WA_BALANCE_CONFIRM_PROMPT}`;
        } else if (needsReceiptOrSplitConfirmPrompt && !alreadyHasConfirmPrompt) {
          replyText = `${replyText}\n\n${WA_TEXT_CONFIRM_PROMPT}`;
        }

        if (result.aiUnavailable) {
          return {
            status: 503,
            body: {
              ok: false,
              ignored: false,
              duplicate: false,
              retryable: true,
              reply: replyText,
            },
          };
        }

        return {
          status: 200,
          body: {
            ok: true,
            ignored: false,
            duplicate: false,
            reply: replyText,
          },
        };
      },
    });

    if (idemRes.replayed) {
      return jsonNoStore(
        c,
        { ok: true, ignored: false, duplicate: true, reply: null },
        200
      );
    }

    const outStatus =
      idemRes.status === 409 ? 409 : idemRes.status === 503 ? 503 : 200;
    return jsonNoStore(
      c,
      (idemRes.body as Record<string, unknown>) ?? {
        ok: true,
        ignored: false,
        duplicate: false,
        reply: null,
      },
      outStatus
    );
  } catch (err) {
    const safeCode = err instanceof Error ? err.name : 'Error';
    console.error('[wa-gateway-webhook] Processing failed:', {
      type: payload.type,
      externalMessageId: payload.externalMessageId,
      error: safeCode,
    });
    return jsonNoStore(
      c,
      { ok: false, error: 'Internal Server Error' },
      500
    );
  }
});
