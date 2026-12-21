import { formatRupiah } from '../../lib/formatter';
import {
  InsufficientBalanceError,
  NegativeTargetBalanceError,
  WalletArchivedError,
  formatInsufficientBalanceText,
} from '../../lib/insufficientBalance';
import type {
  ChatTransactionMeta,
  ReconciliationPreviewPayload,
  SplitBillSharePayload,
  UserRecord,
} from '../../types/domain';
import type { Env } from '../../types/env';
import type { TelegramReplyMarkup } from '../../types/telegram';
import {
  AI_CONTEXT_MAX_MESSAGES,
  type ChatMessageEntry,
  type ResolvedReplyTarget,
  appendConversationTurn,
  getRecentHistory,
  getRecentReceiptMemories,
  prepareAiContextHistory,
} from '../chatHistoryService';
import { type DebtItem, listDebts } from '../debtService';
import { type RecurringBillItem, listRecurringBills } from '../recurringBillService';
import { MAX_GEMINI_RECEIPT_MEMORIES } from '../receiptMemoryService';
import { buildAdaptiveThinkingConfig } from '../receiptOcrService';
import type { StorageEnv } from '../storageService';
import { escapeHtml } from '../telegramService';
import type {
  RecentContextTransactionItem,
  TransactionService,
} from '../transactionService';
import {
  buildWalletClarificationPrompt,
  extractExplicitWalletMentions,
} from './semanticGuardrails';
import {
  type ModelAttemptFailure,
  buildGeminiModelChain,
  computeTransientRetryDelayMs,
  isModelNotFoundStatus,
  isTransientException,
  isTransientUpstreamFailure,
  logDeprecatedOrUnknownModel,
  normalizeGeminiModelName,
  prioritizeFallbackChainFailure,
  shouldRetrySameModelOnStatus,
  shouldTryNextFallbackModel,
  sleepMs,
} from './aiResilience';
import {
  type FallbackAiEnv,
  OPENAI_FALLBACK_CHAT_TIMEOUT_MS,
  resolveTextFallbackConfigs,
  runOpenAiCompatibleChat,
} from './openaiCompatibleAdapter';
import {
  type AiFunctionCallPart,
  type AiMessagePart,
  type AiTextPart,
  buildAgentSystemInstruction,
  buildContentsWithVisualMemory,
  sanitizeHistoryForAgent,
  sanitizeMathFormatting,
} from './promptBuilder';
import {
  HALLUCINATED_MUTATION_FALLBACK_TEXT,
  UNGROUNDED_DATA_FALLBACK_TEXT,
  detectHallucinatedMutationClaim,
  formatMarkdownToTelegramHtml,
  verifyNumericGrounding,
} from './outputGroundingGuard';
import { AI_AGENT_TOOLS } from './toolDeclarations';
import { executeAgentTool } from './toolExecutors';

export {
  HALLUCINATED_MUTATION_FALLBACK_TEXT,
  UNGROUNDED_DATA_FALLBACK_TEXT,
  detectHallucinatedMutationClaim,
};

export const AGENT_PRIMARY_TIMEOUT_MS = 18_000;
export const AGENT_FALLBACK_TIMEOUT_MS = 25_000;
export const AGENT_GEMINI_CHAIN_BUDGET_MS = 22_000;
export const AGENT_EXTERNAL_FALLBACK_BUDGET_MS = 18_000;
const AGENT_MIN_ATTEMPT_TIMEOUT_MS = 1_500;
const MAX_AGENT_ITERATIONS = 3;

const MUTATING_TOOL_NAMES = new Set([
  'record_transactions',
  'update_transaction',
  'delete_transaction',
  'apply_split_bill',
  'record_quick_talangan',
  'settle_receivable',
  'record_debt',
  'update_debt',
  'delete_debt',
  'pay_debt',
  'set_category_budget',
  'cancel_pending_receipt',
  'pay_recurring_bill',
]);

const WALLET_CLARIFICATION_PROMPT_REGEX =
  /dompet\s+mana|pakai\s+dompet\s+mana|dari\s+dompet\s+mana|ke\s+dompet\s+mana|dompet\s+aktif:|rekening\s+(?:mana|apa)|pakai\s+saldo\s+mana/i;

function extractClarificationContextFromHistory(
  safeHistory: ChatMessageEntry[],
  replyTarget: ResolvedReplyTarget | null | undefined
): {
  contextualWalletText: string | null;
  contextualAmountText: string | null;
} {
  let prevTurn1UserText: string | null = null;
  if (safeHistory.length >= 2) {
    const lastModel = safeHistory[safeHistory.length - 1];
    const prevUser = safeHistory[safeHistory.length - 2];
    if (
      lastModel?.role === 'model' &&
      prevUser?.role === 'user' &&
      WALLET_CLARIFICATION_PROMPT_REGEX.test(lastModel.content)
    ) {
      prevTurn1UserText = prevUser.content.trim() || null;
    }
  }

  const walletParts: string[] = [];
  if (replyTarget?.content) walletParts.push(replyTarget.content);
  if (prevTurn1UserText) walletParts.push(prevTurn1UserText);

  return {
    contextualWalletText: walletParts.length > 0 ? walletParts.join('\n') : null,
    contextualAmountText: prevTurn1UserText,
  };
}

export function didToolMutateDatabase(
  fnName: string,
  outcome: { mutated?: boolean; shortCircuit?: unknown; responsePayload?: unknown }
): boolean {
  if (outcome.mutated === false) return false;
  if (outcome.mutated === true) return true;
  if (!MUTATING_TOOL_NAMES.has(fnName)) return false;
  if (outcome.shortCircuit) return true;
  if (
    outcome.responsePayload &&
    typeof outcome.responsePayload === 'object' &&
    (outcome.responsePayload as { ok?: unknown }).ok === true
  ) {
    return true;
  }
  return false;
}

export type AgentExecutionResult =
  | {
    status: 'fallback';
    reason: string;
    transientUnavailable?: boolean;
  }
  | {
    status: 'ok';
    htmlText: string;
    plainText: string;
    replyMarkup?: TelegramReplyMarkup;
    splitBillPayload?: SplitBillSharePayload;
    txMeta?: ChatTransactionMeta;
    reconciliationPreview?: ReconciliationPreviewPayload;
    toolCalls: string[];
  };

function sanitizeErrorMessageForLog(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Unknown error';
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/([?&](?:key|token|apikey|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(0, 240);
}

async function callProviderModel(params: {
  model: string;
  apiKey: string;
  systemInstructionText: string;
  contents: Array<{ role: string; parts: AiMessagePart[] }>;
  timeoutMs: number;
}): Promise<
  | { ok: true; parts: AiMessagePart[] }
  | {
    ok: false;
    reason: string;
    httpStatus?: number;
    isTransient: boolean;
    isTimeout?: boolean;
    retryableForFallback: boolean;
    retrySameModel: boolean;
  }
> {
  const { model, apiKey, systemInstructionText, contents, timeoutMs } = params;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const adaptiveThinking = buildAdaptiveThinkingConfig(model);
  const attempts = adaptiveThinking ? [adaptiveThinking, undefined] : [undefined];

  for (let i = 0; i < attempts.length; i++) {
    const thinkingConfig = attempts[i];
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemInstructionText }] },
          contents,
          tools: [{ functionDeclarations: AI_AGENT_TOOLS }],
          generationConfig: {
            maxOutputTokens: 2048,
            ...(thinkingConfig ? { thinkingConfig } : {}),
          },
        }),
      });

      if (response.ok) {
        const body = (await response.json()) as {
          candidates?: Array<{
            content?: { role?: string; parts?: AiMessagePart[] };
          }>;
        };
        return { ok: true, parts: body.candidates?.[0]?.content?.parts ?? [] };
      }

      const errorBody = await response.text().catch(() => '');
      const isThinkingErr =
        response.status === 400 && /thinking/i.test(errorBody);
      if (isThinkingErr && i < attempts.length - 1) {
        continue;
      }

      if (isModelNotFoundStatus(response.status)) {
        logDeprecatedOrUnknownModel(model);
      }

      const isTransient = isTransientUpstreamFailure(response.status, errorBody);
      const retryableForFallback = shouldTryNextFallbackModel(
        response.status,
        errorBody
      );
      const retrySameModel = shouldRetrySameModelOnStatus(response.status);

      return {
        ok: false,
        reason: `http_${response.status}`,
        httpStatus: response.status,
        isTransient,
        retryableForFallback,
        retrySameModel,
      };
    } catch (err) {
      const name = err instanceof Error ? err.name : 'error';
      const isTransient = isTransientException(err);
      const isTimeout = name.toLowerCase() === 'timeouterror';
      return {
        ok: false,
        reason: name,
        isTransient,
        isTimeout,
        retryableForFallback: isTransient,
        retrySameModel: false,
      };
    }
  }

  return {
    ok: false,
    reason: 'unknown',
    isTransient: false,
    retryableForFallback: false,
    retrySameModel: false,
  };
}

async function persistTurn(
  supabase: ReturnType<TransactionService['getClient']>,
  userId: string,
  userText: string,
  botText: string,
  meta?: {
    replyToMessageId?: string | null;
    userMessageId?: string;
    modelMessageId?: string;
    splitBillPayload?: SplitBillSharePayload | null;
    txMeta?: ChatTransactionMeta | null;
  }
): Promise<void> {
  const hasMeta = Boolean(
    meta?.replyToMessageId ||
    meta?.splitBillPayload ||
    meta?.txMeta ||
    (meta?.userMessageId && meta?.modelMessageId)
  );
  if (hasMeta) {
    await appendConversationTurn(supabase, userId, userText, botText, meta);
  } else {
    await appendConversationTurn(supabase, userId, userText, botText);
  }
}

function isFailedToolPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const obj = payload as Record<string, unknown>;
  return obj.ok === false || Boolean(obj.error);
}

function extractSecondaryToolNote(
  fnName: string,
  payload: unknown
): { plain: string; html: string } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const obj = payload as Record<string, unknown>;
  const rawMsg =
    typeof obj.message === 'string' && obj.message.trim()
      ? obj.message.trim()
      : typeof obj.error === 'string' && obj.error.trim()
        ? obj.error.trim()
        : null;
  if (obj.ok === false || obj.error || obj.needs_clarification) {
    const label = rawMsg ?? `Tindakan tambahan (${fnName}) belum dapat diselesaikan.`;
    return {
      plain: `⚠️ **Catatan Tambahan:**\n${label}`,
      html: `⚠️ <b>Catatan Tambahan:</b>\n${escapeHtml(label)}`,
    };
  }
  return null;
}

const POST_MUTATION_SAFE_REPLY =
  '✅ Perubahan sebelumnya sudah tersimpan di catatan keuangan Anda, namun balasan lanjutan terhenti sementara.\n\nSilakan cek tab Riwayat atau Saldo untuk memastikan hasilnya.';

const MAX_ITERATIONS_AFTER_TOOL_REPLY =
  '⚠️ Permintaan membutuhkan terlalu banyak langkah sehingga belum selesai diproses.\n\nCoba kirim ulang dengan instruksi yang lebih singkat dan jelas.';

async function persistTurnSafe(
  supabase: ReturnType<TransactionService['getClient']>,
  userId: string,
  userText: string,
  botText: string,
  meta?: {
    replyToMessageId?: string | null;
    userMessageId?: string;
    modelMessageId?: string;
    splitBillPayload?: SplitBillSharePayload | null;
    txMeta?: ChatTransactionMeta | null;
  }
): Promise<void> {
  try {
    await persistTurn(supabase, userId, userText, botText, meta);
  } catch (err) {
    console.error('[ai-agent] non-fatal persistTurn failure:', sanitizeErrorMessageForLog(err));
  }
}

export async function runAiAgent(params: {
  env: Pick<
    Env,
    | 'AI_API_KEY'
    | 'AI_PROVIDER'
    | 'AI_AGENT_MODEL'
    | 'AI_FALLBACK_MODEL'
    | 'DEFAULT_TIMEZONE'
    | 'BOT_NAME'
    | 'USER_FULL_NAME'
    | 'USER_NICKNAME'
  > &
  Partial<Pick<Env, 'GEMINI_FALLBACK_MODELS'>> &
  FallbackAiEnv &
  StorageEnv;
  user: UserRecord;
  text: string;
  source?: 'whatsapp' | 'telegram' | 'web';
  externalMessageId: string;
  txService: TransactionService;
  historyOverride?: ChatMessageEntry[];
  replyTarget?: ResolvedReplyTarget | null;
  userMessageId?: string;
  modelMessageId?: string;
  sleepFn?: (ms: number) => Promise<void>;
  geminiChainBudgetMs?: number;
  externalFallbackBudgetMs?: number;
  nowFn?: () => number;
}): Promise<AgentExecutionResult> {
  const {
    env,
    user,
    text,
    source = 'web',
    externalMessageId,
    txService,
    replyTarget = null,
    userMessageId,
    modelMessageId,
    geminiChainBudgetMs = AGENT_GEMINI_CHAIN_BUDGET_MS,
    externalFallbackBudgetMs = AGENT_EXTERNAL_FALLBACK_BUDGET_MS,
    nowFn = Date.now,
  } = params;
  if (!env.AI_API_KEY) {
    return { status: 'fallback', reason: 'missing_api_key' };
  }

  const sleep = params.sleepFn ?? sleepMs;
  const startMs = nowFn();
  const primaryModel = normalizeGeminiModelName(
    env.AI_AGENT_MODEL || 'gemini-3.8-flash'
  );
  const configuredFallback = env.AI_FALLBACK_MODEL
    ? normalizeGeminiModelName(env.AI_FALLBACK_MODEL)
    : undefined;
  const modelChain = buildGeminiModelChain({
    primaryModel,
    configuredFallbackModel: configuredFallback,
    configuredFallbackModelsCsv: env.GEMINI_FALLBACK_MODELS,
    includeBuiltInFallbacks: true,
  });
  const timeZone = env.DEFAULT_TIMEZONE || user.timezone || 'Asia/Jakarta';
  const supabase =
    typeof txService.getClient === 'function'
      ? txService.getClient()
      : ({} as ReturnType<TransactionService['getClient']>);

  const executedTools: string[] = [];
  const executedMutatingTools: string[] = [];
  let hasMutated = false;
  let clarificationBlockCount = 0;
  let correctionBlockCount = 0;
  let activeModelIndex = 0;
  let activeModel = modelChain[activeModelIndex];
  let currentPhase:
    | 'context_load'
    | 'llm_request'
    | 'response_parse'
    | 'tool_execution'
    | 'persist' = 'context_load';
  let failedTool: string | null = null;

  try {
    const [
      initialWallets,
      expenseCategories,
      incomeCategories,
      receivables,
      activeDraft,
      history,
      activeDebtsRes,
      activeRecurringBillsRes,
      recentReceiptMemories,
      recentTransactions,
    ] = await Promise.all([
      txService.getUserWallets(user.id),
      txService.getCategoriesByType(user.id, 'expense'),
      txService.getCategoriesByType(user.id, 'income'),
      txService.listUnpaidReceivables(user.id),
      txService.getActiveReceiptDraft(user.id),
      params.historyOverride
        ? Promise.resolve(prepareAiContextHistory(params.historyOverride))
        : getRecentHistory(supabase, user.id, AI_CONTEXT_MAX_MESSAGES),
      typeof supabase?.from === 'function'
        ? listDebts(supabase, user.id, { direction: 'all', status: 'active' }).catch(
            (err) => {
              console.warn('[ai-agent] failed to load active debts context:', sanitizeErrorMessageForLog(err));
              return { debts: [] as DebtItem[] };
            }
          )
        : Promise.resolve({ debts: [] as DebtItem[] }),
      typeof supabase?.from === 'function'
        ? listRecurringBills(supabase, user.id, { activeOnly: true }).catch(
            () => ({ bills: [] as RecurringBillItem[] })
          )
        : Promise.resolve({ bills: [] as RecurringBillItem[] }),
      getRecentReceiptMemories(supabase, user.id, MAX_GEMINI_RECEIPT_MEMORIES),
      typeof txService.getRecentTransactionsForContext === 'function'
        ? txService.getRecentTransactionsForContext(user.id, 8, 24).catch(
            (err) => {
              console.warn('[ai-agent] failed to load recent tx context:', sanitizeErrorMessageForLog(err));
              return [] as RecentContextTransactionItem[];
            }
          )
        : Promise.resolve([] as RecentContextTransactionItem[]),
    ]);

    let wallets = initialWallets;
    const executedToolPayloads: unknown[] = [];
    const buildLiveSystemInstruction = () =>
      buildAgentSystemInstruction({
        now: new Date(),
        timeZone,
        wallets,
        defaultWalletId: user.default_wallet_id,
        expenseCategories,
        incomeCategories,
        receivables,
        activeDebts: activeDebtsRes.debts,
        activeRecurringBills: activeRecurringBillsRes.bills,
        activeDraft,
        recentReceiptMemories,
        recentTransactions,
        replyTarget,
        botName: env.BOT_NAME || 'Monetra',
        userFullName: env.USER_FULL_NAME || 'Syamsu Huda',
        userNickname: env.USER_NICKNAME || 'Bos',
      });

    let systemInstructionText = buildLiveSystemInstruction();

    const safeHistory = sanitizeHistoryForAgent(history, text);
    const { contextualWalletText, contextualAmountText } =
      extractClarificationContextFromHistory(safeHistory, replyTarget);

    // Keep Turn-2 clarification amount validation ACTIVE: do NOT fold contextualAmountText
    // into hasReplyOrReceiptContext so validateAmountAgainstRawText still checks effectiveAmountText!
    const hasReplyOrReceiptContext = Boolean(
      replyTarget ||
      activeDraft ||
      (recentReceiptMemories.length > 0 && /\b(?:struk|nota|bon|receipt)\b/i.test(text))
    );

    const applyOutputSafetyGuards = (paramsGuard: {
      rawReply: string;
      allExecutedTools: string[];
      allMutatingTools: string[];
      allToolPayloads: unknown[];
      providerLabel: string;
      modelLabel: string;
    }): string => {
      let replyText = sanitizeMathFormatting(paramsGuard.rawReply);
      if (
        paramsGuard.allMutatingTools.length === 0 &&
        detectHallucinatedMutationClaim(replyText, {
          allowSplitDraftProgress: activeDraft?.status === 'awaiting_split',
        })
      ) {
        console.warn('[ai-agent] blocked hallucinated mutation claim', {
          provider: paramsGuard.providerLabel,
          model: paramsGuard.modelLabel,
          executedTools: paramsGuard.allExecutedTools,
          replyPreview: replyText.slice(0, 160),
        });
        return HALLUCINATED_MUTATION_FALLBACK_TEXT;
      }

      const groundingCheck = verifyNumericGrounding({
        userText: text,
        replyText,
        executedTools: paramsGuard.allExecutedTools,
        toolPayloads: paramsGuard.allToolPayloads,
        wallets,
        activeDebts: activeDebtsRes.debts,
        receivables,
        activeRecurringBills: activeRecurringBillsRes.bills,
        activeDraft,
        recentReceiptMemories,
        recentTransactions,
        replyTargetContent: replyTarget?.content ?? null,
        replyTargetPairedContent: replyTarget?.pairedUserMessage?.content ?? null,
        replyTargetReceiptMemory: replyTarget?.receipt_memory ?? null,
      });

      if (!groundingCheck.ok) {
        console.warn('[ai-agent] blocked ungrounded numeric fabrication', {
          provider: paramsGuard.providerLabel,
          model: paramsGuard.modelLabel,
          reason: groundingCheck.reason,
          ungroundedAmounts: groundingCheck.ungroundedAmounts,
          executedTools: paramsGuard.allExecutedTools,
          replyPreview: replyText.slice(0, 160),
        });
        return UNGROUNDED_DATA_FALLBACK_TEXT;
      }

      return replyText;
    };

    const contents = await buildContentsWithVisualMemory({
      safeHistory,
      latestUserText: text,
      replyTarget,
      env,
      supabaseOverride: supabase,
    });

    const executeToolWithRepeatGuard = async (
      fnName: string,
      fnArgs: Record<string, unknown>,
      isLastIteration: boolean,
      callIndex: number = 0
    ) => {
      currentPhase = 'tool_execution';
      failedTool = fnName;
      const callExternalMessageId =
        callIndex > 0
          ? `${externalMessageId.slice(0, 114)}_c${callIndex}`
          : externalMessageId;
      let toolOutcome: Awaited<ReturnType<typeof executeAgentTool>>;
      try {
        toolOutcome = await executeAgentTool({
          fnName,
          fnArgs,
          rawUserText: text,
          user,
          userNickname: env.USER_NICKNAME || 'Bos',
          wallets,
          activeDraft,
          externalMessageId: callExternalMessageId,
          timeZone,
          txService,
          hasReplyOrReceiptContext,
          contextualWalletText,
          contextualAmountText,
          recentTransactions,
          activeRecurringBills: activeRecurringBillsRes.bills,
          replyTargetContent: replyTarget?.content ?? null,
          replyTargetCreatedAt: replyTarget?.created_at ?? null,
          replyTargetTxId: replyTarget?.tx_meta?.transactionId ?? null,
          source,
        });
      } catch (toolErr) {
        if (toolErr instanceof InsufficientBalanceError) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'INSUFFICIENT_BALANCE',
              error: toolErr.message,
              details: toolErr.details,
            },
            shortCircuit: {
              htmlText: formatInsufficientBalanceText(toolErr.details, 'html'),
              plainText: formatInsufficientBalanceText(toolErr.details, 'markdown'),
            },
          };
        }
        if (toolErr instanceof NegativeTargetBalanceError || toolErr instanceof WalletArchivedError) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: toolErr.code,
              error: toolErr.message,
            },
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(toolErr.message)}`,
              plainText: `⚠️ ${toolErr.message}`,
            },
          };
        }
        const errName = toolErr instanceof Error ? toolErr.name : 'ToolError';
        const errMsg = sanitizeErrorMessageForLog(toolErr);
        console.warn('[ai-agent] tool execution error', {
          model: activeModel,
          phase: 'tool_execution',
          failedTool: fnName,
          errorName: errName,
          errorMessage: errMsg,
        });
        const safeToolErrMsg =
          'Terjadi kendala sementara saat memproses permintaan tersebut. Belum ada perubahan yang dipastikan tersimpan; silakan cek Riwayat atau coba lagi.';
        if (MUTATING_TOOL_NAMES.has(fnName)) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              error: 'TOOL_EXECUTION_ERROR',
              message: safeToolErrMsg,
            },
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(safeToolErrMsg)}`,
              plainText: `⚠️ ${safeToolErrMsg}`,
            },
          };
        }
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'TOOL_EXECUTION_ERROR',
            message: `Terjadi kendala saat menjalankan tool ${fnName}: ${errMsg}`,
          },
        };
      }
      failedTool = null;

      const payloadObj =
        toolOutcome.responsePayload && typeof toolOutcome.responsePayload === 'object'
          ? (toolOutcome.responsePayload as {
              code?: string;
              candidateTransaction?: RecentContextTransactionItem;
              candidateTransactions?: RecentContextTransactionItem[];
            })
          : null;

      if (payloadObj?.code === 'WALLET_CLARIFICATION_REQUIRED') {
        clarificationBlockCount += 1;
        if (clarificationBlockCount >= 2 || isLastIteration) {
          const txItems = Array.isArray(fnArgs.transactions)
            ? (fnArgs.transactions as Array<{ description?: string; amount?: number }>)
            : [];
          const summaryParts = txItems
            .filter((it) => it.description && typeof it.amount === 'number' && it.amount > 0)
            .map((it) => `${it.description} ${formatRupiah(Math.round(it.amount!))}`);
          const clarificationText = buildWalletClarificationPrompt({
            itemSummary: summaryParts.join(', ') || undefined,
            wallets,
          });
          return {
            ...toolOutcome,
            mutated: false,
            shortCircuit: {
              htmlText: escapeHtml(clarificationText).replace(
                /\*\*([^*\n]+?)\*\*/g,
                '<b>$1</b>'
              ),
              plainText: clarificationText,
            },
          };
        }
      }

      if (payloadObj?.code === 'CORRECTION_INTENT_USE_UPDATE') {
        correctionBlockCount += 1;
        if (correctionBlockCount >= 2 || isLastIteration) {
          const singleCandidate = payloadObj.candidateTransaction;
          if (singleCandidate) {
            const explicitWallets = extractExplicitWalletMentions(text, wallets).matchedWallets;
            const firstProposed = Array.isArray(fnArgs.transactions)
              ? (fnArgs.transactions[0] as {
                  wallet_name?: string;
                  amount?: number;
                  description?: string;
                  category?: string;
                } | undefined)
              : undefined;
            const nextWalletName =
              explicitWallets.length === 1
                ? explicitWallets[0].name
                : firstProposed?.wallet_name;

            try {
              const safeUpdateOutcome = await executeAgentTool({
                fnName: 'update_transaction',
                fnArgs: {
                  transaction_id: singleCandidate.id,
                  ...(nextWalletName ? { wallet_name: nextWalletName } : {}),
                  ...(typeof firstProposed?.amount === 'number' &&
                  firstProposed.amount > 0 &&
                  Math.round(firstProposed.amount) !== singleCandidate.amount
                    ? { amount: firstProposed.amount }
                    : {}),
                  ...(typeof firstProposed?.description === 'string' &&
                  firstProposed.description.trim() &&
                  firstProposed.description.trim().toLowerCase() !==
                    singleCandidate.description.trim().toLowerCase()
                    ? { description: firstProposed.description.trim() }
                    : {}),
                  ...(typeof firstProposed?.category === 'string' &&
                  firstProposed.category.trim()
                    ? { category: firstProposed.category.trim() }
                    : {}),
                },
                rawUserText: text,
                user,
                userNickname: env.USER_NICKNAME || 'Bos',
                wallets,
                activeDraft,
                externalMessageId,
                timeZone,
                txService,
                hasReplyOrReceiptContext,
                recentTransactions,
              });
              if (safeUpdateOutcome.shortCircuit) {
                return safeUpdateOutcome;
              }
            } catch (updateErr) {
              if (updateErr instanceof InsufficientBalanceError) {
                return {
                  mutated: false,
                  responsePayload: {
                    ok: false,
                    code: 'INSUFFICIENT_BALANCE',
                    error: updateErr.message,
                    details: updateErr.details,
                  },
                  shortCircuit: {
                    htmlText: formatInsufficientBalanceText(updateErr.details, 'html'),
                    plainText: formatInsufficientBalanceText(updateErr.details, 'markdown'),
                  },
                };
              }
              if (updateErr instanceof WalletArchivedError) {
                return {
                  mutated: false,
                  responsePayload: {
                    ok: false,
                    code: updateErr.code,
                    error: updateErr.message,
                  },
                  shortCircuit: {
                    htmlText: `⚠️ ${escapeHtml(updateErr.message)}`,
                    plainText: `⚠️ ${updateErr.message}`,
                  },
                };
              }
              console.warn('[ai-agent] repeat correction auto-update failed:', sanitizeErrorMessageForLog(updateErr));
            }
          }

          const candidates = payloadObj.candidateTransactions ?? [];
          const clarifyList = candidates
            .map(
              (c, idx) =>
                `${idx + 1}. ${c.description} (${formatRupiah(c.amount)} — ${c.walletName})`
            )
            .join('\n');
          const clarificationText =
            candidates.length > 1
              ? `Ditemukan beberapa transaksi yang mirip, ${env.USER_NICKNAME || 'Bos'}. Transaksi mana yang ingin diubah?\n${clarifyList}`
              : `Transaksi mana yang ingin dikoreksi, ${env.USER_NICKNAME || 'Bos'}? Sebutkan detailnya agar Monetra perbarui tanpa mencatat ganda.`;
          return {
            ...toolOutcome,
            mutated: false,
            shortCircuit: {
              htmlText: escapeHtml(clarificationText),
              plainText: clarificationText,
            },
          };
        }
      }

      return toolOutcome;
    };

    const configuredExternalConfigs = resolveTextFallbackConfigs(env);
    const hasExternalFallback = configuredExternalConfigs.length > 0;

    for (let iter = 0; iter < MAX_AGENT_ITERATIONS; iter++) {
      currentPhase = 'llm_request';
      const geminiChainStartMs = nowFn();
      const getRemainingGeminiBudgetMs = () =>
        geminiChainBudgetMs - (nowFn() - geminiChainStartMs);

      const initialTimeoutMs = Math.min(
        activeModelIndex === 0
          ? AGENT_PRIMARY_TIMEOUT_MS
          : AGENT_FALLBACK_TIMEOUT_MS,
        Math.max(AGENT_MIN_ATTEMPT_TIMEOUT_MS, getRemainingGeminiBudgetMs())
      );

      let callRes = await callProviderModel({
        model: activeModel,
        apiKey: env.AI_API_KEY,
        systemInstructionText,
        contents,
        timeoutMs: initialTimeoutMs,
      });

      const failures: ModelAttemptFailure[] = [];

      // 1x fast jittered retry (600-900ms) on primary model for 500/502/503/504 within Gemini chain budget
      if (!callRes.ok && activeModelIndex === 0 && callRes.retrySameModel) {
        const delayMs = computeTransientRetryDelayMs();
        const remainingBeforeRetryMs = getRemainingGeminiBudgetMs();
        if (remainingBeforeRetryMs > delayMs + AGENT_MIN_ATTEMPT_TIMEOUT_MS) {
          console.warn('[ai-agent] transient retry scheduled', {
            provider: env.AI_PROVIDER || 'google',
            model: activeModel,
            reason: callRes.reason,
            delayMs,
          });
          await sleep(delayMs);
          const remainingAfterSleepMs = getRemainingGeminiBudgetMs();
          if (remainingAfterSleepMs > AGENT_MIN_ATTEMPT_TIMEOUT_MS) {
            callRes = await callProviderModel({
              model: activeModel,
              apiKey: env.AI_API_KEY,
              systemInstructionText,
              contents,
              timeoutMs: Math.min(AGENT_PRIMARY_TIMEOUT_MS, remainingAfterSleepMs),
            });
          } else {
            console.warn('[ai-agent] gemini chain budget exceeded before retry', {
              elapsedMs: nowFn() - geminiChainStartMs,
              budgetMs: geminiChainBudgetMs,
              model: activeModel,
              hasExternalFallback,
            });
          }
        } else {
          console.warn('[ai-agent] gemini chain budget exceeded skipping retry', {
            elapsedMs: nowFn() - geminiChainStartMs,
            budgetMs: geminiChainBudgetMs,
            model: activeModel,
            hasExternalFallback,
          });
        }
      }

      if (!callRes.ok) {
        failures.push({
          model: activeModel,
          status: callRes.httpStatus,
          reason: callRes.reason,
          isTransient: callRes.isTransient,
          isTimeout: callRes.isTimeout,
        });
      }

      // Walk remaining fallback models on transient upstream failures (429/500/502/503/504/timeout)
      // or HTTP 404 (deprecated/unknown model), bounded by geminiChainBudgetMs.
      // Circuit-breaker: NEVER retry another model if a DB mutation already succeeded in this turn.
      while (
        !hasMutated &&
        !callRes.ok &&
        callRes.retryableForFallback &&
        activeModelIndex + 1 < modelChain.length
      ) {
        const geminiElapsedMs = nowFn() - geminiChainStartMs;
        const remainingGeminiMs = geminiChainBudgetMs - geminiElapsedMs;
        if (remainingGeminiMs <= AGENT_MIN_ATTEMPT_TIMEOUT_MS) {
          console.warn('[ai-agent] gemini chain budget exceeded', {
            elapsedMs: geminiElapsedMs,
            budgetMs: geminiChainBudgetMs,
            skippedModel: modelChain[activeModelIndex + 1],
            hasExternalFallback,
          });
          break;
        }

        const previousModel = activeModel;
        activeModelIndex += 1;
        activeModel = modelChain[activeModelIndex];
        console.log('[ai-agent] fallback triggered', {
          provider: env.AI_PROVIDER || 'google',
          from: previousModel,
          to: activeModel,
          reason: callRes.reason,
        });
        callRes = await callProviderModel({
          model: activeModel,
          apiKey: env.AI_API_KEY,
          systemInstructionText,
          contents,
          timeoutMs: Math.min(AGENT_FALLBACK_TIMEOUT_MS, remainingGeminiMs),
        });
        if (!callRes.ok) {
          failures.push({
            model: activeModel,
            status: callRes.httpStatus,
            reason: callRes.reason,
            isTransient: callRes.isTransient,
            isTimeout: callRes.isTimeout,
          });
        }
      }

      if (!callRes.ok) {
        if (hasMutated) {
          await persistTurnSafe(supabase, user.id, text, POST_MUTATION_SAFE_REPLY, {
            replyToMessageId: replyTarget?.id ?? null,
            userMessageId,
            modelMessageId,
          });
          return {
            status: 'ok',
            htmlText: escapeHtml(POST_MUTATION_SAFE_REPLY),
            plainText: POST_MUTATION_SAFE_REPLY,
            toolCalls: executedTools,
          };
        }
        let prioritized = prioritizeFallbackChainFailure(failures);
        const shouldTryExternalFallback =
          !hasMutated &&
          (prioritized.isTransientUnavailable ||
            isModelNotFoundStatus(prioritized.httpStatus));
        const externalConfigs = shouldTryExternalFallback
          ? configuredExternalConfigs
          : [];

        if (externalConfigs.length > 0) {
          const externalStartMs = nowFn();
          for (const externalConfig of externalConfigs) {
            if (hasMutated) break;
            const externalElapsedMs = nowFn() - externalStartMs;
            const remainingExternalMs = externalFallbackBudgetMs - externalElapsedMs;
            if (remainingExternalMs <= AGENT_MIN_ATTEMPT_TIMEOUT_MS) {
              console.warn('[ai-agent] external fallback budget exceeded', {
                provider: externalConfig.providerName,
                skippedModel: externalConfig.model,
                elapsedMs: externalElapsedMs,
                budgetMs: externalFallbackBudgetMs,
              });
              break;
            }

            console.warn(
              '[ai-agent] switching to external OpenAI-compatible fallback',
              {
                provider: externalConfig.providerName,
                model: externalConfig.model,
                geminiStatus: prioritized.reason,
                remainingExternalMs,
              }
            );

            const externalRes = await runOpenAiCompatibleChat({
              config: externalConfig,
              systemInstructionText,
              contents,
              timeoutMs: Math.min(OPENAI_FALLBACK_CHAT_TIMEOUT_MS, remainingExternalMs),
              executeTool: (fnName, fnArgs, isLastIter, callIndex) =>
                executeToolWithRepeatGuard(
                  fnName,
                  fnArgs,
                  Boolean(isLastIter),
                  callIndex ?? 0
                ),
              didMutateTool: didToolMutateDatabase,
              onMutation: async () => {
                hasMutated = true;
                wallets = await txService.getUserWallets(user.id).catch(() => wallets);
                systemInstructionText = buildLiveSystemInstruction();
                return systemInstructionText;
              },
            });

            if (externalRes.ok) {
              const combinedTools = [...executedTools, ...externalRes.toolCalls];
              if (externalRes.shortCircuit) {
                const sc = externalRes.shortCircuit;
                const cleanPlain = sanitizeMathFormatting(sc.plainText);
                const cleanHtml = sanitizeMathFormatting(sc.htmlText);
                await persistTurnSafe(supabase, user.id, text, cleanPlain, {
                  replyToMessageId: replyTarget?.id ?? null,
                  userMessageId,
                  modelMessageId,
                  splitBillPayload: sc.splitBillPayload ?? null,
                  txMeta: sc.txMeta ?? null,
                });
                console.log('[ai-agent] external fallback succeeded', {
                  provider: externalRes.providerName,
                  model: externalRes.model,
                  latencyMs: Date.now() - startMs,
                  toolCalls: combinedTools,
                  status: 'ok_short_circuit',
                });
                return {
                  status: 'ok',
                  htmlText: cleanHtml,
                  plainText: cleanPlain,
                  replyMarkup: sc.replyMarkup,
                  ...(sc.splitBillPayload
                    ? { splitBillPayload: sc.splitBillPayload }
                    : {}),
                  ...(sc.txMeta ? { txMeta: sc.txMeta } : {}),
                  ...(sc.reconciliationPreview
                    ? { reconciliationPreview: sc.reconciliationPreview }
                    : {}),
                  toolCalls: combinedTools,
                };
              }

              const combinedMutatingTools = [
                ...executedMutatingTools,
                ...(externalRes.mutatingToolCalls ?? []),
              ];
              const combinedPayloads = [
                ...executedToolPayloads,
                ...(externalRes.toolPayloads ?? []),
              ];
              const replyText = applyOutputSafetyGuards({
                rawReply: externalRes.replyText || 'Siap, ada lagi yang bisa saya bantu?',
                allExecutedTools: combinedTools,
                allMutatingTools: combinedMutatingTools,
                allToolPayloads: combinedPayloads,
                providerLabel: externalRes.providerName,
                modelLabel: externalRes.model,
              });
              await persistTurnSafe(supabase, user.id, text, replyText, {
                replyToMessageId: replyTarget?.id ?? null,
                userMessageId,
                modelMessageId,
              });
              console.log('[ai-agent] external fallback succeeded', {
                provider: externalRes.providerName,
                model: externalRes.model,
                latencyMs: Date.now() - startMs,
                toolCalls: combinedTools,
                status: 'ok',
              });
              return {
                status: 'ok',
                htmlText: formatMarkdownToTelegramHtml(replyText),
                plainText: replyText,
                toolCalls: combinedTools,
              };
            }

            if (externalRes.mutatingToolCalls && externalRes.mutatingToolCalls.length > 0) {
              hasMutated = true;
              executedMutatingTools.push(...externalRes.mutatingToolCalls);
              await persistTurnSafe(supabase, user.id, text, POST_MUTATION_SAFE_REPLY, {
                replyToMessageId: replyTarget?.id ?? null,
                userMessageId,
                modelMessageId,
              });
              return {
                status: 'ok',
                htmlText: escapeHtml(POST_MUTATION_SAFE_REPLY),
                plainText: POST_MUTATION_SAFE_REPLY,
                toolCalls: [...executedTools, ...(externalRes.toolCalls ?? [])],
              };
            }

            failures.push({
              model: `${externalConfig.providerName}:${externalConfig.model}`,
              status: externalRes.httpStatus,
              reason: externalRes.reason,
              isTransient: externalRes.isTransient,
              isTimeout: externalRes.isTimeout,
            });
          }

          prioritized = prioritizeFallbackChainFailure(failures);
        }

        const latencyMs = Date.now() - startMs;
        console.warn('[ai-agent]', {
          latencyMs,
          toolCalls: executedTools,
          status: prioritized.reason,
          model: activeModel,
          transientUnavailable: prioritized.isTransientUnavailable,
        });
        return {
          status: 'fallback',
          reason: prioritized.reason,
          transientUnavailable: prioritized.isTransientUnavailable,
        };
      }

      currentPhase = 'response_parse';
      const parts = callRes.parts;
      const fcParts = parts.filter(
        (p): p is AiFunctionCallPart =>
          typeof p === 'object' && p !== null && 'functionCall' in p
      );

      if (fcParts.length === 0) {
        const nonThoughtTexts = parts
          .filter(
            (p): p is AiTextPart =>
              typeof p === 'object' &&
              p !== null &&
              'text' in p &&
              typeof p.text === 'string' &&
              !(p as { thought?: boolean }).thought
          )
          .map((p) => p.text.trim())
          .filter(Boolean);
        const rawReplyText =
          nonThoughtTexts.join('\n').trim() || 'Siap, ada lagi yang bisa saya bantu?';
        const replyText = applyOutputSafetyGuards({
          rawReply: rawReplyText,
          allExecutedTools: executedTools,
          allMutatingTools: executedMutatingTools,
          allToolPayloads: executedToolPayloads,
          providerLabel: 'gemini',
          modelLabel: activeModel,
        });

        currentPhase = 'persist';
        await persistTurnSafe(supabase, user.id, text, replyText, {
          replyToMessageId: replyTarget?.id ?? null,
          userMessageId,
          modelMessageId,
        });
        console.log('[ai-agent]', {
          latencyMs: Date.now() - startMs,
          toolCalls: executedTools,
          status: 'ok',
          model: activeModel,
        });

        return {
          status: 'ok',
          htmlText: formatMarkdownToTelegramHtml(replyText),
          plainText: replyText,
          toolCalls: executedTools,
        };
      }

      const functionResponseParts: Array<{
        functionResponse: {
          name: string;
          response: { result: unknown };
        };
      }> = [];
      let pendingShortCircuit:
        | NonNullable<
            Awaited<ReturnType<typeof executeAgentTool>>['shortCircuit']
          >
        | undefined;
      const secondaryNotes: Array<{ plain: string; html: string }> = [];

      for (let fcIdx = 0; fcIdx < fcParts.length; fcIdx++) {
        const fcPart = fcParts[fcIdx];
        const fnName = fcPart.functionCall.name;
        const fnArgs = fcPart.functionCall.args ?? {};
        executedTools.push(fnName);

        const toolOutcome = await executeToolWithRepeatGuard(
          fnName,
          fnArgs,
          iter === MAX_AGENT_ITERATIONS - 1,
          fcIdx
        );

        if (
          toolOutcome.responsePayload !== undefined &&
          !isFailedToolPayload(toolOutcome.responsePayload)
        ) {
          executedToolPayloads.push(toolOutcome.responsePayload);
        }

        if (didToolMutateDatabase(fnName, toolOutcome)) {
          hasMutated = true;
          executedMutatingTools.push(fnName);
          // Refresh live wallet balances for any subsequent iteration in this turn
          wallets = await txService.getUserWallets(user.id).catch(() => wallets);
          systemInstructionText = buildLiveSystemInstruction();
        }

        if (toolOutcome.shortCircuit) {
          if (!pendingShortCircuit) {
            pendingShortCircuit = toolOutcome.shortCircuit;
          } else {
            pendingShortCircuit = {
              ...pendingShortCircuit,
              plainText: `${pendingShortCircuit.plainText}\n\n${toolOutcome.shortCircuit.plainText}`,
              htmlText: `${pendingShortCircuit.htmlText}\n\n${toolOutcome.shortCircuit.htmlText}`,
              replyMarkup: toolOutcome.shortCircuit.replyMarkup ?? pendingShortCircuit.replyMarkup,
              splitBillPayload:
                toolOutcome.shortCircuit.splitBillPayload ?? pendingShortCircuit.splitBillPayload,
              txMeta: toolOutcome.mutated
                ? (toolOutcome.shortCircuit.txMeta ?? pendingShortCircuit.txMeta)
                : (pendingShortCircuit.txMeta ?? toolOutcome.shortCircuit.txMeta),
              reconciliationPreview:
                toolOutcome.shortCircuit.reconciliationPreview ??
                pendingShortCircuit.reconciliationPreview,
            };
          }
        } else {
          const secondaryNote = extractSecondaryToolNote(
            fnName,
            toolOutcome.responsePayload
          );
          if (secondaryNote) {
            secondaryNotes.push(secondaryNote);
          }
        }

        functionResponseParts.push({
          functionResponse: {
            name: fnName,
            response: { result: toolOutcome.responsePayload },
          },
        });
      }

      if (pendingShortCircuit) {
        const sc =
          secondaryNotes.length > 0
            ? {
                ...pendingShortCircuit,
                plainText: [
                  pendingShortCircuit.plainText,
                  ...secondaryNotes.map((n) => n.plain),
                ].join('\n\n'),
                htmlText: [
                  pendingShortCircuit.htmlText,
                  ...secondaryNotes.map((n) => n.html),
                ].join('\n\n'),
              }
            : pendingShortCircuit;
        const cleanPlain = sanitizeMathFormatting(sc.plainText);
        const cleanHtml = sanitizeMathFormatting(sc.htmlText);
        currentPhase = 'persist';
        await persistTurnSafe(supabase, user.id, text, cleanPlain, {
          replyToMessageId: replyTarget?.id ?? null,
          userMessageId,
          modelMessageId,
          splitBillPayload: sc.splitBillPayload ?? null,
          txMeta: sc.txMeta ?? null,
        });
        console.log('[ai-agent]', {
          latencyMs: Date.now() - startMs,
          toolCalls: executedTools,
          status: 'ok_short_circuit',
          model: activeModel,
        });

        return {
          status: 'ok',
          htmlText: cleanHtml,
          plainText: cleanPlain,
          replyMarkup: sc.replyMarkup,
          ...(sc.splitBillPayload ? { splitBillPayload: sc.splitBillPayload } : {}),
          ...(sc.txMeta ? { txMeta: sc.txMeta } : {}),
          ...(sc.reconciliationPreview
            ? { reconciliationPreview: sc.reconciliationPreview }
            : {}),
          toolCalls: executedTools,
        };
      }

      contents.push({ role: 'model', parts: fcParts });
      contents.push({
        role: 'user',
        parts: functionResponseParts,
      });
    }

    if (hasMutated) {
      await persistTurnSafe(supabase, user.id, text, POST_MUTATION_SAFE_REPLY, {
        replyToMessageId: replyTarget?.id ?? null,
        userMessageId,
        modelMessageId,
      });
      return {
        status: 'ok',
        htmlText: escapeHtml(POST_MUTATION_SAFE_REPLY),
        plainText: POST_MUTATION_SAFE_REPLY,
        toolCalls: executedTools,
      };
    }

    if (executedTools.length > 0) {
      await persistTurnSafe(supabase, user.id, text, MAX_ITERATIONS_AFTER_TOOL_REPLY, {
        replyToMessageId: replyTarget?.id ?? null,
        userMessageId,
        modelMessageId,
      });
      return {
        status: 'ok',
        htmlText: escapeHtml(MAX_ITERATIONS_AFTER_TOOL_REPLY),
        plainText: MAX_ITERATIONS_AFTER_TOOL_REPLY,
        toolCalls: executedTools,
      };
    }

    return {
      status: 'fallback',
      reason: 'max_iterations',
    };
  } catch (err) {
    const errorName = err instanceof Error ? err.name : 'Error';
    const errorMessage = sanitizeErrorMessageForLog(err);
    console.error('[ai-agent]', {
      latencyMs: Date.now() - startMs,
      model: activeModel,
      phase: currentPhase,
      ...(failedTool ? { failedTool } : {}),
      toolCalls: executedTools,
      status: errorName,
      errorName,
      errorMessage,
    });
    if (hasMutated) {
      return {
        status: 'ok',
        htmlText: escapeHtml(POST_MUTATION_SAFE_REPLY),
        plainText: POST_MUTATION_SAFE_REPLY,
        toolCalls: executedTools,
      };
    }
    return {
      status: 'fallback',
      reason: 'exception',
    };
  }
}
