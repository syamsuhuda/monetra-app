import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  normalizeExpenseCategory,
  normalizeIncomeCategory,
} from '../../constants/categories';
import { formatRupiah } from '../../lib/formatter';
import { resolveWalletAlias } from '../../parser/messageParser';
import type { WalletRecord } from '../../types/domain';
import { formatWibDateAndTime, getCurrentWibDate } from '../../utils/wibDate';
import type { RecentContextTransactionItem } from '../transactionService';
import type { RecurringBillItem } from '../recurringBillService';

export type SemanticGuardrailCode =
  | 'WALLET_MISMATCH'
  | 'UNKNOWN_WALLET'
  | 'WALLET_CLARIFICATION_REQUIRED'
  | 'CORRECTION_INTENT_USE_UPDATE'
  | 'CATEGORY_TYPE_MISMATCH'
  | 'AMOUNT_MISMATCH'
  | 'DATE_YEAR_HALLUCINATION'
  | 'FUTURE_DATE_NOT_ALLOWED';

export interface WalletGuardrailError {
  ok: false;
  code: 'WALLET_MISMATCH' | 'UNKNOWN_WALLET' | 'WALLET_CLARIFICATION_REQUIRED';
  expectedWallet?: string;
  llmWallet?: string;
  validWallets: string[];
  message: string;
}

export interface WalletGuardrailSuccess {
  ok: true;
  wallet: WalletRecord;
  usedDefaultWallet: boolean;
}

export type WalletGuardrailResult = WalletGuardrailSuccess | WalletGuardrailError;

export interface CategoryGuardrailError {
  ok: false;
  code: 'CATEGORY_TYPE_MISMATCH';
  txType: 'expense' | 'income';
  llmCategory: string;
  allowedCategories: string[];
  message: string;
}

export interface CategoryGuardrailSuccess {
  ok: true;
  category: string | null;
}

export type CategoryGuardrailResult =
  | CategoryGuardrailSuccess
  | CategoryGuardrailError;

export interface AmountGuardrailError {
  ok: false;
  code: 'AMOUNT_MISMATCH';
  extractedNumbers: number[];
  llmAmount: number;
  message: string;
}

export interface AmountGuardrailSuccess {
  ok: true;
}

export type AmountGuardrailResult = AmountGuardrailSuccess | AmountGuardrailError;

export interface DateGuardrailError {
  ok: false;
  code: 'DATE_YEAR_HALLUCINATION' | 'FUTURE_DATE_NOT_ALLOWED';
  todayWib: string;
  llmDate: string;
  message: string;
}

export interface DateGuardrailSuccess {
  ok: true;
  dateIso: string | null;
}

export type DateGuardrailResult = DateGuardrailSuccess | DateGuardrailError;

const UNIT_MULTIPLIERS: Record<string, number> = {
  rp: 1,
  rupiah: 1,
  perak: 1,
  k: 1_000,
  rb: 1_000,
  ribu: 1_000,
  jt: 1_000_000,
  juta: 1_000_000,
  m: 1_000_000_000,
  miliar: 1_000_000_000,
  milyar: 1_000_000_000,
};

const WALLET_CONNECTORS = new Set([
  'pakai',
  'pake',
  'via',
  'dari',
  'lewat',
  'ke',
  'masuk',
  'di',
  'dengan',
]);

function normalizeToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .trim();
}

/**
 * Matches a single wallet name/slug/alias string strictly against the user's active wallets.
 * Never falls back silently to Cash/default.
 */
export function matchWalletStrictly(
  nameOrAlias: string | null | undefined,
  wallets: WalletRecord[]
): WalletRecord | null {
  if (!nameOrAlias || !nameOrAlias.trim()) return null;
  const norm = nameOrAlias.trim().toLowerCase();
  const aliasSlug = resolveWalletAlias(norm, true) ?? norm;

  return (
    wallets.find(
      (w) =>
        w.slug.toLowerCase() === aliasSlug ||
        w.slug.toLowerCase() === norm ||
        w.name.toLowerCase() === norm ||
        w.name.toLowerCase() === aliasSlug
    ) ?? null
  );
}

const KNOWN_BANK_OR_EWALLET_TOKENS = new Set([
  'bca', 'bri', 'bni', 'mandiri', 'bsi', 'cimb', 'permata', 'danamon',
  'btn', 'ocbc', 'panin', 'jago', 'seabank', 'blu', 'jenius', 'allo',
  'gopay', 'ovo', 'dana', 'shopeepay', 'spay', 'linkaja', 'isaku',
  'flazz', 'emoney', 'brizzi', 'tapcash', 'qris', 'paypal', 'wise',
]);

/**
 * Deterministically extracts active user wallets explicitly mentioned in `rawUserText`.
 */
export function extractExplicitWalletMentions(
  rawUserText: string,
  wallets: WalletRecord[]
): { matchedWallets: WalletRecord[]; explicitUnknownHint: string | null } {
  const matchedWallets: WalletRecord[] = [];
  const seenIds = new Set<string>();
  let explicitUnknownHint: string | null = null;

  const rawTokens = rawUserText
    .replace(/[.,!?;:()[\]{}"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);

  const pushMatch = (wallet: WalletRecord) => {
    if (!seenIds.has(wallet.id)) {
      seenIds.add(wallet.id);
      matchedWallets.push(wallet);
    }
  };

  for (let i = 0; i < rawTokens.length; i++) {
    const prevNorm = i > 0 ? normalizeToken(rawTokens[i - 1]) : '';
    const hasConnector = WALLET_CONNECTORS.has(prevNorm);
    const t1 = normalizeToken(rawTokens[i]);
    if (!t1) continue;

    // Multi-word wallet name match (supports 3+ word wallet names like "Bank Central Asia")
    let matchedMultiWord = false;
    for (const w of wallets) {
      const wWords = w.name
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (wWords.length >= 3 && i + wWords.length <= rawTokens.length) {
        const candidateSlice = rawTokens
          .slice(i, i + wWords.length)
          .map(normalizeToken);
        if (candidateSlice.every((tok, idx) => tok === wWords[idx])) {
          pushMatch(w);
          i += wWords.length - 1;
          matchedMultiWord = true;
          break;
        }
      }
    }
    if (matchedMultiWord) {
      continue;
    }

    // 2-word wallet phrases (e.g. "bank bca", "shopee pay", "sea bank", "go pay")
    if (i + 1 < rawTokens.length) {
      const t2 = normalizeToken(rawTokens[i + 1]);
      if (t2) {
        const pair = `${t1} ${t2}`;
        const directPair = matchWalletStrictly(pair, wallets);
        if (directPair) {
          pushMatch(directPair);
          i += 1;
          continue;
        }
        const pairAlias = resolveWalletAlias(pair, hasConnector);
        if (pairAlias) {
          const aliased = matchWalletStrictly(pairAlias, wallets);
          if (aliased) {
            pushMatch(aliased);
            i += 1;
            continue;
          }
        }
      }
    }

    // 1-word exact wallet name/slug match
    const directExact = wallets.find(
      (w) => w.slug.toLowerCase() === t1 || w.name.toLowerCase() === t1
    );
    if (directExact) {
      // Avoid false match on ambiguous single words like "bank" unless preceded by connector
      if (t1.length >= 2) {
        pushMatch(directExact);
        continue;
      }
    }

    // 1-word alias dictionary match (e.g. "spay", "gopay", "tunai", "cash", "bca", "seabank", "qris")
    const aliasSlug = resolveWalletAlias(t1, hasConnector);
    if (aliasSlug) {
      const aliased = matchWalletStrictly(aliasSlug, wallets);
      if (aliased) {
        pushMatch(aliased);
        continue;
      }
      if (!explicitUnknownHint && (hasConnector || KNOWN_BANK_OR_EWALLET_TOKENS.has(t1))) {
        explicitUnknownHint = t1.toUpperCase();
      }
    }

    // Explicit "pakai qris" / "lewat qris" / "qris" when user has a QRIS wallet or no matching QRIS wallet
    if (t1 === 'qris') {
      const qrisWallet = wallets.find(
        (w) =>
          w.slug.toLowerCase().includes('qris') ||
          w.name.toLowerCase().includes('qris')
      );
      if (qrisWallet) {
        pushMatch(qrisWallet);
      } else if (!explicitUnknownHint) {
        explicitUnknownHint = 'QRIS';
      }
    } else if (!explicitUnknownHint && hasConnector && KNOWN_BANK_OR_EWALLET_TOKENS.has(t1)) {
      explicitUnknownHint = t1.toUpperCase();
    }
  }

  return { matchedWallets, explicitUnknownHint };
}

/**
 * Formats a consistent, concise wallet clarification prompt for Web, Telegram, and WhatsApp.
 */
export function buildWalletClarificationPrompt(params: {
  itemSummary?: string;
  wallets: WalletRecord[];
  transferContext?: {
    missingSide: 'source' | 'target';
    amount: number;
    knownWalletName: string;
  };
}): string {
  const { itemSummary, wallets, transferContext } = params;
  if (transferContext) {
    const candidateNames = wallets
      .filter(
        (w) =>
          w.name.toLowerCase() !== transferContext.knownWalletName.toLowerCase()
      )
      .map((w) => w.name);
    const list = (candidateNames.length > 0 ? candidateNames : wallets.map((w) => w.name)).join(', ');
    if (transferContext.missingSide === 'source') {
      return `Mau transfer **${formatRupiah(transferContext.amount)}** ke **${transferContext.knownWalletName}** dari dompet mana?\n\n**Dompet aktif:**\n${list}`;
    }
    return `Mau transfer **${formatRupiah(transferContext.amount)}** dari **${transferContext.knownWalletName}** ke dompet mana?\n\n**Dompet aktif:**\n${list}`;
  }

  const walletList = wallets.map((w) => w.name).join(', ');
  const subject = itemSummary?.trim() ? ` untuk **${itemSummary.trim()}**` : '';
  return `Mau dicatat ke dompet mana${subject}?\n\n**Dompet aktif:**\n${walletList}`;
}

/**
 * Guardrail 1: Anti-Wrong-Wallet, Anti-Silent-Fallback & Mandatory Clarification when >= 2 active wallets.
 */
export function validateWalletSelection(params: {
  rawUserText: string;
  llmWalletName?: string | null;
  wallets: WalletRecord[];
  defaultWallet: WalletRecord | null;
  isTransfer?: boolean;
  isBatchItem?: boolean;
  contextualWalletText?: string | null;
}): WalletGuardrailResult {
  const {
    rawUserText,
    llmWalletName,
    wallets,
    defaultWallet,
    isTransfer = false,
    isBatchItem = false,
    contextualWalletText = null,
  } = params;
  const validWalletNames = wallets.map((w) => w.name);
  const trimmedLlm = (llmWalletName ?? '').trim();

  if (wallets.length === 0) {
    return {
      ok: false,
      code: 'UNKNOWN_WALLET',
      llmWallet: trimmedLlm,
      validWallets: validWalletNames,
      message: 'User tidak memiliki dompet aktif.',
    };
  }

  let { matchedWallets, explicitUnknownHint } = extractExplicitWalletMentions(
    rawUserText,
    wallets
  );

  // Merge contextual wallet mentions (e.g. replyTarget or Turn-1/Turn-2 clarification context).
  // For non-transfer transactions, ONLY inherit context when unambiguous (length === 1).
  if (contextualWalletText && contextualWalletText.trim()) {
    const contextExtracted = extractExplicitWalletMentions(
      contextualWalletText,
      wallets
    );
    if (matchedWallets.length === 0 && contextExtracted.matchedWallets.length === 1) {
      matchedWallets = contextExtracted.matchedWallets;
    } else if (isTransfer && contextExtracted.matchedWallets.length > 0) {
      const seen = new Set(matchedWallets.map((w) => w.id));
      for (const cw of contextExtracted.matchedWallets) {
        if (!seen.has(cw.id)) {
          seen.add(cw.id);
          matchedWallets.push(cw);
        }
      }
    }
    if (!explicitUnknownHint && contextExtracted.explicitUnknownHint) {
      explicitUnknownHint = contextExtracted.explicitUnknownHint;
    }
  }

  // Case B: LLM provided a wallet name that does NOT exist in user's active wallets
  let resolvedLlmWallet: WalletRecord | null = null;
  if (trimmedLlm) {
    resolvedLlmWallet = matchWalletStrictly(trimmedLlm, wallets);
    if (!resolvedLlmWallet) {
      return {
        ok: false,
        code: 'UNKNOWN_WALLET',
        llmWallet: trimmedLlm,
        validWallets: validWalletNames,
        message: `Dompet "${trimmedLlm}" tidak ditemukan di daftar dompet aktif user. Dompet yang valid: ${validWalletNames.join(', ')}. Jangan fallback ke Cash; tanyakan dompet yang benar kepada user.`,
      };
    }
  }

  if (isTransfer) {
    if (wallets.length >= 2) {
      if (
        !resolvedLlmWallet ||
        !matchedWallets.some((w) => w.id === resolvedLlmWallet!.id)
      ) {
        return {
          ok: false,
          code: 'WALLET_CLARIFICATION_REQUIRED',
          llmWallet: resolvedLlmWallet?.name ?? (trimmedLlm || undefined),
          validWallets: validWalletNames,
          message: `Dompet asal/tujuan transfer belum disebutkan secara eksplisit oleh user. DILARANG memakai dompet default! Tanyakan dompet mana yang dipakai (${validWalletNames.join(', ')}).`,
        };
      }
      return {
        ok: true,
        wallet: resolvedLlmWallet,
        usedDefaultWallet: false,
      };
    }

    const onlyWallet = resolvedLlmWallet ?? defaultWallet ?? wallets[0];
    return {
      ok: true,
      wallet: onlyWallet,
      usedDefaultWallet: false,
    };
  }

  // Non-transfer transaction (expense / income)
  if (matchedWallets.length === 1) {
    const expected = matchedWallets[0];
    if (resolvedLlmWallet && resolvedLlmWallet.id !== expected.id) {
      return {
        ok: false,
        code: 'WALLET_MISMATCH',
        expectedWallet: expected.name,
        llmWallet: resolvedLlmWallet.name,
        validWallets: validWalletNames,
        message: `Konflik dompet: user secara eksplisit menyebut "${expected.name}", tetapi argumen tool mengirim "${resolvedLlmWallet.name}". Perbaiki wallet_name menjadi "${expected.name}".`,
      };
    }
    return {
      ok: true,
      wallet: resolvedLlmWallet ?? expected,
      usedDefaultWallet: false,
    };
  }

  if (matchedWallets.length > 1) {
    // Only multi-item batches may reference distinct wallets in a single message
    if (
      isBatchItem &&
      resolvedLlmWallet &&
      matchedWallets.some((w) => w.id === resolvedLlmWallet!.id)
    ) {
      return {
        ok: true,
        wallet: resolvedLlmWallet,
        usedDefaultWallet: false,
      };
    }
    if (
      isBatchItem &&
      resolvedLlmWallet
    ) {
      return {
        ok: false,
        code: 'WALLET_MISMATCH',
        expectedWallet: matchedWallets.map((w) => w.name).join(' / '),
        llmWallet: resolvedLlmWallet.name,
        validWallets: validWalletNames,
        message: `User hanya menyebut dompet (${matchedWallets.map((w) => w.name).join(', ')}), bukan "${resolvedLlmWallet.name}".`,
      };
    }
    return {
      ok: false,
      code: 'WALLET_CLARIFICATION_REQUIRED',
      validWallets: matchedWallets.map((w) => w.name),
      message: `User menyebut beberapa dompet (${matchedWallets.map((w) => w.name).join(', ')}). Tanyakan ke user dompet mana yang dipakai.`,
    };
  }

  // matchedWallets.length === 0
  if (explicitUnknownHint) {
    const llmNorm = (resolvedLlmWallet?.name ?? trimmedLlm).toLowerCase();
    if (!llmNorm.includes(explicitUnknownHint.toLowerCase())) {
      return {
        ok: false,
        code: 'WALLET_MISMATCH',
        expectedWallet: explicitUnknownHint,
        llmWallet: resolvedLlmWallet?.name ?? trimmedLlm,
        validWallets: validWalletNames,
        message: `User menyebut pembayaran "${explicitUnknownHint}", tetapi tidak ada dompet "${explicitUnknownHint}" dan argumen tool mengirim "${resolvedLlmWallet?.name ?? trimmedLlm}". Tanyakan ke user dompet mana (${validWalletNames.join(', ')}) yang dipakai untuk ${explicitUnknownHint}.`,
      };
    }
  }

  // Single active wallet -> no ambiguity, record directly without redundant prompt
  if (wallets.length === 1) {
    return {
      ok: true,
      wallet: wallets[0],
      usedDefaultWallet: false,
    };
  }

  // >= 2 active wallets and NO explicit wallet mentioned -> MUST ask clarification, NEVER auto-default!
  return {
    ok: false,
    code: 'WALLET_CLARIFICATION_REQUIRED',
    llmWallet: resolvedLlmWallet?.name ?? (trimmedLlm || undefined),
    validWallets: validWalletNames,
    message: `User memiliki ${wallets.length} dompet aktif (${validWalletNames.join(', ')}) dan BELUM menyebutkan dompet yang dipakai. DILARANG menggunakan dompet default secara otomatis! Tanyakan singkat ke user dompet mana yang dipakai (sebutkan: ${validWalletNames.join(', ')}) dan JANGAN mencatat transaksi dulu.`,
  };
}

/**
 * Guardrail 2: Strict Category <-> Transaction Type Allowlist Consistency.
 */
export function validateCategoryForType(
  txType: 'expense' | 'income',
  rawCategory: string | null | undefined
): CategoryGuardrailResult {
  const trimmed = (rawCategory ?? '').trim();
  if (!trimmed) {
    return { ok: true, category: null };
  }

  const lower = trimmed.toLowerCase();
  const isGenericOther = lower === 'lainnya' || lower === 'other' || lower === 'lain-lain';

  if (txType === 'expense') {
    const exact = EXPENSE_CATEGORIES.find((c) => c.toLowerCase() === lower);
    if (exact) return { ok: true, category: exact };

    // Explicitly reject income-only categories sent on expense
    const isIncomeOnly = INCOME_CATEGORIES.some(
      (c) => c !== 'Lainnya' && c.toLowerCase() === lower
    );
    if (isIncomeOnly) {
      return {
        ok: false,
        code: 'CATEGORY_TYPE_MISMATCH',
        txType,
        llmCategory: trimmed,
        allowedCategories: [...EXPENSE_CATEGORIES],
        message: `Kategori "${trimmed}" adalah kategori pemasukan, tidak valid untuk pengeluaran (expense). Pilih dari: ${EXPENSE_CATEGORIES.join(', ')}.`,
      };
    }

    const mapped = normalizeExpenseCategory(trimmed);
    if (mapped !== 'Lainnya' || isGenericOther) {
      return { ok: true, category: mapped };
    }

    return {
      ok: false,
      code: 'CATEGORY_TYPE_MISMATCH',
      txType,
      llmCategory: trimmed,
      allowedCategories: [...EXPENSE_CATEGORIES],
      message: `Kategori "${trimmed}" tidak ada di daftar kategori pengeluaran yang valid: ${EXPENSE_CATEGORIES.join(', ')}.`,
    };
  }

  // txType === 'income'
  const exactIncome = INCOME_CATEGORIES.find((c) => c.toLowerCase() === lower);
  if (exactIncome) return { ok: true, category: exactIncome };

  // Explicitly reject expense-only categories sent on income
  const isExpenseOnly = EXPENSE_CATEGORIES.some(
    (c) => c !== 'Lainnya' && c.toLowerCase() === lower
  );
  if (isExpenseOnly) {
    return {
      ok: false,
      code: 'CATEGORY_TYPE_MISMATCH',
      txType,
      llmCategory: trimmed,
      allowedCategories: [...INCOME_CATEGORIES],
      message: `Kategori "${trimmed}" adalah kategori pengeluaran, tidak valid untuk pemasukan (income). Pilih dari: ${INCOME_CATEGORIES.join(', ')}.`,
    };
  }

  const mappedIncome = normalizeIncomeCategory(trimmed);
  if (mappedIncome !== 'Lainnya' || isGenericOther) {
    return { ok: true, category: mappedIncome };
  }

  return {
    ok: false,
    code: 'CATEGORY_TYPE_MISMATCH',
    txType,
    llmCategory: trimmed,
    allowedCategories: [...INCOME_CATEGORIES],
    message: `Kategori "${trimmed}" tidak ada di daftar kategori pemasukan yang valid: ${INCOME_CATEGORIES.join(', ')}.`,
  };
}

function parseNumericLiteral(numStr: string, unitRaw?: string): number | null {
  const unit = unitRaw?.toLowerCase();
  const multiplier = unit ? (UNIT_MULTIPLIERS[unit] ?? 1) : 1;

  if (multiplier > 1) {
    // Decimal with Indonesian unit: "1,5jt", "1.5 juta", "1,255 juta", "2,5 juta", "1,5k", "25.5rb"
    // Also supports thousand-grouped numbers with unit like "1.500rb" -> 1_500_000
    const isThousandGroupedDot = /^\d{1,3}(?:\.\d{3})+$/.test(numStr);
    const isMillionOrBillion = multiplier >= 1_000_000;
    const treatAsDecimal =
      (isMillionOrBillion && /^\d{1,2}[.,]\d{1,3}$/.test(numStr)) ||
      !isThousandGroupedDot;
    const normalized = treatAsDecimal
      ? numStr.replace(',', '.')
      : numStr.replace(/\./g, '');
    const val = Number.parseFloat(normalized);
    if (!Number.isFinite(val) || val <= 0) return null;
    return Math.round(val * multiplier);
  }

  // Without a scaling unit:
  // 1. Indonesian thousand-grouped with optional cents: "25.000", "25.000,50", "1.500.000,00"
  const idGroupedMatch = numStr.match(/^(\d{1,3}(?:\.\d{3})+)(?:,(\d{1,2}))?$/);
  if (idGroupedMatch) {
    const intPart = Number.parseInt(idGroupedMatch[1].replace(/\./g, ''), 10);
    const fracPart = idGroupedMatch[2] ? Number.parseFloat(`0.${idGroupedMatch[2]}`) : 0;
    const val = Math.round(intPart + fracPart);
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  // 2. English thousand-grouped with optional cents: "25,000", "1,500,000.50"
  const enGroupedMatch = numStr.match(/^(\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/);
  if (enGroupedMatch) {
    const intPart = Number.parseInt(enGroupedMatch[1].replace(/,/g, ''), 10);
    const fracPart = enGroupedMatch[2] ? Number.parseFloat(`0.${enGroupedMatch[2]}`) : 0;
    const val = Math.round(intPart + fracPart);
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  // 3. Reject ambiguous bare dot decimals without unit ("5.5", "2.5") to avoid 5.5 -> 55 corruption
  if (/^\d+\.\d+$/.test(numStr)) {
    return null;
  }

  // 4. Plain integer or Indonesian comma-decimal ("25000", "25000,50")
  if (/^\d+(?:,\d{1,2})?$/.test(numStr)) {
    const val = Number.parseFloat(numStr.replace(',', '.'));
    if (!Number.isFinite(val) || val <= 0) return null;
    return Math.round(val);
  }

  return null;
}

/**
 * Strips calendar dates (YYYY-MM-DD, DD/MM/YYYY, "12 Jan 2025", "tgl 18", "3 hari lalu", "jam 14:30")
 * so date/time digits don't masquerade as Rupiah amounts.
 */
function stripDatesAndTimes(rawText: string): string {
  return rawText
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ')
    .replace(
      /\b(?:(?:tgl|tanggal)\s+)?\d{1,2}\s+(?:jan(?:uari)?|feb(?:ruari)?|mar(?:et)?|apr(?:il)?|mei|jun(?:i)?|jul(?:i)?|agu(?:stus)?|agt|sep(?:tember)?|okt(?:ober)?|nov(?:ember)?|des(?:ember)?|january|february|march|may|june|july|august|october|december)(?:\s+\d{4})?\b/gi,
      ' '
    )
    .replace(/\b(?:tgl|tanggal)\s+\d{1,2}\b/gi, ' ')
    .replace(/\b\d+\s+hari\s+(?:yang\s+|yg\s+)?lalu\b/gi, ' ')
    .replace(/\b(?:jam|pukul)\s+\d{1,2}[:.]\d{2}\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ');
}

export function extractNumericCandidatesFromText(rawUserText: string): {
  extractedNumbers: number[];
  validDerivedAmounts: Set<number>;
} {
  const cleanedText = stripDatesAndTimes(rawUserText);
  const extractedNumbers: number[] = [];
  const validDerivedAmounts = new Set<number>();
  const monetaryTokens: number[] = [];
  const bareSmallQtys: number[] = [];

  // 1. Explicit multiplication expressions: "2x 15rb", "2 x 15.000", "2 kopi @ 25rb", "3 @ 12k"
  const multRegex =
    /(?:^|[^\d])(\d{1,3})\s*(?:(?:[a-zA-Z]{2,20}\s+)?(?:x|×|@)\s*|(?:pcs|buah|cup|gelas|porsi|botol|slice|biji)\s*(?:x|×|@)?\s*)(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?\b/gi;
  let m: RegExpExecArray | null;
  while ((m = multRegex.exec(cleanedText)) !== null) {
    const qty = Number.parseInt(m[1], 10);
    const unitAmt = parseNumericLiteral(m[2], m[3]);
    if (qty > 0 && unitAmt && unitAmt > 0) {
      validDerivedAmounts.add(qty * unitAmt);
      validDerivedAmounts.add(unitAmt);
    }
  }

  // 2. All standalone / unit-suffixed numeric literals
  const tokenRegex =
    /(rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?(?=$|[\s,.;:!?()[\]{}/+-])/gi;
  while ((m = tokenRegex.exec(cleanedText)) !== null) {
    const hasRpOrUnit = Boolean((m[1] && m[1].trim()) || (m[3] && m[3].trim()));
    const val = parseNumericLiteral(m[2], m[3]);
    if (val !== null && val > 0) {
      if (!hasRpOrUnit && val <= 50) {
        bareSmallQtys.push(val);
        continue;
      }
      extractedNumbers.push(val);
      monetaryTokens.push(val);
      validDerivedAmounts.add(val);
    }
  }

  // 3. Reasonable total sum & pairwise sums ONLY among monetary tokens (never bare qty + price)
  if (monetaryTokens.length >= 2 && monetaryTokens.length <= 12) {
    const totalSum = monetaryTokens.reduce((a, b) => a + b, 0);
    validDerivedAmounts.add(totalSum);
    for (let i = 0; i < monetaryTokens.length; i++) {
      for (let j = i + 1; j < monetaryTokens.length; j++) {
        validDerivedAmounts.add(monetaryTokens[i] + monetaryTokens[j]);
      }
    }
  }

  // If there were NO explicit monetary tokens at all (e.g. "kopi 25"), treat small bare numbers
  // as the literal extracted numbers so x1000 hallucination ("kopi 25" -> 25000) is still caught!
  if (monetaryTokens.length === 0 && bareSmallQtys.length > 0) {
    for (const q of bareSmallQtys) {
      extractedNumbers.push(q);
      validDerivedAmounts.add(q);
    }
  }

  // 4. Allow simple qty * unitPrice when bareSmallQty <= 50 and price >= 500 (never qty + price)
  for (const qty of bareSmallQtys) {
    for (const price of monetaryTokens) {
      if (price >= 500) {
        validDerivedAmounts.add(qty * price);
      }
    }
  }

  return { extractedNumbers, validDerivedAmounts };
}

/**
 * Guardrail 3: Amount Scale & Raw-Text Cross-Check (Anti 10x / 0.1x / 1000x Hallucination).
 */
export function validateAmountAgainstRawText(
  rawUserText: string,
  llmAmount: number,
  context: { hasReplyOrReceiptContext?: boolean; requireNumericInRawText?: boolean } = {}
): AmountGuardrailResult {
  if (context.hasReplyOrReceiptContext) {
    return { ok: true };
  }

  const { extractedNumbers, validDerivedAmounts } =
    extractNumericCandidatesFromText(rawUserText);

  if (extractedNumbers.length === 0) {
    if (context.requireNumericInRawText) {
      return {
        ok: false,
        code: 'AMOUNT_MISMATCH',
        extractedNumbers: [],
        llmAmount: Math.round(llmAmount),
        message:
          'Nominal transaksi tidak ditemukan pada pesan user. DILARANG menebak atau mengarang nominal; tanyakan nominal yang benar ke user.',
      };
    }
    return { ok: true };
  }

  const rounded = Math.round(llmAmount);
  for (const candidate of validDerivedAmounts) {
    if (Math.abs(candidate - rounded) <= 1) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    code: 'AMOUNT_MISMATCH',
    extractedNumbers,
    llmAmount: rounded,
    message: `Nominal argumen tool (${rounded}) tidak cocok dengan angka di pesan asli user (${extractedNumbers.join(', ')}). Periksa kembali skala nominal (jangan dikali/dibagi 10x atau 1000x tanpa satuan eksplisit) atau tanyakan konfirmasi singkat ke user.`,
  };
}

const FUTURE_SCHEDULE_HINT_REGEX =
  /\b(?:besok|lusa|minggu\s+depan|bulan\s+depan|tahun\s+depan|jadwal|rencana|nanti|mendatang)\b/i;

const EXPLICIT_PRIOR_YEAR_HINT_REGEX =
  /\b(?:tahun\s+lalu|tahun\s+kemarin|thn\s+lalu|last\s+year)\b/i;

/**
 * Guardrail 4: WIB Date & Year Hallucination Guardrail.
 */
export function validateTransactionDateWib(params: {
  rawUserText: string;
  dateIso?: string | null;
  now?: Date;
}): DateGuardrailResult {
  const { rawUserText, dateIso, now = new Date() } = params;
  const trimmed = (dateIso ?? '').trim();
  if (!trimmed) {
    return { ok: true, dateIso: null };
  }

  const todayWib = getCurrentWibDate(now);
  const todayYear = Number.parseInt(todayWib.slice(0, 4), 10);

  let llmWibYmd: string;
  let normalizedDateIso: string | null = trimmed;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    llmWibYmd = trimmed;
    // Bare YYYY-MM-DD for today uses actual server `now` (prevents 07:00 WIB future shift on UTC Workers);
    // bare backdated YYYY-MM-DD is anchored at 12:00:00+07:00 (WIB noon) so it never crosses day/month boundaries.
    normalizedDateIso = trimmed === todayWib ? null : `${trimmed}T12:00:00+07:00`;
  } else {
    // Normalize timezone-naive ISO datetime (e.g. "2026-11-30T22:00:00") as explicit WIB (+07:00)
    // BEFORE parsing on Cloudflare Workers (UTC runtime) so it never shifts +7h into the next day/month.
    const isoToParse = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)
      ? `${trimmed}+07:00`
      : trimmed;
    const formatted = formatWibDateAndTime(isoToParse);
    if (!formatted.date) {
      return {
        ok: false,
        code: 'DATE_YEAR_HALLUCINATION',
        todayWib,
        llmDate: trimmed,
        message: `Format tanggal "${trimmed}" tidak valid. Tanggal WIB hari ini adalah ${todayWib}.`,
      };
    }
    llmWibYmd = formatted.date;
    normalizedDateIso = isoToParse;
  }

  const llmYear = Number.parseInt(llmWibYmd.slice(0, 4), 10);
  if (llmYear !== todayYear) {
    const yearMentionedExplicitly = new RegExp(`\\b${llmYear}\\b`).test(rawUserText);
    const isLastYearExplicit =
      llmYear === todayYear - 1 && EXPLICIT_PRIOR_YEAR_HINT_REGEX.test(rawUserText);

    if (!yearMentionedExplicitly && !isLastYearExplicit) {
      return {
        ok: false,
        code: 'DATE_YEAR_HALLUCINATION',
        todayWib,
        llmDate: llmWibYmd,
        message: `Tahun pada tanggal transaksi (${llmWibYmd}) berbeda dari tahun WIB saat ini (${todayYear}) padahal user tidak menyebut tahun ${llmYear}. Tanggal WIB hari ini adalah ${todayWib}.`,
      };
    }
  }

  // Compute tomorrow WIB (today + 1 day)
  const [ty, tm, td] = todayWib.split('-').map((n) => Number.parseInt(n, 10));
  const tomorrowUtc = new Date(Date.UTC(ty, tm - 1, td + 1));
  const tomorrowWib = `${tomorrowUtc.getUTCFullYear()}-${String(tomorrowUtc.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrowUtc.getUTCDate()).padStart(2, '0')}`;

  if (llmWibYmd > tomorrowWib && !FUTURE_SCHEDULE_HINT_REGEX.test(rawUserText)) {
    return {
      ok: false,
      code: 'FUTURE_DATE_NOT_ALLOWED',
      todayWib,
      llmDate: llmWibYmd,
      message: `Tanggal transaksi (${llmWibYmd}) berada di masa depan (hari ini WIB: ${todayWib}) tanpa keterangan jadwal mendatang dari user.`,
    };
  }

  return { ok: true, dateIso: normalizedDateIso };
}

const CORRECTION_INTENT_REGEX =
  /\b(?:itu\s+(?:dari|pakai|pake|via|lewat)|(?:yang\s+)?tadi\s+(?:dari|pakai|pake|via|lewat)|salah\s+(?:dompet|nominal|angka|jumlah|kategori|catat|ketik|pilih)|salah(?=\s*(?:,|$|\s+(?:maksud|tapi|harusnya|seharusnya|pakai|pake|dari|ke|ya|nih|dong|bos|bro)))|harusnya|seharusnya|mestinya|keliru|typo|ketuker|ganti\s+(?:dompet|ke|jadi)|diganti\s+(?:ke|jadi)|ubah\s+(?:dompet|ke|jadi)|diubah\s+(?:ke|jadi)|pindah(?:in)?\s+ke\s+(?:dompet\s+)?\w+|ralat|koreksi|revisi|maksud(?:\s+(?:saya|aku|gue|gw))|maksudnya|maksudku|edit\s+transaksi)\b|(?:\bbukan\b[\s\S]{1,40}(?:\btapi\b|\bmelainkan\b|,))/i;

const BALANCE_RECONCILE_EXCLUSION_REGEX =
  /^\s*\/?(?:setsaldo|(?:set|ubah|ganti|koreksi|sesuaikan|atur)\s+saldo)\b|\bsaldo\b[\s\S]{0,40}\b(?:aslinya|asli|sebenarnya|nyata|riil)\b/i;

const NORMAL_TRANSFER_EXCLUSION_REGEX =
  /^\s*(?:transfer|tf|pindah)\s+(?:rp\.?\s*)?\d/i;

/**
 * Deterministically detects whether a user message intends to correct/edit an already-recorded transaction
 * (e.g. "esteh itu dari dompet gopay", "salah dompet harusnya gopay", "bukan bca tapi tunai", "ralat nominal jadi 50rb").
 */
export function detectTransactionCorrectionIntent(rawUserText: string): boolean {
  const trimmed = rawUserText.trim();
  if (!trimmed) return false;
  if (BALANCE_RECONCILE_EXCLUSION_REGEX.test(trimmed)) return false;
  if (
    NORMAL_TRANSFER_EXCLUSION_REGEX.test(trimmed) &&
    !/\b(?:ralat|koreksi|salah|harusnya|seharusnya|maksudnya|bukan)\b/i.test(trimmed)
  ) {
    return false;
  }
  return CORRECTION_INTENT_REGEX.test(trimmed);
}

const CORRECTION_STOPWORDS = new Set([
  'itu',
  'ini',
  'tadi',
  'barusan',
  'yang',
  'dari',
  'pakai',
  'pake',
  'via',
  'lewat',
  'ke',
  'di',
  'dompet',
  'salah',
  'harusnya',
  'seharusnya',
  'ganti',
  'ubah',
  'ralat',
  'koreksi',
  'revisi',
  'maksud',
  'maksudnya',
  'maksudku',
  'saya',
  'aku',
  'gue',
  'gw',
  'ku',
  'nya',
  'dong',
  'ya',
  'nih',
  'aja',
  'saja',
  'eh',
  'maaf',
  'ups',
  'tolong',
  'coba',
  'mohon',
  'bro',
  'bos',
  'bukan',
  'tapi',
  'nominal',
  'nominalnya',
  'harganya',
  'jadi',
  'menjadi',
  'transaksi',
  'catatan',
  'uang',
  'belanja',
  'beli',
  'bayar',
]);

/**
 * Ranks recent transactions to identify which already-recorded transaction a correction message targets.
 */
export function findCorrectionCandidateTransactions(params: {
  rawUserText: string;
  proposedDescription?: string;
  proposedAmount?: number;
  recentTransactions: RecentContextTransactionItem[];
  wallets: WalletRecord[];
  maxAgeMinutes?: number;
  now?: Date;
}): RecentContextTransactionItem[] {
  const {
    rawUserText,
    proposedDescription = '',
    proposedAmount,
    recentTransactions,
    wallets,
    maxAgeMinutes = 30,
    now = new Date(),
  } = params;

  if (recentTransactions.length === 0) return [];

  const cutoffMs = now.getTime() - maxAgeMinutes * 60 * 1000;
  const freshTxs = recentTransactions.filter((tx) => {
    const ts = Date.parse(tx.createdAt || tx.transactionDate);
    return Number.isNaN(ts) || ts >= cutoffMs;
  });
  const pool = freshTxs.length > 0 ? freshTxs : recentTransactions.slice(0, 3);

  const walletTokens = new Set<string>();
  for (const w of wallets) {
    walletTokens.add(w.name.toLowerCase());
    walletTokens.add(w.slug.toLowerCase());
  }

  const textWithoutNominalTokens = `${rawUserText} ${proposedDescription}`.replace(
    /(?:rp\.?\s*)?\d+(?:[.,]\d+)*\s*(?:perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?\b/gi,
    ' '
  );
  const rawTokens = textWithoutNominalTokens
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(
      (t) =>
        t.length >= 2 &&
        !/^\d+$/.test(t) &&
        !CORRECTION_STOPWORDS.has(t) &&
        !walletTokens.has(t)
    );

  const { extractedNumbers } = extractNumericCandidatesFromText(rawUserText);
  const targetWalletMentions = extractExplicitWalletMentions(rawUserText, wallets).matchedWallets;

  // Check if user specifically negated an old wallet (e.g. "bukan bca tapi tunai")
  const negatedWalletMatch = rawUserText.match(/\bbukan\s+(?:pakai\s+|pake\s+|dari\s+)?([a-z0-9_-]+)/i);
  const negatedWallet = negatedWalletMatch
    ? matchWalletStrictly(negatedWalletMatch[1], wallets)
    : null;

  const scored: Array<{ tx: RecentContextTransactionItem; score: number }> = [];

  for (const tx of pool) {
    let score = 0;
    const descLower = tx.description.toLowerCase();
    const descTokens = descLower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length >= 2);

    // Description match
    if (proposedDescription && descLower === proposedDescription.trim().toLowerCase()) {
      score += 10;
    } else if (
      proposedDescription &&
      (descLower.includes(proposedDescription.trim().toLowerCase()) ||
        proposedDescription.trim().toLowerCase().includes(descLower))
    ) {
      score += 6;
    }

    for (const token of rawTokens) {
      if (descTokens.some((dt) => dt === token || dt.includes(token) || token.includes(dt))) {
        score += 5;
      }
    }

    // Amount match (when user confirms or keeps same amount, or when LLM extracted same amount)
    if (proposedAmount && tx.amount === Math.round(proposedAmount)) {
      score += 4;
    }
    if (extractedNumbers.some((n) => Math.abs(n - tx.amount) <= 1)) {
      score += 4;
    }

    // Old wallet negated ("bukan bca") -> strong signal toward tx in BCA
    if (negatedWallet && tx.walletId === negatedWallet.id) {
      score += 6;
    }

    // If user asks to change wallet to GoPay, transactions currently NOT in GoPay are stronger candidates
    if (
      targetWalletMentions.length === 1 &&
      !negatedWallet &&
      tx.walletId !== targetWalletMentions[0].id
    ) {
      score += 1;
    }

    if (score > 0) {
      scored.push({ tx, score });
    }
  }

  const strongScored = scored.filter((s) => s.score >= 4);
  if (strongScored.length > 0) {
    strongScored.sort((a, b) => b.score - a.score);
    const topScore = strongScored[0].score;
    return strongScored
      .filter((s) => s.score >= Math.max(4, topScore - 1))
      .map((s) => s.tx);
  }

  // Generic correction without item/amount ("salah maksud saya tunai", "salah dompet harusnya gopay")
  // Never silently narrow when freshTxs.length > 1 (ask user to clarify instead of guessing one transaction)
  if (freshTxs.length > 0 && rawTokens.length === 0) {
    return freshTxs.length === 1 ? [freshTxs[0]] : freshTxs.slice(0, 5);
  }

  return [];
}

const RECURRING_BILL_STOPWORDS = new Set([
  'tagihan',
  'langganan',
  'berlangganan',
  'rutin',
  'bulanan',
  'tahunan',
  'sewa',
  'biaya',
  'iuran',
  'cicilan',
  'bayar',
  'dibayar',
  'pembayaran',
  'perpanjangan',
  'sudah',
  'udah',
  'telah',
  'oke',
  'ok',
  'siap',
  'done',
  'beres',
  'lunas',
  'pakai',
  'pake',
  'via',
  'dari',
  'lewat',
  'yang',
  'ini',
  'itu',
  'ya',
  'iya',
  'dong',
  'bos',
  'kak',
  'nya',
  'rp',
]);

function normalizeBillSearchText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[*_`~]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractDistinctBillTokens(name: string): string[] {
  const norm = normalizeBillSearchText(name);
  if (!norm) return [];
  return norm
    .split(' ')
    .filter((tok) => tok.length >= 2 && !RECURRING_BILL_STOPWORDS.has(tok));
}

const REMINDER_REPLY_MARKER_REGEX = /pengingat\s+tagihan|jatuh\s+tempo/i;
const MAX_REMINDER_REPLY_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function matchBillsInText(
  text: string,
  bills: RecurringBillItem[],
  options: { allowTokenOverlap?: boolean } = {}
): RecurringBillItem[] {
  const { allowTokenOverlap = true } = options;
  const trimmed = text.trim();
  if (!trimmed || bills.length === 0) return [];

  // 1. Exact reminder header match ("Pengingat Tagihan — Spotify")
  const headerMatch = trimmed.match(/pengingat\s+tagihan\s*(?:—|--|-|:)\s*([^\n*]+)/i);
  if (headerMatch?.[1]) {
    const headerBillName = normalizeBillSearchText(headerMatch[1]);
    const exactHeader = bills.filter(
      (b) => normalizeBillSearchText(b.name) === headerBillName
    );
    if (exactHeader.length === 1) {
      return exactHeader;
    }
  }

  const normText = normalizeBillSearchText(trimmed);
  if (!normText) return [];
  const textTokenSet = new Set(normText.split(' ').filter(Boolean));

  const exactPhraseMatches: RecurringBillItem[] = [];
  const tokenMatches: Array<{ bill: RecurringBillItem; score: number }> = [];

  for (const bill of bills) {
    const normBillName = normalizeBillSearchText(bill.name);
    if (!normBillName) continue;

    const escapedFull = normBillName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|\\s)${escapedFull}(?:$|\\s)`).test(normText)) {
      exactPhraseMatches.push(bill);
      continue;
    }

    if (!allowTokenOverlap) continue;

    const distinctTokens = extractDistinctBillTokens(bill.name);
    if (distinctTokens.length === 0) continue;

    let hitCount = 0;
    for (const tok of distinctTokens) {
      if (textTokenSet.has(tok)) {
        hitCount += 1;
      }
    }
    if (hitCount > 0) {
      const ratio = hitCount / distinctTokens.length;
      if (hitCount === distinctTokens.length || ratio >= 0.5) {
        tokenMatches.push({ bill, score: hitCount * 10 + Math.round(ratio * 10) });
      }
    }
  }

  if (exactPhraseMatches.length > 0) {
    return exactPhraseMatches;
  }

  if (allowTokenOverlap && tokenMatches.length > 0) {
    tokenMatches.sort((a, b) => b.score - a.score);
    const topScore = tokenMatches[0].score;
    return tokenMatches
      .filter((m) => m.score >= topScore)
      .map((m) => m.bill);
  }

  return [];
}

export type RecurringBillTargetResolution =
  | { status: 'resolved'; bill: RecurringBillItem; source: 'user_text' | 'reply_target' }
  | { status: 'ambiguous'; candidates: RecurringBillItem[] }
  | { status: 'not_found'; candidates: RecurringBillItem[] };

/**
 * Strict Anti-Ambiguity Guardrail for `pay_recurring_bill`.
 * NEVER trusts an LLM-guessed `bill_id` when the user only sent a generic confirmation
 * like "sudah bayar" or "oke sudah" without naming the bill or replying to a recent specific reminder.
 */
export function resolveRecurringBillTargetForPayment(params: {
  rawUserText: string;
  replyTargetContent?: string | null;
  replyTargetCreatedAt?: string | null;
  activeBills: RecurringBillItem[];
  now?: Date;
}): RecurringBillTargetResolution {
  const {
    rawUserText,
    replyTargetContent,
    replyTargetCreatedAt = null,
    activeBills,
    now = new Date(),
  } = params;
  if (activeBills.length === 0) {
    return { status: 'not_found', candidates: [] };
  }

  const directMatches = matchBillsInText(rawUserText, activeBills, {
    allowTokenOverlap: true,
  });
  if (directMatches.length === 1) {
    return { status: 'resolved', bill: directMatches[0], source: 'user_text' };
  }
  if (directMatches.length > 1) {
    return { status: 'ambiguous', candidates: directMatches };
  }

  if (
    replyTargetContent &&
    replyTargetContent.trim() &&
    REMINDER_REPLY_MARKER_REGEX.test(replyTargetContent)
  ) {
    let isStaleReminder = false;
    if (replyTargetCreatedAt) {
      const createdMs = Date.parse(replyTargetCreatedAt);
      if (!Number.isNaN(createdMs) && now.getTime() - createdMs > MAX_REMINDER_REPLY_AGE_MS) {
        isStaleReminder = true;
      }
    }

    if (!isStaleReminder) {
      const replyMatches = matchBillsInText(replyTargetContent, activeBills, {
        allowTokenOverlap: false,
      });
      if (replyMatches.length === 1) {
        return { status: 'resolved', bill: replyMatches[0], source: 'reply_target' };
      }
      if (replyMatches.length > 1) {
        return { status: 'ambiguous', candidates: replyMatches };
      }
    }
  }

  return { status: 'ambiguous', candidates: activeBills };
}

export function buildRecurringBillClarificationMessage(
  candidates: RecurringBillItem[]
): { plainText: string; htmlText: string } {
  if (candidates.length === 0) {
    const msg =
      'Belum ada tagihan rutin aktif yang tercatat.\n\nTambahkan tagihan rutin terlebih dahulu di tab Riwayat -> Tagihan.';
    return { plainText: msg, htmlText: msg };
  }

  const sorted = [...candidates]
    .sort((a, b) => a.daysUntilDue - b.daysUntilDue)
    .slice(0, 8);

  const escapeSafe = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const plainLines = [
    'Tagihan rutin mana yang sudah dibayar?',
    '',
    ...sorted.map(
      (b, idx) =>
        `${idx + 1}. **${b.name}** — ${formatRupiah(b.amount)} (${b.dueStatusLabel}, ${b.cycleLabel})`
    ),
    '',
    `Sebutkan nama tagihannya (contoh: **sudah bayar tagihan ${sorted[0].name}**) atau balas langsung pesan pengingatnya agar saldo tidak salah terpotong.`,
  ];

  const htmlLines = [
    'Tagihan rutin mana yang sudah dibayar?',
    '',
    ...sorted.map(
      (b, idx) =>
        `${idx + 1}. <b>${escapeSafe(b.name)}</b> — ${escapeSafe(formatRupiah(b.amount))} (${escapeSafe(b.dueStatusLabel)}, ${escapeSafe(b.cycleLabel)})`
    ),
    '',
    `Sebutkan nama tagihannya (contoh: <b>sudah bayar tagihan ${escapeSafe(sorted[0].name)}</b>) atau balas langsung pesan pengingatnya agar saldo tidak salah terpotong.`,
  ];

  return {
    plainText: plainLines.join('\n'),
    htmlText: htmlLines.join('\n'),
  };
}
