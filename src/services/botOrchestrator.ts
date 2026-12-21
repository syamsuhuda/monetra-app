import { normalizeExpenseCategory } from '../constants/categories';
import { formatDateTimeWIB, formatDateWIB, formatRupiah } from '../lib/formatter';
import {
  InsufficientBalanceError,
  NegativeTargetBalanceError,
  WalletArchivedError,
  formatInsufficientBalanceText,
} from '../lib/insufficientBalance';
import {
  countMonetaryAmountTokens,
  hasNonExpenseIntentKeywords,
  type NaturalBalanceQuery,
  parseAmbiguousTransfer,
  parseFlexibleSingleTransaction,
  parseMessage,
  parseNaturalBalanceQuery,
  resolveWalletAlias,
  splitMultiItemTransactionLines,
} from '../parser/messageParser';
import type {
  BatchFailureItem,
  BatchSuccessItem,
  BotCommand,
  BotEvent,
  CategoryRecord,
  ChatTransactionMeta,
  ParsedMessage,
  PendingReceiptRecord,
  PeriodSummaryRpcResult,
  ReceivableRecord,
  ReconcileBalanceRpcResult,
  ReconciliationPreviewPayload,
  SettleReceivableResult,
  SplitBillSharePayload,
  TransferRpcResult,
  UndoTransactionRpcResult,
  UserRecord,
  WalletRecord,
  WebChatButton,
} from '../types/domain';
import { buildSplitBillSharePayloadFromDraft } from '../utils/splitBillMath';
import type { Env } from '../types/env';
import type { TelegramReplyMarkup } from '../types/telegram';
import {
  formatBalanceReply,
  formatHelpReply,
  formatParseErrorReply,
  formatReconcileReply,
  formatRecordReply,
  formatSummaryReply,
  formatTransferReply,
  formatUndoReply,
  formatWalletNotFoundReply,
} from '../lib/replyFormatter';
import { AI_UPSTREAM_BUSY_MESSAGE } from './aiResilience';
import { runAiAgent } from './aiAgentService';
import {
  cancelBalanceAdjustment,
  confirmBalanceAdjustment,
  createPendingBalanceAdjustment,
  getActivePendingBalanceAdjustment,
  isCancelBalanceReply,
  isConfirmBalanceReply,
} from './balanceAdjustmentService';
import {
  type ResolvedReplyTarget,
  appendConversationTurn,
  cancelPendingResetConfirmation,
  consumePendingResetConfirmation,
  createPendingResetConfirmation,
  getRecentHistory,
  resetUserSession,
} from './chatHistoryService';
import {
  buildWalletClarificationPrompt,
  detectTransactionCorrectionIntent,
  extractExplicitWalletMentions,
} from './ai/semanticGuardrails';
import { buildResetConfirmKeyboard, escapeHtml } from './telegramService';
import { mapSplitInstructions } from './receiptOcrService';
import {
  computeSplitDraftProgress,
  extractDraftPeople,
  formatSplitPartialProgressHtml,
  formatSplitPartialProgressText,
  formatSplitReadyText,
  isCompleteSplitResult,
  isSplitRevisionLikeMessage,
  mergeIncomingSplitPeople,
  normalizeReceiptItemsForSplit,
  parseAndApplySplitTurn,
} from './splitBillSession';
import {
  type SplitBillResult,
  SplitBillValidationError,
  calculateSplitBill,
} from './splitBillService';
import { checkExpenseBudgetWarnings } from './budgetWarningService';
import { listDebts, settleDebtByCounterparty } from './debtService';
import { TransactionService } from './transactionService';

export type { BatchFailureItem, BatchSuccessItem, BotEvent };

export interface BotOrchestratorInput {
  user: UserRecord;
  text: string;
  source: 'whatsapp' | 'telegram' | 'web';
  externalMessageId: string;
  timeZone?: string;
  replyTarget?: ResolvedReplyTarget | null;
  userMessageId?: string;
  modelMessageId?: string;
  env?: Pick<
    Env,
    | 'AI_API_KEY'
    | 'AI_PROVIDER'
    | 'AI_AGENT_MODEL'
    | 'AI_VISION_MODEL'
    | 'AI_FALLBACK_MODEL'
    | 'GEMINI_FALLBACK_MODELS'
    | 'FALLBACK_AI_BASE_URL'
    | 'FALLBACK_AI_API_KEY'
    | 'FALLBACK_AI_TEXT_MODEL'
    | 'FALLBACK_AI_VISION_MODEL'
    | 'FALLBACK_AI_PROVIDER_NAME'
    | 'BOT_NAME'
    | 'USER_FULL_NAME'
    | 'USER_NICKNAME'
  > &
    Partial<Pick<Env, 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY'>>;
}

export type BotOrchestratorResult =
  | { kind: 'duplicate' }
  | {
      kind: 'reply';
      text: string;
      htmlText?: string;
      replyMarkup?: TelegramReplyMarkup;
      webButtons?: WebChatButton[];
      splitBillPayload?: SplitBillSharePayload;
      txMeta?: ChatTransactionMeta;
      reconciliationPreview?: ReconciliationPreviewPayload;
      persistedByAgent?: boolean;
      aiUnavailable?: boolean;
      transactionId?: string;
      transactionRecorded: boolean;
      reconcileRecorded?: boolean;
      batchPrefix?: string;
      event: BotEvent;
    };

/**
 * Channel-agnostic core bot orchestrator shared by WhatsApp & Telegram webhooks.
 * Supports single messages, multi-line batch input, backdating, transfer, and /setsaldo.
 */
export class BotOrchestrator {
  constructor(private readonly txService: TransactionService) {}

  async processMessage(
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult> {
    const trimmedText = input.text.trim();

    const supabaseClient =
      typeof this.txService.getClient === 'function'
        ? this.txService.getClient()
        : null;

    // 1. /reset with mandatory 2-step confirmation on WhatsApp & Telegram
    if (/^\/?reset$/i.test(trimmedText)) {
      return this.handleResetRequest(input, supabaseClient);
    }

    if (input.source === 'whatsapp' || input.source === 'telegram') {
      if (/^(?:ya\s+reset|hapus\s+obrolan)$/i.test(trimmedText)) {
        const status = await consumePendingResetConfirmation(
          supabaseClient,
          input.user.id,
          input.source
        );
        if (status === 'confirmed') {
          await resetUserSession(supabaseClient!, input.user.id);
          const clearedText = '🧹 Riwayat obrolan sudah dibersihkan. Ada yang bisa dibantu?';
          return {
            kind: 'reply',
            text: clearedText,
            htmlText: clearedText,
            transactionRecorded: false,
            event: { type: 'reset_history' },
          };
        }
        const notReadyMsg =
          status === 'expired'
            ? 'ℹ️ Permintaan hapus obrolan sudah kedaluwarsa (lewat 2 menit). Tidak ada data yang dihapus. Kirim /reset lagi jika masih ingin membersihkan obrolan.'
            : 'ℹ️ Tidak ada permintaan hapus obrolan yang menunggu konfirmasi. Kirim /reset jika ingin membersihkan riwayat obrolan.';
        return {
          kind: 'reply',
          text: notReadyMsg,
          htmlText: escapeHtml(notReadyMsg),
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: escapeHtml(notReadyMsg) },
        };
      }

      if (/^batal\s+reset$/i.test(trimmedText)) {
        const cancelled = await cancelPendingResetConfirmation(
          supabaseClient,
          input.user.id,
          input.source
        );
        const cancelMsg = cancelled
          ? '↩️ Penghapusan riwayat obrolan dibatalkan. Semua pesan dan foto tetap aman.'
          : 'ℹ️ Tidak ada permintaan hapus obrolan yang aktif.';
        return {
          kind: 'reply',
          text: cancelMsg,
          htmlText: escapeHtml(cancelMsg),
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: escapeHtml(cancelMsg) },
        };
      }
    }

    // When user is replying to a specific historical message and AI is available,
    // bypass local regex/command shortcuts (except /reset) so Gemini ALWAYS receives the reply context.
    const shouldRouteReplyToAi = Boolean(input.replyTarget && input.env?.AI_API_KEY);

    // 2. Fast-path /start and /help (0 AI quota)
    if (!shouldRouteReplyToAi && /^\/?start$/i.test(trimmedText)) {
      const botName = input.env?.BOT_NAME || 'Monetra';
      const welcome = `👋 Halo! ${botName} siap bantu catat keuangan Anda.\n\nKetik **/help** untuk melihat panduan singkat.`;
      const welcomeHtml = `👋 Halo! ${escapeHtml(botName)} siap bantu catat keuangan Anda.\n\nKetik <b>/help</b> untuk melihat panduan singkat.`;
      return {
        kind: 'reply',
        text: welcome,
        htmlText: welcomeHtml,
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: welcomeHtml },
      };
    }

    if (!shouldRouteReplyToAi && /^\/?(?:help|bantuan)$/i.test(trimmedText)) {
      return {
        kind: 'reply',
        text: formatHelpReply(),
        transactionRecorded: false,
        event: { type: 'help' },
      };
    }

    // 2b. Check active pending balance adjustment confirmation/cancellation replies
    if (
      !shouldRouteReplyToAi &&
      supabaseClient &&
      (isConfirmBalanceReply(trimmedText) || isCancelBalanceReply(trimmedText))
    ) {
      const activeAdj = await getActivePendingBalanceAdjustment(
        supabaseClient,
        input.user.id
      );
      if (activeAdj) {
        if (isConfirmBalanceReply(trimmedText)) {
          const confirmed = await confirmBalanceAdjustment({
            txService: this.txService,
            userId: input.user.id,
            adjustmentId: activeAdj.id,
            externalMessageIdPrefix: input.externalMessageId,
          });
          return {
            kind: 'reply',
            text: confirmed.plainText,
            htmlText: confirmed.htmlText,
            transactionRecorded: false,
            event: { type: 'agent_reply', htmlText: confirmed.htmlText },
          };
        }

        const cancelled = await cancelBalanceAdjustment({
          supabase: supabaseClient,
          userId: input.user.id,
          adjustmentId: activeAdj.id,
        });
        return {
          kind: 'reply',
          text: cancelled.plainText,
          htmlText: cancelled.htmlText,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: cancelled.htmlText },
        };
      }

      if (
        isCancelBalanceReply(trimmedText) &&
        (input.source === 'whatsapp' || input.source === 'telegram')
      ) {
        const cancelledReset = await cancelPendingResetConfirmation(
          supabaseClient,
          input.user.id,
          input.source
        );
        if (cancelledReset) {
          const cancelMsg =
            '↩️ Penghapusan riwayat obrolan dibatalkan. Semua pesan dan foto tetap aman.';
          return {
            kind: 'reply',
            text: cancelMsg,
            htmlText: escapeHtml(cancelMsg),
            transactionRecorded: false,
            event: { type: 'agent_reply', htmlText: escapeHtml(cancelMsg) },
          };
        }
      }
    }

    // 2c. Deterministic interception for direct balance commands & fast-path commands (0 AI quota)
    const fastParsed = parseMessage(trimmedText);
    const naturalBalanceQuery = !shouldRouteReplyToAi
      ? parseNaturalBalanceQuery(trimmedText)
      : null;
    if (!shouldRouteReplyToAi) {
      if (fastParsed.kind === 'reconcile') {
        return this.proposeReconcileAdjustment(fastParsed, input);
      }
      if (
        fastParsed.kind === 'unknown' &&
        fastParsed.reason === 'Saldo dompet tidak boleh negatif (minimal Rp0).'
      ) {
        const msg = `⚠️ ${fastParsed.reason}`;
        return {
          kind: 'reply',
          text: msg,
          htmlText: msg,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: msg },
        };
      }
      if (fastParsed.kind === 'command') {
        return this.executeCommand(fastParsed.command, input);
      }
      if (naturalBalanceQuery) {
        const liveBalanceResult = await this.handleLiveBalanceQuery(
          naturalBalanceQuery,
          input,
          { fallthroughOnUnknownWallet: Boolean(input.env?.AI_API_KEY) }
        );
        if (liveBalanceResult) {
          return liveBalanceResult;
        }
      }
      if (fastParsed.kind === 'pay_debt') {
        return this.handleDebtPaymentFromChat({
          counterpartyQuery: fastParsed.counterpartyQuery,
          direction: fastParsed.direction,
          amount: fastParsed.amount,
          walletSlug: fastParsed.walletSlug,
          input,
          allowLegacyReceivableFallback: fastParsed.direction === 'receivable',
        });
      }
      if (fastParsed.kind === 'settle_receivable') {
        return this.handleDebtPaymentFromChat({
          counterpartyQuery: fastParsed.debtorQuery,
          direction: 'receivable',
          amount: fastParsed.amount,
          walletSlug: fastParsed.walletSlug,
          input,
          allowLegacyReceivableFallback: true,
        });
      }
    }

    // 2d. Deterministic fast-path for unambiguous single-line transactions & transfers
    // Prevents unnecessary AI calls and eliminates history-duplication risk (e.g. "sepatu 3 juta seabank").
    // Bypass when user is replying to a specific message so Gemini always receives the reply context.
    if (!shouldRouteReplyToAi && !input.replyTarget && isSafeDirectTransactionFastPath(trimmedText, fastParsed)) {
      const awaitingDraft =
        typeof this.txService.getAwaitingSplitReceipt === 'function'
          ? await this.txService.getAwaitingSplitReceipt(input.user.id)
          : null;
      if (!awaitingDraft) {
        return this.processSingleLine(trimmedText, input);
      }
    }

    // 2e. Deterministic multi-turn Split Bill session interceptor (0 AI latency, 100% exact math)
    // Handles awaiting_split unconditionally (except bot commands), and split_ready only on revision-like messages.
    if (!shouldRouteReplyToAi) {
      const isBotCmd =
        trimmedText.startsWith('/') ||
        /^(saldo|rekap|ringkasan|hari ini|bulan ini|piutang|pinjaman|utang|hutang|undo|help|bantuan)$/i.test(
          trimmedText
        );
      if (!isBotCmd) {
        const awaitingDraft =
          typeof this.txService.getAwaitingSplitReceipt === 'function'
            ? await this.txService.getAwaitingSplitReceipt(input.user.id)
            : null;
        const candidateDraft =
          awaitingDraft ??
          (isSplitRevisionLikeMessage(trimmedText) &&
          typeof this.txService.getActiveReceiptDraft === 'function'
            ? await this.txService.getActiveReceiptDraft(input.user.id)
            : null);

        if (
          candidateDraft &&
          (candidateDraft.status === 'awaiting_split' ||
            (candidateDraft.status === 'split_ready' &&
              isCompleteSplitResult(candidateDraft.split_json) &&
              isSplitRevisionLikeMessage(trimmedText)))
        ) {
          const splitTurnRes = await this.handleDeterministicSplitTurn(
            candidateDraft,
            trimmedText,
            input
          );
          if (splitTurnRes) {
            return splitTurnRes;
          }
        }
      }
    }

    // 3. Full AI Agent routing (with automatic fallback to local parser)
    let aiTransientUnavailable = false;
    let aiExecutionError = false;
    if (input.env?.AI_API_KEY) {
      const agentRes = await runAiAgent({
        env: {
          SUPABASE_URL: input.env.SUPABASE_URL,
          SUPABASE_SERVICE_ROLE_KEY: input.env.SUPABASE_SERVICE_ROLE_KEY,
          AI_API_KEY: input.env.AI_API_KEY,
          AI_PROVIDER: input.env.AI_PROVIDER,
          AI_AGENT_MODEL: input.env.AI_AGENT_MODEL,
          AI_FALLBACK_MODEL: input.env.AI_FALLBACK_MODEL,
          GEMINI_FALLBACK_MODELS: input.env.GEMINI_FALLBACK_MODELS,
          FALLBACK_AI_BASE_URL: input.env.FALLBACK_AI_BASE_URL,
          FALLBACK_AI_API_KEY: input.env.FALLBACK_AI_API_KEY,
          FALLBACK_AI_TEXT_MODEL: input.env.FALLBACK_AI_TEXT_MODEL,
          FALLBACK_AI_VISION_MODEL: input.env.FALLBACK_AI_VISION_MODEL,
          FALLBACK_AI_PROVIDER_NAME: input.env.FALLBACK_AI_PROVIDER_NAME,
          DEFAULT_TIMEZONE: input.timeZone ?? 'Asia/Jakarta',
          BOT_NAME: input.env.BOT_NAME,
          USER_NICKNAME: input.env.USER_NICKNAME,
        },
        user: input.user,
        text: trimmedText,
        source: input.source,
        externalMessageId: input.externalMessageId,
        txService: this.txService,
        replyTarget: input.replyTarget ?? null,
        userMessageId: input.userMessageId,
        modelMessageId: input.modelMessageId,
      });

      if (agentRes.status === 'ok') {
        const webButtons = mapTelegramMarkupToWebButtons(agentRes.replyMarkup);
        return {
          kind: 'reply',
          text: agentRes.plainText,
          htmlText: agentRes.htmlText,
          replyMarkup: agentRes.replyMarkup,
          webButtons,
          ...(agentRes.splitBillPayload
            ? { splitBillPayload: agentRes.splitBillPayload }
            : {}),
          ...(agentRes.txMeta ? { txMeta: agentRes.txMeta } : {}),
          ...(agentRes.reconciliationPreview
            ? { reconciliationPreview: agentRes.reconciliationPreview }
            : {}),
          persistedByAgent: true,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: agentRes.htmlText },
        };
      }

      if (agentRes.transientUnavailable) {
        aiTransientUnavailable = true;
      } else if (agentRes.reason !== 'missing_api_key') {
        aiExecutionError = true;
      }
    }

    // 4. Local deterministic fallback (when GEMINI_API_KEY unset or Gemini API error/timeout)
    const fallbackBalanceQuery = parseNaturalBalanceQuery(trimmedText);
    if (fallbackBalanceQuery) {
      const fallbackBalanceResult = await this.handleLiveBalanceQuery(
        fallbackBalanceQuery,
        input
      );
      if (fallbackBalanceResult) {
        return fallbackBalanceResult;
      }
    }

    // 4a. Turn-2 Wallet Clarification Follow-up in local fallback mode (e.g. "gopay" / "pakai gopay")
    const clarificationFollowup = await this.tryResolveClarificationFollowup(
      trimmedText,
      input
    );
    if (clarificationFollowup) {
      return clarificationFollowup;
    }

    // 4b. Ambiguous transfer without source or target wallet (e.g. "transfer 100rb ke gopay")
    const ambiguousTransfer = parseAmbiguousTransfer(trimmedText);
    if (ambiguousTransfer) {
      const { availableWallets } = await this.txService.resolveWallet(
        input.user,
        null
      );
      if (availableWallets.length >= 2) {
        const knownWallet = availableWallets.find(
          (w) =>
            w.slug.toLowerCase() === ambiguousTransfer.walletSlug ||
            w.name.toLowerCase() === ambiguousTransfer.walletSlug
        );
        const replyText = buildWalletClarificationPrompt({
          wallets: availableWallets,
          transferContext: {
            missingSide: ambiguousTransfer.knownSide === 'target' ? 'source' : 'target',
            amount: ambiguousTransfer.amount,
            knownWalletName: knownWallet?.name ?? ambiguousTransfer.walletSlug,
          },
        });
        const persisted = await this.persistClarificationTurnSafe(input, replyText);
        const htmlReply = formatClarificationHtml(replyText);
        return {
          kind: 'reply',
          text: replyText,
          htmlText: htmlReply,
          persistedByAgent: persisted,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlReply },
        };
      }
    }

    if (typeof this.txService.getAwaitingSplitReceipt === 'function') {
      const awaitingDraft = await this.txService.getAwaitingSplitReceipt(
        input.user.id
      );
      if (awaitingDraft) {
        const isBotCmd =
          trimmedText.startsWith('/') ||
          /^(saldo|rekap|ringkasan|hari ini|bulan ini|piutang|pinjaman|utang|hutang|undo|help|bantuan|batal)$/i.test(
            trimmedText
          );

        if (isBotCmd && /^\/?batal$/i.test(trimmedText)) {
          await this.txService.updatePendingReceiptStatus(
            input.user.id,
            awaitingDraft.id,
            'pending'
          );
          return {
            kind: 'reply',
            text: '↩️ Pembagian struk dibatalkan. Struk kembali ke pratinjau awal (belum disimpan).',
            transactionRecorded: false,
            event: { type: 'split_cancelled' },
          };
        }

        if (!isBotCmd) {
          return this.processSplitInstruction(awaitingDraft, trimmedText, input);
        }
      }
    }

    const hasNewline = /\r?\n/.test(input.text);
    const lines = splitMultiItemTransactionLines(input.text);
    const amountSegmentCount = lines.filter(
      (seg) => countMonetaryAmountTokens(seg) >= 1
    ).length;

    if (lines.length > 1 && (hasNewline || amountSegmentCount >= 2)) {
      const batchRes = await this.processBatchLines(lines, input);
      if (
        batchRes.kind === 'reply' &&
        batchRes.event.type === 'batch_recorded' &&
        batchRes.event.items.length === 0
      ) {
        if (aiTransientUnavailable) {
          const escaped = escapeHtml(AI_UPSTREAM_BUSY_MESSAGE);
          return {
            ...batchRes,
            text: AI_UPSTREAM_BUSY_MESSAGE,
            htmlText: escaped,
            aiUnavailable: true,
            event: { type: 'agent_reply', htmlText: escaped },
          };
        }
        if (aiExecutionError || detectTransactionCorrectionIntent(trimmedText)) {
          const escaped = escapeHtml(AI_EXECUTION_ERROR_MESSAGE);
          return {
            ...batchRes,
            text: AI_EXECUTION_ERROR_MESSAGE,
            htmlText: escaped,
            event: { type: 'agent_reply', htmlText: escaped },
          };
        }
      }
      return batchRes;
    }

    // Also support leading-amount single transactions like "74 ribu esteh" in local fallback
    const targetLine = lines[0] ?? input.text;
    const flexibleParsed = parseFlexibleSingleTransaction(targetLine);
    if (
      flexibleParsed.kind === 'transaction' &&
      parseMessage(targetLine).kind !== 'transaction'
    ) {
      return this.processParsedTransaction(flexibleParsed, input);
    }

    const singleRes = await this.processSingleLine(targetLine, input);
    if (singleRes.kind === 'reply' && singleRes.event.type === 'parse_error') {
      if (aiTransientUnavailable) {
        const escaped = escapeHtml(AI_UPSTREAM_BUSY_MESSAGE);
        return {
          ...singleRes,
          text: AI_UPSTREAM_BUSY_MESSAGE,
          htmlText: escaped,
          aiUnavailable: true,
          event: { type: 'agent_reply', htmlText: escaped },
        };
      }
      if (aiExecutionError || detectTransactionCorrectionIntent(trimmedText)) {
        const escaped = escapeHtml(AI_EXECUTION_ERROR_MESSAGE);
        return {
          ...singleRes,
          text: AI_EXECUTION_ERROR_MESSAGE,
          htmlText: escaped,
          event: {
            type: 'agent_reply',
            htmlText: escaped,
          },
        };
      }
    }
    return singleRes;
  }

  private async handleDeterministicSplitTurn(
    draft: PendingReceiptRecord,
    instruction: string,
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult | null> {
    if (
      draft.status === 'awaiting_split' &&
      /^(?:ya|iya|y|simpan|ok|oke|lanjut|setuju)$/i.test(instruction.trim())
    ) {
      const existingPeople = extractDraftPeople(draft.split_json);
      if (existingPeople.length > 0) {
        const progress = computeSplitDraftProgress(
          normalizeReceiptItemsForSplit(draft.items_json ?? []),
          Number(draft.amount),
          existingPeople
        );
        if (progress.remaining.length > 0) {
          const text = `${formatSplitPartialProgressText(draft.merchant, progress)}\n\nLengkapi sisa pembagian dulu sebelum menyimpan, atau ketik **batal**.`;
          const html = `${formatSplitPartialProgressHtml(draft.merchant, progress)}\n\nLengkapi sisa pembagian dulu sebelum menyimpan, atau ketik <b>batal</b>.`;
          return {
            kind: 'reply',
            text,
            htmlText: html,
            transactionRecorded: false,
            event: { type: 'agent_reply', htmlText: html },
          };
        }
      }
      const msg =
        'ℹ️ Struk ini masih menunggu rincian pembagian.\n\nSebutkan bagianmu dulu atau ketik **bagi rata N orang**. Ketik **batal** untuk membatalkan.';
      return {
        kind: 'reply',
        text: msg,
        htmlText: msg.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>'),
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: msg.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>') },
      };
    }

    const existingPeople = extractDraftPeople(draft.split_json);
    const outcome = parseAndApplySplitTurn({
      merchant: draft.merchant,
      items: draft.items_json ?? [],
      grandTotal: Number(draft.amount),
      existingPeople,
      instruction,
    });

    if (outcome.kind === 'unhandled') {
      return null;
    }

    if (outcome.kind === 'cancel') {
      await this.txService.updatePendingReceiptStatus(
        input.user.id,
        draft.id,
        'pending',
        null
      );
      return {
        kind: 'reply',
        text: '↩️ Pembagian struk dibatalkan. Struk kembali ke pratinjau awal (belum disimpan).',
        transactionRecorded: false,
        event: { type: 'split_cancelled' },
      };
    }

    if (outcome.kind === 'error') {
      return {
        kind: 'reply',
        text: outcome.message,
        htmlText: outcome.htmlMessage,
        transactionRecorded: false,
        event: { type: 'split_error', message: outcome.message },
      };
    }

    if (outcome.kind === 'partial') {
      await this.txService.updatePendingReceiptStatus(
        input.user.id,
        draft.id,
        'awaiting_split',
        outcome.draftState
      );
      return {
        kind: 'reply',
        text: outcome.text,
        htmlText: outcome.htmlText,
        webButtons: [{ label: '❌ Batal', action: 'receipt_cancel', payload: draft.id }],
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: outcome.htmlText },
      };
    }

    return this.finalizeSplitReadyResult(
      draft,
      outcome.split,
      input,
      outcome.draftPeople
    );
  }

  private async finalizeSplitReadyResult(
    draft: PendingReceiptRecord,
    split: SplitBillResult,
    input: BotOrchestratorInput,
    draftPeople?: import('./splitBillService').SplitPersonInput[]
  ): Promise<BotOrchestratorResult> {
    const persistedSplit =
      draftPeople && draftPeople.length > 0
        ? { ...split, draft_people: draftPeople }
        : split;
    const updatedDraft = await this.txService.updatePendingReceiptStatus(
      input.user.id,
      draft.id,
      'split_ready',
      persistedSplit
    );

    const [wallets, categories] = await Promise.all([
      this.txService.getUserWallets(input.user.id),
      this.txService.getCategoriesByType(input.user.id, draft.type),
    ]);
    const wallet = wallets.find((w) => w.id === draft.wallet_id) ?? wallets[0];
    const cat =
      categories.find((c) => c.id === draft.category_id) ?? categories[0];

    const splitBillPayload = buildSplitBillSharePayloadFromDraft({
      merchant: draft.merchant,
      occurredAt: draft.occurred_at,
      split,
      draftItems: draft.items_json ?? [],
      extraAmount: draft.extra_amount ?? undefined,
    });

    const plainText = formatSplitReadyText({
      merchant: draft.merchant,
      occurredAt: draft.occurred_at,
      walletName: wallet?.name ?? 'Tunai',
      split,
      timeZone: input.timeZone ?? input.user.timezone ?? 'Asia/Jakarta',
      includeConfirmPrompt: input.source !== 'web',
    });

    return {
      kind: 'reply',
      text: plainText,
      splitBillPayload,
      transactionRecorded: false,
      event: {
        type: 'split_ready',
        draft: updatedDraft ?? draft,
        split,
        splitBillPayload,
        walletName: wallet?.name ?? 'Tunai',
        categoryIcon: cat?.icon ?? '📌',
        categoryName: cat?.name ?? 'Lainnya',
      },
    };
  }

  private async processSplitInstruction(
    draft: PendingReceiptRecord,
    instruction: string,
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult> {
    const items = normalizeReceiptItemsForSplit(draft.items_json ?? []);
    const existingPeople = extractDraftPeople(draft.split_json);

    // Fast-path via deterministic parser first
    const deterministic = await this.handleDeterministicSplitTurn(draft, instruction, input);
    if (deterministic) {
      return deterministic;
    }

    const mapped = await mapSplitInstructions(
      input.env ?? {},
      draft.items_json ?? [],
      Number(draft.amount),
      instruction
    );

    if (!mapped.ok) {
      return {
        kind: 'reply',
        text: mapped.userMessage,
        transactionRecorded: false,
        event: { type: 'split_error', message: mapped.userMessage },
      };
    }

    const mappingMode = mapped.mapping.mode;
    const equalCount = mapped.mapping.equal_count;
    const people =
      mappingMode === 'by_item'
        ? mergeIncomingSplitPeople(existingPeople, mapped.mapping.people, 'replace_person')
        : mapped.mapping.people;

    if (mappingMode === 'by_item') {
      const progress = computeSplitDraftProgress(items, Number(draft.amount), people);
      if (progress.overassigned.length > 0) {
        const itemLines = progress.overassigned.map(
          (o) => `• ${o.index}. ${o.name} (tercatat ${o.assignedQty}x, di struk ${o.receiptQty}x)`
        );
        const msg = [
          '⚠️ Jumlah pembagian melebihi jumlah di struk:',
          '',
          ...itemLines,
          '',
          'Bagian sebelumnya belum diubah. Kirim ulang jumlah yang sesuai.',
        ].join('\n');
        return {
          kind: 'reply',
          text: msg,
          transactionRecorded: false,
          event: { type: 'split_error', message: msg },
        };
      }
      if (progress.remaining.length > 0 && people.length > 0) {
        await this.txService.updatePendingReceiptStatus(
          input.user.id,
          draft.id,
          'awaiting_split',
          { draft_state: 'partial', people }
        );
        const text = formatSplitPartialProgressText(draft.merchant, progress);
        const html = formatSplitPartialProgressHtml(draft.merchant, progress);
        return {
          kind: 'reply',
          text,
          htmlText: html,
          webButtons: [{ label: '❌ Batal', action: 'receipt_cancel', payload: draft.id }],
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: html },
        };
      }
    }

    let split: SplitBillResult;
    try {
      split = calculateSplitBill({
        merchant: draft.merchant,
        items,
        grand_total: Number(draft.amount),
        mode: mappingMode,
        equal_count: equalCount,
        people,
      });
    } catch (err) {
      if (err instanceof SplitBillValidationError) {
        const itemLines = err.items.map(
          (it) => `• ${it.index}. ${it.qtyDiff}x ${it.name} (${formatRupiah(it.subtotal)})`
        );
        const msg =
          err.code === 'UNASSIGNED_ITEMS'
            ? [
                '⚠️ Masih ada item yang belum dibagi:',
                '',
                ...itemLines,
                '',
                'Balas dengan melengkapi item tersebut, atau ketik **sisanya <nama>** / **sisanya bagi rata**.',
              ].join('\n')
            : [
                '⚠️ Jumlah pembagian melebihi jumlah di struk:',
                '',
                ...itemLines,
                '',
                'Silakan balas lagi dengan pembagian yang sesuai.',
              ].join('\n');
        return {
          kind: 'reply',
          text: msg,
          transactionRecorded: false,
          event: { type: 'split_error', message: msg },
        };
      }

      const fallbackMsg =
        err instanceof Error ? err.message : 'Gagal menghitung split bill.';
      return {
        kind: 'reply',
        text: `⚠️ ${fallbackMsg}`,
        transactionRecorded: false,
        event: { type: 'split_error', message: `⚠️ ${fallbackMsg}` },
      };
    }

    return this.finalizeSplitReadyResult(draft, split, input, mappingMode === 'by_item' ? people : undefined);
  }

  private async processBatchLines(
    lines: string[],
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult> {
    const timeZone = input.timeZone || input.user.timezone || 'Asia/Jakarta';
    const items: BatchSuccessItem[] = [];
    const errors: BatchFailureItem[] = [];
    const affectedWalletNames = new Set<string>();
    const batchPrefix = `${input.externalMessageId}_`;

    // Clarify wallet once upfront if >= 2 wallets exist and ANY transaction line omits wallet
    // (after propagating a trailing shared wallet on single-line comma batches, e.g. "tv 2jt, kopi 50k pakai bca")
    const parsedLines = lines.map((l) => parseFlexibleSingleTransaction(l));
    const txLines = parsedLines.filter(
      (p): p is Extract<ParsedMessage, { kind: 'transaction' }> =>
        p.kind === 'transaction'
    );
    const explicitSlugs = Array.from(
      new Set(txLines.map((t) => t.walletSlug).filter((s): s is string => Boolean(s)))
    );

    const lastParsed = parsedLines[parsedLines.length - 1];
    const sharedTrailingWalletSlug =
      !input.text.includes('\n') &&
      explicitSlugs.length === 1 &&
      lastParsed?.kind === 'transaction' &&
      lastParsed.walletSlug === explicitSlugs[0]
        ? explicitSlugs[0]
        : null;

    const linesMissingWallet = txLines.filter(
      (t) => !t.walletSlug && !sharedTrailingWalletSlug
    );
    if (linesMissingWallet.length > 0) {
      const { availableWallets } = await this.txService.resolveWallet(
        input.user,
        null
      );
      if (availableWallets.length >= 2) {
        const totalAmt = linesMissingWallet.reduce((sum, t) => sum + t.amount, 0);
        const itemSummary = `${linesMissingWallet
          .map((t) => `${t.description} ${formatRupiah(t.amount)}`)
          .join(', ')} (Total ${formatRupiah(totalAmt)})`;
        const replyText = buildWalletClarificationPrompt({
          itemSummary,
          wallets: availableWallets,
        });
        const persisted = await this.persistClarificationTurnSafe(input, replyText);
        const htmlReply = formatClarificationHtml(replyText);
        return {
          kind: 'reply',
          text: replyText,
          htmlText: htmlReply,
          persistedByAgent: persisted,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlReply },
        };
      }
    }

    const effectiveLines = sharedTrailingWalletSlug
      ? lines.map((l, idx) =>
          parsedLines[idx]?.kind === 'transaction' &&
          parsedLines[idx].walletSlug === null
            ? `${l} ${sharedTrailingWalletSlug}`
            : l
        )
      : lines;

    // Pre-check cumulative outflows across all batch lines before writing any item
    const preCheckWallets = await this.txService.getUserWallets(input.user.id);
    if (preCheckWallets.length > 0) {
      const runningMap = new Map<string, number>(
        preCheckWallets.map((w) => [w.id, Math.round(Number(w.current_balance) || 0)])
      );
      const initialMap = new Map<string, number>(runningMap);
      const minRunningMap = new Map<string, number>();
      const walletsById = new Map<string, WalletRecord>(
        preCheckWallets.map((w) => [w.id, w])
      );
      const failedOrder: string[] = [];

      const findWalletBySlug = (slug: string | null): WalletRecord | null => {
        if (!slug) {
          return (
            (input.user.default_wallet_id
              ? preCheckWallets.find((w) => w.id === input.user.default_wallet_id)
              : undefined) ??
            (preCheckWallets.length === 1 ? preCheckWallets[0] : null)
          );
        }
        const norm = slug.toLowerCase();
        return (
          preCheckWallets.find(
            (w) => w.slug.toLowerCase() === norm || w.name.toLowerCase() === norm
          ) ?? null
        );
      };

      const recordNegativeIfNeeded = (walletId: string, nextBal: number) => {
        if (nextBal < 0) {
          const prevMin = minRunningMap.get(walletId);
          if (prevMin === undefined) {
            minRunningMap.set(walletId, nextBal);
            failedOrder.push(walletId);
          } else if (nextBal < prevMin) {
            minRunningMap.set(walletId, nextBal);
          }
        }
      };

      for (const l of effectiveLines) {
        const lineParsed = parseMessage(l);
        if (lineParsed.kind === 'transaction') {
          const w = findWalletBySlug(lineParsed.walletSlug);
          if (!w) continue;
          const curr = runningMap.get(w.id) ?? 0;
          const next =
            lineParsed.type === 'expense'
              ? curr - Math.round(lineParsed.amount)
              : curr + Math.round(lineParsed.amount);
          runningMap.set(w.id, next);
          recordNegativeIfNeeded(w.id, next);
        } else if (lineParsed.kind === 'transfer') {
          const fromW = findWalletBySlug(lineParsed.fromWalletSlug);
          const toW = findWalletBySlug(lineParsed.toWalletSlug);
          if (!fromW) continue;
          const totalOut = Math.round(lineParsed.amount + lineParsed.adminFee);
          const nextFrom = (runningMap.get(fromW.id) ?? 0) - totalOut;
          runningMap.set(fromW.id, nextFrom);
          recordNegativeIfNeeded(fromW.id, nextFrom);
          if (toW && toW.id !== fromW.id) {
            runningMap.set(
              toW.id,
              (runningMap.get(toW.id) ?? 0) + Math.round(lineParsed.amount)
            );
          }
        }
      }

      if (failedOrder.length > 0) {
        const failedId = failedOrder[0];
        const w = walletsById.get(failedId)!;
        const init = initialMap.get(failedId) ?? 0;
        const shortfall = Math.abs(minRunningMap.get(failedId)!);
        const balDetails = {
          walletName: w.name,
          currentBalance: Math.max(0, init),
          requiredAmount: Math.max(0, init) + shortfall,
          shortfall,
          operation: 'batch' as const,
        };
        const msg = formatInsufficientBalanceText(balDetails, 'markdown');
        const htmlMsg = formatInsufficientBalanceText(balDetails, 'html');
        return {
          kind: 'reply',
          text: msg,
          htmlText: htmlMsg,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlMsg },
        };
      }
    }

    // CONC-H3: Route pure local expense/income batches to atomic `recordTransactionsBatch` RPC (0 partial commits)
    let handledAtomically = false;
    if (
      effectiveLines.length > 0 &&
      typeof this.txService.recordTransactionsBatch === 'function'
    ) {
      const parsedEffective = effectiveLines.map((l) => parseMessage(l));
      const allPureTx = parsedEffective.every((p) => p.kind === 'transaction');
      if (allPureTx) {
        const resolvedBatch: Array<{
          lineNumber: number;
          parsed: Extract<ParsedMessage, { kind: 'transaction' }>;
          wallet: WalletRecord;
          category: CategoryRecord;
          externalMessageId: string;
        }> = [];
        let canRunAtomic = true;

        for (let i = 0; i < parsedEffective.length; i++) {
          const p = parsedEffective[i] as Extract<ParsedMessage, { kind: 'transaction' }>;
          const { wallet: resolvedW, availableWallets } = await this.txService.resolveWallet(
            input.user,
            p.walletSlug
          );
          if (!p.walletSlug && availableWallets.length >= 2) {
            canRunAtomic = false;
            break;
          }
          const wallet =
            resolvedW ?? (availableWallets.length === 1 ? availableWallets[0] : null);
          if (!wallet) {
            canRunAtomic = false;
            break;
          }
          const rawCategory = await this.txService.resolveCategory(
            input.user.id,
            p.type,
            p.type === 'expense' && p.categorySlug
              ? normalizeExpenseCategory(p.categorySlug)
              : p.categorySlug,
            p.description
          );
          const canonicalCatName =
            p.type === 'expense'
              ? normalizeExpenseCategory(rawCategory.name)
              : rawCategory.name;
          const category =
            canonicalCatName === rawCategory.name
              ? rawCategory
              : { ...rawCategory, name: canonicalCatName };

          resolvedBatch.push({
            lineNumber: i + 1,
            parsed: p,
            wallet,
            category,
            externalMessageId: `${batchPrefix}${i + 1}`,
          });
        }

        if (canRunAtomic && resolvedBatch.length > 0) {
          try {
            const batchRes = await this.txService.recordTransactionsBatch(
              resolvedBatch.map((entry) => ({
                userId: input.user.id,
                walletId: entry.wallet.id,
                categoryId: entry.category.id,
                type: entry.parsed.type,
                amount: entry.parsed.amount,
                description: entry.parsed.description,
                source: input.source,
                externalMessageId: entry.externalMessageId,
                transactionDate: entry.parsed.occurredAt ?? undefined,
              }))
            );

            for (let i = 0; i < resolvedBatch.length; i++) {
              const entry = resolvedBatch[i];
              const rpcItem = batchRes.items[i];
              if (rpcItem?.duplicate) continue;
              affectedWalletNames.add(entry.wallet.name);
              items.push({
                lineNumber: entry.lineNumber,
                kind: 'transaction',
                transactionId: rpcItem?.transaction_id,
                summaryText: `${entry.category.icon} ${entry.parsed.description} (${entry.parsed.type === 'income' ? '+' : '-'}${formatRupiah(entry.parsed.amount)} • ${entry.wallet.name})`,
                icon: entry.category.icon,
                description: entry.parsed.description,
                amount: entry.parsed.amount,
                walletName: entry.wallet.name,
                isBackdated: Boolean(entry.parsed.isBackdated),
                occurredAt:
                  rpcItem?.transaction_date
                    ? new Date(rpcItem.transaction_date)
                    : entry.parsed.occurredAt
                      ? new Date(entry.parsed.occurredAt)
                      : undefined,
              });
            }
            handledAtomically = true;
          } catch (err) {
            if (err instanceof InsufficientBalanceError) {
              const msg = formatInsufficientBalanceText(err.details, 'markdown');
              const htmlMsg = formatInsufficientBalanceText(err.details, 'html');
              return {
                kind: 'reply',
                text: msg,
                htmlText: htmlMsg,
                transactionRecorded: false,
                event: { type: 'agent_reply', htmlText: htmlMsg },
              };
            }
            if (err instanceof WalletArchivedError) {
              const msg = `⚠️ ${err.message}`;
              return {
                kind: 'reply',
                text: msg,
                htmlText: msg,
                transactionRecorded: false,
                event: { type: 'agent_reply', htmlText: msg },
              };
            }
            throw err;
          }
        }
      }
    }

    for (let i = 0; !handledAtomically && i < effectiveLines.length; i++) {
      const lineText = effectiveLines[i];
      const lineNumber = i + 1;
      const lineExternalId = `${batchPrefix}${lineNumber}`;

      try {
        const singleRes = await this.processSingleLine(lineText, {
          ...input,
          text: lineText,
          externalMessageId: lineExternalId,
        });

        if (singleRes.kind === 'duplicate') {
          continue;
        }

        const ev = singleRes.event;
        if (ev.type === 'transaction_recorded') {
          affectedWalletNames.add(ev.walletName);
          items.push({
            lineNumber,
            kind: 'transaction',
            transactionId: ev.transactionId,
            summaryText: `${ev.category.icon} ${ev.description} (${ev.txType === 'income' ? '+' : '-'}${formatRupiah(ev.amount)} • ${ev.walletName})`,
            icon: ev.category.icon,
            description: ev.description,
            amount: ev.amount,
            walletName: ev.walletName,
            isBackdated: ev.isBackdated,
            occurredAt: ev.occurredAt,
          });
        } else if (ev.type === 'transfer_recorded') {
          if (ev.result.from_wallet_name) affectedWalletNames.add(ev.result.from_wallet_name);
          if (ev.result.to_wallet_name) affectedWalletNames.add(ev.result.to_wallet_name);
          items.push({
            lineNumber,
            kind: 'transfer',
            transactionId: ev.result.transaction_id,
            summaryText: `🔄 Transfer ${ev.result.from_wallet_name ?? '-'} -> ${ev.result.to_wallet_name ?? '-'} (${formatRupiah(ev.result.amount ?? 0)})`,
            icon: '🔄',
            description: `Transfer ${ev.result.from_wallet_name ?? '-'} -> ${ev.result.to_wallet_name ?? '-'}`,
            amount: ev.result.amount ?? 0,
            walletName: ev.result.from_wallet_name ?? '-',
            isBackdated: ev.isBackdated,
            occurredAt: ev.occurredAt,
          });
        } else if (ev.type === 'wallet_not_found') {
          errors.push({
            lineNumber,
            rawLine: lineText,
            reason: `Dompet @${ev.walletQuery} tidak ditemukan`,
          });
        } else if (ev.type === 'same_wallet_transfer') {
          errors.push({
            lineNumber,
            rawLine: lineText,
            reason: 'Dompet asal dan tujuan sama',
          });
        } else {
          errors.push({
            lineNumber,
            rawLine: lineText,
            reason: 'Format baris tidak dikenali sebagai transaksi',
          });
        }
      } catch (err) {
        const safeReason =
          err instanceof InsufficientBalanceError
            ? err.details.walletName
              ? `Saldo ${err.details.walletName} tidak cukup (kurang ${formatRupiah(err.details.shortfall)})`
              : 'Saldo dompet tidak mencukupi'
            : err instanceof WalletArchivedError || err instanceof NegativeTargetBalanceError
              ? err.message
              : 'Gagal memproses baris transaksi';
        errors.push({
          lineNumber,
          rawLine: lineText,
          reason: safeReason,
        });
      }
    }

    if (items.length === 0 && errors.length === 0) {
      return { kind: 'duplicate' };
    }

    const allWallets = await this.txService.getUserWallets(input.user.id);
    const totalBalance = allWallets.reduce((s, w) => s + w.current_balance, 0);
    const affectedWallets = allWallets.filter((w) =>
      affectedWalletNames.has(w.name)
    );

    const textLines: string[] = [
      `📦 **${items.length} Catatan Tersimpan${errors.length > 0 ? ` (${errors.length} gagal)` : ''}**`,
      '',
    ];

    for (const item of items) {
      const dateNote =
        item.isBackdated && item.occurredAt
          ? ` [${formatDateWIB(item.occurredAt, timeZone)}]`
          : '';
      textLines.push(`${item.lineNumber}. ${item.summaryText}${dateNote}`);
    }

    if (errors.length > 0) {
      textLines.push('', '⚠️ **Catatan Gagal:**');
      for (const err of errors) {
        textLines.push(`• Baris ${err.lineNumber} ("${err.rawLine}"): ${err.reason}`);
      }
    }

    if (affectedWallets.length > 0) {
      textLines.push('', '💳 **Saldo Dompet Terkait:**');
      for (const w of affectedWallets) {
        textLines.push(`• ${w.name}: **${formatRupiah(w.current_balance)}**`);
      }
      textLines.push(`• Total saldo dompet: **${formatRupiah(totalBalance)}**`);
    }

    return {
      kind: 'reply',
      text: textLines.join('\n'),
      transactionRecorded: false,
      batchPrefix: items.length > 0 ? batchPrefix : undefined,
      event: {
        type: 'batch_recorded',
        items,
        errors,
        affectedWallets,
        totalBalance,
        batchPrefix,
      },
    };
  }

  private async processSingleLine(
    lineText: string,
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult> {
    const timeZone = input.timeZone || input.user.timezone || 'Asia/Jakarta';
    const parsed = parseMessage(lineText);

    if (parsed.kind === 'command') {
      return this.executeCommand(parsed.command, input);
    }

    if (parsed.kind === 'pay_debt') {
      return this.handleDebtPaymentFromChat({
        counterpartyQuery: parsed.counterpartyQuery,
        direction: parsed.direction,
        amount: parsed.amount,
        walletSlug: parsed.walletSlug,
        input,
        allowLegacyReceivableFallback: parsed.direction === 'receivable',
      });
    }

    if (parsed.kind === 'settle_receivable') {
      return this.handleDebtPaymentFromChat({
        counterpartyQuery: parsed.debtorQuery,
        direction: 'receivable',
        amount: parsed.amount,
        walletSlug: parsed.walletSlug,
        input,
        allowLegacyReceivableFallback: true,
      });
    }

    if (parsed.kind === 'reconcile') {
      return this.proposeReconcileAdjustment(parsed, input);
    }

    if (parsed.kind === 'transfer') {
      const { wallet: fromWallet, availableWallets } =
        await this.txService.resolveWallet(input.user, parsed.fromWalletSlug);

      if (!fromWallet) {
        return {
          kind: 'reply',
          text: formatWalletNotFoundReply(
            parsed.fromWalletSlug,
            availableWallets
          ),
          transactionRecorded: false,
          event: {
            type: 'wallet_not_found',
            walletQuery: parsed.fromWalletSlug,
            availableWallets,
          },
        };
      }

      const { wallet: toWallet } = await this.txService.resolveWallet(
        input.user,
        parsed.toWalletSlug
      );

      if (!toWallet) {
        return {
          kind: 'reply',
          text: formatWalletNotFoundReply(
            parsed.toWalletSlug,
            availableWallets
          ),
          transactionRecorded: false,
          event: {
            type: 'wallet_not_found',
            walletQuery: parsed.toWalletSlug,
            availableWallets,
          },
        };
      }

      if (fromWallet.id === toWallet.id) {
        return {
          kind: 'reply',
          text: '⚠️ Dompet asal dan tujuan transfer tidak boleh sama.',
          transactionRecorded: false,
          event: { type: 'same_wallet_transfer' },
        };
      }

      const requiredTotal = parsed.amount + parsed.adminFee;
      if (fromWallet.current_balance < requiredTotal) {
        const balDetails = {
          walletName: fromWallet.name,
          currentBalance: fromWallet.current_balance,
          requiredAmount: requiredTotal,
          shortfall: requiredTotal - Math.max(0, fromWallet.current_balance),
          operation: 'transfer' as const,
        };
        const msg = formatInsufficientBalanceText(balDetails, 'markdown');
        const htmlMsg = formatInsufficientBalanceText(balDetails, 'html');
        return {
          kind: 'reply',
          text: msg,
          htmlText: htmlMsg,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlMsg },
        };
      }

      let transferResult: Awaited<
        ReturnType<TransactionService['transferBetweenWallets']>
      >;
      try {
        transferResult = await this.txService.transferBetweenWallets({
          userId: input.user.id,
          fromWalletId: fromWallet.id,
          toWalletId: toWallet.id,
          amount: parsed.amount,
          adminFee: parsed.adminFee,
          description: `Transfer ${fromWallet.name} -> ${toWallet.name}`,
          source: input.source,
          externalMessageId: input.externalMessageId,
          transactionDate: parsed.occurredAt ?? null,
        });
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          const msg = formatInsufficientBalanceText(err.details, 'markdown');
          const htmlMsg = formatInsufficientBalanceText(err.details, 'html');
          return {
            kind: 'reply',
            text: msg,
            htmlText: htmlMsg,
            transactionRecorded: false,
            event: { type: 'agent_reply', htmlText: htmlMsg },
          };
        }
        throw err;
      }

      if (transferResult.duplicate) {
        return { kind: 'duplicate' };
      }

      const occurredAt = parsed.occurredAt
        ? new Date(parsed.occurredAt)
        : new Date();

      return {
        kind: 'reply',
        text: formatTransferReply(transferResult, timeZone, occurredAt),
        transactionRecorded: false,
        event: {
          type: 'transfer_recorded',
          result: transferResult,
          occurredAt,
          isBackdated: Boolean(parsed.isBackdated),
        },
      };
    }

    if (parsed.kind === 'transaction') {
      return this.processParsedTransaction(parsed, input);
    }

    return {
      kind: 'reply',
      text: formatParseErrorReply(),
      transactionRecorded: false,
      event: { type: 'parse_error' },
    };
  }

  private async persistClarificationTurnSafe(
    input: BotOrchestratorInput,
    replyText: string
  ): Promise<boolean> {
    const supabase =
      typeof this.txService.getSupabaseClient === 'function'
        ? this.txService.getSupabaseClient()
        : typeof this.txService.getClient === 'function'
          ? this.txService.getClient()
          : null;

    if (!supabase || typeof supabase.from !== 'function') {
      return false;
    }

    try {
      await appendConversationTurn(supabase, input.user.id, input.text, replyText, {
        replyToMessageId: input.replyTarget?.id ?? null,
        userMessageId: input.userMessageId,
        modelMessageId: input.modelMessageId,
      });
      return true;
    } catch {
      return false;
    }
  }

  private async tryResolveClarificationFollowup(
    trimmedText: string,
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult | null> {
    if (!trimmedText || trimmedText.includes('\n')) return null;
    if (countMonetaryAmountTokens(trimmedText) > 0) return null;
    if (detectTransactionCorrectionIntent(trimmedText)) return null;

    const words = trimmedText.split(/\s+/).filter(Boolean);
    if (words.length === 0 || words.length > 5) return null;

    const { availableWallets } = await this.txService.resolveWallet(
      input.user,
      null
    );
    if (availableWallets.length === 0) return null;

    const matched = extractExplicitWalletMentions(trimmedText, availableWallets).matchedWallets;
    if (matched.length !== 1) return null;
    const chosenWallet = matched[0];

    let prevUserText: string | null = null;
    let prevModelText: string | null = null;

    const supabase =
      typeof this.txService.getSupabaseClient === 'function'
        ? this.txService.getSupabaseClient()
        : typeof this.txService.getClient === 'function'
          ? this.txService.getClient()
          : null;

    if (supabase && typeof supabase.from === 'function') {
      try {
        const recent = await getRecentHistory(supabase, input.user.id, 6);
        if (recent.length >= 2) {
          const last = recent[recent.length - 1];
          const prev = recent[recent.length - 2];
          if (last.role === 'model' && prev.role === 'user') {
            prevModelText = last.content;
            prevUserText = prev.content;
          }
        }
      } catch {
        // Ignore minimal mock failures
      }
    }

    if (!prevModelText || !prevUserText) return null;
    if (
      !/dompet\s+mana|pakai\s+dompet\s+mana|dari\s+dompet\s+mana|ke\s+dompet\s+mana|dompet\s+aktif:/i.test(
        prevModelText
      )
    ) {
      return null;
    }

    // Case A: Ambiguous transfer follow-up
    const ambTransfer = parseAmbiguousTransfer(prevUserText);
    if (ambTransfer) {
      const knownWallet = availableWallets.find(
        (w) =>
          w.slug.toLowerCase() === ambTransfer.walletSlug ||
          w.name.toLowerCase() === ambTransfer.walletSlug
      );
      if (!knownWallet) return null;

      const fromWallet =
        ambTransfer.knownSide === 'target' ? chosenWallet : knownWallet;
      const toWallet =
        ambTransfer.knownSide === 'target' ? knownWallet : chosenWallet;

      if (fromWallet.id === toWallet.id) {
        return {
          kind: 'reply',
          text: '⚠️ Dompet asal dan tujuan transfer tidak boleh sama.',
          transactionRecorded: false,
          event: { type: 'same_wallet_transfer' },
        };
      }

      if (fromWallet.current_balance < ambTransfer.amount) {
        const balDetails = {
          walletName: fromWallet.name,
          currentBalance: fromWallet.current_balance,
          requiredAmount: ambTransfer.amount,
          shortfall: ambTransfer.amount - Math.max(0, fromWallet.current_balance),
          operation: 'transfer' as const,
        };
        const msg = formatInsufficientBalanceText(balDetails, 'markdown');
        const htmlMsg = formatInsufficientBalanceText(balDetails, 'html');
        return {
          kind: 'reply',
          text: msg,
          htmlText: htmlMsg,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlMsg },
        };
      }

      let transferResult: Awaited<
        ReturnType<TransactionService['transferBetweenWallets']>
      >;
      try {
        transferResult = await this.txService.transferBetweenWallets({
          userId: input.user.id,
          fromWalletId: fromWallet.id,
          toWalletId: toWallet.id,
          amount: ambTransfer.amount,
          adminFee: 0,
          description: `Transfer ${fromWallet.name} -> ${toWallet.name}`,
          source: input.source,
          externalMessageId: input.externalMessageId,
        });
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          const msg = formatInsufficientBalanceText(err.details, 'markdown');
          const htmlMsg = formatInsufficientBalanceText(err.details, 'html');
          return {
            kind: 'reply',
            text: msg,
            htmlText: htmlMsg,
            transactionRecorded: false,
            event: { type: 'agent_reply', htmlText: htmlMsg },
          };
        }
        throw err;
      }

      if (transferResult.duplicate) {
        return { kind: 'duplicate' };
      }

      const timeZone = input.timeZone || input.user.timezone || 'Asia/Jakarta';
      return {
        kind: 'reply',
        text: formatTransferReply(transferResult, timeZone),
        transactionRecorded: false,
        event: {
          type: 'transfer_recorded',
          result: transferResult,
          occurredAt: new Date(),
          isBackdated: false,
        },
      };
    }

    // Case B: Single or multi-line transaction follow-up
    const turn1Lines = splitMultiItemTransactionLines(prevUserText);
    if (turn1Lines.length > 1) {
      const combinedLines = turn1Lines.map((l) => `${l} ${chosenWallet.slug}`);
      return this.processBatchLines(combinedLines, {
        ...input,
        text: combinedLines.join('\n'),
      });
    }

    const parsedTurn1 = parseFlexibleSingleTransaction(prevUserText);
    if (parsedTurn1.kind === 'transaction') {
      return this.processParsedTransaction(
        {
          ...parsedTurn1,
          walletSlug: chosenWallet.slug,
        },
        input
      );
    }

    // Case C: Debt payment / receivable settlement wallet clarification follow-up
    const parsedDebtTurn1 = parseMessage(prevUserText);
    if (parsedDebtTurn1.kind === 'pay_debt') {
      return this.handleDebtPaymentFromChat({
        counterpartyQuery: parsedDebtTurn1.counterpartyQuery,
        direction: parsedDebtTurn1.direction,
        amount: parsedDebtTurn1.amount,
        walletSlug: chosenWallet.slug,
        input,
        allowLegacyReceivableFallback: parsedDebtTurn1.direction === 'receivable',
      });
    }
    if (parsedDebtTurn1.kind === 'settle_receivable') {
      return this.handleDebtPaymentFromChat({
        counterpartyQuery: parsedDebtTurn1.debtorQuery,
        direction: 'receivable',
        amount: parsedDebtTurn1.amount,
        walletSlug: chosenWallet.slug,
        input,
        allowLegacyReceivableFallback: true,
      });
    }

    return null;
  }

  private async processParsedTransaction(
    parsed: Extract<ParsedMessage, { kind: 'transaction' }>,
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult> {
    const timeZone = input.timeZone || input.user.timezone || 'Asia/Jakarta';
    const { wallet: resolvedWallet, availableWallets } =
      await this.txService.resolveWallet(input.user, parsed.walletSlug);

    // Mandatory wallet clarification when user has >= 2 active wallets and omitted wallet
    if (!parsed.walletSlug && availableWallets.length >= 2) {
      const replyText = buildWalletClarificationPrompt({
        itemSummary: `${parsed.description} ${formatRupiah(parsed.amount)}`,
        wallets: availableWallets,
      });
      const persisted = await this.persistClarificationTurnSafe(input, replyText);
      const htmlReply = formatClarificationHtml(replyText);
      return {
        kind: 'reply',
        text: replyText,
        htmlText: htmlReply,
        persistedByAgent: persisted,
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: htmlReply },
      };
    }

    const wallet =
      resolvedWallet ?? (availableWallets.length === 1 ? availableWallets[0] : null);

    if (!wallet) {
      if (parsed.walletSlug) {
        return {
          kind: 'reply',
          text: formatWalletNotFoundReply(parsed.walletSlug, availableWallets),
          transactionRecorded: false,
          event: {
            type: 'wallet_not_found',
            walletQuery: parsed.walletSlug,
            availableWallets,
          },
        };
      }

      return {
        kind: 'reply',
        text: '⚠️ Anda belum memiliki dompet aktif. Silakan tambahkan dompet terlebih dahulu.',
        transactionRecorded: false,
        event: { type: 'no_active_wallet' },
      };
    }

    if (parsed.type === 'expense' && wallet.current_balance < parsed.amount) {
      const balDetails = {
        walletName: wallet.name,
        currentBalance: wallet.current_balance,
        requiredAmount: parsed.amount,
        shortfall: parsed.amount - Math.max(0, wallet.current_balance),
        operation: 'outflow' as const,
      };
      const msg = formatInsufficientBalanceText(balDetails, 'markdown');
      const htmlMsg = formatInsufficientBalanceText(balDetails, 'html');
      return {
        kind: 'reply',
        text: msg,
        htmlText: htmlMsg,
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: htmlMsg },
      };
    }

    const rawCategory = await this.txService.resolveCategory(
      input.user.id,
      parsed.type,
      parsed.type === 'expense' && parsed.categorySlug
        ? normalizeExpenseCategory(parsed.categorySlug)
        : parsed.categorySlug,
      parsed.description
    );
    const canonicalCatName =
      parsed.type === 'expense'
        ? normalizeExpenseCategory(rawCategory.name)
        : rawCategory.name;
    const category =
      canonicalCatName === rawCategory.name
        ? rawCategory
        : { ...rawCategory, name: canonicalCatName };

    let rpcResult: Awaited<ReturnType<TransactionService['recordTransaction']>>;
    try {
      rpcResult = await this.txService.recordTransaction({
        userId: input.user.id,
        walletId: wallet.id,
        categoryId: category.id,
        type: parsed.type,
        amount: parsed.amount,
        description: parsed.description,
        source: input.source,
        externalMessageId: input.externalMessageId,
        transactionDate: parsed.occurredAt ?? null,
      });
    } catch (err) {
      if (err instanceof InsufficientBalanceError) {
        const msg = formatInsufficientBalanceText(err.details, 'markdown');
        const htmlMsg = formatInsufficientBalanceText(err.details, 'html');
        return {
          kind: 'reply',
          text: msg,
          htmlText: htmlMsg,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlMsg },
        };
      }
      if (err instanceof WalletArchivedError) {
        const msg = `⚠️ ${err.message}`;
        const htmlMsg = escapeHtml(msg);
        return {
          kind: 'reply',
          text: msg,
          htmlText: htmlMsg,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlMsg },
        };
      }
      throw err;
    }

    if (rpcResult.duplicate) {
      return { kind: 'duplicate' };
    }

    const occurredAt = parsed.occurredAt ? new Date(parsed.occurredAt) : new Date();

    const budgetWarnings =
      parsed.type === 'expense'
        ? await checkExpenseBudgetWarnings(
            typeof this.txService.getSupabaseClient === 'function'
              ? this.txService.getSupabaseClient()
              : null,
            input.user.id,
            [category.name],
            occurredAt.toISOString()
          )
        : [];

    const baseReply = formatRecordReply({
      type: parsed.type,
      description: parsed.description,
      amount: parsed.amount,
      category,
      rpcResult,
      timeZone,
      occurredAt,
      isBackdated: Boolean(parsed.isBackdated),
    });

    const finalReply =
      budgetWarnings.length > 0
        ? `${baseReply}\n\n${budgetWarnings.join('\n')}`
        : baseReply;

    const resolvedWalletName = rpcResult.wallet_name ?? wallet.name;
    const txMeta: ChatTransactionMeta = {
      transactionId: rpcResult.transaction_id,
      type: parsed.type,
      amount: parsed.amount,
      description: parsed.description,
      categoryId: category.id,
      categoryName: category.name,
      walletId: wallet.id,
      walletName: resolvedWalletName,
      transactionDate: rpcResult.transaction_date ?? occurredAt.toISOString(),
      usedDefaultWallet: false,
    };

    return {
      kind: 'reply',
      text: finalReply,
      transactionId: rpcResult.transaction_id,
      transactionRecorded: true,
      txMeta,
      event: {
        type: 'transaction_recorded',
        transactionId: rpcResult.transaction_id,
        txType: parsed.type,
        description: parsed.description,
        amount: parsed.amount,
        category,
        walletName: resolvedWalletName,
        walletBalance: rpcResult.wallet_balance ?? wallet.current_balance,
        totalBalance: rpcResult.total_balance ?? wallet.current_balance,
        occurredAt,
        isBackdated: Boolean(parsed.isBackdated),
      },
    };
  }

  private async handleDebtPaymentFromChat(params: {
    counterpartyQuery: string;
    direction: 'receivable' | 'payable';
    amount: number | null;
    walletSlug: string | null;
    input: BotOrchestratorInput;
    allowLegacyReceivableFallback: boolean;
  }): Promise<BotOrchestratorResult> {
    const {
      counterpartyQuery,
      direction,
      amount,
      walletSlug,
      input,
      allowLegacyReceivableFallback,
    } = params;

    const { wallet: resolvedWallet, availableWallets } =
      await this.txService.resolveWallet(input.user, walletSlug);

    // CRIT-01: Mandatory wallet clarification when >= 2 active wallets and user omitted wallet
    if (!walletSlug && availableWallets.length >= 2) {
      const actionLabel =
        direction === 'payable'
          ? `pembayaran utang ke ${counterpartyQuery}`
          : `pelunasan piutang dari ${counterpartyQuery}`;
      const amountLabel = amount ? ` ${formatRupiah(amount)}` : '';
      const replyText = buildWalletClarificationPrompt({
        itemSummary: `${actionLabel}${amountLabel}`,
        wallets: availableWallets,
      });
      const persisted = await this.persistClarificationTurnSafe(input, replyText);
      const htmlReply = formatClarificationHtml(replyText);
      return {
        kind: 'reply',
        text: replyText,
        htmlText: htmlReply,
        persistedByAgent: persisted,
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: htmlReply },
      };
    }

    const wallet =
      resolvedWallet ?? (availableWallets.length === 1 ? availableWallets[0] : null);
    if (!wallet) {
      if (walletSlug) {
        return {
          kind: 'reply',
          text: formatWalletNotFoundReply(walletSlug, availableWallets),
          transactionRecorded: false,
          event: {
            type: 'wallet_not_found',
            walletQuery: walletSlug,
            availableWallets,
          },
        };
      }
      return {
        kind: 'reply',
        text: '⚠️ Anda belum memiliki dompet aktif. Silakan tambahkan dompet terlebih dahulu.',
        transactionRecorded: false,
        event: { type: 'no_active_wallet' },
      };
    }

    const supabase =
      typeof this.txService.getSupabaseClient === 'function'
        ? this.txService.getSupabaseClient()
        : typeof this.txService.getClient === 'function'
          ? this.txService.getClient()
          : null;

    let debtResult = null;
    if (supabase && typeof supabase.from === 'function') {
      try {
        debtResult = await settleDebtByCounterparty(supabase, input.user.id, {
          counterpartyQuery,
          direction,
          amount,
          walletId: wallet.id,
          walletName: wallet.name,
          idempotencyKey: input.externalMessageId,
        });
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          const msg = formatInsufficientBalanceText(err.details, 'markdown');
          const htmlMsg = formatInsufficientBalanceText(err.details, 'html');
          return {
            kind: 'reply',
            text: msg,
            htmlText: htmlMsg,
            transactionRecorded: false,
            event: { type: 'agent_reply', htmlText: htmlMsg },
          };
        }
        if (err instanceof WalletArchivedError) {
          const msg = `⚠️ ${err.message}`;
          const htmlMsg = escapeHtml(msg);
          return {
            kind: 'reply',
            text: msg,
            htmlText: htmlMsg,
            transactionRecorded: false,
            event: { type: 'agent_reply', htmlText: htmlMsg },
          };
        }
        if (!allowLegacyReceivableFallback) {
          throw err;
        }
      }
    }

    if (debtResult && debtResult.ok) {
      const isReceivable = debtResult.direction === 'receivable';
      const dirTitle = isReceivable
        ? debtResult.isFullyPaid
          ? '✅ Pelunasan Dipinjam Teman (Lunas)'
          : '✅ Cicilan Dipinjam Teman Tercatat'
        : debtResult.isFullyPaid
          ? '✅ Pelunasan Utangku (Lunas)'
          : '✅ Cicilan Utangku Tercatat';
      const sign = isReceivable ? '+' : '-';
      const statusLabel = debtResult.isFullyPaid
        ? 'Lunas Sepenuhnya 🎉'
        : `Masih ada sisa ${formatRupiah(debtResult.remainingTotalAfter)}`;

      const lines = [
        `**${dirTitle}**`,
        '',
        `• Nama: **${debtResult.counterpartyName}**`,
        `• Nominal dibayar: **${sign}${formatRupiah(debtResult.paidAmount)}**`,
        `• Dompet: ${debtResult.walletName}`,
        `• Saldo terbaru: **${formatRupiah(debtResult.updatedWalletBalance)}**`,
        `• Sisa pinjaman: **${formatRupiah(debtResult.remainingTotalAfter)}**`,
        `• Status: ${statusLabel}`,
      ];
      const text = lines.join('\n');
      const htmlText = [
        `<b>${escapeHtml(dirTitle)}</b>`,
        '',
        `• Nama: <b>${escapeHtml(debtResult.counterpartyName)}</b>`,
        `• Nominal dibayar: <b>${escapeHtml(`${sign}${formatRupiah(debtResult.paidAmount)}`)}</b>`,
        `• Dompet: ${escapeHtml(debtResult.walletName)}`,
        `• Saldo terbaru: <b>${escapeHtml(formatRupiah(debtResult.updatedWalletBalance))}</b>`,
        `• Sisa pinjaman: <b>${escapeHtml(formatRupiah(debtResult.remainingTotalAfter))}</b>`,
        `• Status: ${escapeHtml(statusLabel)}`,
      ].join('\n');
      return {
        kind: 'reply',
        text,
        htmlText,
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText },
      };
    }

    // Only fall back to legacy `receivables` table when not found in `debts` (split-bill talangan)
    if (
      allowLegacyReceivableFallback &&
      (!debtResult || debtResult.code === 'NOT_FOUND') &&
      typeof this.txService.settleReceivable === 'function'
    ) {
      const legacyRes = await this.txService.settleReceivable({
        userId: input.user.id,
        debtorQuery: counterpartyQuery,
        amount,
        walletId: walletSlug ? wallet.id : null,
        externalMessageId: input.externalMessageId,
      });

      if (legacyRes.duplicate) {
        return { kind: 'duplicate' };
      }

      if (legacyRes.settled) {
        return {
          kind: 'reply',
          text: `✅ Pelunasan piutang ${legacyRes.debtor_name} sebesar ${formatRupiah(legacyRes.paid_amount ?? 0)} masuk ke ${legacyRes.wallet_name}.`,
          transactionRecorded: false,
          event: { type: 'receivable_settled', result: legacyRes },
        };
      }

      if (!debtResult) {
        return {
          kind: 'reply',
          text: `ℹ️ ${legacyRes.message ?? 'Piutang tidak ditemukan.'}`,
          transactionRecorded: false,
          event: { type: 'receivable_settled', result: legacyRes },
        };
      }
    }

    const failMsg =
      debtResult && !debtResult.ok
        ? debtResult.message
        : `Tidak ditemukan pinjaman aktif atas nama "${counterpartyQuery}".`;

    const htmlFail = escapeHtml(`⚠️ ${failMsg}`);
    return {
      kind: 'reply',
      text: `⚠️ ${failMsg}`,
      htmlText: htmlFail,
      transactionRecorded: false,
      event: { type: 'agent_reply', htmlText: htmlFail },
    };
  }

  private async executeCommand(
    command: BotCommand,
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult> {
    const nick = input.env?.USER_NICKNAME || 'Bos';

    switch (command) {
      case 'help':
        return {
          kind: 'reply',
          text: formatHelpReply(),
          transactionRecorded: false,
          event: { type: 'help' },
        };

      case 'reset':
        return this.handleResetRequest(
          input,
          typeof this.txService.getClient === 'function'
            ? this.txService.getClient()
            : null
        );

      case 'undo': {
        try {
          const result = await this.txService.undoLastTransaction(input.user.id);
          return {
            kind: 'reply',
            text: formatUndoReply(result),
            transactionRecorded: false,
            event: { type: 'undo', result },
          };
        } catch (err) {
          if (err instanceof InsufficientBalanceError) {
            const msg = formatInsufficientBalanceText(err.details, 'markdown');
            const htmlMsg = formatInsufficientBalanceText(err.details, 'html');
            return {
              kind: 'reply',
              text: msg,
              htmlText: htmlMsg,
              transactionRecorded: false,
              event: { type: 'agent_reply', htmlText: htmlMsg },
            };
          }
          if (err instanceof WalletArchivedError) {
            const msg = `⚠️ ${err.message}`;
            const htmlMsg = escapeHtml(msg);
            return {
              kind: 'reply',
              text: msg,
              htmlText: htmlMsg,
              transactionRecorded: false,
              event: { type: 'agent_reply', htmlText: htmlMsg },
            };
          }
          throw err;
        }
      }

      case 'saldo': {
        const wallets = await this.txService.getUserWallets(input.user.id);
        return {
          kind: 'reply',
          text: formatBalanceReply(wallets),
          transactionRecorded: false,
          event: { type: 'balance', wallets },
        };
      }

      case 'hari ini': {
        const summary = await this.txService.getPeriodSummary(
          input.user.id,
          'today'
        );
        return {
          kind: 'reply',
          text: formatSummaryReply('today', summary),
          transactionRecorded: false,
          event: { type: 'summary', period: 'today', summary },
        };
      }

      case 'bulan ini': {
        const summary = await this.txService.getPeriodSummary(
          input.user.id,
          'month'
        );
        return {
          kind: 'reply',
          text: formatSummaryReply('month', summary),
          transactionRecorded: false,
          event: { type: 'summary', period: 'month', summary },
        };
      }

      case 'piutang': {
        const receivables = await this.txService.listUnpaidReceivables(
          input.user.id
        );

        let payablesList: Array<{
          counterpartyName: string;
          remainingAmount: number;
          dueDate: string | null;
        }> = [];
        let receivablesFromDebts: Array<{
          id: string;
          counterpartyName: string;
          remainingAmount: number;
          dueDate: string | null;
          note: string | null;
        }> = [];

        if (typeof this.txService.getSupabaseClient === 'function') {
          try {
            const debtRes = await listDebts(
              this.txService.getSupabaseClient(),
              input.user.id,
              { direction: 'all', status: 'active' }
            );
            payablesList = debtRes.debts
              .filter((d) => d.direction === 'payable')
              .map((d) => ({
                counterpartyName: d.counterpartyName,
                remainingAmount: d.remainingAmount,
                dueDate: d.dueDate,
              }));
            receivablesFromDebts = debtRes.debts
              .filter((d) => d.direction === 'receivable')
              .map((d) => ({
                id: d.id,
                counterpartyName: d.counterpartyName,
                remainingAmount: d.remainingAmount,
                dueDate: d.dueDate,
                note: d.note,
              }));
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : '';
            if (!/does not exist|relation .*debts/i.test(errMsg)) {
              throw err;
            }
          }
        }

        const existingDebtIds = new Set(receivablesFromDebts.map((d) => d.id));
        const combinedReceivables = [
          ...receivablesFromDebts.map((d) => ({
            name: d.counterpartyName,
            owed: d.remainingAmount,
            extra: d.dueDate ? `jt ${d.dueDate}` : d.note ?? '',
          })),
          ...receivables
            .filter((r) => !existingDebtIds.has(r.id))
            .map((r) => ({
              name: r.debtor_name,
              owed: Math.max(0, Number(r.total_amount) - Number(r.paid_amount)),
              extra: r.merchant,
            })),
        ];

        const totalPayable = payablesList.reduce(
          (s, p) => s + p.remainingAmount,
          0
        );
        const totalReceivable = combinedReceivables.reduce(
          (s, r) => s + r.owed,
          0
        );

        if (payablesList.length === 0 && combinedReceivables.length === 0) {
          return {
            kind: 'reply',
            text: '✅ Tidak ada catatan pinjaman aktif saat ini.',
            htmlText: '✅ <b>Tidak ada catatan pinjaman aktif saat ini.</b>',
            transactionRecorded: false,
            event: { type: 'receivables_list', receivables },
          };
        }

        const sections: string[] = [];
        const htmlSections: string[] = [];
        if (payablesList.length > 0) {
          sections.push(
            `💸 **Harus Kubayar (Utang)** — Total **${formatRupiah(totalPayable)}**`,
            ...payablesList.map(
              (p, i) =>
                `${i + 1}. ${p.counterpartyName}: **${formatRupiah(p.remainingAmount)}**${p.dueDate ? ` (jatuh tempo ${p.dueDate})` : ''}`
            )
          );
          htmlSections.push(
            `💸 <b>Harus Kubayar (Utang)</b> — Total <b>${escapeHtml(formatRupiah(totalPayable))}</b>`,
            ...payablesList.map(
              (p, i) =>
                `${i + 1}. ${escapeHtml(p.counterpartyName)}: <b>${escapeHtml(formatRupiah(p.remainingAmount))}</b>${p.dueDate ? ` (jatuh tempo ${escapeHtml(p.dueDate)})` : ''}`
            )
          );
        }
        if (combinedReceivables.length > 0) {
          if (sections.length > 0) {
            sections.push('');
            htmlSections.push('');
          }
          sections.push(
            `📒 **Tagihan di Teman (Piutang)** — Total **${formatRupiah(totalReceivable)}**`,
            ...combinedReceivables.map(
              (r, i) =>
                `${i + 1}. ${r.name}: **${formatRupiah(r.owed)}**${r.extra ? ` (${r.extra})` : ''}`
            )
          );
          htmlSections.push(
            `📒 <b>Tagihan di Teman (Piutang)</b> — Total <b>${escapeHtml(formatRupiah(totalReceivable))}</b>`,
            ...combinedReceivables.map(
              (r, i) =>
                `${i + 1}. ${escapeHtml(r.name)}: <b>${escapeHtml(formatRupiah(r.owed))}</b>${r.extra ? ` (${escapeHtml(r.extra)})` : ''}`
            )
          );
        }

        return {
          kind: 'reply',
          text: sections.join('\n'),
          htmlText: htmlSections.join('\n'),
          transactionRecorded: false,
          event: { type: 'receivables_list', receivables },
        };
      }
    }
  }

  private async handleResetRequest(
    input: BotOrchestratorInput,
    supabaseClient: ReturnType<TransactionService['getClient']> | null
  ): Promise<BotOrchestratorResult> {
    if (input.source === 'web') {
      await resetUserSession(this.txService.getClient(), input.user.id);
      return {
        kind: 'reply',
        text: '🧹 Riwayat obrolan sudah dibersihkan. Ada yang bisa dibantu?',
        transactionRecorded: false,
        event: { type: 'reset_history' },
      };
    }

    const { token } = await createPendingResetConfirmation(
      supabaseClient,
      input.user.id,
      input.source
    );

    if (input.source === 'telegram') {
      const text = [
        '⚠️ Konfirmasi Hapus Obrolan',
        '',
        'Riwayat obrolan dan foto struk di chat akan dihapus permanen. Saldo, transaksi, utang, dan tagihan tetap aman.',
        '',
        'Tekan tombol di bawah dalam 2 menit, atau balas YA RESET.',
      ].join('\n');
      const htmlText = [
        '⚠️ <b>Konfirmasi Hapus Obrolan</b>',
        '',
        'Riwayat obrolan dan foto struk di chat akan dihapus permanen. Saldo, transaksi, utang, dan tagihan tetap aman.',
        '',
        'Tekan tombol di bawah dalam 2 menit, atau balas <b>YA RESET</b>.',
      ].join('\n');
      return {
        kind: 'reply',
        text,
        htmlText,
        replyMarkup: buildResetConfirmKeyboard(token),
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText },
      };
    }

    const waText = [
      '⚠️ *Konfirmasi Hapus Obrolan*',
      '',
      'Riwayat obrolan dan foto struk di chat akan dihapus permanen. Saldo, transaksi, utang, dan tagihan tetap aman.',
      '',
      'Balas *YA RESET* dalam 2 menit untuk menghapus, atau *batal* untuk membatalkan.',
    ].join('\n');
    return {
      kind: 'reply',
      text: waText,
      htmlText: escapeHtml(waText),
      transactionRecorded: false,
      event: { type: 'agent_reply', htmlText: escapeHtml(waText) },
    };
  }

  private async proposeReconcileAdjustment(
    parsed: {
      walletSlug: string;
      targetBalance: number;
      mode?: 'absolute' | 'relative_add' | 'relative_subtract';
    },
    input: BotOrchestratorInput
  ): Promise<BotOrchestratorResult> {
    const mode = parsed.mode ?? 'absolute';
    const isAllWallets = /^(?:semua|all|seluruh)$/i.test(parsed.walletSlug);
    const targets: Array<{ wallet: WalletRecord; targetBalance: number }> = [];

    const computeTarget = (currentBalance: number): number => {
      if (mode === 'relative_add') return currentBalance + parsed.targetBalance;
      if (mode === 'relative_subtract') return currentBalance - parsed.targetBalance;
      return parsed.targetBalance;
    };

    if (isAllWallets) {
      if (input.source === 'whatsapp' || input.source === 'telegram') {
        const blockedMsg =
          '⚠️ Untuk keamanan, perubahan saldo semua dompet sekaligus hanya bisa dilakukan lewat menu Cocokkan Saldo di Web Monetra. Untuk satu dompet tertentu, sebutkan nama dompetnya ya.';
        const blockedHtml = escapeHtml(blockedMsg);
        return {
          kind: 'reply',
          text: blockedMsg,
          htmlText: blockedHtml,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: blockedHtml },
        };
      }
      const wallets = await this.txService.getUserWallets(input.user.id);
      if (wallets.length === 0) {
        return {
          kind: 'reply',
          text: '⚠️ Anda belum memiliki dompet aktif. Tambahkan dompet terlebih dahulu.',
          transactionRecorded: false,
          event: { type: 'no_active_wallet' },
        };
      }
      for (const w of wallets) {
        targets.push({ wallet: w, targetBalance: computeTarget(w.current_balance) });
      }
    } else {
      const { wallet, availableWallets } = await this.txService.resolveWallet(
        input.user,
        parsed.walletSlug
      );

      if (!wallet) {
        return {
          kind: 'reply',
          text: formatWalletNotFoundReply(parsed.walletSlug, availableWallets),
          transactionRecorded: false,
          event: {
            type: 'wallet_not_found',
            walletQuery: parsed.walletSlug,
            availableWallets,
          },
        };
      }
      targets.push({ wallet, targetBalance: computeTarget(wallet.current_balance) });
    }

    for (const target of targets) {
      if (!Number.isFinite(target.targetBalance) || Math.round(target.targetBalance) < 0) {
        const msg = `⚠️ Saldo dompet ${target.wallet.name} tidak boleh negatif (minimal Rp0).`;
        const htmlMsg = escapeHtml(msg);
        return {
          kind: 'reply',
          text: msg,
          htmlText: htmlMsg,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlMsg },
        };
      }
    }

    let proposal: Awaited<ReturnType<typeof createPendingBalanceAdjustment>>;
    try {
      proposal = await createPendingBalanceAdjustment({
        supabase: this.txService.getClient(),
        userId: input.user.id,
        targets,
      });
    } catch (err) {
      if (err instanceof NegativeTargetBalanceError) {
        const msg = `⚠️ ${err.message}`;
        const htmlMsg = escapeHtml(msg);
        return {
          kind: 'reply',
          text: msg,
          htmlText: htmlMsg,
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: htmlMsg },
        };
      }
      throw err;
    }

    if (proposal.kind === 'unchanged') {
      return {
        kind: 'reply',
        text: proposal.plainText,
        htmlText: proposal.htmlText,
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: proposal.htmlText },
      };
    }

    return {
      kind: 'reply',
      text: proposal.plainText,
      htmlText: proposal.htmlText,
      replyMarkup: proposal.telegramMarkup,
      webButtons: proposal.webButtons,
      transactionRecorded: false,
      event: { type: 'agent_reply', htmlText: proposal.htmlText },
    };
  }

  private async handleLiveBalanceQuery(
    query: NaturalBalanceQuery,
    input: BotOrchestratorInput,
    options?: { fallthroughOnUnknownWallet?: boolean }
  ): Promise<BotOrchestratorResult | null> {
    const wallets = await this.txService.getUserWallets(input.user.id);
    const nick = input.env?.USER_NICKNAME || 'Bos';
    const timeZone = input.timeZone ?? 'Asia/Jakarta';

    if (wallets.length === 0) {
      const msg = `👛 Belum ada dompet aktif terdaftar, ${nick}.`;
      return {
        kind: 'reply',
        text: msg,
        htmlText: msg,
        transactionRecorded: false,
        event: { type: 'balance', wallets: [] },
      };
    }

    const totalBalance = wallets.reduce(
      (sum, w) => sum + Number(w.current_balance || 0),
      0
    );

    const findMatchingWallet = (walletQuery: string | null): WalletRecord | null => {
      if (!walletQuery) return null;
      const norm = walletQuery.trim().toLowerCase();
      if (norm.length < 2) return null;
      const alias = resolveWalletAlias(norm, true) ?? norm;
      return (
        wallets.find(
          (w) =>
            w.slug.toLowerCase() === alias ||
            w.slug.toLowerCase() === norm ||
            w.name.toLowerCase() === norm
        ) ??
        wallets.find(
          (w) =>
            w.name.toLowerCase().includes(norm) ||
            w.slug.toLowerCase().includes(alias)
        ) ??
        null
      );
    };

    if (query.kind === 'balance_challenge') {
      const targetWallet = findMatchingWallet(query.walletQuery);
      if (query.walletQuery && !targetWallet) {
        if (options?.fallthroughOnUnknownWallet) {
          return null;
        }
        const list = wallets
          .map((w) => `• ${w.name}: **${formatRupiah(w.current_balance)}**`)
          .join('\n');
        const text = [
          `⚠️ Dompet "${query.walletQuery}" tidak ditemukan di daftar dompet aktif.`,
          '',
          '**Saldo dompet saat ini:**',
          list,
          '',
          `Total saldo dompet: **${formatRupiah(totalBalance)}**`,
        ].join('\n');
        return {
          kind: 'reply',
          text,
          htmlText: formatClarificationHtml(text),
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: formatClarificationHtml(text) },
        };
      }

      const subjectName = targetWallet ? targetWallet.name : 'total seluruh dompet aktif';
      const liveAmount = targetWallet ? targetWallet.current_balance : totalBalance;

      if (Math.round(query.claimedAmount) === Math.round(liveAmount)) {
        const reconciledNote = targetWallet?.last_reconciled_at
          ? `\n\n• Terakhir dicocokkan: ${formatDateTimeWIB(targetWallet.last_reconciled_at, timeZone)} WIB`
          : '';
        const text = `✅ Betul, saldo ${subjectName} saat ini memang **${formatRupiah(liveAmount)}**.${reconciledNote}`;
        return {
          kind: 'reply',
          text,
          htmlText: formatClarificationHtml(text),
          transactionRecorded: false,
          event: { type: 'agent_reply', htmlText: formatClarificationHtml(text) },
        };
      }

      const reconcileHint = targetWallet
        ? `Jika saldo asli ${targetWallet.name} memang ${formatRupiah(query.claimedAmount)}, Anda bisa ketik "saldo ${targetWallet.name.toLowerCase()} aslinya ${query.claimedAmount}" atau gunakan menu Cocokkan Saldo.`
        : `Jika ada selisih dengan saldo nyata, Anda bisa cek lewat menu Cocokkan Saldo.`;
      const text = [
        `ℹ️ Saldo ${subjectName} saat ini tercatat **${formatRupiah(liveAmount)}** (bukan ${formatRupiah(query.claimedAmount)}).`,
        '',
        reconcileHint,
      ].join('\n');
      return {
        kind: 'reply',
        text,
        htmlText: formatClarificationHtml(text),
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: formatClarificationHtml(text) },
      };
    }

    // Pure live balance query
    if (!query.walletQuery) {
      return {
        kind: 'reply',
        text: formatBalanceReply(wallets),
        transactionRecorded: false,
        event: { type: 'balance', wallets },
      };
    }

    const matched = findMatchingWallet(query.walletQuery);
    if (!matched) {
      if (options?.fallthroughOnUnknownWallet) {
        return null;
      }
      const list = wallets
        .map((w) => `• ${w.name}: **${formatRupiah(w.current_balance)}**`)
        .join('\n');
      const text = [
        `⚠️ Dompet "${query.walletQuery}" tidak ditemukan.`,
        '',
        '**Saldo dompet aktif saat ini:**',
        list,
        '',
        `Total saldo dompet: **${formatRupiah(totalBalance)}**`,
      ].join('\n');
      return {
        kind: 'reply',
        text,
        htmlText: formatClarificationHtml(text),
        transactionRecorded: false,
        event: { type: 'agent_reply', htmlText: formatClarificationHtml(text) },
      };
    }

    const lines = [
      `👛 **Saldo ${matched.name} Saat Ini:** **${formatRupiah(matched.current_balance)}**`,
    ];
    if (matched.last_reconciled_at) {
      lines.push(
        `• Terakhir dicocokkan: ${formatDateTimeWIB(matched.last_reconciled_at, timeZone)} WIB`
      );
    }
    lines.push('', `• Total saldo dompet: **${formatRupiah(totalBalance)}**`);

    const text = lines.join('\n');
    return {
      kind: 'reply',
      text,
      htmlText: formatClarificationHtml(text),
      transactionRecorded: false,
      event: { type: 'agent_reply', htmlText: formatClarificationHtml(text) },
    };
  }
}

function mapTelegramMarkupToWebButtons(
  markup?: TelegramReplyMarkup
): WebChatButton[] | undefined {
  if (!markup) return undefined;
  const buttons: WebChatButton[] = [];
  for (const btn of markup.inline_keyboard.flat()) {
    const [prefix, payload] = btn.callback_data.split(':');
    if (prefix === 'undo' && payload) {
      buttons.push({ label: btn.text, action: 'tx_undo', payload });
    } else if (prefix === 'ub' && payload) {
      buttons.push({ label: btn.text, action: 'batch_undo', payload });
    } else if (prefix === 'rss' && payload) {
      buttons.push({ label: btn.text, action: 'split_self', payload });
    } else if (prefix === 'rst' && payload) {
      buttons.push({ label: btn.text, action: 'split_talangan', payload });
    } else if (prefix === 'rx' && payload) {
      buttons.push({ label: btn.text, action: 'receipt_cancel', payload });
    } else if (prefix === 'bal_ok' && payload) {
      buttons.push({
        label: btn.text,
        action: 'confirm_balance_adjustment',
        payload,
      });
    } else if (prefix === 'bal_no' && payload) {
      buttons.push({
        label: btn.text,
        action: 'cancel_balance_adjustment',
        payload,
      });
    } else if (prefix === 'debt_del' && payload) {
      buttons.push({
        label: btn.text,
        action: 'debt_delete',
        payload,
      });
    }
  }
  return buttons.length > 0 ? buttons : undefined;
}

const AI_EXECUTION_ERROR_MESSAGE =
  '⚠️ Maaf, gagal memproses perubahan transaksi barusan karena kendala teknis sementara. Saldo belum berubah, silakan coba kirim ulang atau gunakan tombol Edit.';

function formatClarificationHtml(text: string): string {
  return escapeHtml(text).replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>');
}

const CONVERSATIONAL_OR_AMBIGUOUS_CUES =
  /\b(?:ralat|ubah|ganti|edit|koreksi|revisi|maksud|maksudnya|maksudku|harusnya|seharusnya|hapus|batal|yang\s+tadi|barusan|sebelumnya|kemarin\s+yang|bagi\s*rata|dibagi|split|patungan|talang|talangan|utang|hutang|piutang|pinjam|berapa|apa|kenapa|siapa|gimana|tagihan|langganan|berlangganan|sudah\s+bayar|udah\s+bayar|telah\s+bayar|lunasin|lunasi)\b|^\s*(?:sudah|udah|baru|telah)?\s*bayar\b|\bsalah\b|\bitu\s+(?:dari|pakai|pake|via|lewat)\b|\bbukan\b[\s\S]{1,35}\btapi\b|\?/i;

function isSafeDirectTransactionFastPath(
  trimmedText: string,
  parsed: ParsedMessage
): boolean {
  if (!trimmedText || trimmedText.includes('\n')) return false;
  if (parsed.kind !== 'transaction' && parsed.kind !== 'transfer') return false;
  if (parsed.kind === 'transaction') {
    if (countMonetaryAmountTokens(trimmedText) > 1) return false;
    if (splitMultiItemTransactionLines(trimmedText).length > 1) return false;
  }
  if (CONVERSATIONAL_OR_AMBIGUOUS_CUES.test(trimmedText)) return false;
  if (
    parsed.kind === 'transaction' &&
    parsed.type === 'expense' &&
    !trimmedText.startsWith('+')
  ) {
    if (hasNonExpenseIntentKeywords(trimmedText)) {
      return false;
    }
    const descriptionWordCount = parsed.description
      .trim()
      .split(/\s+/)
      .filter(Boolean).length;
    if (descriptionWordCount > 2) {
      return false;
    }
  }
  return true;
}
