import { Hono } from 'hono';
import { timingSafeEqualStrings } from '../lib/crypto';
import { formatRupiah } from '../lib/formatter';
import {
  InsufficientBalanceError,
  WalletArchivedError,
  formatInsufficientBalanceText,
} from '../lib/insufficientBalance';
import { createSupabaseAdmin } from '../lib/supabase';
import {
  cancelBalanceAdjustment,
  confirmBalanceAdjustment,
} from '../services/balanceAdjustmentService';
import { BotOrchestrator } from '../services/botOrchestrator';
import {
  type ResolvedReplyTarget,
  cancelPendingResetConfirmation,
  consumePendingResetConfirmation,
  resetUserSession,
} from '../services/chatHistoryService';
import { checkExpenseBudgetWarnings } from '../services/budgetWarningService';
import { deleteDebt } from '../services/debtService';
import {
  computeSha256Hex,
  executeIdempotent,
} from '../services/idempotencyService';
import {
  analyzeReceiptImage,
  reconcileReceiptOcrMath,
  resolveReceiptOverrides,
} from '../services/receiptOcrService';
import {
  formatSplitPartialProgressHtml,
  isCompleteSplitResult,
  resolveInitialSplitFromCaption,
} from '../services/splitBillSession';
import {
  answerCallbackQuery,
  buildBatchUndoKeyboard,
  buildCategoryPickerKeyboard,
  buildReceiptCategoryPickerKeyboard,
  buildReceiptPreviewKeyboard,
  buildReceiptWalletPickerKeyboard,
  buildReceivableWalletKeyboard,
  buildReceivablesKeyboard,
  buildReconcileUndoKeyboard,
  buildSplitPromptKeyboard,
  buildSplitResultKeyboard,
  buildTransactionQuickEditKeyboard,
  buildWalletPickerKeyboard,
  downloadFileAsBuffer,
  editTelegramMessageText,
  escapeHtml,
  formatReceiptPreviewHtml,
  formatSplitPromptHtml,
  formatSplitResultHtml,
  formatTalanganConfirmedHtml,
  formatTelegramBatchUndoReply,
  formatTelegramEventReply,
  formatTelegramTransactionCard,
  formatTelegramUndoReply,
  formatTelegramUnlinkedUserReply,
  formatTelegramUnsupportedReply,
  getFilePath,
  parseTelegramCallbackData,
  sendTelegramMessage,
} from '../services/telegramService';
import { TransactionService } from '../services/transactionService';
import type { PendingReceiptItem, PendingReceiptRecord, UserRecord } from '../types/domain';
import type { Env } from '../types/env';
import {
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramPhotoSize,
  type TelegramUpdate,
  TelegramUpdateSchema,
} from '../types/telegram';

export const telegramWebhookRoutes = new Hono<{ Bindings: Env }>();

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024; // 4 MB
const OPTIMAL_PHOTO_BYTES = 250_000; // 250 KB

function parseAllowedTelegramIds(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  );
}

function isTelegramSenderAllowed(
  allowedIds: Set<string>,
  fromId: number | undefined,
  chatId: number | undefined
): boolean {
  if (allowedIds.size === 0) return false;
  if (fromId !== undefined && allowedIds.has(String(fromId))) return true;
  if (chatId !== undefined && allowedIds.has(String(chatId))) return true;
  return false;
}

/**
 * Selects optimal photo resolution for fast, sharp receipt OCR:
 * 1) Longest side in 800..1280px (prefer <= 250KB if multiple)
 * 2) Largest photo >= 600px with file_size <= 250KB
 * 3) Smallest photo >= 600px with file_size <= 4MB
 * 4) Fallback to largest photo <= 4MB (or last element)
 */
export function pickOptimalPhoto(
  photos: TelegramPhotoSize[]
): TelegramPhotoSize | null {
  if (photos.length === 0) return null;

  const maxSide = (p: TelegramPhotoSize) => Math.max(p.width, p.height);
  const underMaxDoc = photos.filter(
    (p) => p.file_size === undefined || p.file_size <= MAX_DOCUMENT_BYTES
  );
  const pool = underMaxDoc.length > 0 ? underMaxDoc : photos;

  const idealRange = pool.filter((p) => {
    const side = maxSide(p);
    return side >= 800 && side <= 1280;
  });
  if (idealRange.length > 0) {
    const compactIdeal = idealRange.filter(
      (p) => p.file_size === undefined || p.file_size <= OPTIMAL_PHOTO_BYTES
    );
    const chosenList = compactIdeal.length > 0 ? compactIdeal : idealRange;
    return chosenList[chosenList.length - 1];
  }

  const sharpCompact = pool.filter(
    (p) =>
      maxSide(p) >= 600 &&
      (p.file_size === undefined || p.file_size <= OPTIMAL_PHOTO_BYTES)
  );
  if (sharpCompact.length > 0) {
    return sharpCompact[sharpCompact.length - 1];
  }

  const sharpAny = pool.filter((p) => maxSide(p) >= 600);
  if (sharpAny.length > 0) {
    return sharpAny[0];
  }

  return pool[pool.length - 1];
}

function inferMimeTypeFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

/**
 * Telegram Bot API Webhook (POST /api/v1/webhook/telegram)
 */
telegramWebhookRoutes.post('/webhook/telegram', async (c) => {
  const secretHeader = c.req.header('X-Telegram-Bot-Api-Secret-Token');
  if (
    !timingSafeEqualStrings(secretHeader, c.env.TELEGRAM_WEBHOOK_SECRET)
  ) {
    return c.json({ error: 'Unauthorized: Invalid Telegram secret token' }, 401);
  }

  let jsonPayload: unknown;
  try {
    jsonPayload = await c.req.json();
  } catch {
    return c.json({ status: 'ignored' }, 200);
  }

  const parsedUpdate = TelegramUpdateSchema.safeParse(jsonPayload);
  if (!parsedUpdate.success) {
    return c.json({ status: 'ignored' }, 200);
  }

  const update = parsedUpdate.data;
  if (!update.message && !update.callback_query) {
    return c.json({ status: 'ignored' }, 200);
  }

  const allowedIds = parseAllowedTelegramIds(c.env.ALLOWED_TELEGRAM_IDS);
  const isImageUpdate = Boolean(
    update.message?.photo?.length ||
      update.message?.document?.mime_type?.startsWith('image/')
  );
  const shouldAwaitDirectly =
    isImageUpdate || Boolean(c.env.AI_API_KEY && update.message?.text);

  // Await directly for AI Vision & AI Agent calls to avoid Cloudflare's 30s waitUntil limit
  if (shouldAwaitDirectly) {
    await handleTelegramUpdate(update, allowedIds, c.env);
    return c.json({ status: 'ok' }, 200);
  }

  const processPromise = handleTelegramUpdate(update, allowedIds, c.env);

  try {
    c.executionCtx.waitUntil(processPromise);
  } catch {
    await processPromise;
  }

  return c.json({ status: 'ok' }, 200);
});

async function handleTelegramUpdate(
  update: TelegramUpdate,
  allowedIds: Set<string>,
  env: Env
): Promise<void> {
  try {
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, allowedIds, env, update.update_id);
      return;
    }

    if (update.message) {
      await handleMessage(update.message, allowedIds, env, update.update_id);
    }
  } catch (err) {
    const rawErr = err instanceof Error ? err.message : 'Unknown error';
    const token = env.TELEGRAM_BOT_TOKEN?.trim();
    const scrubbedErr = (token ? rawErr.split(token).join('<REDACTED>') : rawErr).replace(
      /bot\d+:[A-Za-z0-9_-]{20,}/g,
      'bot<REDACTED>'
    );
    console.error('[telegram-webhook] Processing failed:', scrubbedErr);
    const fallbackChatId =
      update.message?.chat.id ?? update.callback_query?.message?.chat.id;
    if (fallbackChatId) {
      await sendTelegramMessage(
        env,
        fallbackChatId,
        '⚠️ Terjadi kendala sementara di server. Silakan coba beberapa saat lagi ya, Bos.'
      ).catch(() => {});
    }
  }
}

async function handleMessage(
  message: TelegramMessage,
  allowedIds: Set<string>,
  env: Env,
  updateId?: number
): Promise<void> {
  const chatId = message.chat.id;
  const fromId = message.from?.id;

  if (!isTelegramSenderAllowed(allowedIds, fromId, chatId)) {
    console.warn('[telegram-webhook] Unauthorized sender ignored');
    return;
  }

  const supabase = createSupabaseAdmin(env);
  const txService = new TransactionService(supabase);
  const user = await txService.findUserByTelegramChatId(chatId);

  if (!user) {
    await sendTelegramMessage(
      env,
      chatId,
      formatTelegramUnlinkedUserReply(chatId)
    );
    return;
  }

  const runMessageLogic = async () => {
    const selectedPhoto = message.photo ? pickOptimalPhoto(message.photo) : null;
    const isImageDocument = Boolean(
      message.document?.mime_type?.startsWith('image/')
    );

    if (selectedPhoto || isImageDocument) {
      if (
        isImageDocument &&
        message.document?.file_size !== undefined &&
        message.document.file_size > MAX_DOCUMENT_BYTES
      ) {
        await sendTelegramMessage(
          env,
          chatId,
          '⚠️ Ukuran file gambar terlalu besar (> 4MB). Kirimkan foto terkompresi langsung atau perkecil ukuran gambarnya.'
        );
        return { status: 200, body: { ok: true } };
      }

      const fileId = selectedPhoto?.file_id ?? message.document!.file_id;
      const explicitMime = isImageDocument
        ? message.document!.mime_type
        : undefined;

      await handleReceiptPhotoMessage({
        message,
        chatId,
        user,
        fileId,
        explicitMime,
        txService,
        env,
      });
      return { status: 200, body: { ok: true } };
    }

    if (!message.text) {
      await sendTelegramMessage(env, chatId, formatTelegramUnsupportedReply());
      return { status: 200, body: { ok: true } };
    }

    const orchestrator = new BotOrchestrator(txService);
    const timeZone = env.DEFAULT_TIMEZONE || user.timezone || 'Asia/Jakarta';
    const replyText =
      message.reply_to_message?.text?.trim() ||
      message.reply_to_message?.caption?.trim() ||
      '';
    const replyTarget: ResolvedReplyTarget | null =
      replyText && message.reply_to_message
        ? {
            id: `tg_reply_${chatId}_${message.reply_to_message.message_id}`,
            role: message.reply_to_message.from?.is_bot ? 'model' : 'user',
            content: replyText,
            created_at: new Date(
              (message.reply_to_message.date ?? message.date) * 1000
            ).toISOString(),
            image_path: null,
            receipt_memory: null,
          }
        : null;
    const result = await orchestrator.processMessage({
      user,
      text: message.text,
      source: 'telegram',
      externalMessageId: `tg_${chatId}_${message.message_id}`,
      timeZone,
      replyTarget,
      env: {
        AI_API_KEY: env.AI_API_KEY,
        AI_PROVIDER: env.AI_PROVIDER,
        AI_AGENT_MODEL: env.AI_AGENT_MODEL,
        AI_VISION_MODEL: env.AI_VISION_MODEL,
        AI_FALLBACK_MODEL: env.AI_FALLBACK_MODEL,
        GEMINI_FALLBACK_MODELS: env.GEMINI_FALLBACK_MODELS,
        FALLBACK_AI_BASE_URL: env.FALLBACK_AI_BASE_URL,
        FALLBACK_AI_API_KEY: env.FALLBACK_AI_API_KEY,
        FALLBACK_AI_TEXT_MODEL: env.FALLBACK_AI_TEXT_MODEL,
        FALLBACK_AI_VISION_MODEL: env.FALLBACK_AI_VISION_MODEL,
        FALLBACK_AI_PROVIDER_NAME: env.FALLBACK_AI_PROVIDER_NAME,
        BOT_NAME: env.BOT_NAME,
        USER_FULL_NAME: env.USER_FULL_NAME,
        USER_NICKNAME: env.USER_NICKNAME,
      },
    });

    if (result.kind === 'duplicate') {
      return { status: 200, body: { ok: true, duplicate: true } };
    }

    const htmlReply =
      result.htmlText ?? formatTelegramEventReply(result.event, timeZone);

    let replyMarkup = result.replyMarkup;
    if (!replyMarkup) {
      if (result.transactionRecorded && result.transactionId) {
        replyMarkup = buildTransactionQuickEditKeyboard(result.transactionId);
      } else if (result.reconcileRecorded && result.transactionId) {
        replyMarkup = buildReconcileUndoKeyboard(result.transactionId);
      } else if (result.batchPrefix) {
        replyMarkup = buildBatchUndoKeyboard(message.message_id);
      } else if (result.event.type === 'split_ready') {
        replyMarkup = buildSplitResultKeyboard(result.event.draft.id);
      } else if (
        result.event.type === 'receivables_list' &&
        result.event.receivables.length > 0
      ) {
        replyMarkup = buildReceivablesKeyboard(result.event.receivables);
      }
    }

    await sendTelegramMessage(
      env,
      chatId,
      htmlReply,
      replyMarkup ? { reply_markup: replyMarkup } : undefined
    );

    if (result.aiUnavailable) {
      return { status: 503, body: { ok: false, retryable: true } };
    }
    return { status: 200, body: { ok: true } };
  };

  const tgUpdKey =
    updateId !== undefined
      ? `tg_upd_${updateId}`.slice(0, 128)
      : `tg_msg_${chatId}_${message.message_id}`.slice(0, 128);
  const reqHash = await computeSha256Hex(tgUpdKey);
  await executeIdempotent({
    supabase,
    userId: user.id,
    key: tgUpdKey,
    endpoint: 'POST /api/v1/webhook/telegram:message',
    requestHash: reqHash,
    staleSeconds: 150,
    execute: runMessageLogic,
  });
}

async function handleReceiptPhotoMessage(params: {
  message: TelegramMessage;
  chatId: number;
  user: UserRecord;
  fileId: string;
  explicitMime?: string;
  txService: TransactionService;
  env: Env;
}): Promise<void> {
  const { message, chatId, user, fileId, explicitMime, txService, env } = params;
  const timeZone = env.DEFAULT_TIMEZONE || user.timezone || 'Asia/Jakarta';
  const externalMessageId = `tg_${message.message_id}`;

  // Early idempotency check in case Telegram retries the same photo update
  const existingDraft = await txService.findPendingReceiptByExternalId(
    user.id,
    externalMessageId
  );
  if (existingDraft) {
    return;
  }

  const loadingMessageId = await sendTelegramMessage(
    env,
    chatId,
    '🔍 Sedang membaca struk dengan AI...'
  );

  const showError = async (msg: string) => {
    if (loadingMessageId !== null) {
      await editTelegramMessageText(env, chatId, loadingMessageId, msg);
    } else {
      await sendTelegramMessage(env, chatId, msg);
    }
  };

  const downloadStart = Date.now();
  try {
    const filePath = await getFilePath(env, fileId);
    const imageBuffer = await downloadFileAsBuffer(env, filePath);
    const downloadMs = Date.now() - downloadStart;
    const mimeType = explicitMime ?? inferMimeTypeFromPath(filePath);

    const [categories, wallets] = await Promise.all([
      txService.getCategoriesByType(user.id, 'expense'),
      txService.getUserWallets(user.id),
    ]);

    const analysis = await analyzeReceiptImage(env, {
      imageBuffer,
      mimeType,
      caption: message.caption,
      categories,
      wallets,
      downloadMs,
    });

    if (!analysis.ok) {
      await showError(escapeHtml(analysis.userMessage));
      return;
    }

    const ocr = analysis.data;
    if (!ocr.is_valid_receipt || ocr.total_amount <= 0) {
      await showError(
        '⚠️ Gambar ini sepertinya bukan struk atau total pembayaran tidak terbaca jelas. Coba foto lebih terang/dekat atau catat manual via teks.'
      );
      return;
    }

    const resolved = resolveReceiptOverrides({
      ocr,
      caption: message.caption,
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

    // Check if user included split bill intent or instructions directly in the photo caption
    const splitOutcome = await resolveInitialSplitFromCaption({
      env,
      merchant: ocr.merchant.trim() || 'Struk Belanja',
      items,
      grandTotal: ocr.total_amount,
      caption: message.caption,
      walletNames: wallets.map((w) => w.name),
    });
    const splitResult = splitOutcome.splitResult;
    const initialStatus: PendingReceiptRecord['status'] = splitOutcome.status;

    const draft = await txService.createPendingReceipt({
      userId: user.id,
      externalMessageId,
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
      paymentHint: ocr.detected_wallet || null,
      status: initialStatus,
      splitJson: splitResult ?? splitOutcome.draftState ?? null,
    });

    const mathWarning = analysis.mathWarning ?? reconcileReceiptOcrMath(ocr);
    const mathWarningHtml = mathWarning.hasDiscrepancy
      ? [
          '',
          '⚠️ <b>Catatan Selisih Hitung Struk:</b>',
          `• Hitungan item (+ pajak/layanan - diskon): <b>${escapeHtml(formatRupiah(mathWarning.computedTotal))}</b> vs struk: <b>${escapeHtml(formatRupiah(mathWarning.ocrGrandTotal))}</b> (selisih ${escapeHtml(formatRupiah(mathWarning.discrepancy))})`,
          ...(mathWarning.discountWarning
            ? [`• Catatan diskon: ${escapeHtml(mathWarning.discountWarning)}`]
            : []),
        ].join('\n')
      : '';

    const previewHtml =
      initialStatus === 'split_ready' && splitResult
        ? `${formatSplitResultHtml({
            merchant: draft.merchant,
            occurredAt: draft.occurred_at,
            walletName: resolved.wallet?.name ?? 'Tunai',
            categoryIcon: resolved.category?.icon ?? '📌',
            categoryName: resolved.category?.name ?? 'Lainnya',
            split: splitResult,
            timeZone,
          })}${mathWarningHtml}`
        : initialStatus === 'awaiting_split'
          ? `${
              splitOutcome.partialProgress
                ? formatSplitPartialProgressHtml(draft.merchant, splitOutcome.partialProgress)
                : formatSplitPromptHtml(draft.merchant, items, Number(draft.amount), {
                    subtotal: draft.subtotal,
                    extraAmount: draft.extra_amount,
                    occurredAt: draft.occurred_at,
                    walletName: resolved.wallet?.name ?? 'Tunai',
                    timeZone,
                    lowConfidence: ocr.confidence === 'low',
                  })
            }${splitOutcome.validationError ? `\n\n${escapeHtml(splitOutcome.validationError)}` : ''}${mathWarningHtml}`
          : `${formatReceiptPreviewHtml({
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
            })}${mathWarningHtml}`;

    const markup =
      initialStatus === 'split_ready'
        ? buildSplitResultKeyboard(draft.id)
        : initialStatus === 'awaiting_split'
          ? buildSplitPromptKeyboard(draft.id)
          : buildReceiptPreviewKeyboard(draft.id);

    if (loadingMessageId !== null) {
      await editTelegramMessageText(env, chatId, loadingMessageId, previewHtml, {
        reply_markup: markup,
      });
    } else {
      await sendTelegramMessage(env, chatId, previewHtml, {
        reply_markup: markup,
      });
    }
  } catch (err) {
    const elapsedMs = Date.now() - downloadStart;
    const errCode = err instanceof Error ? err.message : 'Unknown error';
    console.error('[telegram-webhook] Receipt scan failed:', {
      stage: 'download_or_save',
      elapsedMs,
      error: errCode,
    });
    await showError(
      '⚠️ Gagal memproses foto struk. Coba kirim ulang atau catat manual via teks.'
    );
  }
}

async function renderDraftPreviewToMessage(params: {
  env: Env;
  chatId: number;
  messageId: number;
  user: UserRecord;
  draft: PendingReceiptRecord;
  txService: TransactionService;
  timeZone: string;
}): Promise<void> {
  const { env, chatId, messageId, user, draft, txService, timeZone } = params;
  const [categories, wallets] = await Promise.all([
    txService.getCategoriesByType(user.id, draft.type),
    txService.getUserWallets(user.id),
  ]);

  const cat =
    categories.find((c) => c.id === draft.category_id) ??
    categories.find((c) => c.slug === 'lainnya') ??
    categories[0];
  const wallet =
    wallets.find((w) => w.id === draft.wallet_id) ?? wallets[0];

  if (draft.status === 'split_ready' && isCompleteSplitResult(draft.split_json)) {
    const html = formatSplitResultHtml({
      merchant: draft.merchant,
      occurredAt: draft.occurred_at,
      walletName: wallet?.name ?? 'Tunai',
      categoryIcon: cat?.icon ?? '📌',
      categoryName: cat?.name ?? 'Lainnya',
      split: draft.split_json,
      timeZone,
    });
    await editTelegramMessageText(env, chatId, messageId, html, {
      reply_markup: buildSplitResultKeyboard(draft.id),
    });
    return;
  }

  const html = formatReceiptPreviewHtml({
    merchant: draft.merchant,
    items: draft.items_json ?? [],
    amount: Number(draft.amount),
    subtotal: draft.subtotal,
    extraAmount: draft.extra_amount,
    occurredAt: draft.occurred_at,
    categoryIcon: cat?.icon ?? '📌',
    categoryName: cat?.name ?? 'Lainnya',
    walletName: wallet?.name ?? 'Tunai',
    timeZone,
  });

  await editTelegramMessageText(env, chatId, messageId, html, {
    reply_markup: buildReceiptPreviewKeyboard(draft.id),
  });
}

async function handleCallbackQuery(
  callbackQuery: TelegramCallbackQuery,
  allowedIds: Set<string>,
  env: Env,
  updateId?: number
): Promise<void> {
  const chatId = callbackQuery.message?.chat.id;
  const messageId = callbackQuery.message?.message_id;
  const fromId = callbackQuery.from.id;

  if (!isTelegramSenderAllowed(allowedIds, fromId, chatId)) {
    console.warn('[telegram-webhook] Unauthorized callback ignored');
    return;
  }

  const parsedAction = parseTelegramCallbackData(callbackQuery.data);
  if (parsedAction.action === 'unknown') {
    await answerCallbackQuery(env, callbackQuery.id);
    return;
  }

  const targetChatId = chatId ?? fromId;
  const supabase = createSupabaseAdmin(env);
  const txService = new TransactionService(supabase);
  const user = await txService.findUserByTelegramChatId(targetChatId);

  if (!user) {
    await answerCallbackQuery(env, callbackQuery.id, 'Akun belum tertaut.');
    await sendTelegramMessage(
      env,
      targetChatId,
      formatTelegramUnlinkedUserReply(targetChatId)
    );
    return;
  }

  // CONC-M2: Key undo_last callbacks by chat+message so rapid double-taps cannot undo 2 consecutive transactions
  const cbKey =
    parsedAction.action === 'undo_last' && messageId !== undefined
      ? `tg_undo_last_${targetChatId}_${messageId}`.slice(0, 128)
      : `tg_cb_${callbackQuery.id || updateId || `${targetChatId}_${messageId}`}`.slice(0, 128);
  const cbHash = await computeSha256Hex(`${cbKey}:${callbackQuery.data ?? ''}`);
  await executeIdempotent({
    supabase,
    userId: user.id,
    key: cbKey,
    endpoint: 'POST /api/v1/webhook/telegram:callback',
    requestHash: cbHash,
    staleSeconds: 150,
    execute: async () => {
      await executeTelegramCallbackAction({
        callbackQuery,
        parsedAction,
        targetChatId,
        messageId,
        txService,
        supabase,
        user,
        env,
      });
      return { status: 200, body: { ok: true } };
    },
  });
}

async function executeTelegramCallbackAction(params: {
  callbackQuery: TelegramCallbackQuery;
  parsedAction: ReturnType<typeof parseTelegramCallbackData>;
  targetChatId: number;
  messageId: number | undefined;
  txService: TransactionService;
  supabase: ReturnType<typeof createSupabaseAdmin>;
  user: NonNullable<Awaited<ReturnType<TransactionService['findUserByTelegramChatId']>>>;
  env: Env;
}): Promise<void> {
  const { callbackQuery, parsedAction, targetChatId, messageId, txService, supabase, user, env } = params;
  const timeZone = env.DEFAULT_TIMEZONE || user.timezone || 'Asia/Jakarta';

  switch (parsedAction.action) {
    case 'undo_last': {
      try {
        const undoResult = await txService.undoLastTransaction(user.id);
        await sendTelegramMessage(
          env,
          targetChatId,
          formatTelegramUndoReply(undoResult)
        );
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          undoResult.undone ? 'Transaksi dibatalkan.' : 'Tidak ada transaksi.'
        );
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          await sendTelegramMessage(
            env,
            targetChatId,
            formatInsufficientBalanceText(err.details, 'html')
          );
          await answerCallbackQuery(env, callbackQuery.id, 'Saldo dompet tidak mencukupi untuk pembatalan.');
        } else if (err instanceof WalletArchivedError) {
          await sendTelegramMessage(env, targetChatId, `⚠️ ${escapeHtml(err.message)}`);
          await answerCallbackQuery(env, callbackQuery.id, 'Dompet sudah diarsipkan.');
        } else {
          throw err;
        }
      }
      return;
    }

    case 'undo_tx': {
      try {
        const undoResult = await txService.undoTransactionById(
          user.id,
          parsedAction.txId
        );
        await sendTelegramMessage(
          env,
          targetChatId,
          formatTelegramUndoReply(undoResult)
        );
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          undoResult.undone ? 'Transaksi dibatalkan.' : 'Sudah dibatalkan.'
        );
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          await sendTelegramMessage(
            env,
            targetChatId,
            formatInsufficientBalanceText(err.details, 'html')
          );
          await answerCallbackQuery(env, callbackQuery.id, 'Saldo dompet tidak mencukupi untuk pembatalan.');
        } else if (err instanceof WalletArchivedError) {
          await sendTelegramMessage(env, targetChatId, `⚠️ ${escapeHtml(err.message)}`);
          await answerCallbackQuery(env, callbackQuery.id, 'Dompet sudah diarsipkan.');
        } else {
          throw err;
        }
      }
      return;
    }

    case 'undo_batch': {
      const prefix = `tg_${targetChatId}_${parsedAction.tgMessageId}_`;
      try {
        const batchRes = await txService.undoTransactionsBatch(user.id, prefix);
        await sendTelegramMessage(
          env,
          targetChatId,
          formatTelegramBatchUndoReply(batchRes)
        );
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          batchRes.undone ? 'Batch transaksi dibatalkan.' : 'Sudah dibatalkan.'
        );
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          await sendTelegramMessage(
            env,
            targetChatId,
            formatInsufficientBalanceText(err.details, 'html')
          );
          await answerCallbackQuery(env, callbackQuery.id, 'Saldo dompet tidak mencukupi untuk pembatalan.');
        } else if (err instanceof WalletArchivedError) {
          await sendTelegramMessage(env, targetChatId, `⚠️ ${escapeHtml(err.message)}`);
          await answerCallbackQuery(env, callbackQuery.id, 'Dompet sudah diarsipkan.');
        } else {
          throw err;
        }
      }
      return;
    }

    case 'balance_adj_confirm': {
      const res = await confirmBalanceAdjustment({
        txService,
        userId: user.id,
        adjustmentId: parsedAction.adjustmentId,
        externalMessageIdPrefix: `tg_bal_${callbackQuery.id}`,
      });
      if (messageId !== undefined) {
        await editTelegramMessageText(env, targetChatId, messageId, res.htmlText);
      } else {
        await sendTelegramMessage(env, targetChatId, res.htmlText);
      }
      await answerCallbackQuery(
        env,
        callbackQuery.id,
        res.ok ? 'Saldo diperbarui.' : res.plainText.slice(0, 120)
      );
      return;
    }

    case 'balance_adj_cancel': {
      const res = await cancelBalanceAdjustment({
        supabase,
        userId: user.id,
        adjustmentId: parsedAction.adjustmentId,
      });
      if (messageId !== undefined) {
        await editTelegramMessageText(env, targetChatId, messageId, res.htmlText);
      } else {
        await sendTelegramMessage(env, targetChatId, res.htmlText);
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Perubahan saldo dibatalkan.');
      return;
    }

    case 'debt_delete': {
      try {
        const delRes = await deleteDebt(supabase, user.id, parsedAction.debtId);
        if (!delRes.deleted) {
          const alreadyMsg =
            'ℹ️ Catatan pinjaman sudah dibatalkan atau tidak ditemukan.';
          if (messageId !== undefined) {
            await editTelegramMessageText(env, targetChatId, messageId, alreadyMsg);
          } else {
            await sendTelegramMessage(env, targetChatId, alreadyMsg);
          }
          await answerCallbackQuery(
            env,
            callbackQuery.id,
            'Catatan pinjaman sudah dibatalkan.'
          );
          return;
        }

        const walletNote = delRes.updatedWallet
          ? ` Saldo <b>${escapeHtml(delRes.updatedWallet.name)}</b> dikembalikan menjadi <b>${escapeHtml(formatRupiah(delRes.updatedWallet.balance))}</b>.`
          : ' Saldo dompet tidak berubah.';
        const replyHtml = `↩️ <b>Catatan pinjaman dibatalkan.</b>${walletNote}`;

        if (messageId !== undefined) {
          await editTelegramMessageText(env, targetChatId, messageId, replyHtml);
        } else {
          await sendTelegramMessage(env, targetChatId, replyHtml);
        }
        await answerCallbackQuery(env, callbackQuery.id, 'Pinjaman dibatalkan.');
        return;
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          const msgHtml = formatInsufficientBalanceText(err.details, 'html');
          if (messageId !== undefined) {
            await editTelegramMessageText(env, targetChatId, messageId, msgHtml);
          } else {
            await sendTelegramMessage(env, targetChatId, msgHtml);
          }
          await answerCallbackQuery(env, callbackQuery.id, 'Saldo dompet tidak mencukupi.');
          return;
        }
        if (err instanceof WalletArchivedError) {
          const errHtml = `⚠️ ${escapeHtml(err.message)}`;
          await sendTelegramMessage(env, targetChatId, errHtml);
          await answerCallbackQuery(env, callbackQuery.id, 'Dompet sudah diarsipkan.');
          return;
        }
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'DEBT_HAS_PAYMENTS') {
          const hasPayHtml =
            '⚠️ Pinjaman ini sudah memiliki pembayaran/cicilan sehingga tidak dapat dibatalkan langsung. Kelola melalui menu <b>Riwayat → Pinjaman</b>.';
          if (messageId !== undefined) {
            await editTelegramMessageText(env, targetChatId, messageId, hasPayHtml);
          } else {
            await sendTelegramMessage(env, targetChatId, hasPayHtml);
          }
          await answerCallbackQuery(
            env,
            callbackQuery.id,
            'Pinjaman sudah ada cicilan, tidak bisa dihapus langsung.'
          );
          return;
        }
        throw err;
      }
    }

    case 'reset_confirm': {
      const status = await consumePendingResetConfirmation(
        supabase,
        user.id,
        'telegram',
        parsedAction.token
      );
      if (status === 'confirmed') {
        await resetUserSession(supabase, user.id);
        const clearedHtml =
          '🧹 Riwayat obrolan sudah dibersihkan. Ada yang bisa dibantu?';
        if (messageId !== undefined) {
          await editTelegramMessageText(env, targetChatId, messageId, clearedHtml);
        } else {
          await sendTelegramMessage(env, targetChatId, clearedHtml);
        }
        await answerCallbackQuery(env, callbackQuery.id, 'Riwayat obrolan dibersihkan.');
        return;
      }
      const expiredHtml =
        'ℹ️ Permintaan hapus obrolan sudah kedaluwarsa atau dibatalkan. Tidak ada data yang dihapus.';
      if (messageId !== undefined) {
        await editTelegramMessageText(env, targetChatId, messageId, expiredHtml);
      } else {
        await sendTelegramMessage(env, targetChatId, expiredHtml);
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Permintaan sudah kedaluwarsa.');
      return;
    }

    case 'reset_cancel': {
      await cancelPendingResetConfirmation(
        supabase,
        user.id,
        'telegram',
        parsedAction.token
      );
      const cancelHtml =
        '↩️ Penghapusan riwayat obrolan dibatalkan. Semua pesan dan foto tetap aman.';
      if (messageId !== undefined) {
        await editTelegramMessageText(env, targetChatId, messageId, cancelHtml);
      } else {
        await sendTelegramMessage(env, targetChatId, cancelHtml);
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Penghapusan obrolan dibatalkan.');
      return;
    }

    case 'edit_category': {
      const detail = await txService.getTransactionDetail(
        user.id,
        parsedAction.txId
      );
      if (!detail || (detail.type !== 'expense' && detail.type !== 'income')) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Transaksi tidak ditemukan atau sudah dibatalkan.'
        );
        return;
      }

      const categories = await txService.getCategoriesByType(
        user.id,
        detail.type
      );
      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          `🏷️ <b>Pilih Kategori Baru</b> untuk <b>${escapeHtml(detail.description)}</b>:`,
          { reply_markup: buildCategoryPickerKeyboard(detail.id, categories) }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    case 'edit_wallet': {
      const detail = await txService.getTransactionDetail(
        user.id,
        parsedAction.txId
      );
      if (!detail || (detail.type !== 'expense' && detail.type !== 'income')) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Transaksi tidak ditemukan atau sudah dibatalkan.'
        );
        return;
      }

      const wallets = await txService.getUserWallets(user.id);
      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          `💳 <b>Pilih Dompet Baru</b> untuk <b>${escapeHtml(detail.description)}</b>:`,
          { reply_markup: buildWalletPickerKeyboard(detail.id, wallets) }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    case 'edit_back': {
      const detail = await txService.getTransactionDetail(
        user.id,
        parsedAction.txId
      );
      if (!detail || (detail.type !== 'expense' && detail.type !== 'income')) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Transaksi tidak ditemukan.'
        );
        return;
      }

      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          formatTelegramTransactionCard({
            txType: detail.type,
            description: detail.description,
            amount: detail.amount,
            categoryIcon: detail.category_icon,
            categoryName: detail.category_name,
            walletName: detail.wallet_name,
            walletBalance: detail.wallet_balance,
            totalBalance: detail.total_balance,
            occurredAt: detail.transaction_date,
            timeZone,
          }),
          { reply_markup: buildTransactionQuickEditKeyboard(detail.id) }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    case 'set_category': {
      const txId = await txService.findTransactionIdByPrefix(
        user.id,
        parsedAction.txPrefix8
      );
      if (!txId) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Transaksi tidak ditemukan.'
        );
        return;
      }

      const updated = await txService.updateTransactionCategory(
        user.id,
        txId,
        parsedAction.categoryId
      );
      if (!updated.updated) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          updated.message ?? 'Gagal memperbarui kategori.'
        );
        return;
      }

      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          formatTelegramTransactionCard({
            txType: updated.type ?? 'expense',
            description: updated.description ?? '-',
            amount: updated.amount ?? 0,
            categoryIcon: updated.category_icon ?? '📌',
            categoryName: updated.category_name ?? 'Lainnya',
            walletName: updated.wallet_name ?? '-',
            walletBalance: updated.wallet_balance ?? 0,
            totalBalance: updated.total_balance ?? 0,
            occurredAt: updated.transaction_date ?? new Date(),
            timeZone,
          }),
          { reply_markup: buildTransactionQuickEditKeyboard(txId) }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Kategori diperbarui.');
      return;
    }

    case 'set_wallet': {
      const txId = await txService.findTransactionIdByPrefix(
        user.id,
        parsedAction.txPrefix8
      );
      if (!txId) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Transaksi tidak ditemukan.'
        );
        return;
      }

      try {
        const updated = await txService.updateTransactionWallet(
          user.id,
          txId,
          parsedAction.walletId
        );
        if (!updated.updated) {
          await answerCallbackQuery(
            env,
            callbackQuery.id,
            updated.message ?? 'Gagal mengganti dompet.'
          );
          return;
        }

        if (messageId !== undefined) {
          await editTelegramMessageText(
            env,
            targetChatId,
            messageId,
            formatTelegramTransactionCard({
              txType: updated.type ?? 'expense',
              description: updated.description ?? '-',
              amount: updated.amount ?? 0,
              categoryIcon: updated.category_icon ?? '📌',
              categoryName: updated.category_name ?? 'Lainnya',
              walletName: updated.wallet_name ?? '-',
              walletBalance: updated.wallet_balance ?? 0,
              totalBalance: updated.total_balance ?? 0,
              occurredAt: updated.transaction_date ?? new Date(),
              timeZone,
            }),
            { reply_markup: buildTransactionQuickEditKeyboard(txId) }
          );
        }
        await answerCallbackQuery(env, callbackQuery.id, 'Dompet diperbarui.');
        return;
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          await sendTelegramMessage(
            env,
            targetChatId,
            formatInsufficientBalanceText(err.details, 'html')
          );
          await answerCallbackQuery(env, callbackQuery.id, 'Saldo dompet tujuan tidak mencukupi.');
          return;
        }
        if (err instanceof WalletArchivedError) {
          await sendTelegramMessage(env, targetChatId, `⚠️ ${escapeHtml(err.message)}`);
          await answerCallbackQuery(env, callbackQuery.id, 'Dompet sudah diarsipkan.');
          return;
        }
        throw err;
      }
    }

    // --- Option B Receipt Draft Callbacks ---
    case 'receipt_confirm': {
      const confirmed = await txService.confirmPendingReceipt(
        user.id,
        parsedAction.draftId
      );

      if (!confirmed.confirmed || !confirmed.transaction_id) {
        if (confirmed.code === 'INSUFFICIENT_BALANCE') {
          await sendTelegramMessage(
            env,
            targetChatId,
            formatInsufficientBalanceText(
              {
                walletName: confirmed.wallet_name ?? 'Dompet',
                currentBalance: confirmed.current_balance ?? 0,
                requiredAmount: confirmed.required_amount ?? 0,
                shortfall: confirmed.shortfall ?? 0,
                operation: 'receipt',
              },
              'html'
            )
          );
          await answerCallbackQuery(env, callbackQuery.id, 'Saldo dompet tidak mencukupi.');
          return;
        }
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          confirmed.message ?? 'Struk tidak dapat dikonfirmasi.'
        );
        return;
      }

      if (messageId !== undefined) {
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
        const finalHtml =
          budgetWarnings.length > 0
            ? `${cardHtml}\n\n${budgetWarnings.map((w) => escapeHtml(w)).join('\n')}`
            : cardHtml;

        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          finalHtml,
          {
            reply_markup: buildTransactionQuickEditKeyboard(
              confirmed.transaction_id
            ),
          }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Struk disimpan.');
      return;
    }

    case 'receipt_cancel': {
      const cancelled = await txService.cancelPendingReceipt(
        user.id,
        parsedAction.draftId
      );

      if (!cancelled) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Struk ini sudah diproses atau tidak ditemukan.'
        );
        return;
      }

      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          '❌ Pencatatan struk dibatalkan. Saldo tidak berubah.'
        );
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Dibatalkan.');
      return;
    }

    case 'receipt_edit_category': {
      const draft = await txService.getPendingReceipt(
        user.id,
        parsedAction.draftId
      );
      if (
        !draft ||
        (draft.status !== 'pending' && draft.status !== 'split_ready')
      ) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Draft struk tidak ditemukan atau sudah diproses.'
        );
        return;
      }

      const categories = await txService.getCategoriesByType(
        user.id,
        draft.type
      );
      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          `🏷️ <b>Pilih Kategori Struk</b> untuk <b>${escapeHtml(draft.merchant)}</b>:`,
          {
            reply_markup: buildReceiptCategoryPickerKeyboard(
              draft.id,
              categories
            ),
          }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    case 'receipt_edit_wallet': {
      const draft = await txService.getPendingReceipt(
        user.id,
        parsedAction.draftId
      );
      if (
        !draft ||
        (draft.status !== 'pending' && draft.status !== 'split_ready')
      ) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Draft struk tidak ditemukan atau sudah diproses.'
        );
        return;
      }

      const wallets = await txService.getUserWallets(user.id);
      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          `💳 <b>Pilih Dompet Struk</b> untuk <b>${escapeHtml(draft.merchant)}</b>:`,
          {
            reply_markup: buildReceiptWalletPickerKeyboard(draft.id, wallets),
          }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    case 'receipt_edit_back': {
      const draft = await txService.getPendingReceipt(
        user.id,
        parsedAction.draftId
      );
      if (
        !draft ||
        (draft.status !== 'pending' &&
          draft.status !== 'awaiting_split' &&
          draft.status !== 'split_ready')
      ) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Draft struk sudah diproses.'
        );
        return;
      }

      let activeDraft = draft;
      if (draft.status === 'awaiting_split') {
        const reverted = await txService.updatePendingReceiptStatus(
          user.id,
          draft.id,
          isCompleteSplitResult(draft.split_json) ? 'split_ready' : 'pending'
        );
        if (reverted) activeDraft = reverted;
      }

      if (messageId !== undefined) {
        await renderDraftPreviewToMessage({
          env,
          chatId: targetChatId,
          messageId,
          user,
          draft: activeDraft,
          txService,
          timeZone,
        });
      }
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    case 'receipt_split_prompt': {
      const draft = await txService.getPendingReceipt(
        user.id,
        parsedAction.draftId
      );
      if (
        !draft ||
        (draft.status !== 'pending' &&
          draft.status !== 'split_ready' &&
          draft.status !== 'awaiting_split')
      ) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Draft struk tidak ditemukan atau sudah diproses.'
        );
        return;
      }

      await txService.updatePendingReceiptStatus(
        user.id,
        draft.id,
        'awaiting_split'
      );

      if (messageId !== undefined) {
        const wallets = await txService.getUserWallets(user.id);
        const wallet = wallets.find((w) => w.id === draft.wallet_id) ?? wallets[0];
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          formatSplitPromptHtml(
            draft.merchant,
            draft.items_json ?? [],
            Number(draft.amount),
            {
              subtotal: draft.subtotal,
              extraAmount: draft.extra_amount,
              occurredAt: draft.occurred_at,
              walletName: wallet?.name ?? 'Tunai',
              timeZone,
            }
          ),
          { reply_markup: buildSplitPromptKeyboard(draft.id) }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    case 'receipt_split_self': {
      const res = await txService.confirmSplitSelfOnly(
        user.id,
        parsedAction.draftId
      );
      if (!res.confirmed || !res.transaction_id) {
        if (res.code === 'INSUFFICIENT_BALANCE') {
          await sendTelegramMessage(
            env,
            targetChatId,
            formatInsufficientBalanceText(
              {
                walletName: res.wallet_name ?? 'Dompet',
                currentBalance: res.current_balance ?? 0,
                requiredAmount: res.required_amount ?? 0,
                shortfall: res.shortfall ?? 0,
                operation: 'split_bill',
              },
              'html'
            )
          );
          await answerCallbackQuery(env, callbackQuery.id, 'Saldo dompet tidak mencukupi.');
          return;
        }
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          res.message ?? 'Gagal menyimpan porsi saya.'
        );
        return;
      }

      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          formatTelegramTransactionCard({
            txType: 'expense',
            description: res.description ?? '-',
            amount: res.amount ?? 0,
            categoryIcon: res.category_icon ?? '📌',
            categoryName: res.category_name ?? 'Lainnya',
            walletName: res.wallet_name ?? '-',
            walletBalance: res.wallet_balance ?? 0,
            totalBalance: res.total_balance ?? 0,
            occurredAt: res.transaction_date ?? new Date(),
            timeZone,
          }),
          { reply_markup: buildTransactionQuickEditKeyboard(res.transaction_id) }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Porsi saya disimpan.');
      return;
    }

    case 'receipt_split_talangan': {
      const res = await txService.confirmSplitTalangan(
        user.id,
        parsedAction.draftId
      );
      if (!res.confirmed) {
        if (res.code === 'INSUFFICIENT_BALANCE') {
          await sendTelegramMessage(
            env,
            targetChatId,
            formatInsufficientBalanceText(
              {
                walletName: res.wallet_name ?? 'Dompet',
                currentBalance: res.current_balance ?? 0,
                requiredAmount: res.required_amount ?? 0,
                shortfall: res.shortfall ?? 0,
                operation: 'split_bill',
              },
              'html'
            )
          );
          await answerCallbackQuery(env, callbackQuery.id, 'Saldo dompet tidak mencukupi.');
          return;
        }
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          res.message ?? 'Gagal menyimpan talangan.'
        );
        return;
      }

      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          formatTalanganConfirmedHtml(res)
        );
      }
      await answerCallbackQuery(
        env,
        callbackQuery.id,
        'Talangan & piutang dicatat.'
      );
      return;
    }

    case 'receivable_pick_wallet': {
      const wallets = await txService.getUserWallets(user.id);
      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          '💳 <b>Pilih Dompet Tujuan</b> untuk menerima pelunasan piutang:',
          {
            reply_markup: buildReceivableWalletKeyboard(
              parsedAction.rcvbId,
              wallets
            ),
          }
        );
      }
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    case 'receivable_settle_wallet': {
      const rcvbId = await txService.findReceivableIdByPrefix(
        user.id,
        parsedAction.rcvbPrefix8
      );
      if (!rcvbId) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Piutang tidak ditemukan atau sudah lunas.'
        );
        return;
      }

      const settled = await txService.settleReceivable({
        userId: user.id,
        receivableId: rcvbId,
        walletId: parsedAction.walletId,
        externalMessageId: `tg_settle_${callbackQuery.id}`,
      });

      if (messageId !== undefined) {
        await editTelegramMessageText(
          env,
          targetChatId,
          messageId,
          formatTelegramEventReply(
            { type: 'receivable_settled', result: settled },
            timeZone
          )
        );
      }
      await answerCallbackQuery(
        env,
        callbackQuery.id,
        settled.settled ? 'Piutang dilunasi.' : 'Gagal melunasi.'
      );
      return;
    }

    case 'receipt_set_category': {
      const draftId = await txService.findPendingReceiptIdByPrefix(
        user.id,
        parsedAction.draftPrefix8
      );
      if (!draftId) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Draft struk tidak ditemukan.'
        );
        return;
      }

      const updated = await txService.updatePendingReceiptCategory(
        user.id,
        draftId,
        parsedAction.categoryId
      );
      if (!updated) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Gagal mengubah kategori struk.'
        );
        return;
      }

      if (messageId !== undefined) {
        await renderDraftPreviewToMessage({
          env,
          chatId: targetChatId,
          messageId,
          user,
          draft: updated,
          txService,
          timeZone,
        });
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Kategori diperbarui.');
      return;
    }

    case 'receipt_set_wallet': {
      const draftId = await txService.findPendingReceiptIdByPrefix(
        user.id,
        parsedAction.draftPrefix8
      );
      if (!draftId) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Draft struk tidak ditemukan.'
        );
        return;
      }

      const updated = await txService.updatePendingReceiptWallet(
        user.id,
        draftId,
        parsedAction.walletId
      );
      if (!updated) {
        await answerCallbackQuery(
          env,
          callbackQuery.id,
          'Gagal mengubah dompet struk.'
        );
        return;
      }

      if (messageId !== undefined) {
        await renderDraftPreviewToMessage({
          env,
          chatId: targetChatId,
          messageId,
          user,
          draft: updated,
          txService,
          timeZone,
        });
      }
      await answerCallbackQuery(env, callbackQuery.id, 'Dompet diperbarui.');
      return;
    }
  }
}
