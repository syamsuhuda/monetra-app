import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { formatRupiah } from '../../lib/formatter';
import {
  InsufficientBalanceError,
  NegativeTargetBalanceError,
  WalletArchivedError,
  formatInsufficientBalanceText,
} from '../../lib/insufficientBalance';
import { AI_UPSTREAM_BUSY_MESSAGE } from '../../services/aiResilience';
import {
  cancelBalanceAdjustment,
  confirmBalanceAdjustment,
} from '../../services/balanceAdjustmentService';
import { deleteDebt } from '../../services/debtService';
import { BotOrchestrator, type BotOrchestratorResult } from '../../services/botOrchestrator';
import { checkExpenseBudgetWarnings } from '../../services/budgetWarningService';
import { formatSplitOpeningText } from '../../services/splitBillSession';
import {
  appendConversationTurn,
  appendMessage,
  buildReplyPreview,
  getReplyTargetMessage,
  getReplyTargetsBatch,
  getWebChatHistory,
} from '../../services/chatHistoryService';
import {
  computeSha256Hex,
  executeIdempotent,
  validateIdempotencyKeyHeader,
} from '../../services/idempotencyService';
import {
  MAX_RECEIPT_UPLOAD_BYTES,
  processWebReceiptUpload,
} from '../../services/receiptUploadService';
import { createSignedChatImageUrls } from '../../services/storageService';
import type { WebChatButton, WebChatMessage } from '../../types/domain';
import type { Env } from '../../types/env';
import { normalizeSplitBillSharePayload } from '../../utils/splitBillMath';
import {
  makeWebMessage,
  resolveWebContext,
  scheduleBackgroundTask,
  sendIdempotentResponse,
} from './helpers';

export const webChatDomainRoutes = new Hono<{ Bindings: Env }>();

const ChatRequestSchema = z.object({
  text: z.string().trim().min(1).max(2000, 'Pesan maksimal 2.000 karakter.'),
  replyToMessageId: z.string().trim().min(1).nullable().optional(),
});

const ActionRequestSchema = z.object({
  action: z.string().trim().min(1),
  payload: z.string().optional(),
});

function buildWebButtonsFromResult(
  result: Extract<BotOrchestratorResult, { kind: 'reply' }>,
  externalMessageId: string
): WebChatButton[] | undefined {
  if (result.webButtons && result.webButtons.length > 0) {
    return result.webButtons;
  }

  if (result.transactionRecorded && result.transactionId) {
    return [{ label: '❌ Batalkan', action: 'tx_undo', payload: result.transactionId }];
  }
  if (result.reconcileRecorded && result.transactionId) {
    return [{ label: '❌ Batalkan', action: 'tx_undo', payload: result.transactionId }];
  }
  if (result.batchPrefix) {
    return [
      {
        label: '❌ Batalkan Semua',
        action: 'batch_undo',
        payload: externalMessageId,
      },
    ];
  }
  if (result.event.type === 'split_ready') {
    const draftId = result.event.draft.id;
    return [
      { label: '✅ Simpan Porsi Saya', action: 'split_self', payload: draftId },
      { label: '💳 Bayar Semua (Talangi)', action: 'split_talangan', payload: draftId },
      { label: '❌ Batal', action: 'receipt_cancel', payload: draftId },
    ];
  }
  if (
    result.event.type === 'receivables_list' &&
    result.event.receivables.length > 0
  ) {
    return result.event.receivables.slice(0, 6).map((r) => {
      const owed = Math.max(0, Number(r.total_amount) - Number(r.paid_amount));
      return {
        label: `✅ Lunas: ${r.debtor_name} ${formatRupiah(owed)}`,
        action: 'receivable_settle',
        payload: r.id,
      };
    });
  }
  return undefined;
}

/**
 * Shared multipart receipt image upload handler used by both:
 * - POST /api/v1/web/receipt
 * - POST /api/v1/web/chat (when Content-Type is multipart/form-data)
 */
const MAX_RECEIPT_MULTIPART_BYTES = 9 * 1024 * 1024; // 9 MB
const MAX_CHAT_JSON_BYTES = 64 * 1024; // 64 KB
const MAX_RECEIPT_CAPTION_CHARS = 2000;

/**
 * SEC-M1: Inspects raw image magic bytes to allow ONLY JPEG, PNG, or WebP
 * (explicitly rejecting SVG, HTML, polyglots, or spoofed MIME headers).
 */
export function detectAllowedReceiptImageMime(
  buffer: ArrayBuffer,
  declaredMime?: string
): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < 3) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP (require WEBP chunk header for >=12 bytes; allow 4-byte RIFF stub only when declared image/webp)
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  ) {
    if (bytes.byteLength >= 12) {
      if (
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
      ) {
        return 'image/webp';
      }
      return null;
    }
    if ((declaredMime || '').toLowerCase() === 'image/webp') {
      return 'image/webp';
    }
  }

  return null;
}

async function handleWebReceiptUpload(c: Context<{ Bindings: Env }>) {
  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_RECEIPT_MULTIPART_BYTES) {
      return c.json(
        { error: 'Ukuran payload melebihi batas maksimum 9 MB.' },
        413
      );
    }
  }

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: 'Request harus berupa multipart/form-data' }, 400);
  }

  const imageEntry = formData.get('image');
  if (!imageEntry || typeof imageEntry === 'string') {
    return c.json({ error: 'File gambar (field "image") wajib diunggah' }, 400);
  }

  const imageFile = imageEntry as File;
  if (imageFile.size <= 0 || imageFile.size > MAX_RECEIPT_UPLOAD_BYTES) {
    return c.json(
      { error: 'Ukuran gambar harus antara 1 byte hingga 8 MB' },
      400
    );
  }

  const rawType = (imageFile.type || '').toLowerCase();
  if (
    rawType &&
    !['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(rawType)
  ) {
    return c.json(
      { error: 'Format gambar harus JPEG, PNG, atau WebP.' },
      400
    );
  }

  const captionEntry = formData.get('caption') ?? formData.get('text');
  const caption =
    typeof captionEntry === 'string' && captionEntry.trim()
      ? captionEntry.trim()
      : undefined;

  if (caption && caption.length > MAX_RECEIPT_CAPTION_CHARS) {
    return c.json(
      { error: `Keterangan struk maksimal ${MAX_RECEIPT_CAPTION_CHARS} karakter.` },
      400
    );
  }

  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error }, 400);
  }

  const replyToEntry = formData.get('replyToMessageId');
  const rawReplyToId =
    typeof replyToEntry === 'string' && replyToEntry.trim()
      ? replyToEntry.trim()
      : undefined;

  const forceDupEntry = formData.get('forceDuplicate');
  const forceDuplicate =
    typeof forceDupEntry === 'string' &&
    ['true', '1', 'yes'].includes(forceDupEntry.trim().toLowerCase());

  const imageBuffer = await imageFile.arrayBuffer();
  const detectedMime = detectAllowedReceiptImageMime(imageBuffer, rawType);
  if (!detectedMime) {
    return c.json(
      { error: 'File tidak valid. Unggah foto struk berformat JPEG, PNG, atau WebP.' },
      400
    );
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, txService, user } = resolvedCtx.ctx;

  const imageMime = detectedMime;
  const imageSha256 = await computeSha256Hex(imageBuffer);
  const requestHash = idempCheck.key
    ? await computeSha256Hex(
        JSON.stringify({
          imageSha256,
          caption: caption ?? '',
          replyToMessageId: rawReplyToId ?? null,
          forceDuplicate,
        })
      )
    : '';

  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/receipt',
    requestHash,
    staleSeconds: 120,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: () =>
      processWebReceiptUpload({
        env: c.env,
        supabase,
        txService,
        user,
        imageBuffer,
        imageMime,
        caption,
        rawReplyToId,
        forceDuplicate,
        imageSha256,
        scheduleBackground: (task) => scheduleBackgroundTask(c, task),
      }),
  });

  return sendIdempotentResponse(c, idemRes);
}

/**
 * GET /api/v1/web/history
 */
webChatDomainRoutes.get('/history', async (c) => {
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const stored = await getWebChatHistory(supabase, user.id, 30);
  const activeImagePaths = stored
    .filter((row) => Boolean(row.image_path) && !row.image_pruned && !row.image_pruned_at)
    .map((row) => row.image_path as string);
  const replyTargetIds = stored
    .map((row) => row.reply_to_message_id)
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);

  const [signedUrls, replyTargetsMap] = await Promise.all([
    createSignedChatImageUrls(c.env, activeImagePaths, 3600, supabase),
    getReplyTargetsBatch(supabase, user.id, replyTargetIds),
  ]);

  const messages: WebChatMessage[] = stored.map((row) => {
    const isPruned = Boolean(row.image_pruned || row.image_pruned_at);
    const signedUrl =
      row.image_path && !isPruned ? signedUrls.get(row.image_path) : undefined;
    const replyTo = row.reply_to_message_id
      ? replyTargetsMap.get(row.reply_to_message_id)
      : undefined;
    const splitBillPayload = row.split_bill_payload
      ? normalizeSplitBillSharePayload(row.split_bill_payload)
      : null;
    return {
      id: row.id,
      role: row.role === 'model' ? 'assistant' : 'user',
      text: row.content,
      createdAt: row.created_at,
      ...(row.image_path && !isPruned ? { imagePath: row.image_path } : {}),
      ...(signedUrl ? { imageUrl: signedUrl } : {}),
      ...(isPruned ? { imagePruned: true } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(splitBillPayload ? { splitBillPayload } : {}),
      ...(row.tx_meta ? { txMeta: row.tx_meta } : {}),
    };
  });

  return c.json({ messages }, 200);
});

/**
 * POST /api/v1/web/chat
 * Accepts JSON (`{ text, replyToMessageId? }`) for text chat OR multipart/form-data (`image` + optional `caption`/`text`) for receipt uploads.
 */
webChatDomainRoutes.post('/chat', async (c) => {
  const contentType = c.req.header('content-type') || '';
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    return handleWebReceiptUpload(c);
  }

  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_CHAT_JSON_BYTES) {
      return c.json({ error: 'Payload Too Large' }, 413);
    }
  }

  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error }, 400);
  }

  let body: unknown;
  try {
    const rawText = await c.req.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_CHAT_JSON_BYTES) {
      return c.json({ error: 'Payload Too Large' }, 413);
    }
    body = JSON.parse(rawText);
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = ChatRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Field text wajib diisi' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, txService, user } = resolvedCtx.ctx;

  const requestHash = idempCheck.key
    ? await computeSha256Hex(
        JSON.stringify({
          text: parsed.data.text,
          replyToMessageId: parsed.data.replyToMessageId ?? null,
        })
      )
    : '';

  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/chat',
    requestHash,
    staleSeconds: 120,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      const rawReplyToId = parsed.data.replyToMessageId ?? null;
      const replyTarget = rawReplyToId
        ? await getReplyTargetMessage(supabase, user.id, rawReplyToId)
        : null;
      if (rawReplyToId && !replyTarget) {
        console.warn(
          '[webChat] replyToMessageId not found or unauthorized, ignoring:',
          rawReplyToId
        );
      }

      const userMessageId = crypto.randomUUID();
      const modelMessageId = crypto.randomUUID();
      const externalMessageId = idempCheck.key
        ? `web_chat_${idempCheck.key}`.slice(0, 128)
        : `web_${crypto.randomUUID()}`;
      const timeZone = c.env.DEFAULT_TIMEZONE || user.timezone || 'Asia/Jakarta';
      const orchestrator = new BotOrchestrator(txService);

      const result = await orchestrator.processMessage({
        user,
        text: parsed.data.text,
        source: 'web',
        externalMessageId,
        timeZone,
        replyTarget,
        userMessageId,
        modelMessageId,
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
        return { status: 200, body: { messages: [] } };
      }

      if (result.aiUnavailable) {
        return {
          status: 503,
          body: {
            error: AI_UPSTREAM_BUSY_MESSAGE,
            code: 'AI_UPSTREAM_UNAVAILABLE',
            retryable: true,
          },
        };
      }

      // Convert legacy paired WhatsApp single-*bold* -> Markdown **bold** on non-agent replies
      // WITHOUT destroying "* bullet" lists or arithmetic "2 * 3 = 6"
      const cleanText = result.persistedByAgent
        ? result.text
        : result.text.replace(
            /(^|[\s(>])\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*(?!\*)/gm,
            '$1**$2**'
          );
      const buttons = buildWebButtonsFromResult(result, externalMessageId);
      const splitBillPayload = result.splitBillPayload ?? null;
      const txMeta = result.txMeta ?? null;
      const reconciliationPreview = result.reconciliationPreview ?? null;

      if (!result.persistedByAgent && result.event.type !== 'reset_history') {
        await appendConversationTurn(supabase, user.id, parsed.data.text, cleanText, {
          replyToMessageId: replyTarget?.id ?? null,
          userMessageId,
          modelMessageId,
          splitBillPayload,
          txMeta,
        });
      }

      const replyTo = replyTarget ? buildReplyPreview(replyTarget) : undefined;
      const assistantMsg = makeWebMessage('assistant', cleanText, buttons, modelMessageId);
      if (splitBillPayload) {
        assistantMsg.splitBillPayload = splitBillPayload;
      }
      if (txMeta) {
        assistantMsg.txMeta = txMeta;
      }
      if (reconciliationPreview) {
        assistantMsg.reconciliationPreview = reconciliationPreview;
      }

      return {
        status: 200,
        body: {
          messages: [assistantMsg],
          userMessageId,
          assistantMessageId: modelMessageId,
          ...(replyTo ? { replyTo } : {}),
          ...(splitBillPayload ? { splitBillPayload } : {}),
          ...(txMeta ? { txMeta } : {}),
          ...(reconciliationPreview ? { reconciliationPreview } : {}),
        },
      };
    },
  });

  return sendIdempotentResponse(c, idemRes);
});

/**
 * POST /api/v1/web/receipt
 * Accepts multipart/form-data (`image` + optional `caption`), scans directly from uploaded bytes.
 */
webChatDomainRoutes.post('/receipt', async (c) => handleWebReceiptUpload(c));

/**
 * POST /api/v1/web/action
 * Executes interactive button actions (`receipt_confirm`, `receipt_split_prompt`, `split_self`, `split_talangan`, `receipt_cancel`, `tx_undo`, `batch_undo`, `receivable_settle`, `confirm_balance_adjustment`, `cancel_balance_adjustment`).
 */
webChatDomainRoutes.post('/action', async (c) => {
  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_CHAT_JSON_BYTES) {
      return c.json({ error: 'Payload Too Large' }, 413);
    }
  }

  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error }, 400);
  }

  let body: unknown;
  try {
    const rawText = await c.req.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_CHAT_JSON_BYTES) {
      return c.json({ error: 'Payload Too Large' }, 413);
    }
    body = JSON.parse(rawText);
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = ActionRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Field action wajib diisi' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, txService, user } = resolvedCtx.ctx;

  const { action, payload } = parsed.data;
  const requestHash = idempCheck.key
    ? await computeSha256Hex(JSON.stringify({ action, payload: payload ?? null }))
    : '';

  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/action',
    requestHash,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      let replyText = '';
      let buttons: WebChatButton[] | undefined;

      switch (action) {
        case 'receipt_confirm': {
          if (!payload) return { status: 400, body: { error: 'payload draftId wajib diisi' } };
          const res = await txService.confirmPendingReceipt(user.id, payload);
          if (!res.confirmed || !res.transaction_id) {
            replyText =
              res.code === 'INSUFFICIENT_BALANCE'
                ? formatInsufficientBalanceText(
                    {
                      walletName: res.wallet_name ?? 'Dompet',
                      currentBalance: res.current_balance ?? 0,
                      requiredAmount: res.required_amount ?? 0,
                      shortfall: res.shortfall ?? 0,
                      operation: 'receipt',
                    },
                    'plain'
                  )
                : `⚠️ ${res.message ?? 'Struk tidak dapat dikonfirmasi.'}`;
          } else {
            const warnings =
              (res.type ?? 'expense') === 'expense'
                ? await checkExpenseBudgetWarnings(
                    supabase,
                    user.id,
                    [res.category_name ?? 'Lainnya'],
                    res.transaction_date ?? null
                  )
                : [];
            const baseLines = [
              '💸 **Pengeluaran Tercatat**',
              '',
              `• Keterangan: **${res.description ?? '-'}**`,
              `• Nominal: **-${formatRupiah(res.amount ?? 0)}**`,
              `• Kategori: ${res.category_icon ?? '📌'} ${res.category_name ?? 'Lainnya'}`,
              `• Dompet: ${res.wallet_name ?? '-'}`,
              `• Sisa saldo: **${formatRupiah(res.wallet_balance ?? 0)}**`,
              `• Total saldo dompet: **${formatRupiah(res.total_balance ?? 0)}**`,
            ];
            replyText =
              warnings.length > 0
                ? `${baseLines.join('\n')}\n\n${warnings.join('\n')}`
                : baseLines.join('\n');
            buttons = [{ label: '❌ Batalkan', action: 'tx_undo', payload: res.transaction_id }];
          }
          break;
        }

        case 'receipt_split_prompt': {
          if (!payload) return { status: 400, body: { error: 'payload draftId wajib diisi' } };
          const draft = await txService.getPendingReceipt(user.id, payload);
          if (!draft || (draft.status !== 'pending' && draft.status !== 'split_ready' && draft.status !== 'awaiting_split')) {
            replyText = '⚠️ Ringkasan struk tidak ditemukan atau sudah diproses sebelumnya.';
          } else {
            await txService.updatePendingReceiptStatus(user.id, draft.id, 'awaiting_split');
            const wallets = await txService.getUserWallets(user.id);
            const wallet = wallets.find((w) => w.id === draft.wallet_id) ?? wallets[0];
            replyText = formatSplitOpeningText({
              merchant: draft.merchant,
              items: draft.items_json ?? [],
              grandTotal: Number(draft.amount),
              subtotal: draft.subtotal,
              extraAmount: draft.extra_amount,
              occurredAt: draft.occurred_at,
              walletName: wallet?.name ?? 'Tunai',
              timeZone: c.env.DEFAULT_TIMEZONE || user.timezone || 'Asia/Jakarta',
            });
            buttons = [{ label: '❌ Batal', action: 'receipt_cancel', payload: draft.id }];
          }
          break;
        }

        case 'receipt_cancel': {
          if (!payload) return { status: 400, body: { error: 'payload draftId wajib diisi' } };
          const cancelled = await txService.cancelPendingReceipt(user.id, payload);
          replyText = cancelled
            ? '❌ Pencatatan struk dibatalkan. Saldo dompet tidak berubah.'
            : 'ℹ️ Struk ini sudah diproses atau tidak ditemukan.';
          break;
        }

        case 'split_self': {
          if (!payload) return { status: 400, body: { error: 'payload draftId wajib diisi' } };
          const res = await txService.confirmSplitSelfOnly(user.id, payload);
          if (!res.confirmed || !res.transaction_id) {
            replyText =
              res.code === 'INSUFFICIENT_BALANCE'
                ? formatInsufficientBalanceText(
                    {
                      walletName: res.wallet_name ?? 'Dompet',
                      currentBalance: res.current_balance ?? 0,
                      requiredAmount: res.required_amount ?? 0,
                      shortfall: res.shortfall ?? 0,
                      operation: 'split_bill',
                    },
                    'markdown'
                  )
                : `⚠️ ${res.message ?? 'Gagal menyimpan bagian Anda.'}`;
          } else {
            replyText = [
              '💸 **Bagian Anda Tercatat**',
              '',
              `• Keterangan: **${res.description ?? '-'}**`,
              `• Nominal: **-${formatRupiah(res.amount ?? 0)}**`,
              `• Dompet: ${res.wallet_name ?? '-'}`,
              `• Sisa saldo: **${formatRupiah(res.wallet_balance ?? 0)}**`,
              `• Total saldo dompet: **${formatRupiah(res.total_balance ?? 0)}**`,
            ].join('\n');
            buttons = [{ label: '❌ Batalkan', action: 'tx_undo', payload: res.transaction_id }];
          }
          break;
        }

        case 'split_talangan': {
          if (!payload) return { status: 400, body: { error: 'payload draftId wajib diisi' } };
          const res = await txService.confirmSplitTalangan(user.id, payload);
          if (!res.confirmed) {
            replyText =
              res.code === 'INSUFFICIENT_BALANCE'
                ? formatInsufficientBalanceText(
                    {
                      walletName: res.wallet_name ?? 'Dompet',
                      currentBalance: res.current_balance ?? 0,
                      requiredAmount: res.required_amount ?? 0,
                      shortfall: res.shortfall ?? 0,
                      operation: 'split_bill',
                    },
                    'markdown'
                  )
                : `⚠️ ${res.message ?? 'Gagal menyimpan talangan.'}`;
          } else {
            replyText = [
              `💳 **Split Bill & Talangan Tercatat — ${res.merchant ?? '-'}**`,
              '',
              `• Total terpotong dari ${res.wallet_name ?? '-'}: **-${formatRupiah(res.grand_total ?? 0)}**`,
              `• Bagian saya: **${formatRupiah(res.my_amount ?? 0)}**`,
              `• Talangan teman (${res.receivables_count ?? 0} tagihan — ${res.friend_names ?? '-'}): **${formatRupiah(res.others_total ?? 0)}**`,
              `• Sisa saldo ${res.wallet_name ?? '-'}: **${formatRupiah(res.wallet_balance ?? 0)}**`,
              `• Total saldo dompet: **${formatRupiah(res.total_balance ?? 0)}**`,
            ].join('\n');
          }
          break;
        }

        case 'tx_undo': {
          if (!payload) return { status: 400, body: { error: 'payload transactionId wajib diisi' } };
          try {
            const res = await txService.undoTransactionById(user.id, payload);
            replyText = res.undone
              ? `↩️ **Transaksi Dibatalkan**\n\n• ${res.description ?? '-'} (${formatRupiah(res.amount ?? 0)})\n• Saldo ${res.wallet_name ?? '-'}: **${formatRupiah(res.wallet_balance ?? 0)}**`
              : `ℹ️ ${res.message ?? 'Transaksi sudah dibatalkan.'}`;
          } catch (err) {
            if (err instanceof InsufficientBalanceError) {
              replyText = formatInsufficientBalanceText(err.details, 'markdown');
            } else if (err instanceof WalletArchivedError) {
              replyText = `⚠️ ${err.message}`;
            } else {
              throw err;
            }
          }
          break;
        }

        case 'batch_undo': {
          if (!payload) return { status: 400, body: { error: 'payload prefix wajib diisi' } };
          if (!/^[A-Za-z0-9:_-]{4,110}$/.test(payload.trim())) {
            return { status: 400, body: { error: 'Format prefix batch tidak valid.' } };
          }
          try {
            const res = await txService.undoTransactionsBatch(user.id, `${payload.trim()}_`);
            replyText = res.undone
              ? `↩️ **${res.undone_count} Catatan Transaksi Dibatalkan**\n\n• Total saldo dompet: **${formatRupiah(res.total_balance ?? 0)}**`
              : `ℹ️ ${res.message ?? 'Catatan transaksi ini sudah dibatalkan.'}`;
          } catch (err) {
            if (err instanceof InsufficientBalanceError) {
              replyText = formatInsufficientBalanceText(err.details, 'markdown');
            } else if (err instanceof WalletArchivedError) {
              replyText = `⚠️ ${err.message}`;
            } else {
              throw err;
            }
          }
          break;
        }

        case 'receivable_settle': {
          if (!payload) return { status: 400, body: { error: 'payload receivableId wajib diisi' } };
          try {
            const res = await txService.settleReceivable({
              userId: user.id,
              receivableId: payload,
              externalMessageId: idempCheck.key
                ? `web_settle_${idempCheck.key}`.slice(0, 128)
                : `web_settle_${crypto.randomUUID()}`,
            });
            replyText = res.settled
              ? `✅ **Pelunasan Tagihan Tercatat**\n\n• Dari: **${res.debtor_name}** (**+${formatRupiah(res.paid_amount ?? 0)}**)\n• Masuk ke dompet: ${res.wallet_name}\n• Total saldo dompet: **${formatRupiah(res.total_balance ?? 0)}**`
              : `ℹ️ ${res.message ?? 'Tagihan ini sudah lunas.'}`;
          } catch (err) {
            if (err instanceof InsufficientBalanceError) {
              replyText = formatInsufficientBalanceText(err.details, 'markdown');
            } else if (err instanceof WalletArchivedError) {
              replyText = `⚠️ ${err.message}`;
            } else {
              throw err;
            }
          }
          break;
        }

        case 'confirm_balance_adjustment': {
          if (!payload) return { status: 400, body: { error: 'payload adjustmentId wajib diisi' } };
          try {
            const res = await confirmBalanceAdjustment({
              txService,
              userId: user.id,
              adjustmentId: payload,
              externalMessageIdPrefix: idempCheck.key
                ? `web_bal_${idempCheck.key}`.slice(0, 110)
                : `web_bal_${crypto.randomUUID()}`,
            });
            replyText = res.plainText;
          } catch (err) {
            if (err instanceof WalletArchivedError || err instanceof NegativeTargetBalanceError) {
              replyText = `⚠️ ${err.message}`;
            } else {
              throw err;
            }
          }
          break;
        }

        case 'cancel_balance_adjustment': {
          if (!payload) return { status: 400, body: { error: 'payload adjustmentId wajib diisi' } };
          const res = await cancelBalanceAdjustment({
            supabase,
            userId: user.id,
            adjustmentId: payload,
          });
          replyText = res.plainText;
          break;
        }

        case 'debt_delete': {
          if (!payload) return { status: 400, body: { error: 'payload debtId wajib diisi' } };
          try {
            const delRes = await deleteDebt(supabase, user.id, payload);
            if (!delRes.deleted) {
              replyText = 'ℹ️ Catatan pinjaman sudah dibatalkan atau tidak ditemukan.';
            } else {
              const walletNote = delRes.updatedWallet
                ? ` Saldo ${delRes.updatedWallet.name} dikembalikan menjadi ${formatRupiah(delRes.updatedWallet.balance)}.`
                : ' Saldo dompet tidak berubah.';
              replyText = `↩️ Catatan pinjaman dibatalkan.${walletNote}`;
            }
          } catch (err) {
            if (err instanceof InsufficientBalanceError) {
              replyText = formatInsufficientBalanceText(err.details, 'markdown');
              break;
            }
            if (err instanceof WalletArchivedError) {
              replyText = `⚠️ ${err.message}`;
              break;
            }
            const msg = err instanceof Error ? err.message : '';
            if (msg === 'DEBT_HAS_PAYMENTS') {
              replyText =
                '⚠️ Pinjaman ini sudah memiliki pembayaran/cicilan sehingga tidak dapat dibatalkan langsung. Kelola melalui tab Riwayat → Pinjaman.';
            } else if (msg === 'TALANGAN_DELETE_UNSUPPORTED') {
              replyText =
                '⚠️ Tagihan dari split bill atau talangan tidak dapat dihapus langsung agar kekayaan bersih tetap akurat. Tandai lunas saat teman sudah mengganti.';
            } else {
              throw err;
            }
          }
          break;
        }

        default:
          return { status: 400, body: { error: `Aksi tidak dikenal: ${action}` } };
      }

      const actionMessageId = crypto.randomUUID();
      await appendMessage(supabase, user.id, 'model', replyText, undefined, actionMessageId);

      return {
        status: 200,
        body: {
          messages: [makeWebMessage('assistant', replyText, buttons, actionMessageId)],
          assistantMessageId: actionMessageId,
        },
      };
    },
  });

  return sendIdempotentResponse(c, idemRes);
});
