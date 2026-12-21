import {
  EXPENSE_CATEGORIES,
  normalizeExpenseCategory,
} from '../../constants/categories';
import {
  formatDateTimeWIB,
  formatDateWIB,
  formatRupiah,
} from '../../lib/formatter';
import {
  InsufficientBalanceError,
  type InsufficientBalanceDetails,
  NegativeTargetBalanceError,
  WalletArchivedError,
  formatInsufficientBalanceText,
} from '../../lib/insufficientBalance';
import { getCurrentWibMonth } from '../../utils/wibDate';
import {
  reconcileAmountWithUserText,
  resolveWalletAlias,
} from '../../parser/messageParser';
import type {
  ChatTransactionMeta,
  PendingReceiptRecord,
  ReconciliationPreviewPayload,
  SplitBillSharePayload,
  UserRecord,
  WalletRecord,
} from '../../types/domain';
import {
  buildRecurringBillClarificationMessage,
  buildWalletClarificationPrompt,
  detectTransactionCorrectionIntent,
  extractExplicitWalletMentions,
  extractNumericCandidatesFromText,
  findCorrectionCandidateTransactions,
  matchWalletStrictly,
  resolveRecurringBillTargetForPayment,
  validateAmountAgainstRawText,
  validateCategoryForType,
  validateTransactionDateWib,
  validateWalletSelection,
} from './semanticGuardrails';
import {
  type RecurringBillItem,
  RecurringBillServiceError,
  formatIndonesianDateYmd,
  listRecurringBills,
  payRecurringBill,
} from '../recurringBillService';
import { validateActualBalance } from '../reconciliationService';
import type { TelegramReplyMarkup } from '../../types/telegram';
import { buildSplitBillSharePayloadFromDraft } from '../../utils/splitBillMath';
import {
  buildTelegramBalanceAdjustmentKeyboard,
  createPendingBalanceAdjustment,
} from '../balanceAdjustmentService';
import { getWebDashboard, upsertCategoryBudget } from '../budgetService';
import { checkExpenseBudgetWarnings } from '../budgetWarningService';
import {
  type DebtItem,
  createDebt,
  deleteDebt,
  listDebts,
  normalizeCounterpartyName,
  settleDebtByCounterparty,
  updateDebt,
} from '../debtService';
import { isSelfReference } from '../receiptOcrService';
import {
  buildPartialSplitToolSummary,
  computeSplitDraftProgress,
  extractDraftPeople,
  formatSplitReadyText,
  mergeIncomingSplitPeople,
  normalizeReceiptItemsForSplit,
} from '../splitBillSession';
import { SplitBillValidationError, calculateSplitBill } from '../splitBillService';
import {
  buildBatchUndoKeyboard,
  buildSplitResultKeyboard,
  buildTransactionQuickEditKeyboard,
  escapeHtml,
  formatSettleReceivableHtml,
  formatSplitResultHtml,
  formatTelegramTransactionCard,
} from '../telegramService';
import type {
  RecentContextTransactionItem,
  TransactionService,
} from '../transactionService';
import { findRecentDuplicateTransaction } from '../transactions/duplicateGuard';

const MAX_SAFE_RUPIAH = 9_000_000_000_000;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuidLike(val: string): boolean {
  return UUID_REGEX.test(val.trim());
}

function buildWalletArchivedOutcome(err: WalletArchivedError): ToolExecutionOutcome {
  return {
    mutated: false,
    responsePayload: { ok: false, code: 'WALLET_ARCHIVED', error: err.message },
    shortCircuit: {
      htmlText: `⚠️ ${escapeHtml(err.message)}`,
      plainText: `⚠️ ${err.message}`,
    },
  };
}

export function validatePositiveRupiahAmount(raw: unknown): number | null {
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(numeric)) return null;
  const rounded = Math.round(numeric);
  if (!Number.isSafeInteger(rounded) || rounded < 1 || rounded > MAX_SAFE_RUPIAH) {
    return null;
  }
  return rounded;
}

export interface ToolExecutionOutcome {
  shortCircuit?: {
    htmlText: string;
    plainText: string;
    replyMarkup?: TelegramReplyMarkup;
    splitBillPayload?: SplitBillSharePayload;
    txMeta?: ChatTransactionMeta;
    reconciliationPreview?: ReconciliationPreviewPayload;
  };
  responsePayload?: unknown;
  mutated?: boolean;
}

function buildInsufficientBalanceOutcome(
  details: InsufficientBalanceDetails
): ToolExecutionOutcome {
  const plainText = formatInsufficientBalanceText(details, 'markdown');
  const htmlText = formatInsufficientBalanceText(details, 'html');
  return {
    mutated: false,
    responsePayload: {
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      error: plainText,
      details,
    },
    shortCircuit: {
      htmlText,
      plainText,
    },
  };
}

const DEBT_CORRECTION_CUE_REGEX =
  /\b(?:ralat|koreksi|maksudnya|maksudku|saya\s+tf|aku\s+tf|gue\s+tf|tf\s+(?:melalui|lewat|via|dari|pakai|pake)|transfer\s+(?:melalui|lewat|via|dari|pakai|pake)|masuk\s+ke|pakai\s+dompet|pake\s+dompet|bukan|lewat\s+(?:bca|bni|bri|mandiri|seabank|jago|dana|gopay|ovo|shopeepay|cash|tunai))\b/i;

const DELETE_ACTION_INTENT_REGEX =
  /\b(?:hapus|hapusin|batal|batalin|batalkan|cancel|undo|buang|remove|delete|hilangkan|bersihkan|dobel|double|ganda)\b/i;

const UPDATE_DEBT_ACTION_INTENT_REGEX =
  /\b(?:ubah|ganti|edit|ralat|koreksi|revisi|update|perbarui|jatuh\s+tempo|nominal|jadi|pakai|pake|via|lewat|dari|ke|tf|transfer|non-kas|tanpa\s+potong|potong\s+saldo|catatan|note)\b/i;

const COUNTERPARTY_MATCH_STOPWORDS = new Set([
  'hutang',
  'utang',
  'pinjaman',
  'piutang',
  'talangan',
  'bayar',
  'lunas',
  'lunasi',
  'lunasin',
  'cicil',
  'nyicil',
  'ya',
  'iya',
  'dong',
  'bos',
  'kak',
  'semua',
  'tagihan',
  'sudah',
  'udah',
  'oke',
  'ok',
]);

function matchesCounterpartyInContext(
  counterpartyName: string,
  rawUserText: string,
  replyTargetContent?: string | null
): boolean {
  const nameTokens = normalizeCounterpartyName(counterpartyName)
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !COUNTERPARTY_MATCH_STOPWORDS.has(t));
  if (nameTokens.length === 0) return false;

  const combinedContext = `${rawUserText} ${replyTargetContent ?? ''}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ');
  const contextTokens = combinedContext.split(/\s+/).filter((t) => t.length >= 2);
  if (contextTokens.length === 0) return false;

  return nameTokens.some((nt) =>
    contextTokens.some(
      (ct) => ct === nt || (nt.length >= 3 && ct.startsWith(nt)) || (ct.length >= 3 && nt.startsWith(ct))
    )
  );
}

const RECENT_DEBT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

function buildDebtCancelKeyboard(debtId: string): TelegramReplyMarkup {
  return {
    inline_keyboard: [[{ text: '❌ Batalkan', callback_data: `debt_del:${debtId}` }]],
  };
}

function formatDebtCandidatesForClarification(
  candidates: DebtItem[],
  wallets: WalletRecord[]
): Array<Record<string, unknown>> {
  const walletNameMap = new Map(wallets.map((w) => [w.id, w.name]));
  return candidates.map((d, idx) => ({
    index: idx + 1,
    id: d.id,
    direction: d.direction,
    label: d.direction === 'payable' ? 'Utangku' : 'Piutang (Dipinjam Teman)',
    personName: d.counterpartyName,
    totalAmount: d.totalAmount,
    paidAmount: d.paidAmount,
    remainingAmount: d.remainingAmount,
    affectsWallet: d.affectsWallet,
    walletName: d.sourceWalletId ? walletNameMap.get(d.sourceWalletId) ?? null : null,
    note: d.note,
    dueDate: d.dueDate,
  }));
}

async function listActiveDebtsSafe(
  txService: TransactionService,
  userId: string,
  direction: 'all' | 'payable' | 'receivable' = 'all'
): Promise<DebtItem[]> {
  const supabase = txService.getSupabaseClient();
  if (!supabase || typeof supabase.from !== 'function') return [];
  const res = await listDebts(supabase, userId, { direction, status: 'active' });
  return res.debts.filter((d) => d.status !== 'paid');
}

export async function executeAgentTool(params: {
  fnName: string;
  fnArgs: Record<string, unknown>;
  rawUserText: string;
  user: UserRecord;
  userNickname?: string;
  wallets: WalletRecord[];
  activeDraft: PendingReceiptRecord | null;
  externalMessageId: string;
  timeZone: string;
  txService: TransactionService;
  hasReplyOrReceiptContext?: boolean;
  contextualWalletText?: string | null;
  contextualAmountText?: string | null;
  recentTransactions?: RecentContextTransactionItem[];
  activeRecurringBills?: RecurringBillItem[];
  replyTargetContent?: string | null;
  replyTargetCreatedAt?: string | null;
  replyTargetTxId?: string | null;
  source?: 'whatsapp' | 'telegram' | 'web';
  now?: Date;
}): Promise<ToolExecutionOutcome> {
  const {
    fnName,
    fnArgs,
    rawUserText,
    user,
    userNickname = 'Bos',
    wallets,
    activeDraft,
    externalMessageId,
    timeZone,
    txService,
    hasReplyOrReceiptContext = false,
    contextualWalletText = null,
    contextualAmountText = null,
    recentTransactions,
    activeRecurringBills,
    replyTargetContent = null,
    replyTargetCreatedAt = null,
    replyTargetTxId = null,
    source = 'web',
    now = new Date(),
  } = params;

  const effectiveAmountText =
    contextualAmountText && contextualAmountText.trim()
      ? contextualAmountText
      : rawUserText;

  const defaultWallet =
    (user.default_wallet_id
      ? wallets.find((w) => w.id === user.default_wallet_id)
      : undefined) ?? wallets[0] ?? null;

  const findWallet = (nameOrSlug?: string): WalletRecord | null => {
    if (!nameOrSlug) return defaultWallet;
    const norm = nameOrSlug.trim().toLowerCase();
    const alias = resolveWalletAlias(norm, true) ?? norm;
    return (
      wallets.find(
        (w) => w.slug.toLowerCase() === alias || w.name.toLowerCase() === norm
      ) ?? null
    );
  };

  switch (fnName) {
    case 'record_transactions': {
      const confirmDuplicate = Boolean(fnArgs.confirm_duplicate);
      const requestStartedAtIso = now.toISOString();
      const supabaseForDup =
        typeof txService.getSupabaseClient === 'function'
          ? txService.getSupabaseClient()
          : typeof txService.getClient === 'function'
            ? txService.getClient()
            : null;

      const txList = Array.isArray(fnArgs.transactions)
        ? (fnArgs.transactions as Array<{
            type: 'expense' | 'income' | 'transfer';
            description: string;
            amount: number;
            wallet_name?: string;
            target_wallet_name?: string;
            category?: string;
            category_name?: string;
            date_iso?: string;
          }>)
        : [];

      if (txList.length === 0) {
        return { responsePayload: { error: 'Daftar transaksi kosong.' } };
      }

      // Runtime Correction Guard: NEVER allow record_transactions when user is correcting an existing recent transaction
      const hasCorrectionCue = detectTransactionCorrectionIntent(rawUserText);
      if (hasCorrectionCue) {
        const recentPool =
          recentTransactions ??
          (typeof txService.getRecentTransactionsForContext === 'function'
            ? await txService.getRecentTransactionsForContext(user.id, 8, 24)
            : []);
        const firstProposed = txList[0];
        const correctionCandidates = findCorrectionCandidateTransactions({
          rawUserText,
          proposedDescription: String(firstProposed?.description ?? ''),
          proposedAmount:
            typeof firstProposed?.amount === 'number'
              ? firstProposed.amount
              : undefined,
          recentTransactions: recentPool,
          wallets,
          now,
        });

        if (correctionCandidates.length === 1) {
          const target = correctionCandidates[0];
          return {
            responsePayload: {
              ok: false,
              code: 'CORRECTION_INTENT_USE_UPDATE',
              candidateTransaction: target,
              candidateTransactions: [target],
              message: `Pesan user adalah KOREKSI terhadap transaksi yang sudah tercatat ("${target.description}" ${formatRupiah(target.amount)} di ${target.walletName}, id=${target.id}). DILARANG memanggil record_transactions! Segera panggil update_transaction dengan transaction_id="${target.id}".`,
            },
          };
        }

        if (correctionCandidates.length > 1) {
          return {
            responsePayload: {
              ok: false,
              code: 'CORRECTION_INTENT_USE_UPDATE',
              candidateTransactions: correctionCandidates.map((c) => ({
                id: c.id,
                description: c.description,
                amount: c.amount,
                walletName: c.walletName,
                categoryName: c.categoryName,
              })),
              message: `Pesan user terdeteksi sebagai KOREKSI dan ada ${correctionCandidates.length} transaksi kandidat. DILARANG memanggil record_transactions! Tanyakan ke ${userNickname} transaksi mana yang dimaksud atau panggil update_transaction pada ID yang tepat.`,
            },
          };
        }
      }

      if (txList.length === 1) {
        const item = txList[0];
        if (
          item.type !== 'expense' &&
          item.type !== 'income' &&
          item.type !== 'transfer'
        ) {
          return {
            responsePayload: {
              error: 'Tipe transaksi tidak valid. Harus expense, income, atau transfer.',
            },
          };
        }
        const validatedAmount = validatePositiveRupiahAmount(item.amount);
        if (validatedAmount === null) {
          return {
            responsePayload: {
              ok: false,
              error: 'Nominal transaksi tidak valid. Harus berupa bilangan bulat positif (>= Rp1).',
            },
          };
        }
        const amountCheck = validateAmountAgainstRawText(
          effectiveAmountText,
          validatedAmount,
          { hasReplyOrReceiptContext, requireNumericInRawText: true }
        );
        if (!amountCheck.ok) {
          return { responsePayload: amountCheck };
        }
        const amount = reconcileAmountWithUserText(validatedAmount, effectiveAmountText);
        const cleanDesc = String(item.description ?? '').trim();
        if (!cleanDesc && item.type !== 'transfer') {
          return {
            responsePayload: {
              ok: false,
              error: 'Deskripsi transaksi wajib diisi.',
            },
          };
        }
        const dateCheck = validateTransactionDateWib({
          rawUserText,
          dateIso: item.date_iso ?? null,
          now,
        });
        if (!dateCheck.ok) {
          return { responsePayload: dateCheck };
        }

        const walletCheck = validateWalletSelection({
          rawUserText,
          llmWalletName: item.wallet_name,
          wallets,
          defaultWallet,
          isTransfer: item.type === 'transfer',
          contextualWalletText,
        });
        if (!walletCheck.ok) {
          return { responsePayload: walletCheck };
        }
        const wallet = walletCheck.wallet;

        if (item.type === 'transfer') {
          const toWalletCheck = validateWalletSelection({
            rawUserText,
            llmWalletName: item.target_wallet_name,
            wallets,
            defaultWallet: null,
            isTransfer: true,
            contextualWalletText,
          });
          if (!toWalletCheck.ok) {
            return { responsePayload: toWalletCheck };
          }
          const toWallet = toWalletCheck.wallet;
          if (toWallet.id === wallet.id) {
            return {
              responsePayload: {
                ok: false,
                error: 'Dompet tujuan transfer tidak valid (tidak boleh sama dengan dompet asal).',
              },
            };
          }
          if (wallet.current_balance < amount) {
            return buildInsufficientBalanceOutcome({
              walletName: wallet.name,
              currentBalance: wallet.current_balance,
              requiredAmount: amount,
              shortfall: amount - Math.max(0, wallet.current_balance),
              operation: 'transfer',
            });
          }
          let tfRes: Awaited<ReturnType<TransactionService['transferBetweenWallets']>>;
          try {
            tfRes = await txService.transferBetweenWallets({
              userId: user.id,
              fromWalletId: wallet.id,
              toWalletId: toWallet.id,
              amount,
              description: cleanDesc || `Transfer ${wallet.name} -> ${toWallet.name}`,
              source: 'telegram',
              externalMessageId,
              transactionDate: dateCheck.dateIso,
            });
          } catch (err) {
            if (err instanceof InsufficientBalanceError) {
              return buildInsufficientBalanceOutcome(err.details);
            }
            if (err instanceof WalletArchivedError) {
              return buildWalletArchivedOutcome(err);
            }
            throw err;
          }
          if (tfRes.duplicate) {
            return {
              mutated: false,
              responsePayload: {
                ok: false,
                duplicate: true,
                message: 'Transfer ini sudah tercatat sebelumnya (duplikat dicegah).',
              },
            };
          }
          const html = [
            '🔄 <b>Transfer Antar-Dompet Berhasil</b>',
            '',
            `• Dari: ${escapeHtml(tfRes.from_wallet_name ?? '-')} (sisa <b>${escapeHtml(formatRupiah(tfRes.from_wallet_balance ?? 0))}</b>)`,
            `• Ke: ${escapeHtml(tfRes.to_wallet_name ?? '-')} (saldo <b>${escapeHtml(formatRupiah(tfRes.to_wallet_balance ?? 0))}</b>)`,
            `• Nominal: <b>${escapeHtml(formatRupiah(tfRes.amount ?? 0))}</b>`,
            `• Total saldo dompet: <b>${escapeHtml(formatRupiah(tfRes.total_balance ?? 0))}</b>`,
          ].join('\n');
          const plainText = [
            '🔄 **Transfer Antar-Dompet Berhasil**',
            '',
            `• Dari: ${tfRes.from_wallet_name ?? '-'} (sisa **${formatRupiah(tfRes.from_wallet_balance ?? 0)}**)`,
            `• Ke: ${tfRes.to_wallet_name ?? '-'} (saldo **${formatRupiah(tfRes.to_wallet_balance ?? 0)}**)`,
            `• Nominal: **${formatRupiah(tfRes.amount ?? 0)}**`,
            `• Total saldo dompet: **${formatRupiah(tfRes.total_balance ?? 0)}**`,
          ].join('\n');
          return {
            mutated: true,
            shortCircuit: {
              htmlText: html,
              plainText,
            },
          };
        }

        const rawCategory = item.category ?? item.category_name ?? null;
        const catCheck = validateCategoryForType(item.type, rawCategory);
        if (!catCheck.ok) {
          return { responsePayload: catCheck };
        }
        const resolvedCategoryInput = catCheck.category;

        const cat = await txService.resolveCategory(
          user.id,
          item.type,
          resolvedCategoryInput,
          item.description
        );

        if (!confirmDuplicate) {
          const existingDup = await findRecentDuplicateTransaction({
            supabase: supabaseForDup,
            userId: user.id,
            type: item.type,
            amount,
            walletId: wallet.id,
            walletNameFallback: wallet.name,
            description: cleanDesc,
            categoryId: cat.id,
            requestStartedAtIso,
          });
          if (existingDup) {
            return {
              responsePayload: {
                ok: false,
                code: 'DUPLICATE_TRANSACTION_DETECTED',
                existingTransaction: existingDup,
                message: `Transaksi identik (${existingDup.description} ${formatRupiah(existingDup.amount)} di ${existingDup.walletName}) baru saja tercatat pada ${existingDup.createdAtWib}. Konfirmasi dulu ke user apakah ingin tetap dicatat lagi sebelum memakai confirm_duplicate: true.`,
              },
            };
          }

          if (hasCorrectionCue) {
            const crossWalletDup = await findRecentDuplicateTransaction({
              supabase: supabaseForDup,
              userId: user.id,
              type: item.type,
              amount,
              walletId: wallet.id,
              walletNameFallback: wallet.name,
              description: cleanDesc,
              categoryId: cat.id,
              requestStartedAtIso,
              windowSeconds: 600,
              ignoreWalletFilter: true,
            });
            if (crossWalletDup) {
              return {
                responsePayload: {
                  ok: false,
                  code: 'CORRECTION_INTENT_USE_UPDATE',
                  candidateTransaction: crossWalletDup,
                  message: `Transaksi identik ("${crossWalletDup.description}" ${formatRupiah(crossWalletDup.amount)} di ${crossWalletDup.walletName}, id=${crossWalletDup.id}) sudah tercatat dalam 10 menit terakhir dan pesan user mengandung kata koreksi. Panggil update_transaction dengan transaction_id="${crossWalletDup.id}" agar tidak double-recording.`,
                },
              };
            }
          }
        }

        if (item.type === 'expense' && wallet.current_balance < amount) {
          return buildInsufficientBalanceOutcome({
            walletName: wallet.name,
            currentBalance: wallet.current_balance,
            requiredAmount: amount,
            shortfall: amount - Math.max(0, wallet.current_balance),
            operation: 'outflow',
          });
        }

        let rec: Awaited<ReturnType<TransactionService['recordTransaction']>>;
        try {
          rec = await txService.recordTransaction({
            userId: user.id,
            walletId: wallet.id,
            categoryId: cat.id,
            type: item.type,
            amount,
            description: item.description,
            source: 'telegram',
            externalMessageId,
            transactionDate: dateCheck.dateIso,
          });
        } catch (err) {
          if (err instanceof InsufficientBalanceError) {
            return buildInsufficientBalanceOutcome(err.details);
          }
          if (err instanceof WalletArchivedError) {
            return buildWalletArchivedOutcome(err);
          }
          throw err;
        }

        if (rec.duplicate) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              duplicate: true,
              message: 'Transaksi ini sudah tercatat sebelumnya (duplikat dicegah).',
            },
          };
        }

        const occurredAt = dateCheck.dateIso ? new Date(dateCheck.dateIso) : now;
        const budgetWarnings =
          item.type === 'expense'
            ? await checkExpenseBudgetWarnings(
                typeof txService.getSupabaseClient === 'function'
                  ? txService.getSupabaseClient()
                  : null,
                user.id,
                [cat.name],
                occurredAt.toISOString()
              )
            : [];

        const resolvedWalletName = rec.wallet_name ?? wallet.name;
        const defaultWalletNote = walletCheck.usedDefaultWallet
          ? `Pakai dompet utama: ${resolvedWalletName}`
          : null;

        const baseHtml = formatTelegramTransactionCard({
          txType: item.type,
          description: item.description,
          amount,
          categoryIcon: cat.icon,
          categoryName: cat.name,
          walletName: resolvedWalletName,
          walletBalance: rec.wallet_balance ?? wallet.current_balance,
          totalBalance: rec.total_balance ?? wallet.current_balance,
          occurredAt,
          timeZone,
          isBackdated: Boolean(dateCheck.dateIso),
        });
        const isExpense = item.type === 'expense';
        const txTitlePlain = isExpense ? '💸 **Pengeluaran Tercatat**' : '💰 **Pemasukan Tercatat**';
        const txSignPlain = isExpense ? '-' : '+';
        const balLabelPlain = isExpense ? 'Sisa saldo' : 'Saldo terbaru';
        const timeTextPlain = dateCheck.dateIso
          ? `${formatDateWIB(occurredAt, timeZone)} (Tanggal sebelumnya)`
          : formatDateTimeWIB(occurredAt, timeZone);
        const basePlain = [
          txTitlePlain,
          '',
          `• Keterangan: **${item.description}**`,
          `• Nominal: **${txSignPlain}${formatRupiah(amount)}**`,
          `• Kategori: ${cat.icon} ${cat.name}`,
          `• Dompet: ${resolvedWalletName}${walletCheck.usedDefaultWallet ? ' (dompet utama)' : ''}`,
          `• ${balLabelPlain}: **${formatRupiah(rec.wallet_balance ?? wallet.current_balance)}**`,
          `• Total saldo dompet: **${formatRupiah(rec.total_balance ?? wallet.current_balance)}**`,
          `• Waktu: ${timeTextPlain}`,
        ].join('\n');

        const html =
          budgetWarnings.length > 0
            ? `${baseHtml}\n\n${budgetWarnings.map((w) => escapeHtml(w)).join('\n')}`
            : baseHtml;
        const plainText =
          budgetWarnings.length > 0
            ? `${basePlain}\n\n${budgetWarnings.join('\n')}`
            : basePlain;

        const txWarnings: string[] = [];
        if (defaultWalletNote) txWarnings.push(defaultWalletNote);

        const txMeta: ChatTransactionMeta = {
          transactionId: rec.transaction_id,
          type: item.type,
          amount,
          description: item.description,
          categoryId: cat.id,
          categoryName: cat.name,
          walletId: wallet.id,
          walletName: resolvedWalletName,
          transactionDate: rec.transaction_date ?? occurredAt.toISOString(),
          usedDefaultWallet: walletCheck.usedDefaultWallet,
          ...(txWarnings.length > 0 ? { warnings: txWarnings } : {}),
        };

        return {
          mutated: true,
          shortCircuit: {
            htmlText: html,
            plainText,
            replyMarkup: buildTransactionQuickEditKeyboard(rec.transaction_id),
            txMeta,
          },
        };
      }

      // Batch validation pass BEFORE writing any transaction to DB (atomic semantic safety)
      const validatedBatchItems: Array<{
        type: 'expense' | 'income';
        amount: number;
        description: string;
        wallet: WalletRecord;
        usedDefaultWallet: boolean;
        categoryInput: string | null;
        dateIso: string | null;
      }> = [];

      for (let i = 0; i < txList.length; i++) {
        const item = txList[i];
        const validatedAmt = validatePositiveRupiahAmount(item.amount);
        const cleanDesc = String(item.description ?? '').trim();
        if (
          validatedAmt === null ||
          !cleanDesc ||
          (item.type !== 'expense' && item.type !== 'income')
        ) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'INVALID_BATCH_ITEM',
              error: `Item ke-${i + 1} tidak valid: deskripsi wajib diisi, tipe harus 'expense' atau 'income', dan nominal harus bilangan bulat positif.`,
            },
          };
        }
        const amountCheck = validateAmountAgainstRawText(effectiveAmountText, validatedAmt, {
          hasReplyOrReceiptContext,
          requireNumericInRawText: true,
        });
        if (!amountCheck.ok) {
          return { mutated: false, responsePayload: amountCheck };
        }
        const amount = reconcileAmountWithUserText(validatedAmt, effectiveAmountText);
        const dateCheck = validateTransactionDateWib({
          rawUserText,
          dateIso: item.date_iso ?? null,
          now,
        });
        if (!dateCheck.ok) {
          return { mutated: false, responsePayload: dateCheck };
        }
        const walletCheck = validateWalletSelection({
          rawUserText,
          llmWalletName: item.wallet_name,
          wallets,
          defaultWallet,
          isBatchItem: true,
          contextualWalletText,
        });
        if (!walletCheck.ok) {
          return { responsePayload: walletCheck };
        }
        const rawCategory = item.category ?? item.category_name ?? null;
        const catCheck = validateCategoryForType(item.type, rawCategory);
        if (!catCheck.ok) {
          return { responsePayload: catCheck };
        }
        validatedBatchItems.push({
          type: item.type,
          amount,
          description: cleanDesc,
          wallet: walletCheck.wallet,
          usedDefaultWallet: walletCheck.usedDefaultWallet,
          categoryInput: catCheck.category,
          dateIso: dateCheck.dateIso,
        });
      }

      if (validatedBatchItems.length === 0) {
        return {
          responsePayload: {
            error: 'Tidak ada item transaksi valid dalam daftar (nominal harus positif dan dompet valid).',
          },
        };
      }

      // Resolve categories + duplicate checks for ALL batch items before any balance mutation
      const preparedBatch: Array<{
        item: (typeof validatedBatchItems)[number];
        categoryId: string;
        categoryName: string;
        externalMessageId: string;
      }> = [];

      for (let i = 0; i < validatedBatchItems.length; i++) {
        const item = validatedBatchItems[i];
        const cat = await txService.resolveCategory(
          user.id,
          item.type,
          item.categoryInput,
          item.description
        );
        if (!confirmDuplicate) {
          const existingDup = await findRecentDuplicateTransaction({
            supabase: supabaseForDup,
            userId: user.id,
            type: item.type,
            amount: item.amount,
            walletId: item.wallet.id,
            walletNameFallback: item.wallet.name,
            description: item.description,
            categoryId: cat.id,
            requestStartedAtIso,
          });
          if (existingDup) {
            return {
              responsePayload: {
                ok: false,
                code: 'DUPLICATE_TRANSACTION_DETECTED',
                existingTransaction: existingDup,
                message: `Transaksi identik (${existingDup.description} ${formatRupiah(existingDup.amount)} di ${existingDup.walletName}) baru saja tercatat pada ${existingDup.createdAtWib}. Konfirmasi dulu ke user apakah ingin tetap dicatat lagi.`,
              },
            };
          }
        }
        preparedBatch.push({
          item,
          categoryId: cat.id,
          categoryName: cat.name,
          externalMessageId: `${externalMessageId}_${i + 1}`,
        });
      }

      // Cumulative non-negative balance pre-check per wallet across ALL batch items (0 writes if shortfall)
      const batchRunningBalances = new Map<string, number>();
      const batchInitialBalances = new Map<string, number>();
      const batchMinRunningBalances = new Map<string, number>();
      const batchWalletsById = new Map<string, WalletRecord>();
      const batchFailedOrder: string[] = [];

      for (const entry of preparedBatch) {
        const w = entry.item.wallet;
        batchWalletsById.set(w.id, w);
        if (!batchInitialBalances.has(w.id)) {
          const initBal = Math.round(Number(w.current_balance) || 0);
          batchInitialBalances.set(w.id, initBal);
          batchRunningBalances.set(w.id, initBal);
        }
        const curr = batchRunningBalances.get(w.id)!;
        const next =
          entry.item.type === 'expense'
            ? curr - entry.item.amount
            : curr + entry.item.amount;
        batchRunningBalances.set(w.id, next);
        if (next < 0) {
          const prevMin = batchMinRunningBalances.get(w.id);
          if (prevMin === undefined) {
            batchMinRunningBalances.set(w.id, next);
            batchFailedOrder.push(w.id);
          } else if (next < prevMin) {
            batchMinRunningBalances.set(w.id, next);
          }
        }
      }

      if (batchFailedOrder.length > 0) {
        const failedId = batchFailedOrder[0];
        const w = batchWalletsById.get(failedId)!;
        const initial = batchInitialBalances.get(failedId)!;
        const shortfall = Math.abs(batchMinRunningBalances.get(failedId)!);
        return buildInsufficientBalanceOutcome({
          walletName: w.name,
          currentBalance: Math.max(0, initial),
          requiredAmount: Math.max(0, initial) + shortfall,
          shortfall,
          operation: 'batch',
        });
      }

      const rpcBatchInputs = preparedBatch.map((entry) => ({
        userId: user.id,
        walletId: entry.item.wallet.id,
        categoryId: entry.categoryId,
        type: entry.item.type,
        amount: entry.item.amount,
        description: entry.item.description,
        source: 'telegram' as const,
        externalMessageId: entry.externalMessageId,
        transactionDate: entry.item.dateIso,
      }));

      try {
        if (typeof txService.recordTransactionsBatch === 'function') {
          await txService.recordTransactionsBatch(rpcBatchInputs);
        } else {
          for (const inputItem of rpcBatchInputs) {
            await txService.recordTransaction(inputItem);
          }
        }
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        throw err;
      }

      const linesHtml: string[] = [];
      const plainItemLines: string[] = [];
      const expenseCatsByMonth = new Map<string, { refIso: string; categories: string[] }>();
      let totalBatchAmount = 0;

      for (const entry of preparedBatch) {
        const { item, categoryName } = entry;
        if (item.type === 'expense') {
          const itemDate = item.dateIso ? new Date(item.dateIso) : now;
          const refIso = Number.isNaN(itemDate.getTime())
            ? now.toISOString()
            : itemDate.toISOString();
          const wibMonth = getCurrentWibMonth(new Date(refIso));
          const bucket = expenseCatsByMonth.get(wibMonth);
          if (bucket) {
            bucket.categories.push(categoryName);
          } else {
            expenseCatsByMonth.set(wibMonth, { refIso, categories: [categoryName] });
          }
        }
        totalBatchAmount += item.amount;
        const formattedAmt =
          item.type === 'income'
            ? `+${formatRupiah(item.amount)}`
            : formatRupiah(item.amount);
        plainItemLines.push(
          `• ${item.description} — ${formattedAmt} (${categoryName}, ${item.wallet.name})`
        );
        linesHtml.push(
          `• ${escapeHtml(item.description)} — <b>${escapeHtml(formattedAmt)}</b> (${escapeHtml(categoryName)}, ${escapeHtml(item.wallet.name)})`
        );
      }

      if (plainItemLines.length === 0) {
        return {
          responsePayload: {
            error: 'Tidak ada item transaksi valid dalam daftar (nominal harus positif dan dompet valid).',
          },
        };
      }

      const supabaseClientForWarn =
        typeof txService.getSupabaseClient === 'function'
          ? txService.getSupabaseClient()
          : null;
      const batchBudgetWarnings: string[] = [];
      for (const { refIso, categories } of expenseCatsByMonth.values()) {
        const warnings = await checkExpenseBudgetWarnings(
          supabaseClientForWarn,
          user.id,
          categories,
          refIso
        );
        batchBudgetWarnings.push(...warnings);
      }

      const batchPlainBase = [
        `📦 **${plainItemLines.length} Catatan Tersimpan**`,
        '',
        ...plainItemLines,
        '',
        `Total: **${formatRupiah(totalBatchAmount)}**`,
      ].join('\n');

      const batchPlainText =
        batchBudgetWarnings.length > 0
          ? `${batchPlainBase}\n\n${batchBudgetWarnings.join('\n')}`
          : batchPlainBase;

      const htmlBase = [
        `📦 <b>${linesHtml.length} Catatan Tersimpan</b>`,
        '',
        ...linesHtml,
        '',
        `Total: <b>${escapeHtml(formatRupiah(totalBatchAmount))}</b>`,
      ].join('\n');

      const html =
        batchBudgetWarnings.length > 0
          ? `${htmlBase}\n\n${batchBudgetWarnings.map((w) => escapeHtml(w)).join('\n')}`
          : htmlBase;

      const msgIdParts = externalMessageId.split('_');
      const tgMsgId = msgIdParts[msgIdParts.length - 1] || externalMessageId;
      const undoBatchKey = externalMessageId.startsWith('web_')
        ? externalMessageId
        : tgMsgId;

      return {
        mutated: true,
        shortCircuit: {
          htmlText: html,
          plainText: batchPlainText,
          replyMarkup: buildBatchUndoKeyboard(undoBatchKey),
        },
      };
    }

    case 'get_balances': {
      const liveWallets = await txService.getUserWallets(user.id);
      const totalBalance = liveWallets.reduce(
        (sum, w) => sum + Number(w.current_balance || 0),
        0
      );
      const rawWalletArg =
        typeof fnArgs.wallet_name === 'string' ? fnArgs.wallet_name.trim() : '';

      let requestedWallet: {
        id: string;
        name: string;
        slug: string;
        balance: number;
        formattedBalance: string;
        lastReconciledAt: string | null;
        isDefault: boolean;
      } | null = null;

      if (rawWalletArg) {
        const norm = rawWalletArg.toLowerCase();
        const alias = resolveWalletAlias(norm, true) ?? norm;
        const matched =
          liveWallets.find(
            (w) =>
              w.slug.toLowerCase() === alias ||
              w.slug.toLowerCase() === norm ||
              w.name.toLowerCase() === norm ||
              w.name.toLowerCase().includes(norm)
          ) ?? null;
        if (matched) {
          requestedWallet = {
            id: matched.id,
            name: matched.name,
            slug: matched.slug,
            balance: matched.current_balance,
            formattedBalance: formatRupiah(matched.current_balance),
            lastReconciledAt: matched.last_reconciled_at ?? null,
            isDefault: Boolean(
              user.default_wallet_id && matched.id === user.default_wallet_id
            ),
          };
        }
      }

      const responsePayload = {
        ok: true,
        source: 'live_database',
        totalBalance,
        formattedTotalBalance: formatRupiah(totalBalance),
        ...(rawWalletArg
          ? {
              requestedWalletQuery: rawWalletArg,
              requestedWallet,
            }
          : {}),
        wallets: liveWallets.map((w) => ({
          id: w.id,
          name: w.name,
          slug: w.slug,
          balance: w.current_balance,
          formattedBalance: formatRupiah(w.current_balance),
          lastReconciledAt: w.last_reconciled_at ?? null,
          isDefault: Boolean(
            user.default_wallet_id && w.id === user.default_wallet_id
          ),
        })),
      };

      if (rawWalletArg && !requestedWallet) {
        const availableNames =
          liveWallets.map((w) => w.name).join(', ') || 'Belum ada';
        const missingPlain = `⚠️ Dompet "${rawWalletArg}" tidak ditemukan.\n\n**Dompet aktif:**\n${availableNames}`;
        return {
          mutated: false,
          responsePayload,
          shortCircuit: {
            htmlText: `⚠️ Dompet "${escapeHtml(rawWalletArg)}" tidak ditemukan.\n\n<b>Dompet aktif:</b>\n${escapeHtml(availableNames)}`,
            plainText: missingPlain,
          },
        };
      }

      if (requestedWallet) {
        const plainText = [
          `👛 **Saldo ${requestedWallet.name} Saat Ini:** **${requestedWallet.formattedBalance}**`,
          '',
          `Total saldo dompet: **${formatRupiah(totalBalance)}**`,
        ].join('\n');
        const htmlText = [
          `👛 <b>Saldo ${escapeHtml(requestedWallet.name)} Saat Ini:</b> <b>${escapeHtml(requestedWallet.formattedBalance)}</b>`,
          '',
          `Total saldo dompet: <b>${escapeHtml(formatRupiah(totalBalance))}</b>`,
        ].join('\n');
        return {
          mutated: false,
          responsePayload,
          shortCircuit: { htmlText, plainText },
        };
      }

      const walletLinesPlain =
        liveWallets.length > 0
          ? liveWallets.map((w) => `• ${w.name}: **${formatRupiah(w.current_balance)}**`)
          : ['• Belum ada dompet aktif.'];
      const walletLinesHtml =
        liveWallets.length > 0
          ? liveWallets.map(
              (w) =>
                `• ${escapeHtml(w.name)}: <b>${escapeHtml(formatRupiah(w.current_balance))}</b>`
            )
          : ['• Belum ada dompet aktif.'];

      return {
        mutated: false,
        responsePayload,
        shortCircuit: {
          plainText: [
            `👛 **Saldo Dompet Saat Ini**`,
            '',
            ...walletLinesPlain,
            '',
            `Total saldo dompet: **${formatRupiah(totalBalance)}**`,
          ].join('\n'),
          htmlText: [
            `👛 <b>Saldo Dompet Saat Ini</b>`,
            '',
            ...walletLinesHtml,
            '',
            `Total saldo dompet: <b>${escapeHtml(formatRupiah(totalBalance))}</b>`,
          ].join('\n'),
        },
      };
    }

    case 'apply_split_bill': {
      const draftId = String(fnArgs.draft_id || activeDraft?.id || '').trim();
      if (!draftId || (!activeDraft?.id && !isUuidLike(draftId)) || (activeDraft?.id !== draftId && !isUuidLike(draftId))) {
        return {
          mutated: false,
          responsePayload: { error: 'ID draft struk tidak valid atau belum tersedia.' },
        };
      }
      const draft =
        activeDraft && activeDraft.id === draftId
          ? activeDraft
          : await txService.getPendingReceipt(user.id, draftId);

      if (!draft) {
        return {
          mutated: false,
          responsePayload: { error: 'Draft struk aktif tidak ditemukan.' },
        };
      }

      if (draft.status === 'confirmed' || draft.status === 'cancelled') {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'DRAFT_ALREADY_FINALIZED',
            error: `Draft struk ini sudah berstatus "${draft.status}" dan tidak dapat diubah lagi.`,
          },
        };
      }

      const items = (draft.items_json ?? []).map((it) => ({
        name: it.name,
        qty: it.qty || 1,
        unit_price:
          it.unit_price && it.unit_price > 0
            ? it.unit_price
            : it.subtotal / Math.max(it.qty || 1, 1),
        subtotal: it.subtotal,
      }));

      const mode = fnArgs.mode === 'equal' ? 'equal' : 'by_item';
      const rawAssignments = Array.isArray(fnArgs.assignments)
        ? (fnArgs.assignments as Array<{
            person_name: string;
            is_self: boolean;
            items: Array<{
              item_index: number;
              qty?: number;
              share_ratio?: number;
              share_numerator?: number;
              share_denominator?: number;
            }>;
          }>)
        : [];

      const incomingPeople = rawAssignments.map((p) => {
        const isSelf = Boolean(p.is_self) || isSelfReference(p.person_name);
        return {
          name: isSelf ? 'Saya' : p.person_name,
          is_self: isSelf,
          items: (p.items ?? [])
            .map((it) => ({
              item_index: it.item_index - 1,
              qty: it.qty ?? 1,
              share_ratio: it.share_ratio ?? 1,
              ...(typeof it.share_numerator === 'number'
                ? { share_numerator: it.share_numerator }
                : {}),
              ...(typeof it.share_denominator === 'number'
                ? { share_denominator: it.share_denominator }
                : {}),
            }))
            .filter((it) => it.item_index >= 0 && it.item_index < items.length),
        };
      });

      const existingPeople = extractDraftPeople(draft.split_json);
      const people =
        mode === 'by_item'
          ? mergeIncomingSplitPeople(existingPeople, incomingPeople, 'replace_person')
          : incomingPeople;

      try {
        if (mode === 'by_item' && people.length > 0) {
          const progress = computeSplitDraftProgress(
            normalizeReceiptItemsForSplit(draft.items_json ?? []),
            Number(draft.amount),
            people
          );
          if (progress.overassigned.length === 0 && progress.remaining.length > 0) {
            await txService.updatePendingReceiptStatus(
              user.id,
              draft.id,
              'awaiting_split',
              { draft_state: 'partial', people }
            );
            return {
              mutated: false,
              responsePayload: {
                status: 'needs_clarification',
                code: 'UNASSIGNED_ITEMS',
                message: 'Masih ada item pada struk yang belum dibagi.',
                items: progress.remaining.map((r) => ({
                  index: r.index,
                  name: r.name,
                  qtyDiff: r.qty,
                  subtotal: r.subtotal,
                })),
                partial_summary: buildPartialSplitToolSummary(draft.merchant, progress),
              },
            };
          }
        }

        const split = calculateSplitBill({
          merchant: draft.merchant,
          items,
          grand_total: Number(draft.amount),
          mode,
          equal_count:
            typeof fnArgs.equal_count === 'number' ? fnArgs.equal_count : 2,
          people,
        });

        const persistedSplit =
          mode === 'by_item' && people.length > 0
            ? { ...split, draft_people: people }
            : split;
        const updatedDraft = await txService.updatePendingReceiptStatus(
          user.id,
          draft.id,
          'split_ready',
          persistedSplit
        );
        if (!updatedDraft) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              error: 'Draft struk sudah dikonfirmasi atau dibatalkan sebelumnya.',
            },
          };
        }

        const categories = await txService.getCategoriesByType(user.id, draft.type);
        const wallet = wallets.find((w) => w.id === draft.wallet_id) ?? wallets[0];
        const cat =
          categories.find((c) => c.id === draft.category_id) ?? categories[0];

        const html = formatSplitResultHtml({
          merchant: draft.merchant,
          occurredAt: draft.occurred_at,
          walletName: wallet?.name ?? 'Tunai',
          categoryIcon: cat?.icon ?? '📌',
          categoryName: cat?.name ?? 'Lainnya',
          split,
          timeZone,
        });

        const plainText = formatSplitReadyText({
          merchant: draft.merchant,
          occurredAt: draft.occurred_at,
          walletName: wallet?.name ?? 'Tunai',
          split,
          timeZone,
          includeConfirmPrompt: source !== 'web',
        });

        const splitBillPayload = buildSplitBillSharePayloadFromDraft({
          merchant: draft.merchant,
          occurredAt: draft.occurred_at,
          split,
          draftItems: draft.items_json ?? [],
          extraAmount: draft.extra_amount ?? undefined,
        });

        return {
          mutated: true,
          shortCircuit: {
            htmlText: html,
            plainText,
            replyMarkup: buildSplitResultKeyboard(draft.id),
            splitBillPayload,
          },
        };
      } catch (err) {
        if (err instanceof SplitBillValidationError) {
          return {
            responsePayload: {
              status: 'needs_clarification',
              code: err.code,
              message: err.message,
              items: err.items,
            },
          };
        }
        return {
          responsePayload: {
            status: 'error',
            message: err instanceof Error ? err.message : 'Gagal split bill.',
          },
        };
      }
    }

    case 'reconcile_wallet': {
      const reason =
        typeof fnArgs.reason === 'string' && fnArgs.reason.trim()
          ? fnArgs.reason.trim()
          : null;

      const targets: Array<{ wallet: WalletRecord; targetBalance: number }> = [];
      const rawAdjustments = Array.isArray(fnArgs.adjustments)
        ? (fnArgs.adjustments as Array<Record<string, unknown>>)
        : [];

      if (rawAdjustments.length > 0) {
        for (const adj of rawAdjustments) {
          const wName = String(adj.wallet_name || '');
          const matched = findWallet(wName);
          if (!matched) {
            return {
              responsePayload: {
                error: `Dompet "${wName}" tidak ditemukan.`,
              },
            };
          }
          const tBalCheck = validateActualBalance(Number(adj.target_balance));
          if (!tBalCheck.ok) {
            return {
              mutated: false,
              responsePayload: {
                ok: false,
                code: 'NEGATIVE_TARGET_BALANCE',
                error: `Saldo target untuk ${matched.name} tidak valid: ${tBalCheck.error}`,
              },
            };
          }
          if (tBalCheck.value > 0) {
            const amtCheck = validateAmountAgainstRawText(
              effectiveAmountText,
              tBalCheck.value,
              { hasReplyOrReceiptContext }
            );
            if (!amtCheck.ok) {
              return { mutated: false, responsePayload: amtCheck };
            }
          }
          targets.push({ wallet: matched, targetBalance: tBalCheck.value });
        }
      } else {
        const mode =
          fnArgs.mode === 'relative_add' || fnArgs.mode === 'relative_subtract'
            ? fnArgs.mode
            : 'absolute';
        const rawName = String(fnArgs.wallet_name || '').trim();
        const isAll =
          Boolean(fnArgs.all_wallets) ||
          /^(?:semua|all|seluruh|semua dompet|seluruh dompet)$/i.test(rawName);

        const computeTargetBalance = (
          currentBalance: number
        ): { ok: true; value: number } | { ok: false; code: string; error: string } => {
          if (mode === 'relative_add' || mode === 'relative_subtract') {
            const validatedDelta = validatePositiveRupiahAmount(
              fnArgs.amount ?? fnArgs.target_balance
            );
            if (validatedDelta === null) {
              return { ok: false, code: 'INVALID_AMOUNT', error: 'Nominal saldo tidak valid.' };
            }
            const amtCheck = validateAmountAgainstRawText(
              effectiveAmountText,
              validatedDelta,
              { hasReplyOrReceiptContext }
            );
            if (!amtCheck.ok) {
              return { ok: false, code: amtCheck.code, error: amtCheck.message };
            }
            const roundedDelta = reconcileAmountWithUserText(
              validatedDelta,
              effectiveAmountText
            );
            const projected =
              mode === 'relative_add'
                ? currentBalance + roundedDelta
                : currentBalance - roundedDelta;
            const projectedCheck = validateActualBalance(projected);
            if (!projectedCheck.ok) {
              return {
                ok: false,
                code: projected < 0 ? 'NEGATIVE_TARGET_BALANCE' : 'INVALID_AMOUNT',
                error:
                  projected < 0
                    ? `Saldo dompet tidak boleh menjadi negatif (${formatRupiah(projected)}). Minimal Rp0.`
                    : projectedCheck.error,
              };
            }
            return { ok: true, value: projectedCheck.value };
          }
          const tBalCheck = validateActualBalance(Number(fnArgs.target_balance ?? fnArgs.amount));
          if (!tBalCheck.ok) {
            return {
              ok: false,
              code: Number(fnArgs.target_balance ?? fnArgs.amount) < 0 ? 'NEGATIVE_TARGET_BALANCE' : 'INVALID_AMOUNT',
              error: tBalCheck.error,
            };
          }
          if (tBalCheck.value > 0) {
            const amtCheck = validateAmountAgainstRawText(
              effectiveAmountText,
              tBalCheck.value,
              { hasReplyOrReceiptContext }
            );
            if (!amtCheck.ok) {
              return { ok: false, code: amtCheck.code, error: amtCheck.message };
            }
            const reconciled = reconcileAmountWithUserText(
              tBalCheck.value,
              effectiveAmountText
            );
            const reconciledCheck = validateActualBalance(reconciled);
            if (!reconciledCheck.ok) {
              return { ok: false, code: 'INVALID_AMOUNT', error: reconciledCheck.error };
            }
            return { ok: true, value: reconciledCheck.value };
          }
          return { ok: true, value: tBalCheck.value };
        };

        if (isAll) {
          if (source === 'whatsapp' || source === 'telegram') {
            const blockedMsg =
              'Untuk keamanan, perubahan saldo semua dompet sekaligus hanya bisa dilakukan lewat menu Cocokkan Saldo di Web Monetra. Untuk satu dompet tertentu, sebutkan nama dompetnya ya.';
            return {
              mutated: false,
              responsePayload: {
                ok: false,
                code: 'ALL_WALLETS_RECONCILE_CHANNEL_BLOCKED',
                error: blockedMsg,
              },
              shortCircuit: {
                htmlText: `⚠️ ${escapeHtml(blockedMsg)}`,
                plainText: `⚠️ ${blockedMsg}`,
              },
            };
          }
          for (const w of wallets) {
            const targetBal = computeTargetBalance(w.current_balance);
            if (!targetBal.ok) {
              return {
                mutated: false,
                responsePayload: { ok: false, code: targetBal.code, error: targetBal.error },
              };
            }
            targets.push({ wallet: w, targetBalance: targetBal.value });
          }
        } else {
          const walletCheck = validateWalletSelection({
            rawUserText,
            llmWalletName: rawName,
            wallets,
            defaultWallet,
            contextualWalletText,
          });
          if (!walletCheck.ok) {
            return { mutated: false, responsePayload: walletCheck };
          }
          const wallet = walletCheck.wallet;
          const targetBal = computeTargetBalance(wallet.current_balance);
          if (!targetBal.ok) {
            return {
              mutated: false,
              responsePayload: { ok: false, code: targetBal.code, error: targetBal.error },
            };
          }
          targets.push({ wallet, targetBalance: targetBal.value });
        }
      }

      if (targets.length === 0) {
        return {
          responsePayload: { error: 'Tidak ada dompet aktif untuk disesuaikan.' },
        };
      }

      const supabase = txService.getClient();
      let proposal: Awaited<ReturnType<typeof createPendingBalanceAdjustment>>;
      try {
        proposal = await createPendingBalanceAdjustment({
          supabase,
          userId: user.id,
          targets,
          reason,
        });
      } catch (err) {
        if (err instanceof NegativeTargetBalanceError) {
          return {
            mutated: false,
            responsePayload: { ok: false, code: 'NEGATIVE_TARGET_BALANCE', error: err.message },
            shortCircuit: { htmlText: `⚠️ ${escapeHtml(err.message)}`, plainText: `⚠️ ${err.message}` },
          };
        }
        throw err;
      }

      if (proposal.kind === 'unchanged') {
        return {
          mutated: false,
          shortCircuit: {
            htmlText: proposal.htmlText,
            plainText: proposal.plainText,
          },
        };
      }

      return {
        mutated: false,
        shortCircuit: {
          htmlText: proposal.htmlText,
          plainText: proposal.plainText,
          replyMarkup:
            proposal.telegramMarkup ??
            buildTelegramBalanceAdjustmentKeyboard(proposal.record.id),
        },
      };
    }

    case 'settle_receivable': {
      const debtorNameArg = String(fnArgs.debtor_name || '').trim();
      if (!debtorNameArg || !matchesCounterpartyInContext(debtorNameArg, rawUserText, replyTargetContent)) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'COUNTERPARTY_NOT_IN_MESSAGE',
            error: `Nama pihak "${debtorNameArg || '(kosong)'}" tidak ditemukan secara eksplisit di pesan user. Tanyakan nama teman yang melunasi piutang sebelum mencatat pelunasan.`,
          },
        };
      }

      const rawWalletArg =
        typeof fnArgs.wallet_name === 'string' ? fnArgs.wallet_name.trim() : '';
      const walletCheck = validateWalletSelection({
        rawUserText,
        llmWalletName: rawWalletArg,
        wallets,
        defaultWallet,
        contextualWalletText,
      });
      if (!walletCheck.ok) {
        return { mutated: false, responsePayload: walletCheck };
      }
      const wallet = walletCheck.wallet;

      let rawAmount: number | null = null;
      if (fnArgs.amount !== undefined && fnArgs.amount !== null && fnArgs.amount !== '') {
        const validated = validatePositiveRupiahAmount(fnArgs.amount);
        if (validated === null) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'INVALID_AMOUNT',
              error: 'Nominal pelunasan harus berupa bilangan bulat positif.',
            },
          };
        }
        const reconciled = reconcileAmountWithUserText(validated, rawUserText);
        const amtCheck = validateAmountAgainstRawText(rawUserText, reconciled, {
          hasReplyOrReceiptContext,
        });
        if (!amtCheck.ok) {
          return { mutated: false, responsePayload: amtCheck };
        }
        rawAmount = reconciled;
      }

      const supabaseClient =
        typeof txService.getSupabaseClient === 'function'
          ? txService.getSupabaseClient()
          : typeof txService.getClient === 'function'
            ? txService.getClient()
            : null;

      if (wallet && supabaseClient && typeof supabaseClient.from === 'function') {
        try {
          const debtRes = await settleDebtByCounterparty(supabaseClient, user.id, {
            counterpartyQuery: String(fnArgs.debtor_name || ''),
            direction: 'receivable',
            amount: rawAmount,
            walletId: wallet.id,
            walletName: wallet.name,
            idempotencyKey: externalMessageId,
          });

          if (debtRes.ok) {
            const statusText = debtRes.isFullyPaid
              ? 'Lunas sepenuhnya 🎉'
              : `Masih ada sisa ${formatRupiah(debtRes.remainingTotalAfter)}`;
            const html = [
              debtRes.isFullyPaid
                ? '✅ <b>Pelunasan Tagihan Teman (Lunas)</b>'
                : '✅ <b>Cicilan Tagihan Teman Tercatat</b>',
              '',
              `• Nama: <b>${escapeHtml(debtRes.counterpartyName)}</b>`,
              `• Nominal diterima: <b>+${escapeHtml(formatRupiah(debtRes.paidAmount))}</b>`,
              `• Dompet: ${escapeHtml(debtRes.walletName)}`,
              `• Saldo terbaru: <b>${escapeHtml(formatRupiah(debtRes.updatedWalletBalance))}</b>`,
              `• Sisa tagihan: <b>${escapeHtml(formatRupiah(debtRes.remainingTotalAfter))}</b>`,
              `• Status: ${escapeHtml(statusText)}`,
            ].join('\n');
            const plain = [
              debtRes.isFullyPaid
                ? '✅ **Pelunasan Tagihan Teman (Lunas)**'
                : '✅ **Cicilan Tagihan Teman Tercatat**',
              '',
              `• Nama: **${debtRes.counterpartyName}**`,
              `• Nominal diterima: **+${formatRupiah(debtRes.paidAmount)}**`,
              `• Dompet: ${debtRes.walletName}`,
              `• Saldo terbaru: **${formatRupiah(debtRes.updatedWalletBalance)}**`,
              `• Sisa tagihan: **${formatRupiah(debtRes.remainingTotalAfter)}**`,
              `• Status: ${statusText}`,
            ].join('\n');
            return { mutated: true, shortCircuit: { htmlText: html, plainText: plain } };
          }

          if (debtRes.code !== 'NOT_FOUND') {
            return {
              mutated: false,
              shortCircuit: {
                htmlText: `⚠️ ${escapeHtml(debtRes.message)}`,
                plainText: `⚠️ ${debtRes.message}`,
              },
            };
          }
        } catch (err) {
          if (err instanceof InsufficientBalanceError) {
            return buildInsufficientBalanceOutcome(err.details);
          }
          if (err instanceof WalletArchivedError) {
            return buildWalletArchivedOutcome(err);
          }
          const msg = err instanceof Error ? err.message : '';
          if (!/does not exist|relation .*debts/i.test(msg)) {
            throw err;
          }
        }
      }

      const res = await txService.settleReceivable({
        userId: user.id,
        debtorQuery: String(fnArgs.debtor_name || ''),
        amount: rawAmount,
        walletId: rawWalletArg && wallet ? wallet.id : null,
        externalMessageId,
      });

      const html = formatSettleReceivableHtml(res);
      return {
        mutated: Boolean(res.settled),
        shortCircuit: {
          htmlText: html,
          plainText: res.settled
            ? `Pelunasan piutang ${res.debtor_name} ${formatRupiah(res.paid_amount ?? 0)} ke ${res.wallet_name}.`
            : res.message ?? 'Piutang tidak ditemukan.',
        },
      };
    }

    case 'record_quick_talangan': {
      const walletCheck = validateWalletSelection({
        rawUserText,
        llmWalletName: String(fnArgs.wallet_name || ''),
        wallets,
        defaultWallet,
      });
      if (!walletCheck.ok) {
        return { responsePayload: walletCheck };
      }
      const wallet = walletCheck.wallet;
      const validatedAmount = validatePositiveRupiahAmount(fnArgs.amount);
      const debtorName = String(fnArgs.debtor_name || '').trim();
      if (validatedAmount === null || !debtorName) {
        return {
          responsePayload: {
            ok: false,
            error: 'Nama teman dan nominal talangan (bilangan bulat positif) wajib diisi.',
          },
        };
      }
      const amountCheck = validateAmountAgainstRawText(
        rawUserText,
        validatedAmount,
        { hasReplyOrReceiptContext }
      );
      if (!amountCheck.ok) {
        return { responsePayload: amountCheck };
      }
      const amount = reconcileAmountWithUserText(validatedAmount, rawUserText);
      if (wallet.current_balance < amount) {
        return buildInsufficientBalanceOutcome({
          walletName: wallet.name,
          currentBalance: wallet.current_balance,
          requiredAmount: amount,
          shortfall: amount - Math.max(0, wallet.current_balance),
          operation: 'outflow',
        });
      }
      const desc = String(fnArgs.description || 'Talangan').trim() || 'Talangan';
      let res: Awaited<ReturnType<TransactionService['recordQuickTalangan']>>;
      try {
        res = await txService.recordQuickTalangan({
          userId: user.id,
          walletId: wallet.id,
          debtorName,
          amount,
          description: desc,
          source: 'telegram',
          externalMessageId,
        });
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        throw err;
      }

      if (res.duplicate) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            duplicate: true,
            message: 'Talangan ini sudah tercatat sebelumnya (duplikat dicegah).',
          },
        };
      }

      const html = [
        '🤝 <b>Talangan Teman Tercatat</b>',
        '',
        `• Teman: <b>${escapeHtml(res.debtor_name ?? debtorName)}</b>`,
        `• Keterangan: ${escapeHtml(res.description ?? desc)}`,
        `• Nominal: <b>${escapeHtml(formatRupiah(res.amount ?? amount))}</b>`,
        `• Dari dompet: ${escapeHtml(res.wallet_name ?? wallet.name)} (sisa <b>${escapeHtml(formatRupiah(res.wallet_balance ?? 0))}</b>)`,
        `• Total saldo dompet: <b>${escapeHtml(formatRupiah(res.total_balance ?? 0))}</b>`,
        '',
        '<i>ℹ️ Ketik <b>/piutang</b> atau "lunas nama" saat teman sudah membayar.</i>',
      ].join('\n');
      const plain = [
        '🤝 **Talangan Teman Tercatat**',
        '',
        `• Teman: **${res.debtor_name ?? debtorName}**`,
        `• Keterangan: ${res.description ?? desc}`,
        `• Nominal: **${formatRupiah(res.amount ?? amount)}**`,
        `• Dari dompet: ${res.wallet_name ?? wallet.name} (sisa **${formatRupiah(res.wallet_balance ?? 0)}**)`,
        `• Total saldo dompet: **${formatRupiah(res.total_balance ?? 0)}**`,
        '',
        '_ℹ️ Ketik **/piutang** atau "lunas nama" saat teman sudah membayar._',
      ].join('\n');

      return {
        mutated: true,
        shortCircuit: {
          htmlText: html,
          plainText: plain,
        },
      };
    }

    case 'query_financial_data': {
      try {
        const summary = await txService.queryFinancialData(user.id, {
          period: fnArgs.period as
            | 'today'
            | 'this_week'
            | 'last_week'
            | 'this_month'
            | 'last_month'
            | 'custom'
            | undefined,
          start_date: fnArgs.start_date as string | undefined,
          end_date: fnArgs.end_date as string | undefined,
          category_name: fnArgs.category_name as string | undefined,
          wallet_name: fnArgs.wallet_name as string | undefined,
          search_keyword: fnArgs.search_keyword as string | undefined,
          limit: typeof fnArgs.limit === 'number' ? fnArgs.limit : 10,
        });
        return { mutated: false, responsePayload: summary };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : '';
        if (rawErr.startsWith('INVALID_CUSTOM_DATE:')) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              error: 'INVALID_CUSTOM_DATE',
              message: rawErr.replace('INVALID_CUSTOM_DATE:', '').trim(),
            },
          };
        }
        console.error('[tool] query_financial_data failed:', rawErr.slice(0, 160));
        const safeMsg =
          'Gagal membaca ringkasan transaksi saat ini. Silakan coba beberapa saat lagi.';
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'QUERY_FINANCIAL_DATA_FAILED',
            message: safeMsg,
          },
          shortCircuit: {
            htmlText: `⚠️ ${escapeHtml(safeMsg)}`,
            plainText: `⚠️ ${safeMsg}`,
          },
        };
      }
    }

    case 'cancel_pending_receipt': {
      const draftId = String(fnArgs.draft_id || activeDraft?.id || '').trim();
      if (!draftId || !isUuidLike(draftId)) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'INVALID_DRAFT_ID',
            message: 'Draft struk aktif tidak ditemukan atau ID tidak valid.',
          },
        };
      }
      const cancelled = await txService.cancelPendingReceipt(user.id, draftId);
      if (!cancelled) {
        const msg = 'Ringkasan struk tidak ditemukan atau sudah diproses sebelumnya.';
        return {
          mutated: false,
          responsePayload: { ok: false, error: 'DRAFT_NOT_FOUND', message: msg },
          shortCircuit: {
            htmlText: `ℹ️ ${escapeHtml(msg)}`,
            plainText: `ℹ️ ${msg}`,
          },
        };
      }
      return {
        mutated: true,
        shortCircuit: {
          htmlText: '❌ Pencatatan struk dibatalkan. Saldo dompet tidak berubah.',
          plainText: '❌ Pencatatan struk dibatalkan. Saldo dompet tidak berubah.',
        },
      };
    }

    case 'set_category_budget': {
      const rawCat = String(fnArgs.category ?? '');
      const validatedLimit = validatePositiveRupiahAmount(fnArgs.monthly_limit);
      const matchedCat = EXPENSE_CATEGORIES.find(
        (c) => c.toLowerCase() === rawCat.trim().toLowerCase()
      );
      if (!matchedCat) {
        return {
          mutated: false,
          responsePayload: {
            error: `Kategori tidak valid. Pilih dari: ${EXPENSE_CATEGORIES.join(', ')}`,
          },
        };
      }
      if (validatedLimit === null) {
        return {
          mutated: false,
          responsePayload: { error: 'Nominal budget harus bilangan bulat lebih dari 0.' },
        };
      }
      const budgetAmountCheck = validateAmountAgainstRawText(rawUserText, validatedLimit, {
        hasReplyOrReceiptContext,
      });
      if (!budgetAmountCheck.ok) {
        return { mutated: false, responsePayload: budgetAmountCheck };
      }
      const limit = reconcileAmountWithUserText(validatedLimit, rawUserText);
      const saved = await upsertCategoryBudget(
        txService.getSupabaseClient(),
        user.id,
        matchedCat,
        limit
      );
      return {
        mutated: true,
        shortCircuit: {
          htmlText: `✅ Batas pengeluaran bulanan <b>${escapeHtml(saved.category)}</b> diatur ke <b>${escapeHtml(formatRupiah(saved.monthlyLimit))}</b>.`,
          plainText: `✅ Batas pengeluaran bulanan **${saved.category}** diatur ke **${formatRupiah(saved.monthlyLimit)}**.`,
        },
      };
    }

    case 'get_budget_status': {
      const month =
        typeof fnArgs.month === 'string' && fnArgs.month.trim()
          ? fnArgs.month.trim()
          : undefined;
      const dashboard = await getWebDashboard(
        txService.getSupabaseClient(),
        user.id,
        month
      );
      const payload = {
        month: dashboard.month,
        budgets: dashboard.budgets,
      };
      if (dashboard.budgets.length === 0) {
        const emptyPlain = `Belum ada batas anggaran kategori yang diatur untuk bulan ${dashboard.month}.`;
        return {
          mutated: false,
          responsePayload: payload,
          shortCircuit: {
            htmlText: escapeHtml(emptyPlain),
            plainText: emptyPlain,
          },
        };
      }
      const statusBadge = (s: string) =>
        s === 'exceeded' ? '🚨 Lewat' : s === 'warning' ? '⚠️ Hampir habis' : '✅ Aman';
      const plainLines = dashboard.budgets.map(
        (b) =>
          `• **${b.category}**: ${formatRupiah(b.spent)} / ${formatRupiah(b.monthlyLimit)} (**${b.percentage}%** — ${statusBadge(b.status)}, sisa ${formatRupiah(b.remaining)})`
      );
      const htmlLines = dashboard.budgets.map(
        (b) =>
          `• <b>${escapeHtml(b.category)}</b>: ${escapeHtml(formatRupiah(b.spent))} / ${escapeHtml(formatRupiah(b.monthlyLimit))} (<b>${b.percentage}%</b> — ${escapeHtml(statusBadge(b.status))}, sisa ${escapeHtml(formatRupiah(b.remaining))})`
      );
      return {
        mutated: false,
        responsePayload: payload,
        shortCircuit: {
          plainText: [`📊 **Status Anggaran ${dashboard.month}**`, '', ...plainLines].join('\n'),
          htmlText: [`📊 <b>Status Anggaran ${escapeHtml(dashboard.month)}</b>`, '', ...htmlLines].join('\n'),
        },
      };
    }

    case 'record_debt': {
      const direction =
        fnArgs.direction === 'payable' ? 'payable' : 'receivable';
      const counterpartyName = String(fnArgs.counterparty_name ?? '').trim();
      const validatedDebtAmount = validatePositiveRupiahAmount(fnArgs.total_amount);
      const dueDate =
        typeof fnArgs.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fnArgs.due_date.trim())
          ? fnArgs.due_date.trim()
          : null;
      const affectsWallet = Boolean(fnArgs.affects_wallet);
      const rawWalletArg =
        typeof fnArgs.wallet_name === 'string' ? fnArgs.wallet_name.trim() : '';

      if (!counterpartyName || validatedDebtAmount === null) {
        return {
          mutated: false,
          responsePayload: {
            error: 'Nama pihak dan nominal utang/piutang harus diisi dengan benar.',
          },
        };
      }
      const debtAmountCheck = validateAmountAgainstRawText(rawUserText, validatedDebtAmount, {
        hasReplyOrReceiptContext,
      });
      if (!debtAmountCheck.ok) {
        return { mutated: false, responsePayload: debtAmountCheck };
      }
      const totalAmount = reconcileAmountWithUserText(validatedDebtAmount, rawUserText);

      if (affectsWallet && !rawWalletArg) {
        return {
          mutated: false,
          responsePayload: {
            needs_clarification: true,
            available_wallets: wallets.map((w) => w.name),
            message:
              direction === 'receivable'
                ? `Tanyakan singkat ke ${userNickname}: uang ${formatRupiah(totalAmount)} itu diambil dari dompet mana (biar saldo dompetnya langsung disesuaikan), atau cuma catat piutang tanpa potong saldo?`
                : `Tanyakan singkat ke ${userNickname}: uang pinjaman ${formatRupiah(totalAmount)} itu masuk ke dompet mana, atau tidak masuk dompet (utang non-kas)?`,
          },
        };
      }

      let resolvedWallet: WalletRecord | null = null;
      if (rawWalletArg) {
        if (affectsWallet) {
          const walletCheck = validateWalletSelection({
            rawUserText,
            llmWalletName: rawWalletArg,
            wallets,
            defaultWallet,
            contextualWalletText,
          });
          if (!walletCheck.ok) {
            return { mutated: false, responsePayload: walletCheck };
          }
          resolvedWallet = walletCheck.wallet;
        } else {
          resolvedWallet = findWallet(rawWalletArg);
        }
      }

      const baseNote = typeof fnArgs.note === 'string' ? fnArgs.note.trim() : '';
      const note =
        resolvedWallet && !baseNote.toLowerCase().includes(resolvedWallet.name.toLowerCase())
          ? `${baseNote ? `${baseNote} ` : ''}[Dompet: ${resolvedWallet.name}]`
          : baseNote || null;

      // Near-duplicate & recent-correction guard (10-minute window):
      // Prevents "wisnu hutang ke saya 6 juta" -> "dia hutang, saya tf melalui bca" from creating 2 rows.
      const recentActiveDebts = await listActiveDebtsSafe(txService, user.id, direction);
      const normCounterparty = normalizeCounterpartyName(counterpartyName);
      const isCorrectionMsg = DEBT_CORRECTION_CUE_REGEX.test(rawUserText);
      const recentMatching = recentActiveDebts
        .filter((d) => {
          if (normalizeCounterpartyName(d.counterpartyName) !== normCounterparty) {
            return false;
          }
          const createdMs = Date.parse(d.createdAt);
          if (Number.isNaN(createdMs)) return false;
          const ageMs = now.getTime() - createdMs;
          if (ageMs < -60_000 || ageMs > RECENT_DEBT_WINDOW_MS) return false;
          return d.totalAmount === totalAmount || isCorrectionMsg;
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const recentCandidate = recentMatching[0] ?? null;
      if (recentCandidate) {
        // Smart auto-upgrade: recent non-wallet debt (paid_amount = 0) gets updated with wallet instead of duplicating
        if (
          recentCandidate.paidAmount === 0 &&
          !recentCandidate.affectsWallet &&
          affectsWallet &&
          resolvedWallet
        ) {
          if (
            direction === 'receivable' &&
            resolvedWallet.current_balance < totalAmount
          ) {
            return buildInsufficientBalanceOutcome({
              walletName: resolvedWallet.name,
              currentBalance: resolvedWallet.current_balance,
              requiredAmount: totalAmount,
              shortfall: totalAmount - Math.max(0, resolvedWallet.current_balance),
              operation: 'debt',
            });
          }
          try {
            const { debt: updated, updatedWallet: updatedWal } = await updateDebt(
              txService.getSupabaseClient(),
              user.id,
              recentCandidate.id,
              {
                totalAmount,
                affectsWallet: true,
                sourceWalletId: resolvedWallet.id,
                note: note ?? recentCandidate.note ?? `[Dompet: ${resolvedWallet.name}]`,
                ...(dueDate ? { dueDate } : {}),
              }
            );

            const label = direction === 'payable' ? 'Utang' : 'Piutang';
            const balDetail = updatedWal
              ? direction === 'receivable'
                ? ` (saldo ${updatedWal.name} berkurang ${formatRupiah(updated.totalAmount)} → sisa ${formatRupiah(updatedWal.balance)})`
                : ` (saldo ${updatedWal.name} bertambah ${formatRupiah(updated.totalAmount)} → menjadi ${formatRupiah(updatedWal.balance)})`
              : '';

            return {
              mutated: true,
              shortCircuit: {
                htmlText: `📒 Catatan <b>${label} ${escapeHtml(updated.counterpartyName)}</b> sebesar <b>${escapeHtml(formatRupiah(updated.totalAmount))}</b> diperbarui memakai dompet <b>${escapeHtml(resolvedWallet.name)}</b>${escapeHtml(balDetail)}.`,
                plainText: `Catatan ${label} ${updated.counterpartyName} ${formatRupiah(updated.totalAmount)} diperbarui memakai dompet ${resolvedWallet.name}${balDetail}.`,
                replyMarkup: buildDebtCancelKeyboard(updated.id),
              },
            };
          } catch (err) {
            if (err instanceof InsufficientBalanceError) {
              return buildInsufficientBalanceOutcome(err.details);
            }
            if (err instanceof WalletArchivedError) {
              return buildWalletArchivedOutcome(err);
            }
            throw err;
          }
        }

        // Exact duplicate within 10 minutes -> refuse creating a 2nd identical row
        if (
          recentCandidate.totalAmount === totalAmount &&
          recentCandidate.affectsWallet === affectsWallet &&
          (!affectsWallet || recentCandidate.sourceWalletId === (resolvedWallet?.id ?? null))
        ) {
          return {
            responsePayload: {
              ok: false,
              code: 'DUPLICATE_DEBT_DETECTED',
              existingDebtId: recentCandidate.id,
              message: `Catatan ${direction === 'payable' ? 'utang' : 'piutang'} ${recentCandidate.counterpartyName} sebesar ${formatRupiah(recentCandidate.totalAmount)} baru saja tercatat beberapa menit lalu. Gunakan update_debt jika ingin mengubah detailnya, atau delete_debt jika ingin membatalkannya.`,
            },
          };
        }
      }

      if (
        affectsWallet &&
        resolvedWallet &&
        direction === 'receivable' &&
        resolvedWallet.current_balance < totalAmount
      ) {
        return buildInsufficientBalanceOutcome({
          walletName: resolvedWallet.name,
          currentBalance: resolvedWallet.current_balance,
          requiredAmount: totalAmount,
          shortfall: totalAmount - Math.max(0, resolvedWallet.current_balance),
          operation: 'debt',
        });
      }

      let created: DebtItem;
      let updatedWallet: Awaited<ReturnType<typeof createDebt>>['updatedWallet'];
      try {
        const res = await createDebt(txService.getSupabaseClient(), user.id, {
          direction,
          counterpartyName,
          totalAmount,
          dueDate,
          note,
          affectsWallet,
          walletId: affectsWallet && resolvedWallet ? resolvedWallet.id : null,
        });
        created = res.debt;
        updatedWallet = res.updatedWallet;
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        throw err;
      }

      const label = direction === 'payable' ? 'Utang' : 'Piutang';
      const dueLabel = created.dueDate ? ` (jatuh tempo ${created.dueDate})` : '';
      let balanceNote = '';
      if (affectsWallet && updatedWallet) {
        if (direction === 'receivable') {
          balanceNote = `\n\n• Saldo ${updatedWallet.name} berkurang ${formatRupiah(created.totalAmount)} → sisa **${formatRupiah(updatedWallet.balance)}**\n• Tidak dihitung sebagai pengeluaran.`;
        } else {
          balanceNote = `\n\n• Saldo ${updatedWallet.name} bertambah ${formatRupiah(created.totalAmount)} → menjadi **${formatRupiah(updatedWallet.balance)}**\n• Tidak dihitung sebagai pemasukan.`;
        }
      } else {
        balanceNote = '\n\n• Saldo dompet tidak berubah.';
      }
      const balanceNoteHtml =
        affectsWallet && updatedWallet
          ? direction === 'receivable'
            ? `\n\n• Saldo ${escapeHtml(updatedWallet.name)} berkurang ${escapeHtml(formatRupiah(created.totalAmount))} → sisa <b>${escapeHtml(formatRupiah(updatedWallet.balance))}</b>\n• Tidak dihitung sebagai pengeluaran.`
            : `\n\n• Saldo ${escapeHtml(updatedWallet.name)} bertambah ${escapeHtml(formatRupiah(created.totalAmount))} → menjadi <b>${escapeHtml(formatRupiah(updatedWallet.balance))}</b>\n• Tidak dihitung sebagai pemasukan.`
          : '\n\n• Saldo dompet tidak berubah.';

      return {
        mutated: true,
        shortCircuit: {
          htmlText: `📒 <b>${label} ${escapeHtml(created.counterpartyName)}</b> sebesar <b>${escapeHtml(formatRupiah(created.totalAmount))}</b>${escapeHtml(dueLabel)} tercatat.${balanceNoteHtml}`,
          plainText: `📒 **${label} ${created.counterpartyName}** sebesar **${formatRupiah(created.totalAmount)}**${dueLabel} tercatat.${balanceNote}`,
          replyMarkup: buildDebtCancelKeyboard(created.id),
        },
      };
    }

    case 'update_debt': {
      const personName = String(
        fnArgs.personName ?? fnArgs.counterparty_name ?? ''
      ).trim();
      const rawDebtId =
        typeof fnArgs.debtId === 'string' && fnArgs.debtId.trim()
          ? fnArgs.debtId.trim()
          : null;
      const debtIdArg = rawDebtId && isUuidLike(rawDebtId) ? rawDebtId : null;

      if (
        !DEBT_CORRECTION_CUE_REGEX.test(rawUserText) &&
        !UPDATE_DEBT_ACTION_INTENT_REGEX.test(rawUserText)
      ) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'UNCONFIRMED_MUTATION_INTENT',
            error:
              'Pesan user tidak memuat niat eksplisit untuk mengubah catatan utang/piutang. Tanyakan konfirmasi ke user terlebih dahulu.',
          },
        };
      }

      const hasPronounRef = /\b(?:dia|itu|tadi|barusan|pinjamannya|utangnya|hutangnya|piutangnya)\b/i.test(
        rawUserText
      );
      if (
        personName &&
        !debtIdArg &&
        !hasPronounRef &&
        !matchesCounterpartyInContext(personName, rawUserText, replyTargetContent)
      ) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'COUNTERPARTY_NOT_IN_MESSAGE',
            error: `Nama pihak "${personName}" tidak disebut secara eksplisit di pesan user. Konfirmasi dulu catatan utang/piutang siapa yang ingin diubah.`,
          },
        };
      }
      const rawWalletArg = String(
        fnArgs.walletName ?? fnArgs.wallet ?? ''
      ).trim();
      const hasAffectsArg =
        fnArgs.affectsWallet !== undefined && fnArgs.affectsWallet !== null;
      const affectsWalletArg = hasAffectsArg
        ? fnArgs.affectsWallet === true || fnArgs.affectsWallet === 'true'
        : undefined;
      const noteArg =
        typeof fnArgs.note === 'string' ? fnArgs.note.trim() : undefined;
      const dueDateArg =
        typeof fnArgs.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fnArgs.dueDate.trim())
          ? fnArgs.dueDate.trim()
          : fnArgs.dueDate === null
            ? null
            : undefined;
      let rawAmount: number | undefined;
      if (fnArgs.amount !== undefined && fnArgs.amount !== null && fnArgs.amount !== '') {
        const validated = validatePositiveRupiahAmount(fnArgs.amount);
        if (validated === null) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              error: 'Nominal baru harus berupa bilangan bulat lebih dari 0.',
            },
          };
        }
        const amountCheck = validateAmountAgainstRawText(rawUserText, validated, {
          hasReplyOrReceiptContext,
        });
        if (!amountCheck.ok) {
          return { mutated: false, responsePayload: amountCheck };
        }
        rawAmount = reconcileAmountWithUserText(validated, rawUserText);
      }

      let resolvedWallet: WalletRecord | null = null;
      if (rawWalletArg) {
        resolvedWallet = findWallet(rawWalletArg);
        if (!resolvedWallet) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              error: `Dompet "${rawWalletArg}" tidak ditemukan. Pilihan dompet aktif: ${wallets.map((w) => w.name).join(', ')}.`,
            },
          };
        }
      }

      const activeDebts = await listActiveDebtsSafe(txService, user.id, 'all');
      const normTarget = normalizeCounterpartyName(personName);
      let candidates: DebtItem[] = [];
      if (debtIdArg) {
        candidates = activeDebts.filter((d) => d.id === debtIdArg);
      } else if (normTarget.length >= 2) {
        const exact = activeDebts.filter(
          (d) => normalizeCounterpartyName(d.counterpartyName) === normTarget
        );
        candidates =
          exact.length > 0
            ? exact
            : activeDebts.filter((d) =>
                normalizeCounterpartyName(d.counterpartyName).includes(normTarget)
              );
      } else if (normTarget.length > 0) {
        candidates = activeDebts.filter(
          (d) => normalizeCounterpartyName(d.counterpartyName) === normTarget
        );
      }

      if (candidates.length === 0) {
        return {
          responsePayload: {
            ok: false,
            error: `Tidak ditemukan catatan utang/piutang aktif atas nama "${personName || debtIdArg}".`,
          },
        };
      }

      if (candidates.length > 1) {
        return {
          responsePayload: {
            ok: false,
            needs_clarification: true,
            code: 'MULTIPLE_ACTIVE_DEBTS',
            candidates: formatDebtCandidatesForClarification(candidates, wallets),
            message: `Ditemukan ${candidates.length} catatan pinjaman aktif untuk "${personName}". Tampilkan daftar bernomor ke ${userNickname} (beserta nominal, dompet/catatan, dan status cicilan) lalu tanyakan baris mana yang ingin diubah.`,
          },
        };
      }

      const target = candidates[0];
      const nextAffectsWallet =
        affectsWalletArg !== undefined
          ? affectsWalletArg
          : resolvedWallet
            ? true
            : undefined;

      if (nextAffectsWallet === true && !resolvedWallet && !target.sourceWalletId) {
        return {
          responsePayload: {
            ok: false,
            needs_clarification: true,
            available_wallets: wallets.map((w) => w.name),
            message: `Tanyakan singkat ke ${userNickname}: dompet mana yang dipakai untuk catatan ${target.counterpartyName}?`,
          },
        };
      }

      const mergedNote =
        noteArg !== undefined
          ? resolvedWallet && !noteArg.toLowerCase().includes(resolvedWallet.name.toLowerCase())
            ? `${noteArg ? `${noteArg} ` : ''}[Dompet: ${resolvedWallet.name}]`
            : noteArg
          : resolvedWallet
            ? target.note && target.note.toLowerCase().includes(resolvedWallet.name.toLowerCase())
              ? target.note
              : `${target.note ? `${target.note} ` : ''}[Dompet: ${resolvedWallet.name}]`
            : undefined;

      try {
        const { debt: updated, updatedWallet } = await updateDebt(
          txService.getSupabaseClient(),
          user.id,
          target.id,
          {
            ...(rawAmount !== undefined ? { totalAmount: rawAmount } : {}),
            ...(dueDateArg !== undefined ? { dueDate: dueDateArg } : {}),
            ...(mergedNote !== undefined ? { note: mergedNote } : {}),
            ...(hasAffectsArg || resolvedWallet
              ? {
                  affectsWallet: nextAffectsWallet,
                  sourceWalletId:
                    nextAffectsWallet === false
                      ? null
                      : resolvedWallet?.id ?? target.sourceWalletId ?? null,
                }
              : {}),
          }
        );

        const label = updated.direction === 'payable' ? 'Utang' : 'Piutang';
        let walletNote = '';
        if (updated.affectsWallet && updatedWallet) {
          walletNote =
            updated.direction === 'receivable'
              ? ` memakai dompet ${updatedWallet.name} (saldo ${updatedWallet.name} sekarang ${formatRupiah(updatedWallet.balance)})`
              : ` masuk ke dompet ${updatedWallet.name} (saldo ${updatedWallet.name} sekarang ${formatRupiah(updatedWallet.balance)})`;
        } else if (!updated.affectsWallet && updatedWallet) {
          walletNote = ` menjadi non-kas (saldo ${updatedWallet.name} dikembalikan menjadi ${formatRupiah(updatedWallet.balance)})`;
        }

        return {
          mutated: true,
          shortCircuit: {
            htmlText: `✅ Catatan <b>${label} ${escapeHtml(updated.counterpartyName)}</b> sebesar <b>${escapeHtml(formatRupiah(updated.totalAmount))}</b> berhasil diperbarui${escapeHtml(walletNote)}.`,
            plainText: `Catatan ${label} ${updated.counterpartyName} ${formatRupiah(updated.totalAmount)} berhasil diperbarui${walletNote}.`,
            replyMarkup: buildDebtCancelKeyboard(updated.id),
          },
        };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'DEBT_HAS_PAYMENTS') {
          const errText = `Dompet pinjaman ${target.counterpartyName} tidak bisa diubah karena sudah memiliki pembayaran/cicilan (${formatRupiah(target.paidAmount)} dari ${formatRupiah(target.totalAmount)}).`;
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'DEBT_HAS_PAYMENTS',
              error: errText,
            },
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(errText)}`,
              plainText: `⚠️ ${errText}`,
            },
          };
        }
        if (msg === 'TOTAL_BELOW_PAID') {
          const errText = `Nominal baru tidak boleh lebih kecil dari jumlah yang sudah dibayar (${formatRupiah(target.paidAmount)}).`;
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'TOTAL_BELOW_PAID',
              error: errText,
            },
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(errText)}`,
              plainText: `⚠️ ${errText}`,
            },
          };
        }
        if (msg === 'SPLIT_BILL_WALLET_LOCKED') {
          const errText = `Piutang split-bill ${target.counterpartyName} sudah terpotong di transaksi talangan awal sehingga dompetnya tidak bisa diaktifkan ganda.`;
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'SPLIT_BILL_WALLET_LOCKED',
              error: errText,
            },
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(errText)}`,
              plainText: `⚠️ ${errText}`,
            },
          };
        }
        throw err;
      }
    }

    case 'delete_debt': {
      const personName = String(
        fnArgs.personName ?? fnArgs.counterparty_name ?? ''
      ).trim();
      const debtIdArg =
        typeof fnArgs.debtId === 'string' && fnArgs.debtId.trim()
          ? fnArgs.debtId.trim()
          : null;
      const noteKeyword =
        typeof fnArgs.noteKeyword === 'string' && fnArgs.noteKeyword.trim()
          ? fnArgs.noteKeyword.trim().toLowerCase()
          : null;

      if (!personName && !debtIdArg) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'Sebutkan nama pihak (personName) atau debtId yang ingin dihapus.',
          },
        };
      }

      if (!DELETE_ACTION_INTENT_REGEX.test(rawUserText)) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'UNCONFIRMED_DELETE_INTENT',
            error:
              'Pesan user tidak memuat perintah eksplisit untuk menghapus/membatalkan catatan pinjaman. Jangan hapus tanpa konfirmasi langsung dari user.',
          },
        };
      }

      if (
        personName &&
        !debtIdArg &&
        !matchesCounterpartyInContext(personName, rawUserText, replyTargetContent)
      ) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'COUNTERPARTY_NOT_IN_MESSAGE',
            error: `Nama pihak "${personName}" tidak ditemukan di pesan user. Tanyakan nama catatan pinjaman yang ingin dihapus.`,
          },
        };
      }

      const activeDebts = await listActiveDebtsSafe(txService, user.id, 'all');
      const normTarget = normalizeCounterpartyName(personName);
      let candidates: DebtItem[] = [];
      if (debtIdArg) {
        candidates = activeDebts.filter((d) => d.id === debtIdArg);
      } else if (normTarget.length >= 2) {
        const exact = activeDebts.filter(
          (d) => normalizeCounterpartyName(d.counterpartyName) === normTarget
        );
        candidates =
          exact.length > 0
            ? exact
            : activeDebts.filter((d) =>
                normalizeCounterpartyName(d.counterpartyName).includes(normTarget)
              );
      } else if (normTarget.length > 0) {
        candidates = activeDebts.filter(
          (d) => normalizeCounterpartyName(d.counterpartyName) === normTarget
        );
      }

      if (candidates.length > 1 && noteKeyword) {
        const walletNameMap = new Map(wallets.map((w) => [w.id, w.name.toLowerCase()]));
        const narrowed = candidates.filter((d) => {
          const noteLower = (d.note ?? '').toLowerCase();
          const walletLower = d.sourceWalletId
            ? walletNameMap.get(d.sourceWalletId) ?? ''
            : 'non-kas';
          return (
            noteLower.includes(noteKeyword) ||
            walletLower.includes(noteKeyword) ||
            (noteKeyword.includes('non-kas') && !d.affectsWallet) ||
            (noteKeyword.includes('tanpa') && !d.affectsWallet)
          );
        });
        if (narrowed.length > 0) {
          candidates = narrowed;
        }
      }

      if (candidates.length === 0) {
        return {
          responsePayload: {
            ok: false,
            error: `Tidak ditemukan catatan utang/piutang aktif atas nama "${personName || debtIdArg}". Database tidak berubah.`,
          },
        };
      }

      if (candidates.length > 1) {
        return {
          responsePayload: {
            ok: false,
            needs_clarification: true,
            code: 'MULTIPLE_ACTIVE_DEBTS',
            candidates: formatDebtCandidatesForClarification(candidates, wallets),
            message: `Ditemukan ${candidates.length} catatan pinjaman aktif untuk "${personName}". DILARANG menghapus sebelum ${userNickname} memilih. Tampilkan daftar bernomor (nominal, dompet/non-kas, catatan, cicilan) dan tanyakan baris mana yang ingin dihapus.`,
          },
        };
      }

      const target = candidates[0];
      try {
        const delRes = await deleteDebt(
          txService.getSupabaseClient(),
          user.id,
          target.id
        );
        if (!delRes.deleted) {
          return {
            responsePayload: {
              ok: false,
              error: `Catatan pinjaman ${target.counterpartyName} tidak ditemukan atau sudah terhapus sebelumnya.`,
            },
          };
        }

        const label = target.direction === 'payable' ? 'Utang' : 'Piutang';
        const walletRestore = delRes.updatedWallet
          ? ` Saldo ${delRes.updatedWallet.name} dikembalikan menjadi ${formatRupiah(delRes.updatedWallet.balance)}.`
          : ' Saldo dompet tidak berubah.';

        return {
          mutated: true,
          shortCircuit: {
            htmlText: `🗑️ Catatan <b>${label} ${escapeHtml(target.counterpartyName)}</b> sebesar <b>${escapeHtml(formatRupiah(target.totalAmount))}</b> berhasil dihapus.${escapeHtml(walletRestore)}`,
            plainText: `Catatan ${label} ${target.counterpartyName} ${formatRupiah(target.totalAmount)} berhasil dihapus.${walletRestore}`,
          },
        };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'DEBT_HAS_PAYMENTS') {
          const errText = `Pinjaman ${target.counterpartyName} (${formatRupiah(target.totalAmount)}) sudah memiliki cicilan/pembayaran sebesar ${formatRupiah(target.paidAmount)} sehingga tidak dapat dihapus langsung. Sisa saat ini ${formatRupiah(target.remainingAmount)}.`;
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'DEBT_HAS_PAYMENTS',
              error: errText,
            },
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(errText)}`,
              plainText: `⚠️ ${errText}`,
            },
          };
        }
        if (msg === 'TALANGAN_DELETE_UNSUPPORTED') {
          const errText = `Tagihan talangan/split bill untuk ${target.counterpartyName} (${formatRupiah(target.totalAmount)}) tidak dapat dihapus langsung karena dananya sudah keluar dari dompet. Tandai lunas saat dana sudah dikembalikan.`;
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'TALANGAN_DELETE_UNSUPPORTED',
              error: errText,
            },
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(errText)}`,
              plainText: `⚠️ ${errText}`,
            },
          };
        }
        throw err;
      }
    }

    case 'pay_debt': {
      const counterpartyName = String(fnArgs.counterparty_name ?? '').trim();
      if (
        !counterpartyName ||
        !matchesCounterpartyInContext(counterpartyName, rawUserText, replyTargetContent)
      ) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'COUNTERPARTY_NOT_IN_MESSAGE',
            error: `Nama pihak "${counterpartyName || '(kosong)'}" tidak disebut secara eksplisit di pesan user. Tanyakan nama orang dan nominal pembayaran terlebih dahulu.`,
          },
        };
      }

      const dirFilter =
        fnArgs.direction === 'payable' || fnArgs.direction === 'receivable'
          ? fnArgs.direction
          : 'all';

      const rawWalletArg =
        typeof fnArgs.wallet_name === 'string' ? fnArgs.wallet_name.trim() : '';
      const walletCheck = validateWalletSelection({
        rawUserText,
        llmWalletName: rawWalletArg,
        wallets,
        defaultWallet,
        contextualWalletText,
      });
      if (!walletCheck.ok) {
        return { mutated: false, responsePayload: walletCheck };
      }
      const wallet = walletCheck.wallet;

      let requestedAmount: number | null = null;
      if (fnArgs.amount !== undefined && fnArgs.amount !== null && fnArgs.amount !== '') {
        const validated = validatePositiveRupiahAmount(fnArgs.amount);
        if (validated === null) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'INVALID_AMOUNT',
              error: 'Nominal pembayaran harus berupa bilangan bulat positif.',
            },
          };
        }
        const reconciled = reconcileAmountWithUserText(validated, rawUserText);
        const amtCheck = validateAmountAgainstRawText(rawUserText, reconciled, {
          hasReplyOrReceiptContext,
        });
        if (!amtCheck.ok) {
          return { mutated: false, responsePayload: amtCheck };
        }
        requestedAmount = reconciled;
      }

      try {
        const payRes = await settleDebtByCounterparty(
          txService.getSupabaseClient(),
          user.id,
          {
            counterpartyQuery: counterpartyName,
            direction: dirFilter,
            amount: requestedAmount,
            walletId: wallet.id,
            walletName: wallet.name,
            note: typeof fnArgs.note === 'string' ? fnArgs.note : null,
            idempotencyKey: externalMessageId,
          }
        );

        if (!payRes.ok) {
          return {
            mutated: false,
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(payRes.message)}`,
              plainText: `⚠️ ${payRes.message}`,
            },
          };
        }

        const isReceivable = payRes.direction === 'receivable';
        const sign = isReceivable ? '+' : '-';
        const titlePlain = isReceivable
          ? payRes.isFullyPaid
            ? '✅ Pelunasan Tagihan Teman (Lunas)'
            : '✅ Cicilan Tagihan Teman Tercatat'
          : payRes.isFullyPaid
            ? '✅ Pelunasan Utang (Lunas)'
            : '✅ Cicilan Utang Tercatat';
        const statusText = payRes.isFullyPaid
          ? 'Lunas sepenuhnya 🎉'
          : `Masih ada sisa ${formatRupiah(payRes.remainingTotalAfter)}`;

        const htmlText = [
          `<b>${escapeHtml(titlePlain)}</b>`,
          '',
          `• Nama: <b>${escapeHtml(payRes.counterpartyName)}</b>`,
          `• Nominal dibayar: <b>${sign}${escapeHtml(formatRupiah(payRes.paidAmount))}</b>`,
          `• Dompet: ${escapeHtml(payRes.walletName)}`,
          `• Saldo terbaru: <b>${escapeHtml(formatRupiah(payRes.updatedWalletBalance))}</b>`,
          `• Sisa pinjaman: <b>${escapeHtml(formatRupiah(payRes.remainingTotalAfter))}</b>`,
          `• Status: ${escapeHtml(statusText)}`,
        ].join('\n');

        const plainText = [
          `**${titlePlain}**`,
          '',
          `• Nama: **${payRes.counterpartyName}**`,
          `• Nominal dibayar: **${sign}${formatRupiah(payRes.paidAmount)}**`,
          `• Dompet: ${payRes.walletName}`,
          `• Saldo terbaru: **${formatRupiah(payRes.updatedWalletBalance)}**`,
          `• Sisa pinjaman: **${formatRupiah(payRes.remainingTotalAfter)}**`,
          `• Status: ${statusText}`,
        ].join('\n');

        return {
          mutated: true,
          shortCircuit: {
            htmlText,
            plainText,
          },
        };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        const msg = err instanceof Error ? err.message : 'Gagal mencatat pembayaran.';
        return { responsePayload: { error: msg } };
      }
    }

    case 'prepare_wallet_reconciliation': {
      const requestedWalletName =
        typeof fnArgs.walletName === 'string'
          ? fnArgs.walletName.trim()
          : typeof fnArgs.wallet_name === 'string'
            ? fnArgs.wallet_name.trim()
            : '';

      if (!requestedWalletName) {
        return {
          responsePayload: {
            ok: false,
            code: 'UNKNOWN_WALLET',
            message:
              'Nama dompet belum disebutkan. Tanyakan ke user dompet mana yang ingin dicocokkan saldonya.',
            availableWallets: wallets.map((w) => w.name),
          },
        };
      }

      const walletCheck = validateWalletSelection({
        rawUserText,
        llmWalletName: requestedWalletName,
        wallets,
        defaultWallet,
      });

      if (!walletCheck.ok) {
        return { responsePayload: walletCheck };
      }

      const rawActual =
        fnArgs.actualBalance !== undefined
          ? Number(fnArgs.actualBalance)
          : fnArgs.actual_balance !== undefined
            ? Number(fnArgs.actual_balance)
            : Number.NaN;

      const balanceCheck = validateActualBalance(rawActual);
      if (!balanceCheck.ok) {
        return {
          responsePayload: {
            ok: false,
            code: 'INVALID_AMOUNT',
            message: balanceCheck.error,
          },
        };
      }

      const actualBalance = balanceCheck.value;
      if (actualBalance > 0) {
        const amtCheck = validateAmountAgainstRawText(
          rawUserText,
          actualBalance,
          { hasReplyOrReceiptContext }
        );
        if (!amtCheck.ok) {
          return { responsePayload: amtCheck };
        }
      } else if (
        actualBalance === 0 &&
        !/\b(0|nol|kosong|habis|nihil)\b/i.test(rawUserText)
      ) {
        return {
          responsePayload: {
            ok: false,
            code: 'AMOUNT_MISMATCH',
            message:
              'Angka saldo 0 tidak ditemukan secara eksplisit di pesan user. Minta konfirmasi saldo nyata yang benar.',
          },
        };
      }

      const wallet = walletCheck.wallet;
      const recordedBalance = Number(wallet.current_balance ?? 0);
      const delta = actualBalance - recordedBalance;
      const note =
        typeof fnArgs.note === 'string' && fnArgs.note.trim()
          ? fnArgs.note.trim()
          : null;

      // Read-only lookup: fetch last_reconciled_at & up to 5 recent transactions since checkpoint
      let lastReconciledAt: string | null = wallet.last_reconciled_at ?? null;
      let recentTransactions: ReconciliationPreviewPayload['recentTransactions'] = [];

      const supabaseClient =
        typeof txService.getSupabaseClient === 'function'
          ? txService.getSupabaseClient()
          : typeof txService.getClient === 'function'
            ? txService.getClient()
            : null;

      if (supabaseClient && typeof supabaseClient.from === 'function') {
        try {
          const { data: wRow } = await supabaseClient
            .from('wallets')
            .select('last_reconciled_at')
            .eq('id', wallet.id)
            .eq('user_id', user.id)
            .maybeSingle();
          if (wRow && 'last_reconciled_at' in wRow) {
            lastReconciledAt =
              (wRow as { last_reconciled_at?: string | null }).last_reconciled_at ??
              null;
          }
        } catch {
          // Non-fatal if test mock doesn't stub wallets.last_reconciled_at
        }

        try {
          let txQuery = supabaseClient
            .from('transactions')
            .select('id, type, amount, description, transaction_date, categories(name)')
            .eq('user_id', user.id)
            .eq('wallet_id', wallet.id)
            .is('deleted_at', null)
            .order('transaction_date', { ascending: false })
            .limit(5);

          if (lastReconciledAt) {
            txQuery = txQuery.gte('transaction_date', lastReconciledAt);
          }

          const { data: txRows } = await txQuery;
          if (Array.isArray(txRows)) {
            recentTransactions = (
              txRows as Array<{
                id: string;
                type: string;
                amount: number;
                description: string;
                transaction_date: string;
                categories?: { name?: string } | Array<{ name?: string }> | null;
              }>
            ).map((r) => {
              const catObj = Array.isArray(r.categories)
                ? r.categories[0]
                : r.categories;
              return {
                id: String(r.id),
                type: String(r.type),
                amount: Number(r.amount ?? 0),
                description: String(r.description ?? ''),
                categoryName: String(catObj?.name ?? 'Lainnya'),
                transactionDate: String(r.transaction_date),
              };
            });
          }
        } catch {
          // Non-fatal if test mock doesn't stub recent transactions
        }
      }

      const signedDeltaStr =
        delta > 0
          ? `+${formatRupiah(delta)}`
          : delta < 0
            ? `-${formatRupiah(Math.abs(delta))}`
            : 'Rp0 (Cocok!)';

      const plainText =
        delta === 0
          ? `✅ Saldo **${wallet.name}** sudah cocok (**${formatRupiah(actualBalance)}**).\n\nTekan tombol di bawah untuk menyimpan tanda pencocokan saldo.`
          : `🔍 **Pratinjau Cocokkan Saldo ${wallet.name}**\n\n• Saldo tercatat: ${formatRupiah(recordedBalance)}\n• Saldo nyata: **${formatRupiah(actualBalance)}**\n• Selisih: **${signedDeltaStr}**\n\nPilih cara penyelesaian pada kartu di bawah (saldo belum berubah sebelum Anda konfirmasi).`;

      const htmlText =
        delta === 0
          ? `✅ Saldo <b>${escapeHtml(wallet.name)}</b> sudah cocok (<b>${escapeHtml(formatRupiah(actualBalance))}</b>).\n\nTekan tombol di bawah untuk menyimpan tanda pencocokan saldo.`
          : `🔍 <b>Pratinjau Cocokkan Saldo ${escapeHtml(wallet.name)}</b>\n\n• Saldo tercatat: ${escapeHtml(formatRupiah(recordedBalance))}\n• Saldo nyata: <b>${escapeHtml(formatRupiah(actualBalance))}</b>\n• Selisih: <code>${escapeHtml(signedDeltaStr)}</code>\n\nPilih cara penyelesaian pada kartu di bawah (saldo belum berubah sebelum Anda konfirmasi).`;

      const reconciliationPreview: ReconciliationPreviewPayload = {
        accountId: wallet.id,
        accountName: wallet.name,
        recordedBalance,
        actualBalance,
        delta,
        lastReconciledAt,
        note,
        recentTransactions,
      };

      return {
        mutated: false,
        shortCircuit: {
          htmlText,
          plainText,
          reconciliationPreview,
        },
      };
    }

    case 'update_transaction': {
      const loadRecentPool = async (): Promise<RecentContextTransactionItem[]> => {
        if (recentTransactions && recentTransactions.length > 0) {
          return recentTransactions;
        }
        if (typeof txService.getRecentTransactionsForContext === 'function') {
          try {
            return await txService.getRecentTransactionsForContext(user.id, 8, 1);
          } catch {
            return [];
          }
        }
        return [];
      };

      const rawTxId =
        typeof fnArgs.transaction_id === 'string'
          ? fnArgs.transaction_id.trim()
          : '';

      const recentPool = await loadRecentPool();
      let existing: Awaited<ReturnType<TransactionService['getTransactionDetail']>> =
        null;

      if (replyTargetTxId && (!rawTxId || rawTxId === replyTargetTxId)) {
        try {
          existing = await txService.getTransactionDetail(user.id, replyTargetTxId);
        } catch {
          existing = null;
        }
      }

      if (!existing && rawTxId && (isUuidLike(rawTxId) || recentPool.some((r) => r.id === rawTxId))) {
        try {
          existing = await txService.getTransactionDetail(user.id, rawTxId);
        } catch {
          existing = null;
        }
      }

      if (!existing && replyTargetTxId) {
        try {
          existing = await txService.getTransactionDetail(user.id, replyTargetTxId);
        } catch {
          existing = null;
        }
      }

      if (!existing) {
        const candidates = findCorrectionCandidateTransactions({
          rawUserText,
          proposedDescription:
            typeof fnArgs.description === 'string' ? fnArgs.description : '',
          proposedAmount:
            typeof fnArgs.amount === 'number' ? fnArgs.amount : undefined,
          recentTransactions: recentPool,
          wallets,
          maxAgeMinutes: 30,
          now,
        });

        if (candidates.length === 1) {
          try {
            existing = await txService.getTransactionDetail(user.id, candidates[0].id);
          } catch {
            existing = null;
          }
        } else if (candidates.length > 1) {
          const compactCandidates = candidates.map((c) => ({
            id: c.id,
            description: c.description,
            amount: c.amount,
            wallet_name: c.walletName,
            transaction_date: c.transactionDate,
          }));
          return {
            responsePayload: {
              ok: false,
              error: 'AMBIGUOUS_TARGET',
              needs_clarification: true,
              candidates: compactCandidates,
              candidateTransactions: candidates,
              message: `Ditemukan ${candidates.length} transaksi baru yang mirip. Tanyakan ke ${userNickname} transaksi mana yang ingin diubah.`,
            },
          };
        }
      }

      if (!existing) {
        return {
          responsePayload: {
            ok: false,
            error: 'TX_NOT_FOUND',
            message: rawTxId
              ? `Transaksi target ("${rawTxId}") tidak ditemukan atau sudah dihapus.`
              : 'Transaksi target tidak ditemukan dalam 30 menit terakhir.',
          },
        };
      }

      if (existing.type !== 'expense' && existing.type !== 'income') {
        return {
          responsePayload: {
            ok: false,
            error:
              'Hanya transaksi pengeluaran atau pemasukan yang bisa dikoreksi dompet atau nominalnya via chat.',
          },
        };
      }

      const nextType: 'expense' | 'income' =
        fnArgs.type === 'income' || fnArgs.type === 'expense'
          ? fnArgs.type
          : existing.type;

      const rawWalletArg =
        typeof fnArgs.wallet_name === 'string'
          ? fnArgs.wallet_name.trim()
          : typeof fnArgs.walletName === 'string'
            ? fnArgs.walletName.trim()
            : typeof fnArgs.wallet_slug === 'string'
              ? fnArgs.wallet_slug.trim()
              : typeof fnArgs.walletSlug === 'string'
                ? fnArgs.walletSlug.trim()
                : '';

      let nextWallet =
        wallets.find((w) => w.id === existing.wallet_id) ?? null;
      if (rawWalletArg) {
        const matchedWallet = matchWalletStrictly(rawWalletArg, wallets);
        if (!matchedWallet) {
          return {
            responsePayload: {
              ok: false,
              code: 'UNKNOWN_WALLET',
              llmWallet: rawWalletArg,
              validWallets: wallets.map((w) => w.name),
              message: `Dompet "${rawWalletArg}" tidak ditemukan. Pilihan dompet aktif: ${wallets.map((w) => w.name).join(', ')}.`,
            },
          };
        }
        nextWallet = matchedWallet;
      }

      if (!nextWallet) {
        return {
          responsePayload: {
            ok: false,
            error: 'Dompet transaksi tidak ditemukan di daftar dompet aktif.',
          },
        };
      }

      let nextAmount = Math.round(Number(existing.amount));
      if (fnArgs.amount !== undefined && fnArgs.amount !== null) {
        const validatedAmt = validatePositiveRupiahAmount(fnArgs.amount);
        if (validatedAmt === null) {
          return {
            responsePayload: {
              ok: false,
              error: 'Nominal transaksi baru harus bilangan bulat positif (>= Rp1).',
            },
          };
        }
        if (validatedAmt !== nextAmount) {
          const hasExplicitRawNumbers =
            extractNumericCandidatesFromText(rawUserText).extractedNumbers.length > 0;
          const amtCheck = validateAmountAgainstRawText(
            rawUserText,
            validatedAmt,
            {
              hasReplyOrReceiptContext: hasExplicitRawNumbers
                ? false
                : hasReplyOrReceiptContext,
            }
          );
          if (!amtCheck.ok) {
            return { responsePayload: amtCheck };
          }
          nextAmount = reconcileAmountWithUserText(validatedAmt, rawUserText);
        }
      }

      const nextDescription =
        typeof fnArgs.description === 'string' && fnArgs.description.trim()
          ? fnArgs.description.trim()
          : existing.description;

      const rawCategory =
        typeof fnArgs.category === 'string' && fnArgs.category.trim()
          ? fnArgs.category.trim()
          : typeof fnArgs.category_name === 'string' && fnArgs.category_name.trim()
            ? fnArgs.category_name.trim()
            : null;

      const prevWalletName =
        existing.wallet_name ||
        wallets.find((w) => w.id === existing.wallet_id)?.name ||
        'Dompet';
      let nextCategoryId: string | null = existing.category_id;
      let nextCategoryName = existing.category_name || 'Lainnya';
      let nextCategoryIcon = existing.category_icon || '📌';

      if (rawCategory) {
        const catCheck = validateCategoryForType(nextType, rawCategory);
        if (!catCheck.ok) {
          return { responsePayload: catCheck };
        }
        const resolvedCat = await txService.resolveCategory(
          user.id,
          nextType,
          catCheck.category,
          nextDescription
        );
        nextCategoryId = resolvedCat.id;
        nextCategoryName = resolvedCat.name;
        nextCategoryIcon = resolvedCat.icon;
      } else if (nextType !== existing.type) {
        const resolvedCat = await txService.resolveCategory(
          user.id,
          nextType,
          null,
          nextDescription
        );
        nextCategoryId = resolvedCat.id;
        nextCategoryName = resolvedCat.name;
        nextCategoryIcon = resolvedCat.icon;
      }

      const prevWalletRecord = wallets.find((w) => w.id === existing.wallet_id);
      if (prevWalletRecord) {
        if (existing.wallet_id === nextWallet.id) {
          const oldSigned =
            existing.type === 'expense'
              ? -Math.round(Number(existing.amount))
              : existing.type === 'income'
                ? Math.round(Number(existing.amount))
                : 0;
          const newSigned =
            nextType === 'expense'
              ? -nextAmount
              : nextType === 'income'
                ? nextAmount
                : 0;
          const delta = newSigned - oldSigned;
          if (delta < 0) {
            const projected = Math.round(prevWalletRecord.current_balance) + delta;
            if (projected < 0) {
              const shortfall = Math.abs(projected);
              return buildInsufficientBalanceOutcome({
                walletName: prevWalletRecord.name,
                currentBalance: Math.max(0, Math.round(prevWalletRecord.current_balance)),
                requiredAmount:
                  Math.max(0, Math.round(prevWalletRecord.current_balance)) + shortfall,
                shortfall,
                operation:
                  nextType === 'expense' && existing.type === 'expense'
                    ? 'outflow'
                    : 'reversal',
              });
            }
          }
        } else {
          if (existing.type === 'income') {
            const prevProjected =
              Math.round(prevWalletRecord.current_balance) -
              Math.round(Number(existing.amount));
            if (prevProjected < 0) {
              const shortfall = Math.abs(prevProjected);
              return buildInsufficientBalanceOutcome({
                walletName: prevWalletRecord.name,
                currentBalance: Math.max(0, Math.round(prevWalletRecord.current_balance)),
                requiredAmount: Math.round(Number(existing.amount)),
                shortfall,
                operation: 'reversal',
              });
            }
          }
          if (nextType === 'expense') {
            const nextProjected = Math.round(nextWallet.current_balance) - nextAmount;
            if (nextProjected < 0) {
              const shortfall = Math.abs(nextProjected);
              return buildInsufficientBalanceOutcome({
                walletName: nextWallet.name,
                currentBalance: Math.max(0, Math.round(nextWallet.current_balance)),
                requiredAmount: nextAmount,
                shortfall,
                operation: 'outflow',
              });
            }
          }
        }
      }

      let updateRes: Awaited<ReturnType<TransactionService['updateTransactionAtomic']>>;
      try {
        updateRes = await txService.updateTransactionAtomic({
          userId: user.id,
          txId: existing.id,
          description: nextDescription,
          amount: nextAmount,
          type: nextType,
          categoryId: nextCategoryId,
          walletId: nextWallet.id,
          transactionDate: existing.transaction_date,
        });
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'UPDATE_TRANSACTION_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Gagal memperbarui transaksi di database.',
          },
        };
      }

      const rawUpdatedWallets = Array.isArray(updateRes.updatedWallets)
        ? updateRes.updatedWallets
        : [];
      const walletChanged = existing.wallet_id !== nextWallet.id;
      const amountChanged = Math.round(existing.amount) !== nextAmount;
      const descChanged = existing.description !== nextDescription;
      const catChanged = existing.category_id !== nextCategoryId;

      const changePartsPlain: string[] = [];
      const changePartsHtml: string[] = [];
      if (walletChanged) {
        changePartsPlain.push(
          `dompet diubah dari **${prevWalletName}** ke **${nextWallet.name}**`
        );
        changePartsHtml.push(
          `dompet diubah dari <b>${escapeHtml(prevWalletName)}</b> ke <b>${escapeHtml(nextWallet.name)}</b>`
        );
      }
      if (amountChanged) {
        changePartsPlain.push(
          `nominal diubah dari **${formatRupiah(existing.amount)}** ke **${formatRupiah(nextAmount)}**`
        );
        changePartsHtml.push(
          `nominal diubah dari <b>${escapeHtml(formatRupiah(existing.amount))}</b> ke <b>${escapeHtml(formatRupiah(nextAmount))}</b>`
        );
      }
      if (descChanged) {
        changePartsPlain.push(`item diubah menjadi **${nextDescription}**`);
        changePartsHtml.push(`item diubah menjadi <b>${escapeHtml(nextDescription)}</b>`);
      }
      if (catChanged) {
        changePartsPlain.push(
          `kategori diubah menjadi **${nextCategoryIcon} ${nextCategoryName}**`
        );
        changePartsHtml.push(
          `kategori diubah menjadi <b>${escapeHtml(nextCategoryIcon)} ${escapeHtml(nextCategoryName)}</b>`
        );
      }

      const relevantWalletIds = new Set<string>([existing.wallet_id, nextWallet.id]);
      const displayWallets = rawUpdatedWallets.filter((w) =>
        relevantWalletIds.has(w.id)
      );
      const walletsForLines =
        displayWallets.length > 0 ? displayWallets : rawUpdatedWallets;

      const refundClause = walletChanged
        ? `saldo ${prevWalletName} dikembalikan, tidak dicatat ganda`
        : 'tidak dicatat ganda';
      const refundClauseHtml = walletChanged
        ? `saldo ${escapeHtml(prevWalletName)} dikembalikan, tidak dicatat ganda`
        : 'tidak dicatat ganda';

      const changeSummaryPlain =
        changePartsPlain.length > 0
          ? `${changePartsPlain.join(', ')} (${refundClause})`
          : `tetap di dompet **${nextWallet.name}** (tidak dicatat ganda)`;
      const changeSummaryHtml =
        changePartsHtml.length > 0
          ? `${changePartsHtml.join(', ')} (${refundClauseHtml})`
          : `tetap di dompet <b>${escapeHtml(nextWallet.name)}</b> (tidak dicatat ganda)`;

      const balanceLinesPlain = walletsForLines.map((w) => {
        const bal = Number(
          w.balance ?? (w as unknown as { current_balance?: number }).current_balance ?? 0
        );
        return `• Saldo ${w.name}: **${formatRupiah(bal)}**`;
      });
      const balanceLinesHtml = walletsForLines.map((w) => {
        const bal = Number(
          w.balance ?? (w as unknown as { current_balance?: number }).current_balance ?? 0
        );
        return `• Saldo ${escapeHtml(w.name)}: <b>${escapeHtml(formatRupiah(bal))}</b>`;
      });

      const plainText = [
        `✅ Transaksi **${nextDescription} ${formatRupiah(nextAmount)}** berhasil diperbarui (${changeSummaryPlain}).`,
        '',
        ...balanceLinesPlain,
      ].join('\n');

      const htmlText = [
        `✅ Transaksi <b>${escapeHtml(nextDescription)} ${escapeHtml(formatRupiah(nextAmount))}</b> berhasil diperbarui (${changeSummaryHtml}).`,
        '',
        ...balanceLinesHtml,
      ].join('\n');

      return {
        mutated: true,
        shortCircuit: {
          htmlText,
          plainText,
          replyMarkup: buildTransactionQuickEditKeyboard(existing.id),
          txMeta: {
            transactionId: existing.id,
            type: nextType,
            amount: nextAmount,
            description: nextDescription,
            categoryId: nextCategoryId ?? '',
            categoryName: nextCategoryName,
            walletId: nextWallet.id,
            walletName: nextWallet.name,
            transactionDate: existing.transaction_date,
            usedDefaultWallet: false,
          },
        },
      };
    }

    case 'delete_transaction': {
      if (!DELETE_ACTION_INTENT_REGEX.test(rawUserText)) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'UNCONFIRMED_DELETE_INTENT',
            error:
              'Pesan user tidak memuat perintah eksplisit untuk menghapus/membatalkan transaksi. Jangan hapus transaksi tanpa permintaan langsung dari user.',
          },
        };
      }

      const targetTxId =
        typeof fnArgs.transaction_id === 'string'
          ? fnArgs.transaction_id.trim()
          : '';
      if (!targetTxId || !isUuidLike(targetTxId)) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'transaction_id UUID yang valid wajib diisi untuk menghapus transaksi.',
          },
        };
      }

      try {
        const existing = await txService.getTransactionDetail(user.id, targetTxId);
        if (!existing) {
          return {
            responsePayload: {
              ok: false,
              error: `Transaksi dengan id "${targetTxId}" tidak ditemukan atau sudah dihapus.`,
            },
          };
        }

        const txWallet = wallets.find((w) => w.id === existing.wallet_id);
        if (
          txWallet &&
          existing.type === 'income' &&
          Math.round(txWallet.current_balance) < Math.round(Number(existing.amount))
        ) {
          const currentBal = Math.max(0, Math.round(txWallet.current_balance));
          const reqAmt = Math.round(Number(existing.amount));
          return buildInsufficientBalanceOutcome({
            walletName: txWallet.name,
            currentBalance: currentBal,
            requiredAmount: reqAmt,
            shortfall: reqAmt - currentBal,
            operation: 'reversal',
          });
        }

        const delRes = await txService.deleteTransactionAtomic(user.id, existing.id);
        if (!delRes.deleted) {
          return {
            responsePayload: {
              ok: false,
              error: 'Transaksi tidak ditemukan atau sudah dihapus sebelumnya.',
            },
          };
        }

        const walletSummary = (delRes.updatedWallets ?? [])
          .filter((w) => w.id === existing.wallet_id)
          .map((w) => {
            const bal = Number(
              w.balance ?? (w as unknown as { current_balance?: number }).current_balance ?? 0
            );
            return `• Saldo ${w.name}: **${formatRupiah(bal)}**`;
          })
          .join('\n');
        const walletSummaryHtml = (delRes.updatedWallets ?? [])
          .filter((w) => w.id === existing.wallet_id)
          .map((w) => {
            const bal = Number(
              w.balance ?? (w as unknown as { current_balance?: number }).current_balance ?? 0
            );
            return `• Saldo ${escapeHtml(w.name)}: <b>${escapeHtml(formatRupiah(bal))}</b>`;
          })
          .join('\n');
        const suffixPlain = walletSummary ? `\n\n${walletSummary}` : '';
        const suffixHtml = walletSummaryHtml ? `\n\n${walletSummaryHtml}` : '';

        return {
          mutated: true,
          shortCircuit: {
            htmlText: `↩️ Transaksi <b>${escapeHtml(existing.description)} (${escapeHtml(formatRupiah(existing.amount))})</b> berhasil dibatalkan.${suffixHtml}`,
            plainText: `↩️ Transaksi **${existing.description} (${formatRupiah(existing.amount)})** berhasil dibatalkan.${suffixPlain}`,
          },
        };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'DELETE_TRANSACTION_FAILED',
            message:
              err instanceof Error ? err.message : 'Gagal membatalkan transaksi.',
          },
        };
      }
    }

    case 'list_recurring_bills': {
      const supabase =
        typeof txService.getSupabaseClient === 'function'
          ? txService.getSupabaseClient()
          : typeof txService.getClient === 'function'
            ? txService.getClient()
            : null;
      const activeOnly = fnArgs.active_only !== false;

      let bills: RecurringBillItem[] = [];
      let dueThisMonthTotal = 0;
      let dueThisMonthCount = 0;

      if (supabase && typeof supabase.from === 'function') {
        try {
          const res = await listRecurringBills(supabase, user.id, {
            activeOnly,
            now,
          });
          bills = res.bills;
          dueThisMonthTotal = res.summary.dueThisMonthTotal;
          dueThisMonthCount = res.summary.dueThisMonthCount;
        } catch {
          bills = activeRecurringBills ?? [];
        }
      } else {
        bills = activeRecurringBills ?? [];
      }

      if (bills.length === 0) {
        const emptyText =
          'Belum ada tagihan rutin yang aktif.\n\nAnda dapat menambahkannya melalui tab Riwayat -> Tagihan.';
        return {
          mutated: false,
          responsePayload: { ok: true, bills: [], dueThisMonthTotal: 0 },
          shortCircuit: {
            htmlText: escapeHtml(emptyText),
            plainText: emptyText,
          },
        };
      }

      const plainLines = [
        '📅 **Daftar Tagihan Rutin**',
        '',
        ...bills.map((b, idx) => {
          const walletSuffix = b.defaultWalletName ? ` • ${b.defaultWalletName}` : '';
          const pausedSuffix = b.isActive ? '' : ' [Dijeda]';
          return `${idx + 1}. **${b.name}** — ${formatRupiah(b.amount)} (${b.cycleLabel}, ${b.dueStatusLabel} / ${formatIndonesianDateYmd(b.nextDueDate)}${walletSuffix})${pausedSuffix}`;
        }),
      ];
      const htmlLines = [
        '📅 <b>Daftar Tagihan Rutin</b>',
        '',
        ...bills.map((b, idx) => {
          const walletSuffix = b.defaultWalletName
            ? ` • ${escapeHtml(b.defaultWalletName)}`
            : '';
          const pausedSuffix = b.isActive ? '' : ' [Dijeda]';
          return `${idx + 1}. <b>${escapeHtml(b.name)}</b> — ${escapeHtml(formatRupiah(b.amount))} (${escapeHtml(b.cycleLabel)}, ${escapeHtml(b.dueStatusLabel)} / ${escapeHtml(formatIndonesianDateYmd(b.nextDueDate))}${walletSuffix})${pausedSuffix}`;
        }),
      ];

      if (dueThisMonthCount > 0) {
        plainLines.push(
          '',
          `Total komitmen bulan ini (${dueThisMonthCount} tagihan): **${formatRupiah(dueThisMonthTotal)}**`
        );
        htmlLines.push(
          '',
          `Total komitmen bulan ini (${dueThisMonthCount} tagihan): <b>${escapeHtml(formatRupiah(dueThisMonthTotal))}</b>`
        );
      }

      return {
        mutated: false,
        responsePayload: {
          ok: true,
          bills: bills.map((b) => ({
            id: b.id,
            name: b.name,
            amount: b.amount,
            nextDueDate: b.nextDueDate,
            cycleLabel: b.cycleLabel,
            dueStatusLabel: b.dueStatusLabel,
            defaultWalletName: b.defaultWalletName,
          })),
          dueThisMonthCount,
          dueThisMonthTotal,
        },
        shortCircuit: {
          htmlText: htmlLines.join('\n'),
          plainText: plainLines.join('\n'),
        },
      };
    }

    case 'pay_recurring_bill': {
      const supabase =
        typeof txService.getSupabaseClient === 'function'
          ? txService.getSupabaseClient()
          : typeof txService.getClient === 'function'
            ? txService.getClient()
            : null;
      let liveBills = activeRecurringBills;
      if (!liveBills && supabase && typeof supabase.from === 'function') {
        try {
          const res = await listRecurringBills(supabase, user.id, {
            activeOnly: true,
            now,
          });
          liveBills = res.bills;
        } catch {
          liveBills = [];
        }
      }
      const activeBills = (liveBills ?? []).filter((b) => b.isActive);

      // Strict anti-ambiguity guardrail: NEVER allow blind payment on generic "sudah bayar"
      const targetRes = resolveRecurringBillTargetForPayment({
        rawUserText,
        replyTargetContent,
        replyTargetCreatedAt,
        activeBills,
        now,
      });

      if (targetRes.status !== 'resolved') {
        const clarification = buildRecurringBillClarificationMessage(
          targetRes.candidates
        );
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'RECURRING_BILL_CLARIFICATION_REQUIRED',
            candidates: targetRes.candidates.map((b) => ({
              id: b.id,
              name: b.name,
              amount: b.amount,
              nextDueDate: b.nextDueDate,
              dueStatusLabel: b.dueStatusLabel,
            })),
          },
          shortCircuit: {
            htmlText: clarification.htmlText,
            plainText: clarification.plainText,
          },
        };
      }

      const targetBill = targetRes.bill;
      const activeWallets = wallets.filter((w) => !w.is_archived);
      const rawWalletArg =
        typeof fnArgs.wallet_name === 'string' ? fnArgs.wallet_name.trim() : '';
      const rawWalletMentions = extractExplicitWalletMentions(
        rawUserText,
        activeWallets
      );
      const contextWalletMentions =
        contextualWalletText && contextualWalletText.trim()
          ? extractExplicitWalletMentions(contextualWalletText, activeWallets)
          : { matchedWallets: [] as WalletRecord[], explicitUnknownHint: null };

      const explicitUnknownHint =
        rawWalletMentions.explicitUnknownHint ??
        contextWalletMentions.explicitUnknownHint;
      if (explicitUnknownHint && rawWalletMentions.matchedWallets.length === 0) {
        const validList = activeWallets.map((w) => w.name).join(', ');
        const msg = `Dompet "${explicitUnknownHint}" tidak ditemukan di daftar dompet aktif Anda.\n\n**Dompet aktif:**\n${validList}`;
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'UNKNOWN_WALLET',
            expectedWallet: explicitUnknownHint,
            validWallets: activeWallets.map((w) => w.name),
            message: msg,
          },
          shortCircuit: {
            htmlText: escapeHtml(msg).replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>'),
            plainText: msg,
          },
        };
      }

      const validatedExplicitWallets =
        rawWalletMentions.matchedWallets.length > 0
          ? rawWalletMentions.matchedWallets
          : contextWalletMentions.matchedWallets.length === 1
            ? contextWalletMentions.matchedWallets
            : [];

      let chosenWallet: WalletRecord | null = null;
      if (validatedExplicitWallets.length === 1) {
        chosenWallet = validatedExplicitWallets[0];
      } else if (validatedExplicitWallets.length > 1) {
        chosenWallet = null;
      } else if (rawWalletArg) {
        // Reject unverified LLM wallet guesses unless they match bill's own configured defaultWallet
        const matchedLlm = matchWalletStrictly(rawWalletArg, activeWallets);
        if (matchedLlm && targetBill.defaultWalletId && matchedLlm.id === targetBill.defaultWalletId) {
          chosenWallet = matchedLlm;
        }
      }
      if (!chosenWallet && validatedExplicitWallets.length === 0 && targetBill.defaultWalletId) {
        chosenWallet =
          activeWallets.find((w) => w.id === targetBill.defaultWalletId) ?? null;
      }
      if (!chosenWallet && validatedExplicitWallets.length === 0 && activeWallets.length === 1) {
        chosenWallet = activeWallets[0];
      }

      if (!chosenWallet) {
        const itemSummary = `tagihan ${targetBill.name} ${formatRupiah(targetBill.amount)}`;
        const clarificationText = buildWalletClarificationPrompt({
          itemSummary,
          wallets: activeWallets,
        });
        const clarificationHtml = escapeHtml(clarificationText).replace(
          /\*\*([^*\n]+?)\*\*/g,
          '<b>$1</b>'
        );
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            code: 'WALLET_CLARIFICATION_REQUIRED',
            billName: targetBill.name,
            availableWallets: activeWallets.map((w) => w.name),
          },
          shortCircuit: {
            htmlText: clarificationHtml,
            plainText: clarificationText,
          },
        };
      }

      // Optional actual amount override: strictly validate against rawUserText (never silently ignore mismatch)
      let actualAmount: number | null = null;
      if (
        fnArgs.actual_amount !== undefined &&
        fnArgs.actual_amount !== null &&
        fnArgs.actual_amount !== ''
      ) {
        const validatedAmt = validatePositiveRupiahAmount(fnArgs.actual_amount);
        if (validatedAmt === null) {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'AMOUNT_MISMATCH',
              error: 'Nominal pembayaran tagihan harus berupa bilangan bulat positif.',
            },
          };
        }
        const extractedInText = extractNumericCandidatesFromText(rawUserText).extractedNumbers;
        if (extractedInText.length > 0) {
          const amtCheck = validateAmountAgainstRawText(
            rawUserText,
            validatedAmt,
            { hasReplyOrReceiptContext: false }
          );
          if (!amtCheck.ok) {
            return { mutated: false, responsePayload: amtCheck };
          }
          actualAmount = reconcileAmountWithUserText(validatedAmt, rawUserText);
        } else if (validatedAmt === targetBill.amount) {
          actualAmount = targetBill.amount;
        } else {
          return {
            mutated: false,
            responsePayload: {
              ok: false,
              code: 'AMOUNT_MISMATCH',
              extractedNumbers: [],
              llmAmount: validatedAmt,
              message: `Nominal ${formatRupiah(validatedAmt)} tidak ditemukan pada pesan user dan berbeda dari estimasi tagihan ${targetBill.name} (${formatRupiah(targetBill.amount)}).`,
            },
          };
        }
      }

      let paidDateYmd: string | null = null;
      if (typeof fnArgs.paid_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fnArgs.paid_date.trim())) {
        paidDateYmd = fnArgs.paid_date.trim();
      }

      if (!supabase) {
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'DATABASE_UNAVAILABLE',
            message: 'Koneksi database tidak tersedia saat ini.',
          },
        };
      }

      try {
        const paid = await payRecurringBill(supabase, user.id, {
          billId: targetBill.id,
          walletId: chosenWallet.id,
          actualAmount,
          paidDate: paidDateYmd,
          source,
          externalMessageId: externalMessageId ? `bill_${externalMessageId}` : null,
        });

        const plainText = [
          `✅ Tagihan **${paid.billName}** berhasil ditandai dibayar.`,
          '',
          `• Nominal dibayar: **${formatRupiah(paid.amountPaid)}**`,
          `• Dompet: **${paid.walletName}**`,
          `• Sisa saldo ${paid.walletName}: **${formatRupiah(paid.walletBalance)}**`,
          `• Jatuh tempo berikutnya: **${formatIndonesianDateYmd(paid.nextDueDate)}**`,
        ].join('\n');

        const htmlText = [
          `✅ Tagihan <b>${escapeHtml(paid.billName)}</b> berhasil ditandai dibayar.`,
          '',
          `• Nominal dibayar: <b>${escapeHtml(formatRupiah(paid.amountPaid))}</b>`,
          `• Dompet: <b>${escapeHtml(paid.walletName)}</b>`,
          `• Sisa saldo ${escapeHtml(paid.walletName)}: <b>${escapeHtml(formatRupiah(paid.walletBalance))}</b>`,
          `• Jatuh tempo berikutnya: <b>${escapeHtml(formatIndonesianDateYmd(paid.nextDueDate))}</b>`,
        ].join('\n');

        return {
          mutated: true,
          responsePayload: {
            ok: true,
            payment: paid,
          },
          shortCircuit: {
            htmlText,
            plainText,
            txMeta: {
              transactionId: paid.transactionId,
              description: `Bayar tagihan ${paid.billName}`,
              amount: paid.amountPaid,
              type: 'expense',
              categoryId: targetBill.categoryId,
              categoryName: targetBill.categoryName ?? 'Tagihan',
              walletId: paid.walletId,
              walletName: paid.walletName,
              transactionDate: paid.transactionDate || now.toISOString(),
            },
          },
        };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return buildInsufficientBalanceOutcome(err.details);
        }
        if (err instanceof WalletArchivedError) {
          return buildWalletArchivedOutcome(err);
        }
        if (err instanceof RecurringBillServiceError) {
          return {
            mutated: false,
            responsePayload: { ok: false, code: err.code, error: err.message },
            shortCircuit: {
              htmlText: `⚠️ ${escapeHtml(err.message)}`,
              plainText: `⚠️ ${err.message}`,
            },
          };
        }
        return {
          mutated: false,
          responsePayload: {
            ok: false,
            error: 'PAY_RECURRING_BILL_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Gagal mencatat pembayaran tagihan rutin.',
          },
        };
      }
    }

    default:
      return { responsePayload: { error: `Unknown tool: ${fnName}` } };
  }
}
