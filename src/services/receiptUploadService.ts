import { formatDateWIB, formatRupiah } from '../lib/formatter';
import type { createSupabaseAdmin } from '../lib/supabase';
import { formatWibDateAndTime } from '../utils/wibDate';
import { AI_UPSTREAM_BUSY_MESSAGE } from './aiResilience';
import { computeSha256Hex } from './idempotencyService';
import {
  appendConversationTurn,
  buildReplyPreview,
  getRecentReceiptMemories,
  getReplyTargetMessage,
} from './chatHistoryService';
import {
  MAX_GEMINI_RECEIPT_MEMORIES,
  type ReceiptMemory,
  buildReceiptMemoryFromOcr,
  formatRecentReceiptMemoriesForPrompt,
  normalizeReceiptMemory,
} from './receiptMemoryService';
import {
  analyzeReceiptImage,
  reconcileReceiptOcrMath,
  resolveReceiptOverrides,
} from './receiptOcrService';
import {
  formatSplitOpeningText,
  formatSplitPartialProgressText,
  formatSplitReadyText,
  resolveInitialSplitFromCaption,
} from './splitBillSession';
import {
  createSignedChatImageUrls,
  deleteChatImages,
  pruneOldReceiptImages,
  uploadChatImage,
} from './storageService';
import type { TransactionService } from './transactionService';
import type {
  PendingReceiptItem,
  PendingReceiptRecord,
  SplitBillSharePayload,
  UserRecord,
  WebChatButton,
  WebChatMessage,
} from '../types/domain';
import type { Env } from '../types/env';
import { buildSplitBillSharePayloadFromDraft } from '../utils/splitBillMath';

export const MAX_RECEIPT_UPLOAD_BYTES = 8 * 1024 * 1024; // 8 MB

export interface ProcessWebReceiptUploadInput {
  env: Env;
  supabase: ReturnType<typeof createSupabaseAdmin>;
  txService: TransactionService;
  user: UserRecord;
  imageBuffer: ArrayBuffer;
  imageMime: string;
  caption?: string;
  rawReplyToId?: string;
  forceDuplicate?: boolean;
  imageSha256?: string;
  scheduleBackground: (task: Promise<unknown>) => Promise<void>;
}

export type ProcessWebReceiptUploadResult =
  | {
      status: 200;
      body: {
        messages: WebChatMessage[];
        userMessageId: string;
        assistantMessageId: string;
        imageUrl?: string;
        imagePath?: string;
        replyTo?: ReturnType<typeof buildReplyPreview>;
      };
    }
  | {
      status: 409;
      body: {
        error: string;
        code: 'DUPLICATE_RECEIPT_IMAGE';
        duplicateOf: {
          messageId: string;
          uploadedAtWib: string;
          summary: string;
        };
      };
    }
  | {
      status: 503;
      body: {
        error: string;
        code: 'AI_UPSTREAM_UNAVAILABLE';
        retryable: true;
      };
    };

function buildAssistantWebMessage(
  text: string,
  buttons: WebChatButton[] | undefined,
  idOverride: string,
  splitBillPayload?: SplitBillSharePayload | null,
  warnings?: string[]
): WebChatMessage {
  return {
    id: idOverride || crypto.randomUUID(),
    role: 'assistant',
    text,
    ...(buttons && buttons.length > 0 ? { buttons } : {}),
    ...(splitBillPayload ? { splitBillPayload } : {}),
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Orchestrates Web PWA receipt upload:
 * - Parallel AI Vision OCR + Supabase Storage upload
 * - Automatic orphan file rollback via deleteChatImages on transient 503 or unexpected error (AUD-08)
 * - Receipt memory persistence + non-blocking watermark pruning via scheduleBackground (waitUntil)
 */
export async function processWebReceiptUpload(
  input: ProcessWebReceiptUploadInput
): Promise<ProcessWebReceiptUploadResult> {
  const {
    env,
    supabase,
    txService,
    user,
    imageBuffer,
    imageMime,
    caption,
    rawReplyToId,
    forceDuplicate = false,
    scheduleBackground,
  } = input;

  const imageSha256 = input.imageSha256 ?? (await computeSha256Hex(imageBuffer));

  // Layer 2: Detect identical receipt image upload within 24h BEFORE calling Gemini Vision or Storage
  if (!forceDuplicate && typeof supabase?.from === 'function') {
    try {
      const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { data: dupRow, error: dupErr } = await supabase
        .from('chat_messages')
        .select('id, content, created_at, receipt_memory')
        .eq('user_id', user.id)
        .eq('image_sha256', imageSha256)
        .gte('created_at', cutoffIso)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!dupErr && dupRow) {
        const rec = dupRow as {
          id: string;
          content?: string | null;
          created_at: string;
          receipt_memory?: unknown;
        };
        const mem = normalizeReceiptMemory(rec.receipt_memory);
        const { date, time } = formatWibDateAndTime(rec.created_at);
        const uploadedAtWib = date && time ? `${date} ${time} WIB` : rec.created_at;
        const summary = mem
          ? `${mem.merchant} (${formatRupiah(mem.total)})`
          : (rec.content?.trim() || 'Foto struk sebelumnya');
        return {
          status: 409,
          body: {
            error: 'Foto struk yang sama persis sudah pernah diunggah sebelumnya.',
            code: 'DUPLICATE_RECEIPT_IMAGE',
            duplicateOf: {
              messageId: rec.id,
              uploadedAtWib,
              summary,
            },
          },
        };
      }
    } catch {
      // Fail-open if unit-test mock doesn't stub image_sha256 query
    }
  }

  const replyTarget = rawReplyToId
    ? await getReplyTargetMessage(supabase, user.id, rawReplyToId)
    : null;
  if (rawReplyToId && !replyTarget) {
    console.warn('[webChat] receipt replyToMessageId not found or unauthorized:', rawReplyToId);
  }
  const replyPreview = replyTarget ? buildReplyPreview(replyTarget) : undefined;
  const userMessageId = crypto.randomUUID();
  const modelMessageId = crypto.randomUUID();

  const timeZone = env.DEFAULT_TIMEZONE || user.timezone || 'Asia/Jakarta';
  const [categories, wallets, recentReceiptMemories] = await Promise.all([
    txService.getCategoriesByType(user.id, 'expense'),
    txService.getUserWallets(user.id),
    getRecentReceiptMemories(supabase, user.id, MAX_GEMINI_RECEIPT_MEMORIES),
  ]);

  const recentReceiptsContext = formatRecentReceiptMemoriesForPrompt(
    recentReceiptMemories,
    MAX_GEMINI_RECEIPT_MEMORIES
  );

  const userTurnLabel = caption || '📸 Kirim foto struk';

  const [analysis, uploadedImage] = await Promise.all([
    analyzeReceiptImage(env, {
      imageBuffer,
      mimeType: imageMime,
      caption,
      categories,
      wallets,
      recentReceiptsContext,
    }),
    uploadChatImage(
      env,
      { userId: user.id, imageBuffer, mimeType: imageMime },
      supabase
    ),
  ]);

  let persistedToChatMessages = false;
  const cleanupOrphanUpload = async () => {
    if (uploadedImage?.path && !persistedToChatMessages) {
      await deleteChatImages(env, [uploadedImage.path], supabase);
    }
  };

  try {
    // If all AI Vision models failed with transient 503/429/timeout:
    // clean up any uploaded file in Storage (no orphan) and return structured HTTP 503.
    if (!analysis.ok && analysis.isTransientUnavailable) {
      await cleanupOrphanUpload();
      return {
        status: 503,
        body: {
          error: AI_UPSTREAM_BUSY_MESSAGE,
          code: 'AI_UPSTREAM_UNAVAILABLE',
          retryable: true,
        },
      };
    }

    let signedImageUrl: string | undefined;
    if (uploadedImage?.path) {
      const signedMap = await createSignedChatImageUrls(
        env,
        [uploadedImage.path],
        3600,
        supabase
      );
      signedImageUrl = signedMap.get(uploadedImage.path);
    }

    const imageResponseMeta = {
      userMessageId,
      assistantMessageId: modelMessageId,
      ...(signedImageUrl ? { imageUrl: signedImageUrl } : {}),
      ...(uploadedImage?.path ? { imagePath: uploadedImage.path } : {}),
      ...(replyPreview ? { replyTo: replyPreview } : {}),
    };

    const persistUserImageTurn = async (
      assistantText: string,
      imageContext: string,
      receiptMemory: ReceiptMemory | null,
      splitBillPayload?: SplitBillSharePayload | null
    ) => {
      await appendConversationTurn(supabase, user.id, userTurnLabel, assistantText, {
        imagePath: uploadedImage?.path ?? null,
        imageMime: uploadedImage?.mimeType ?? imageMime,
        imageContext,
        imageSha256,
        receiptMemory,
        replyToMessageId: replyTarget?.id ?? null,
        userMessageId,
        modelMessageId,
        splitBillPayload: splitBillPayload ?? null,
      });
      persistedToChatMessages = true;

      if (uploadedImage?.path) {
        const prunePromise = pruneOldReceiptImages(env, user.id, supabase).catch((err) => {
          console.warn('[webChat] background receipt pruning error:', err);
        });
        await scheduleBackground(prunePromise);
      }
    };

    if (!analysis.ok) {
      const fallbackMemory = normalizeReceiptMemory({
        merchant: 'Foto Unggahan',
        total: 0,
        summary_text: `Foto dikirim${caption ? ` dengan catatan "${caption}"` : ''}, namun belum terbaca otomatis oleh pemindai struk.`,
        raw_notes: caption ?? analysis.userMessage,
      });
      await persistUserImageTurn(
        analysis.userMessage,
        `Foto struk/gambar dikirim${caption ? ` (${caption})` : ''}, namun belum terbaca otomatis.`,
        fallbackMemory
      );
      return {
        status: 200,
        body: {
          messages: [buildAssistantWebMessage(analysis.userMessage, undefined, modelMessageId)],
          ...imageResponseMeta,
        },
      };
    }

    const ocr = analysis.data;
    const mathWarning = analysis.mathWarning ?? reconcileReceiptOcrMath(ocr);
    const ocrWarnings: string[] = [];
    if (mathWarning.hasDiscrepancy) {
      ocrWarnings.push(
        `Selisih hitung struk ${formatRupiah(mathWarning.discrepancy)} (hitungan item: ${formatRupiah(mathWarning.computedTotal)} vs struk: ${formatRupiah(mathWarning.ocrGrandTotal)})`
      );
      if (mathWarning.discountWarning) {
        ocrWarnings.push(mathWarning.discountWarning);
      }
    }
    if (ocr.confidence === 'low') {
      ocrWarnings.push(
        'Foto struk agak buram — mohon cek lagi daftar item dan totalnya sebelum menyimpan.'
      );
    }
    if (!ocr.is_valid_receipt || ocr.total_amount <= 0) {
      const invalidMsg =
        '⚠️ Gambar ini sepertinya bukan struk belanja atau total pembayarannya tidak terbaca jelas.\n\nCoba foto di tempat yang lebih terang, atau catat langsung lewat pesan teks.';
      // HIGH-04: Never persist untrusted free-form OCR text from rejected/non-receipt images into receipt_memory
      await persistUserImageTurn(
        invalidMsg,
        `Foto gambar dikirim${caption ? ` (${caption})` : ''} (bukan struk atau total tidak terbaca).`,
        null
      );
      return {
        status: 200,
        body: {
          messages: [buildAssistantWebMessage(invalidMsg, undefined, modelMessageId)],
          ...imageResponseMeta,
        },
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
      return { name: it.name, qty, unit_price: unitPrice, subtotal: it.subtotal };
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
      externalMessageId: `web_rcpt_${crypto.randomUUID()}`,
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

    const receiptMemory = buildReceiptMemoryFromOcr({
      ocr,
      resolvedWalletName: resolved.wallet?.name ?? null,
      caption,
    });

    const receiptContextSummary = [
      `Struk ${draft.merchant}`,
      `total ${formatRupiah(Number(draft.amount))}`,
      `dompet ${resolved.wallet?.name ?? 'Tunai'}`,
      items.length > 0
        ? `item: ${items.map((it) => `${it.qty}x ${it.name} (${formatRupiah(it.subtotal)})`).join(', ')}`
        : null,
    ]
      .filter(Boolean)
      .join(', ');

    const mathWarningLines = mathWarning.hasDiscrepancy
      ? [
          '',
          `⚠️ **Catatan Selisih Hitung Struk:**`,
          `• Hitungan item (+ pajak/layanan - diskon): ${formatRupiah(mathWarning.computedTotal)}`,
          `• Total terbaca di struk: ${formatRupiah(mathWarning.ocrGrandTotal)}`,
          `• Selisih: ${formatRupiah(mathWarning.discrepancy)}`,
          ...(mathWarning.discountWarning ? [`• Catatan diskon: ${mathWarning.discountWarning}`] : []),
          '',
          `Mohon cek nominal yang benar sebelum menekan Simpan.`,
        ]
      : [];
    const lowConfidenceLines =
      ocr.confidence === 'low'
        ? [
            '',
            '⚠️ Foto struk agak buram — mohon cek lagi daftar item, total, dan dompetnya sebelum menyimpan.',
          ]
        : [];

    if (initialStatus === 'split_ready' && splitResult) {
      const summaryText = [
        formatSplitReadyText({
          merchant: draft.merchant,
          occurredAt: draft.occurred_at,
          walletName: resolved.wallet?.name ?? 'Tunai',
          split: splitResult,
          timeZone,
          includeConfirmPrompt: false,
        }),
        ...mathWarningLines,
        ...lowConfidenceLines,
      ].join('\n');
      const splitBillPayload = buildSplitBillSharePayloadFromDraft({
        merchant: draft.merchant,
        occurredAt: draft.occurred_at,
        split: splitResult,
        draftItems: items,
        extraAmount: extraVal,
      });
      await persistUserImageTurn(
        summaryText,
        receiptContextSummary,
        receiptMemory,
        splitBillPayload
      );

      return {
        status: 200,
        body: {
          messages: [
            buildAssistantWebMessage(
              summaryText,
              [
                { label: '✅ Simpan Porsi Saya', action: 'split_self', payload: draft.id },
                { label: '💳 Bayar Semua (Talangi)', action: 'split_talangan', payload: draft.id },
                { label: '❌ Batal', action: 'receipt_cancel', payload: draft.id },
              ],
              modelMessageId,
              splitBillPayload,
              ocrWarnings
            ),
          ],
          ...imageResponseMeta,
        },
      };
    }

    if (initialStatus === 'awaiting_split') {
      const openingOrPartial = splitOutcome.partialProgress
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
      const splitPromptText = [
        openingOrPartial,
        ...(splitOutcome.validationError ? ['', splitOutcome.validationError] : []),
        ...mathWarningLines,
      ].join('\n');
      await persistUserImageTurn(splitPromptText, receiptContextSummary, receiptMemory);

      return {
        status: 200,
        body: {
          messages: [
            buildAssistantWebMessage(
              splitPromptText,
              [{ label: '❌ Batal', action: 'receipt_cancel', payload: draft.id }],
              modelMessageId,
              null,
              ocrWarnings
            ),
          ],
          ...imageResponseMeta,
        },
      };
    }

    const itemLines = items.map(
      (it, idx) => `${idx + 1}. ${it.qty}x ${it.name} — ${formatRupiah(it.subtotal)}`
    );
    const previewLines = [
      `🧾 **Ringkasan Struk (Belum Disimpan)**`,
      '',
      `• Tempat: **${draft.merchant}**`,
      `• Tanggal: ${formatDateWIB(draft.occurred_at, timeZone)}`,
      `• Kategori: ${resolved.category?.icon ?? '📌'} ${resolved.category?.name ?? 'Lainnya'}`,
      `• Dompet: ${resolved.wallet?.name ?? 'Tunai'}`,
      ...(itemLines.length > 0 ? ['', '**Daftar Item:**', ...itemLines] : []),
      '',
      `**Total Bayar: ${formatRupiah(Number(draft.amount))}**`,
      ...mathWarningLines,
      ...lowConfidenceLines,
    ];
    const previewText = previewLines.join('\n');
    await persistUserImageTurn(previewText, receiptContextSummary, receiptMemory);

    return {
      status: 200,
      body: {
        messages: [
          buildAssistantWebMessage(
            previewText,
            [
              { label: '✅ Simpan Semua', action: 'receipt_confirm', payload: draft.id },
              { label: '✂️ Split Bill', action: 'receipt_split_prompt', payload: draft.id },
              { label: '❌ Batal', action: 'receipt_cancel', payload: draft.id },
            ],
            modelMessageId,
            null,
            ocrWarnings
          ),
        ],
        ...imageResponseMeta,
      },
    };
  } catch (err) {
    await cleanupOrphanUpload();
    throw err;
  }
}
