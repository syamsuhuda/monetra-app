import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  normalizeExpenseCategory,
  normalizeIncomeCategory,
} from '../../constants/categories';
import { resolveWalletAlias } from '../../parser/messageParser';
import type { WalletRecord } from '../../types/domain';
import { formatWibDateAndTime, getCurrentWibDate } from '../../utils/wibDate';

export type SemanticGuardrailCode =
  | 'WALLET_MISMATCH'
  | 'UNKNOWN_WALLET'
  | 'CATEGORY_TYPE_MISMATCH'
  | 'AMOUNT_MISMATCH'
  | 'DATE_YEAR_HALLUCINATION'
  | 'FUTURE_DATE_NOT_ALLOWED';

export interface WalletGuardrailError {
  ok: false;
  code: 'WALLET_MISMATCH' | 'UNKNOWN_WALLET';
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
    }
  }

  return { matchedWallets, explicitUnknownHint };
}

/**
 * Guardrail 1: Anti-Wrong-Wallet & Anti-Silent-Fallback.
 */
export function validateWalletSelection(params: {
  rawUserText: string;
  llmWalletName?: string | null;
  wallets: WalletRecord[];
  defaultWallet: WalletRecord | null;
  isTransfer?: boolean;
}): WalletGuardrailResult {
  const { rawUserText, llmWalletName, wallets, defaultWallet, isTransfer = false } = params;
  const validWalletNames = wallets.map((w) => w.name);
  const trimmedLlm = (llmWalletName ?? '').trim();

  const { matchedWallets, explicitUnknownHint } = extractExplicitWalletMentions(
    rawUserText,
    wallets
  );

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

  // Case A: Raw user text explicitly mentioned a wallet, but LLM picked a DIFFERENT wallet
  if (!isTransfer) {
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

    if (matchedWallets.length === 0 && explicitUnknownHint) {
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
  }

  if (resolvedLlmWallet) {
    const usedDefaultWallet =
      matchedWallets.length === 0 &&
      Boolean(defaultWallet && resolvedLlmWallet.id === defaultWallet.id);
    return {
      ok: true,
      wallet: resolvedLlmWallet,
      usedDefaultWallet,
    };
  }

  if (!defaultWallet) {
    return {
      ok: false,
      code: 'UNKNOWN_WALLET',
      llmWallet: trimmedLlm,
      validWallets: validWalletNames,
      message: 'User tidak memiliki dompet aktif.',
    };
  }

  // Case C: User did not mention any wallet -> allow default wallet with explicit warning flag
  return {
    ok: true,
    wallet: defaultWallet,
    usedDefaultWallet: matchedWallets.length === 0,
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
    // Decimal with Indonesian unit: "1,5jt", "1.5 juta", "2,5 juta", "1,5k", "25.5rb"
    // Also supports thousand-grouped numbers with unit like "1.500rb" -> 1_500_000
    const isThousandGrouped = /^\d{1,3}(?:\.\d{3})+$/.test(numStr);
    const normalized = isThousandGrouped
      ? numStr.replace(/\./g, '')
      : numStr.replace(',', '.');
    const val = Number.parseFloat(normalized);
    if (!Number.isFinite(val) || val <= 0) return null;
    return Math.round(val * multiplier);
  }

  // No scaling unit: handle Indonesian thousand separators (e.g., "25.000", "1.500.000", "25,000")
  if (/^\d{1,3}(?:\.\d{3})+$/.test(numStr) || /^\d{1,3}(?:,\d{3})+$/.test(numStr)) {
    const intVal = Number.parseInt(numStr.replace(/[.,]/g, ''), 10);
    return Number.isFinite(intVal) && intVal > 0 ? intVal : null;
  }

  const cleaned = numStr.replace(',', '.');
  const val = Number.parseFloat(cleaned);
  if (!Number.isFinite(val) || val <= 0) return null;
  return Math.round(val);
}

/**
 * Strips calendar dates (YYYY-MM-DD, DD/MM/YYYY, "12 Jan 2025", "jam 14:30")
 * so date/time digits don't masquerade as Rupiah amounts.
 */
function stripDatesAndTimes(rawText: string): string {
  return rawText
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ')
    .replace(
      /\b\d{1,2}\s+(?:jan(?:uari)?|feb(?:ruari)?|mar(?:et)?|apr(?:il)?|mei|jun(?:i)?|jul(?:i)?|agu(?:stus)?|agt|sep(?:tember)?|okt(?:ober)?|nov(?:ember)?|des(?:ember)?|january|february|march|may|june|july|august|october|december)(?:\s+\d{4})?\b/gi,
      ' '
    )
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
    /(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?(?=$|[\s,.;:!?()[\]{}/+-])/gi;
  while ((m = tokenRegex.exec(cleanedText)) !== null) {
    const val = parseNumericLiteral(m[1], m[2]);
    if (val !== null && val > 0) {
      extractedNumbers.push(val);
      validDerivedAmounts.add(val);
    }
  }

  // 3. Reasonable total sum & pairwise sums (e.g. "kopi 25rb + roti 15rb" -> 40000)
  if (extractedNumbers.length >= 2 && extractedNumbers.length <= 12) {
    const totalSum = extractedNumbers.reduce((a, b) => a + b, 0);
    validDerivedAmounts.add(totalSum);
    for (let i = 0; i < extractedNumbers.length; i++) {
      for (let j = i + 1; j < extractedNumbers.length; j++) {
        validDerivedAmounts.add(extractedNumbers[i] + extractedNumbers[j]);
        // Also allow simple qty * unitPrice when qty <= 50 and price >= 500
        if (extractedNumbers[i] <= 50 && extractedNumbers[j] >= 500) {
          validDerivedAmounts.add(extractedNumbers[i] * extractedNumbers[j]);
        }
        if (extractedNumbers[j] <= 50 && extractedNumbers[i] >= 500) {
          validDerivedAmounts.add(extractedNumbers[j] * extractedNumbers[i]);
        }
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
  context: { hasReplyOrReceiptContext?: boolean } = {}
): AmountGuardrailResult {
  if (context.hasReplyOrReceiptContext) {
    return { ok: true };
  }

  const { extractedNumbers, validDerivedAmounts } =
    extractNumericCandidatesFromText(rawUserText);

  if (extractedNumbers.length === 0) {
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
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    llmWibYmd = trimmed;
  } else {
    const formatted = formatWibDateAndTime(trimmed);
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

  return { ok: true, dateIso: trimmed };
}
