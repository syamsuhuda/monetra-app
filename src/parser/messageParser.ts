import type { BotCommand, ParsedMessage } from '../types/domain';

const COMMANDS = new Set<BotCommand>([
  'saldo',
  'hari ini',
  'bulan ini',
  'piutang',
  'undo',
  'reset',
  'help',
]);

const FAST_PATH_COMMAND_ALIASES: Record<string, BotCommand> = {
  saldo: 'saldo',
  'cek saldo': 'saldo',
  'info saldo': 'saldo',
  'lihat saldo': 'saldo',
  'saldo dompet': 'saldo',
  'total saldo': 'saldo',
  'isi dompet': 'saldo',
  'hari ini': 'hari ini',
  'rekap hari ini': 'hari ini',
  'ringkasan hari ini': 'hari ini',
  rekap: 'bulan ini',
  'cek rekap': 'bulan ini',
  ringkasan: 'bulan ini',
  'cek ringkasan': 'bulan ini',
  'ringkasan bulan ini': 'bulan ini',
  laporan: 'bulan ini',
  'rekap bulan ini': 'bulan ini',
  'bulan ini': 'bulan ini',
  piutang: 'piutang',
  'cek piutang': 'piutang',
  'daftar piutang': 'piutang',
  pinjaman: 'piutang',
  'cek pinjaman': 'piutang',
  'daftar pinjaman': 'piutang',
  utang: 'piutang',
  'cek utang': 'piutang',
  'daftar utang': 'piutang',
  hutang: 'piutang',
  'cek hutang': 'piutang',
  talangan: 'piutang',
  'cek talangan': 'piutang',
  undo: 'undo',
  reset: 'reset',
  help: 'help',
  bantuan: 'help',
  panduan: 'help',
  menu: 'help',
};

/**
 * Strips emojis, extra spaces, and outer punctuation so typed queries and quick chips
 * route deterministically to the same fast-path command.
 */
export function normalizeFastPathCommand(rawText: string): string {
  return rawText
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\/+/, '')
    .replace(/^[.,!?;:~`"'\s]+|[.,!?;:~`"'\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

const AMOUNT_UNIT_PATTERN = '(?:perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)';

const TRAILING_AMOUNT_REGEX =
  /^(.+?)\s+(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?$/i;

const STANDALONE_AMOUNT_REGEX =
  /^(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?$/i;

const RECONCILE_ABSOLUTE_REGEX =
  /^\/?(?:setsaldo|(?:set|ubah|ganti|koreksi|sesuaikan|atur)\s+saldo|saldo)\s+(?:dompet\s+)?([a-z0-9_-]+(?:\s+[a-z0-9_-]+)?)\s+(?:(?:jadi|menjadi|ke)\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?$/i;

const BARE_SALDO_NON_WALLET_WORDS =
  /\b(?:aslinya|asli|sebenarnya|real|nyata|riil|kemarin|kurang|lebih|tinggal|cuma|hanya|kan|saya|aku|gue|gw|minimal|maksimal|target|bulan|minggu|hari|terakhir|sebelumnya|berapa|apakah|bukan)\b/i;

const RECONCILE_REL_ADD_WALLET_FIRST_REGEX =
  /^(?:tambah|tambahkan|nambah|isi|naikkan)\s+saldo\s+(?:(?:ke|di|pada)\s+)?(?:dompet\s+)?([a-z0-9_-]+(?:\s+[a-z0-9_-]+)?)\s+(?:sebesar\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?$/i;

const RECONCILE_REL_ADD_AMOUNT_FIRST_REGEX =
  /^(?:tambah|tambahkan|nambah|isi|naikkan)\s+saldo\s+(?:sebesar\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?\s+(?:ke|di|pada)\s+(?:dompet\s+)?([a-z0-9_-]+(?:\s+[a-z0-9_-]+)?)$/i;

const RECONCILE_REL_SUB_WALLET_FIRST_REGEX =
  /^(?:kurangi|kurangin|potong|turunkan)\s+saldo\s+(?:(?:dari|di|pada)\s+)?(?:dompet\s+)?([a-z0-9_-]+(?:\s+[a-z0-9_-]+)?)\s+(?:sebesar\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?$/i;

const RECONCILE_REL_SUB_AMOUNT_FIRST_REGEX =
  /^(?:kurangi|kurangin|potong|turunkan)\s+saldo\s+(?:sebesar\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?\s+(?:dari|di|pada)\s+(?:dompet\s+)?([a-z0-9_-]+(?:\s+[a-z0-9_-]+)?)$/i;

const PASSIVE_RECEIVE_VERB_REGEX =
  /\bdi(kasih|beri|kirim|transfer|tf|bayar|balikin|kembalikan|cairin|cairkan|terima|dapat|traktir)\w*\b/i;

const NON_EXPENSE_INTENT_REGEX =
  /\b(?:saldo|dompet|rekening|rekonsiliasi|koreksi|revisi|sesuaikan|atur|set|ubah|ganti|reset|tambah|tambahkan|nambah|isi|topup|top\s+up|masuk|pemasukan|terima|dapat|dapet|sangu|uang\s+saku|uang\s+jajan|gaji|gajian|salary|bonus|hadiah|thr|angpao|honor|komisi|dividen|beasiswa|refund|cashback|freelance|lembur|insentif|om[sz]et|profit|tunjangan|reimburs\w*|jual|cair|kiriman|transferan|ortu|orang\s+tua|dari|oleh|kurangi|kurangin|potong|transfer|tf|pindah|kirim|tarik|setor|utang|hutang|ngutang|piutang|pinjaman|pinjam|minj[ae]m|dipinj[ae]m|talang|talangi|nalang|kasbon|cicil|lunasi|bayar\s+utang|bayar\s+hutang|sudah\s+bayar|tagihan|ngasih|kasih|memberi|budget|anggaran|cek|cari|lihat|riwayat|berapa|gimana|bagaimana|kenapa|apakah|tolong|coba|ralat|maksud|maksudnya|maksudku|harusnya|seharusnya)\b|\bsalah\b|\bitu\s+(?:pakai|pake|via|lewat)\b|\bbukan\b[\s\S]{1,35}\btapi\b/i;

export function hasNonExpenseIntentKeywords(text: string): boolean {
  if (text.includes('?')) return true;
  if (PASSIVE_RECEIVE_VERB_REGEX.test(text)) return true;
  return NON_EXPENSE_INTENT_REGEX.test(text);
}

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

const CONNECTORS = new Set(['pakai', 'pake', 'via', 'dari', 'lewat', 'qris']);
const DEBT_WALLET_CONNECTORS = new Set([
  'pakai',
  'pake',
  'via',
  'dari',
  'lewat',
  'qris',
  'ke',
  'masuk',
]);

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 0,
  januari: 0,
  january: 0,
  feb: 1,
  februari: 1,
  february: 1,
  peb: 1,
  pebruari: 1,
  mar: 2,
  maret: 2,
  march: 2,
  apr: 3,
  april: 3,
  mei: 4,
  may: 4,
  jun: 5,
  juni: 5,
  june: 5,
  jul: 6,
  juli: 6,
  july: 6,
  agu: 7,
  agustus: 7,
  aug: 7,
  august: 7,
  agt: 7,
  sep: 8,
  sept: 8,
  september: 8,
  okt: 9,
  oktober: 9,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  nop: 10,
  nopember: 10,
  des: 11,
  desember: 11,
  dec: 11,
  december: 11,
};

interface WalletAliasEntry {
  alias: string;
  slug: string;
  requiresConnector?: boolean;
}

const WALLET_ALIASES: readonly WalletAliasEntry[] = [
  { alias: 'shopee pay', slug: 'shopeepay' },
  { alias: 'uang tunai', slug: 'tunai' },
  { alias: 'shopeepay', slug: 'shopeepay' },
  { alias: 'sea bank', slug: 'seabank' },
  { alias: 'seabank', slug: 'seabank' },
  { alias: 'go-pay', slug: 'gopay' },
  { alias: 'gopay', slug: 'gopay' },
  { alias: 'mybca', slug: 'bca' },
  { alias: 'm-bca', slug: 'bca' },
  { alias: 'tunai', slug: 'tunai' },
  { alias: 'kontan', slug: 'tunai' },
  { alias: 'shopee', slug: 'shopeepay', requiresConnector: true },
  { alias: 'shopy', slug: 'shopeepay' },
  { alias: 'spay', slug: 'shopeepay' },
  { alias: 'mbca', slug: 'bca' },
  { alias: 'cash', slug: 'tunai' },
  { alias: 'dana', slug: 'dana' },
  { alias: 'bca', slug: 'bca' },
  { alias: 'ovo', slug: 'ovo' },
  { alias: 'sb', slug: 'seabank' },
  { alias: 'gp', slug: 'gopay' },
];

export function resolveWalletAlias(
  rawAlias: string,
  hasConnector: boolean = true
): string | null {
  const norm = rawAlias.trim().toLowerCase();
  for (const entry of WALLET_ALIASES) {
    if (entry.alias === norm) {
      if (entry.requiresConnector && !hasConnector) {
        return null;
      }
      return entry.slug;
    }
  }
  return null;
}

/**
 * Strict Literal Rupiah converter:
 * - Plain numbers without unit ("100", "500", "2.000", "350.000.000") are NEVER implicitly multiplied.
 * - Explicit x1 units: "rp", "rupiah", "perak".
 * - Explicit x1,000 units: "k", "rb", "ribu".
 * - Explicit x1,000,000 units: "jt", "juta".
 * - Explicit x1,000,000,000 units: "m", "miliar", "milyar".
 */
function convertIndonesianAmount(
  rawNumber: string,
  unit?: string,
  allowZero: boolean = false
): number | null {
  const normalizedUnit = unit?.trim().toLowerCase();
  const multiplier =
    normalizedUnit && normalizedUnit in UNIT_MULTIPLIERS
      ? UNIT_MULTIPLIERS[normalizedUnit]
      : 1;

  if (multiplier > 1) {
    // With an explicit multiplier unit (k, rb, ribu, jt, juta, m, miliar, milyar),
    // treat '.' or ',' as decimal separator (unless Indonesian thousand groups like 1.000rb).
    const isThousandGrouped = /^\d{1,3}(?:\.\d{3})+$/.test(rawNumber);
    const numeric = isThousandGrouped
      ? Number(rawNumber.replace(/\./g, ''))
      : Number(rawNumber.replace(',', '.'));
    if (!Number.isFinite(numeric)) return null;
    if (!allowZero && numeric <= 0) return null;
    if (allowZero && numeric < 0) return null;
    return Math.round(numeric * multiplier);
  }

  // Without a multiplier unit (plain number, "rp", "rupiah", "perak"):
  // 1. Indonesian thousand separators with optional cents ("2.000", "25.000,50", "350.000.000,00")
  const idGroupedMatch = rawNumber.match(/^(\d{1,3}(?:\.\d{3})+)(?:,(\d{1,2}))?$/);
  if (idGroupedMatch) {
    const intPart = Number.parseInt(idGroupedMatch[1].replace(/\./g, ''), 10);
    const fracPart = idGroupedMatch[2] ? Number.parseFloat(`0.${idGroupedMatch[2]}`) : 0;
    const parsed = Math.round(intPart + fracPart);
    if (!Number.isFinite(parsed)) return null;
    if (!allowZero && parsed <= 0) return null;
    if (allowZero && parsed < 0) return null;
    return parsed;
  }

  // 2. English thousand separators with optional cents ("25,000", "1,500,000.50")
  const enGroupedMatch = rawNumber.match(/^(\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/);
  if (enGroupedMatch) {
    const intPart = Number.parseInt(enGroupedMatch[1].replace(/,/g, ''), 10);
    const fracPart = enGroupedMatch[2] ? Number.parseFloat(`0.${enGroupedMatch[2]}`) : 0;
    const parsed = Math.round(intPart + fracPart);
    if (!Number.isFinite(parsed)) return null;
    if (!allowZero && parsed <= 0) return null;
    if (allowZero && parsed < 0) return null;
    return parsed;
  }

  // 3. Reject ambiguous bare dot decimals without unit ("5.5", "2.5") instead of turning "5.5" into 55
  if (/^\d+\.\d+$/.test(rawNumber)) {
    return null;
  }

  // 4. Plain integer or Indonesian comma-decimal ("25000", "25000,50")
  if (!/^\d+(?:,\d{1,2})?$/.test(rawNumber)) return null;

  const parsed = Math.round(Number.parseFloat(rawNumber.replace(',', '.')));
  if (!Number.isFinite(parsed)) return null;
  if (!allowZero && parsed <= 0) return null;
  if (allowZero && parsed < 0) return null;
  return parsed;
}

/**
 * Parses a standalone Indonesian nominal expression strictly as literal Rupiah.
 * Examples:
 * - "100" -> 100
 * - "100 perak" -> 100
 * - "Rp 2.500" -> 2500
 * - "25k" / "25rb" / "25 ribu" -> 25000
 * - "2 juta" / "2jt" -> 2000000
 * - "1,5 juta" / "1.5jt" -> 1500000
 * - "1m" / "1 miliar" -> 1000000000
 */
export function parseIndonesianAmount(
  rawText: string,
  allowZero: boolean = false
): number | null {
  const cleaned = rawText.trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  const match = cleaned.match(STANDALONE_AMOUNT_REGEX);
  if (!match) return null;
  return convertIndonesianAmount(match[1], match[2], allowZero);
}

/**
 * Extracts all explicit monetary amounts mentioned in a raw user message using
 * strict literal Rupiah rules (used to guard against LLM implicit x1000 hallucinations).
 */
export function extractExplicitAmountsFromText(text: string): number[] {
  const regex = new RegExp(
    `(?:^|[\\s(])(?:rp\\.?\\s*)?(\\d+(?:[.,]\\d+)*)(?:\\s*(${AMOUNT_UNIT_PATTERN}))?(?=[\\s.,!?;:)]|$)`,
    'gi'
  );
  const results: number[] = [];
  for (const m of text.matchAll(regex)) {
    const val = convertIndonesianAmount(m[1], m[2], false);
    if (val !== null && val > 0) {
      results.push(val);
    }
  }
  return results;
}

const STRIP_DATE_TIME_FOR_AMOUNT_COUNT = (text: string): string =>
  text
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ')
    .replace(
      /\b\d{1,2}\s+(?:jan(?:uari)?|feb(?:ruari)?|peb(?:ruari)?|mar(?:et)?|apr(?:il)?|mei|jun(?:i)?|jul(?:i)?|agu(?:stus)?|agt|sep(?:tember)?|okt(?:ober)?|nov(?:ember)?|nop(?:ember)?|des(?:ember)?|january|february|march|may|june|july|august|october|november|december)(?:\s+\d{4})?\b/gi,
      ' '
    )
    .replace(/\b(?:jam|pukul)\s+\d{1,2}[:.]\d{2}\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ');

/**
 * Counts distinct Indonesian monetary amount tokens in text (ignoring small bare quantities
 * like "2" in "beli 2 kopi 50k" and calendar dates/times).
 * Recognizes:
 * - Explicit Rp prefix ("Rp50.000", "Rp 2.000")
 * - Explicit Indonesian units ("2 juta", "1,5 juta", "2.5 jt", "350k", "50rb", "1,5k", "50 ribu")
 * - Thousand-grouped Rupiah ("45.000", "1.500.000")
 * - Plain standalone integers >= 1000 ("25000", "50000")
 */
export function countMonetaryAmountTokens(rawText: string): number {
  const cleaned = STRIP_DATE_TIME_FOR_AMOUNT_COUNT(rawText);
  const regex = new RegExp(
    `(?:^|[\\s(,;])(rp\\.?\\s*)?(\\d+(?:[.,]\\d+)*)(?:\\s*(${AMOUNT_UNIT_PATTERN}))?(?=$|[\\s,.;:!?()[\\]{}/+-])`,
    'gi'
  );
  let count = 0;
  for (const m of cleaned.matchAll(regex)) {
    const hasRpPrefix = Boolean(m[1] && m[1].trim());
    const numStr = m[2];
    const unit = m[3];
    const hasUnit = Boolean(unit && unit.trim());
    const isThousandGrouped =
      /^\d{1,3}(?:\.\d{3})+(?:,0+)?$/.test(numStr) ||
      /^\d{1,3}(?:,\d{3})+$/.test(numStr);

    if (hasRpPrefix || hasUnit || isThousandGrouped) {
      const val = convertIndonesianAmount(numStr, unit, false);
      if (val !== null && val > 0) {
        count += 1;
      }
      continue;
    }

    const plainInt = Number.parseInt(numStr, 10);
    if (Number.isFinite(plainInt) && plainInt >= 1000) {
      count += 1;
    }
  }
  return count;
}

const LEADING_FILLER_PREFIX_REGEX =
  /^(?:(?:tadi|barusan|baru\s+aja|barusan\s+aja)\s+)?(?:saya|aku|gue|gw)\s+(?=[a-zA-Z])/i;

/**
 * Splits multi-item transaction messages cleanly on newlines (`\n`), semicolons (`;`),
 * or commas NOT directly followed by a digit (`/(?:\r?\n|;|,(?!\d))/`), so Indonesian
 * decimal commas like "1,5 juta" or "2,5 juta" are NEVER split mid-number.
 */
export function splitMultiItemTransactionLines(rawText: string): string[] {
  const rawSegments = rawText
    .split(/(?:\r?\n|;|,(?!\d))/)
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0);

  if (rawSegments.length <= 1) {
    return rawSegments;
  }

  // Strip conversational first-person prefix on segment #1 only when it leaves a valid item
  const first = rawSegments[0];
  const strippedFirst = first.replace(LEADING_FILLER_PREFIX_REGEX, '').trim();
  if (
    strippedFirst &&
    strippedFirst !== first &&
    TRAILING_AMOUNT_REGEX.test(strippedFirst)
  ) {
    return [strippedFirst, ...rawSegments.slice(1)];
  }

  return rawSegments;
}

/**
 * Parses a multi-item transaction list deterministically ONLY when every split segment
 * cleanly parses as a transaction or transfer (>= 2 items). Returns null if ambiguous
 * so callers can route to AI Agent without risking silent single-item hijacking.
 */
export function parseMultiItemTransactions(
  rawText: string,
  referenceNow: Date = new Date()
): Array<Extract<ParsedMessage, { kind: 'transaction' | 'transfer' }>> | null {
  const segments = splitMultiItemTransactionLines(rawText);
  if (segments.length < 2) return null;

  const parsedItems: Array<
    Extract<ParsedMessage, { kind: 'transaction' | 'transfer' }>
  > = [];
  for (const seg of segments) {
    const parsed = parseMessage(seg, referenceNow);
    if (parsed.kind !== 'transaction' && parsed.kind !== 'transfer') {
      return null;
    }
    parsedItems.push(parsed);
  }

  return parsedItems.length >= 2 ? parsedItems : null;
}

/**
 * Guards against LLM hallucinating implicit x1000 multiplication on plain integers
 * (e.g. user wrote "syamsu membayar hutang 100", LLM proposed 100000 -> corrects back to 100).
 */
export function reconcileAmountWithUserText(
  llmAmount: number,
  rawUserText: string
): number {
  const rounded = Math.round(llmAmount);
  if (!Number.isFinite(rounded) || rounded <= 0) return rounded;

  const explicitAmounts = extractExplicitAmountsFromText(rawUserText);
  if (explicitAmounts.length === 0) return rounded;
  if (explicitAmounts.includes(rounded)) return rounded;

  // If user clearly wrote a single literal amount (e.g. 100) and LLM multiplied it by 1000 (100000),
  // enforce the user's exact literal amount.
  if (explicitAmounts.length === 1) {
    const literal = explicitAmounts[0];
    if (rounded === literal * 1000 || rounded === literal * 1_000_000) {
      return literal;
    }
  }

  return rounded;
}

function buildWibNoonIso(year: number, monthIndex: number, day: number): string {
  const utcMs = Date.UTC(year, monthIndex, day, 12, 0, 0, 0) - WIB_OFFSET_MS;
  return new Date(utcMs).toISOString();
}

function isValidCalendarDate(year: number, monthIndex: number, day: number): boolean {
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, monthIndex, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === monthIndex &&
    d.getUTCDate() === day
  );
}

/**
 * Extracts relative or explicit Indonesian/English backdate markers in WIB (Asia/Jakarta).
 * Uses 12:00 WIB for backdated entries to avoid UTC day-boundary shifts.
 */
export function extractBackdate(
  text: string,
  referenceNow: Date = new Date()
): {
  cleanedText: string;
  occurredAt: string | null;
  isBackdated: boolean;
} {
  const wibNow = new Date(referenceNow.getTime() + WIB_OFFSET_MS);
  const curY = wibNow.getUTCFullYear();
  const curM = wibNow.getUTCMonth();
  const curD = wibNow.getUTCDate();

  const stripMatch = (match: RegExpMatchArray): string => {
    const idx = match.index ?? 0;
    const before = text.slice(0, idx);
    const after = text.slice(idx + match[0].length);
    return `${before} ${after}`.replace(/\s+/g, ' ').trim();
  };

  // 1. "<N> hari (yang/yg) lalu"
  const daysAgoMatch = text.match(/(?:^|\s)(\d+)\s+hari\s+(?:yang\s+|yg\s+)?lalu(?=\s|$)/i);
  if (daysAgoMatch) {
    const daysAgo = Number.parseInt(daysAgoMatch[1], 10);
    if (daysAgo > 0 && daysAgo <= 3650) {
      const target = new Date(Date.UTC(curY, curM, curD - daysAgo));
      return {
        cleanedText: stripMatch(daysAgoMatch),
        occurredAt: buildWibNoonIso(
          target.getUTCFullYear(),
          target.getUTCMonth(),
          target.getUTCDate()
        ),
        isBackdated: true,
      };
    }
  }

  // 2. "kemarin" / "kmrn"
  const yesterdayMatch = text.match(/(?:^|\s)(?:kemarin|kmrn)(?=\s|$)/i);
  if (yesterdayMatch) {
    const target = new Date(Date.UTC(curY, curM, curD - 1));
    return {
      cleanedText: stripMatch(yesterdayMatch),
      occurredAt: buildWibNoonIso(
        target.getUTCFullYear(),
        target.getUTCMonth(),
        target.getUTCDate()
      ),
      isBackdated: true,
    };
  }

  // 3. Explicit month name: "(tgl/tanggal) 18 nov (2025)"
  const monthNameMatch = text.match(
    /(?:^|\s)(?:(?:tgl|tanggal)\s+)?(\d{1,2})\s+(jan(?:uari|uary)?|feb(?:ruari|uary)?|peb(?:ruari)?|mar(?:et|ch)?|apr(?:il)?|mei|may|jun(?:i|e)?|jul(?:i|y)?|agu(?:stus)?|aug(?:ust)?|agt|sep(?:t|tember)?|okt(?:ober)?|oct(?:ober)?|nov(?:ember)?|nop(?:ember)?|des(?:ember)?|dec(?:ember)?)(?:\s+(\d{4}))?(?=\s|$)/i
  );
  if (monthNameMatch) {
    const day = Number.parseInt(monthNameMatch[1], 10);
    const monthIndex = MONTH_NAME_MAP[monthNameMatch[2].toLowerCase()];
    let year = monthNameMatch[3] ? Number.parseInt(monthNameMatch[3], 10) : curY;

    if (monthIndex !== undefined) {
      if (
        !monthNameMatch[3] &&
        (monthIndex > curM || (monthIndex === curM && day > curD))
      ) {
        year = curY - 1;
      }

      if (isValidCalendarDate(year, monthIndex, day)) {
        const isSameDay = year === curY && monthIndex === curM && day === curD;
        return {
          cleanedText: stripMatch(monthNameMatch),
          occurredAt: isSameDay ? null : buildWibNoonIso(year, monthIndex, day),
          isBackdated: !isSameDay,
        };
      }
    }
  }

  // 4. ISO format: YYYY-MM-DD
  const isoMatch = text.match(/(?:^|\s)(\d{4})-(\d{1,2})-(\d{1,2})(?=\s|$)/);
  if (isoMatch) {
    const year = Number.parseInt(isoMatch[1], 10);
    const monthIndex = Number.parseInt(isoMatch[2], 10) - 1;
    const day = Number.parseInt(isoMatch[3], 10);
    if (isValidCalendarDate(year, monthIndex, day)) {
      const isSameDay = year === curY && monthIndex === curM && day === curD;
      return {
        cleanedText: stripMatch(isoMatch),
        occurredAt: isSameDay ? null : buildWibNoonIso(year, monthIndex, day),
        isBackdated: !isSameDay,
      };
    }
  }

  // 5. Numeric DD/MM(/YYYY) or DD-MM(-YYYY)
  const numericMatch = text.match(
    /(?:^|\s)(?:(?:tgl|tanggal)\s+)?(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{4}))?(?=\s|$)/i
  );
  if (numericMatch) {
    const day = Number.parseInt(numericMatch[1], 10);
    const monthIndex = Number.parseInt(numericMatch[2], 10) - 1;
    let year = numericMatch[3] ? Number.parseInt(numericMatch[3], 10) : curY;

    if (
      !numericMatch[3] &&
      (monthIndex > curM || (monthIndex === curM && day > curD))
    ) {
      year = curY - 1;
    }

    if (isValidCalendarDate(year, monthIndex, day)) {
      const isSameDay = year === curY && monthIndex === curM && day === curD;
      return {
        cleanedText: stripMatch(numericMatch),
        occurredAt: isSameDay ? null : buildWibNoonIso(year, monthIndex, day),
        isBackdated: !isSameDay,
      };
    }
  }

  // 6. "tgl 18" / "tanggal 18"
  const tglOnlyMatch = text.match(/(?:^|\s)(?:tgl|tanggal)\s+(\d{1,2})(?=\s|$)/i);
  if (tglOnlyMatch) {
    const day = Number.parseInt(tglOnlyMatch[1], 10);
    let year = curY;
    let monthIndex = curM;
    if (day > curD) {
      monthIndex -= 1;
      if (monthIndex < 0) {
        monthIndex = 11;
        year -= 1;
      }
    }
    if (isValidCalendarDate(year, monthIndex, day)) {
      const isSameDay = year === curY && monthIndex === curM && day === curD;
      return {
        cleanedText: stripMatch(tglOnlyMatch),
        occurredAt: isSameDay ? null : buildWibNoonIso(year, monthIndex, day),
        isBackdated: !isSameDay,
      };
    }
  }

  return { cleanedText: text, occurredAt: null, isBackdated: false };
}

function tryParseReconcile(
  normalized: string,
  rawText: string
): ParsedMessage | null {
  const buildResult = (
    rawWallet: string,
    numStr: string,
    unitStr: string | undefined,
    mode: 'absolute' | 'relative_add' | 'relative_subtract'
  ): ParsedMessage | null => {
    const cleanWallet = rawWallet
      .trim()
      .toLowerCase()
      .replace(/\s+(?:jadi|menjadi|ke)$/i, '')
      .trim();
    const walletSlug = resolveWalletAlias(cleanWallet, true) ?? cleanWallet;
    const amount = convertIndonesianAmount(numStr, unitStr, true);
    if (amount === null || amount < 0 || (mode !== 'absolute' && amount <= 0)) {
      return {
        kind: 'unknown',
        rawText,
        reason: 'Nominal saldo tidak valid.',
      };
    }
    return {
      kind: 'reconcile',
      walletSlug,
      targetBalance: amount,
      ...(mode !== 'absolute' ? { mode } : {}),
      rawText,
    };
  };

  let m = normalized.match(RECONCILE_REL_ADD_AMOUNT_FIRST_REGEX);
  if (m) return buildResult(m[3], m[1], m[2], 'relative_add');

  m = normalized.match(RECONCILE_REL_ADD_WALLET_FIRST_REGEX);
  if (m) return buildResult(m[1], m[2], m[3], 'relative_add');

  m = normalized.match(RECONCILE_REL_SUB_AMOUNT_FIRST_REGEX);
  if (m) return buildResult(m[3], m[1], m[2], 'relative_subtract');

  m = normalized.match(RECONCILE_REL_SUB_WALLET_FIRST_REGEX);
  if (m) return buildResult(m[1], m[2], m[3], 'relative_subtract');

  if (normalized.includes('?')) return null;

  m = normalized.match(RECONCILE_ABSOLUTE_REGEX);
  if (m) {
    const isBareSaldoPrefix = /^saldo\s+/i.test(normalized);
    if (isBareSaldoPrefix && BARE_SALDO_NON_WALLET_WORDS.test(m[1])) {
      return null;
    }
    return buildResult(m[1], m[2], m[3], 'absolute');
  }

  if (
    /^\/?(?:setsaldo|(?:set|ubah|ganti|koreksi|sesuaikan|atur)\s+saldo|saldo)\b.*\s-\d/i.test(
      normalized
    )
  ) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Saldo dompet tidak boleh negatif (minimal Rp0).',
    };
  }

  return null;
}

function extractWalletFromDebtText(text: string): {
  remainingText: string;
  walletSlug: string | null;
} {
  let walletSlug: string | null = null;
  const tokens: string[] = [];
  for (const t of text.split(' ')) {
    if (/^@[a-zA-Z0-9_-]+$/.test(t) && walletSlug === null) {
      const rawTag = t.slice(1).toLowerCase();
      walletSlug = resolveWalletAlias(rawTag, true) ?? rawTag;
      continue;
    }
    tokens.push(t);
  }
  let body = tokens.join(' ').trim();

  if (walletSlug === null && body) {
    const bodyTokens = body.split(' ');
    for (const entry of WALLET_ALIASES) {
      const aliasTokens = entry.alias.split(' ');
      if (bodyTokens.length <= aliasTokens.length) continue;
      const tail = bodyTokens.slice(-aliasTokens.length).join(' ').toLowerCase();
      if (tail !== entry.alias) continue;

      let cutCount = aliasTokens.length;
      let hasConnector = false;
      for (let step = 0; step < 2; step++) {
        const idx = bodyTokens.length - cutCount - 1;
        if (idx >= 1 && DEBT_WALLET_CONNECTORS.has(bodyTokens[idx].toLowerCase())) {
          hasConnector = true;
          cutCount++;
        } else {
          break;
        }
      }

      if (entry.requiresConnector && !hasConnector) continue;

      const remaining = bodyTokens.slice(0, bodyTokens.length - cutCount).join(' ').trim();
      if (remaining.length > 0) {
        body = remaining;
        walletSlug = entry.slug;
        break;
      }
    }
  }

  return { remainingText: body, walletSlug };
}

/**
 * Parses natural-language loan/debt payment sentences deterministically:
 * 1) User pays friend (payable / Utangku):
 *    "aku bayar hutang ke budi 50rb", "bayar utang ke budi 100k bca", "saya cicil pinjaman ke andi 500"
 * 2) Friend pays user (receivable / Dipinjam Teman):
 *    "syamsu bayar hutang 2 juta", "syamsu membayar hutang 100", "andi nyicil pinjaman 50k bca"
 */
function tryParseNaturalDebtPayment(
  normalized: string,
  rawText: string
): ParsedMessage | null {
  // Pattern A: User pays friend -> payable ("Utangku")
  const payableMatch = normalized.match(
    /^(?:(?:aku|saya|gue|gw|ku)\s+)?(?:bayar|membayar|cicil|nyicil|mencicil|lunasi|lunasin|melunasi)\s+(?:hutang|utang|pinjaman)\s+(?:ke|kepada)\s+(.+)$/i
  );
  if (payableMatch) {
    const { remainingText, walletSlug } = extractWalletFromDebtText(
      payableMatch[1].trim()
    );
    let body = remainingText;
    let amount: number | null = null;

    const amtMatch = body.match(TRAILING_AMOUNT_REGEX);
    if (amtMatch) {
      const parsedAmt = convertIndonesianAmount(amtMatch[2], amtMatch[3]);
      if (parsedAmt !== null && parsedAmt > 0) {
        amount = parsedAmt;
        body = amtMatch[1].replace(/\s+(?:sebesar|senilai|nominal)$/i, '').trim();
      }
    }

    if (body) {
      return {
        kind: 'pay_debt',
        direction: 'payable',
        counterpartyQuery: body,
        amount,
        walletSlug,
        rawText,
      };
    }
  }

  // Pattern B: Friend pays user -> receivable ("Dipinjam Teman")
  const receivableMatch = normalized.match(
    /^([a-zA-Z][a-zA-Z0-9\s.'-]{0,40}?)\s+(?:sudah\s+|udah\s+)?(?:bayar|membayar|cicil|nyicil|mencicil|lunasi|lunasin|melunasi|balikin|kembalikan)\s+(?:hutang|utang|pinjaman|piutang|talangan)(?:nya)?(?:\s+(.+))?$/i
  );
  if (receivableMatch) {
    const subject = receivableMatch[1].trim();
    const subjectTokens = subject.toLowerCase().split(/\s+/).filter(Boolean);
    const hasBlockedSubjectToken = subjectTokens.some((tok) =>
      /^(?:aku|saya|gue|gw|ku|kita|kami|berapa|apakah|siapa|kenapa|gimana|bagaimana|tolong|coba|cek|lihat|daftar|rekap|total|semua|tagihan|yang|sudah|udah|belum|tidak|jangan|kalau|jika|bila)$/.test(
        tok
      )
    );
    if (subjectTokens.length >= 1 && subjectTokens.length <= 3 && !hasBlockedSubjectToken) {
      const tailRaw = (receivableMatch[2] ?? '').trim();
      let walletSlug: string | null = null;
      let amount: number | null = null;

      if (tailRaw) {
        const extracted = extractWalletFromDebtText(tailRaw);
        walletSlug = extracted.walletSlug;
        const amtCandidate = extracted.remainingText
          .replace(/^(?:sebesar|senilai|nominal|ke\s+(?:aku|saya|gue|gw)|ke\s+dompet)\s+/i, '')
          .trim();

        if (amtCandidate) {
          const parsedAmt = parseIndonesianAmount(amtCandidate);
          if (parsedAmt !== null && parsedAmt > 0) {
            amount = parsedAmt;
          } else {
            // Tail contains non-amount words (e.g. "sebesar 2 juta ..."), try trailing amount regex
            const trailing = amtCandidate.match(TRAILING_AMOUNT_REGEX);
            if (trailing) {
              const fallbackAmt = convertIndonesianAmount(trailing[2], trailing[3]);
              if (fallbackAmt !== null && fallbackAmt > 0) {
                amount = fallbackAmt;
              }
            }
          }
        }
      }

      return {
        kind: 'pay_debt',
        direction: 'receivable',
        counterpartyQuery: subject,
        amount,
        walletSlug,
        rawText,
      };
    }
  }

  return null;
}

function tryParseSettleReceivable(
  normalized: string,
  rawText: string
): ParsedMessage | null {
  const prefixMatch = normalized.match(
    /^\/?(?:lunas|bayar\s+utang|bayar\s+hutang|pelunasan)\s+(.+)$/i
  );
  if (!prefixMatch) return null;

  let body = prefixMatch[1].trim();
  if (!body) return null;

  // Extract optional @wallet
  let walletSlug: string | null = null;
  const tokens: string[] = [];
  for (const t of body.split(' ')) {
    if (/^@[a-zA-Z0-9_-]+$/.test(t) && walletSlug === null) {
      const rawTag = t.slice(1).toLowerCase();
      walletSlug = resolveWalletAlias(rawTag, true) ?? rawTag;
      continue;
    }
    tokens.push(t);
  }
  body = tokens.join(' ').trim();

  // Extract optional trailing natural wallet (e.g. "andi bca", "andi 50k gopay", "andi via seabank")
  if (walletSlug === null) {
    const bodyTokens = body.split(' ');
    for (const entry of WALLET_ALIASES) {
      const aliasTokens = entry.alias.split(' ');
      if (bodyTokens.length <= aliasTokens.length) continue;
      const tail = bodyTokens.slice(-aliasTokens.length).join(' ').toLowerCase();
      if (tail !== entry.alias) continue;

      let cutCount = aliasTokens.length;
      let hasConnector = false;
      for (let step = 0; step < 2; step++) {
        const idx = bodyTokens.length - cutCount - 1;
        if (idx >= 1 && CONNECTORS.has(bodyTokens[idx].toLowerCase())) {
          hasConnector = true;
          cutCount++;
        } else {
          break;
        }
      }

      if (entry.requiresConnector && !hasConnector) continue;

      const remaining = bodyTokens.slice(0, bodyTokens.length - cutCount).join(' ').trim();
      if (remaining.length > 0) {
        body = remaining;
        walletSlug = entry.slug;
        break;
      }
    }
  }

  // Extract optional trailing amount (e.g. "andi 50k")
  let amount: number | null = null;
  const amtMatch = body.match(TRAILING_AMOUNT_REGEX);
  if (amtMatch) {
    const parsedAmt = convertIndonesianAmount(amtMatch[2], amtMatch[3]);
    if (parsedAmt !== null && parsedAmt > 0) {
      amount = parsedAmt;
      body = amtMatch[1].trim();
    }
  }

  if (!body) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Nama teman untuk pelunasan piutang harus diisi.',
    };
  }

  const SETTLE_STOPWORDS = new Set([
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
    'siap',
    'beres',
    'nih',
    'aja',
    'saja',
  ]);
  const bodyNormTokens = body
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (
    bodyNormTokens.length === 0 ||
    bodyNormTokens.every((t) => SETTLE_STOPWORDS.has(t))
  ) {
    return null;
  }

  return {
    kind: 'settle_receivable',
    debtorQuery: body,
    amount,
    walletSlug,
    rawText,
  };
}

function tryParseTransfer(
  normalized: string,
  rawText: string,
  occurredAt: string | null,
  isBackdated: boolean
): ParsedMessage | null {
  const isTransferVerb = /^(?:transfer|tf|pindah)\s+/i.test(normalized);
  const isTopupVerb = /^(?:topup|top\s+up|isi\s+saldo)\s+/i.test(normalized);

  if (!isTransferVerb && !isTopupVerb) {
    return null;
  }

  let body = normalized;
  let adminFee = 0;

  const feeMatch = body.match(
    /\s+(?:\+\s*)?(?:biaya\s+)?admin\s+(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?$/i
  );
  if (feeMatch) {
    const parsedFee = convertIndonesianAmount(feeMatch[1], feeMatch[2]);
    if (parsedFee === null || parsedFee < 0) {
      return {
        kind: 'unknown',
        rawText,
        reason: 'Biaya admin transfer tidak valid.',
      };
    }
    adminFee = parsedFee;
    body = body.slice(0, feeMatch.index).trim();
  }

  const amountMatch = body.match(TRAILING_AMOUNT_REGEX);
  if (!amountMatch) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Nominal transfer tidak ditemukan.',
    };
  }

  const amount = convertIndonesianAmount(amountMatch[2], amountMatch[3]);
  if (amount === null || amount <= 0) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Nominal transfer harus lebih dari 0.',
    };
  }

  const walletsPart = amountMatch[1].trim();

  if (isTransferVerb) {
    const withoutVerb = walletsPart
      .replace(/^(?:transfer|tf|pindah)\s+/i, '')
      .trim();

    const keSplit = withoutVerb.split(/\s+ke\s+/i);
    let rawFrom: string | undefined;
    let rawTo: string | undefined;

    if (keSplit.length === 2) {
      rawFrom = keSplit[0].trim();
      rawTo = keSplit[1].trim();
    } else {
      const parts = withoutVerb.split(' ');
      if (parts.length === 2) {
        [rawFrom, rawTo] = parts;
      }
    }

    if (!rawFrom || !rawTo) {
      return {
        kind: 'unknown',
        rawText,
        reason: 'Format transfer harus menyertakan dompet asal dan tujuan.',
      };
    }

    const fromWalletSlug =
      resolveWalletAlias(rawFrom, true) ?? rawFrom.toLowerCase();
    const toWalletSlug =
      resolveWalletAlias(rawTo, true) ?? rawTo.toLowerCase();

    return {
      kind: 'transfer',
      fromWalletSlug,
      toWalletSlug,
      amount,
      adminFee,
      ...(isBackdated ? { occurredAt, isBackdated } : {}),
      rawText,
    };
  }

  const withoutTopup = walletsPart
    .replace(/^(?:topup|top\s+up|isi\s+saldo)\s+/i, '')
    .trim();
  const dariSplit = withoutTopup.split(/\s+dari\s+/i);
  if (dariSplit.length !== 2) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Format top-up gunakan: topup <tujuan> dari <asal> <nominal>.',
    };
  }

  const rawTo = dariSplit[0].trim();
  const rawFrom = dariSplit[1].trim();
  const toWalletSlug = resolveWalletAlias(rawTo, true) ?? rawTo.toLowerCase();
  const fromWalletSlug =
    resolveWalletAlias(rawFrom, true) ?? rawFrom.toLowerCase();

  return {
    kind: 'transfer',
    fromWalletSlug,
    toWalletSlug,
    amount,
    adminFee,
    ...(isBackdated ? { occurredAt, isBackdated } : {}),
    rawText,
  };
}

function extractTrailingNaturalWallet(
  text: string,
  requireTrailingAmount: boolean = true
): {
  cleanedText: string;
  walletSlug: string | null;
} {
  const tokens = text.split(' ');
  if (tokens.length < 2) {
    return { cleanedText: text, walletSlug: null };
  }

  for (const entry of WALLET_ALIASES) {
    const aliasTokens = entry.alias.split(' ');
    if (tokens.length <= aliasTokens.length) continue;

    const tail = tokens.slice(-aliasTokens.length).join(' ').toLowerCase();
    if (tail !== entry.alias) continue;

    let cutCount = aliasTokens.length;
    let hasConnector = false;

    for (let step = 0; step < 2; step++) {
      const idx = tokens.length - cutCount - 1;
      if (idx >= 1 && CONNECTORS.has(tokens[idx].toLowerCase())) {
        hasConnector = true;
        cutCount++;
      } else {
        break;
      }
    }

    if (entry.requiresConnector && !hasConnector) {
      continue;
    }

    const candidateRemaining = tokens.slice(0, tokens.length - cutCount).join(' ');
    if (!requireTrailingAmount || TRAILING_AMOUNT_REGEX.test(candidateRemaining)) {
      return {
        cleanedText: candidateRemaining,
        walletSlug: entry.slug,
      };
    }
  }

  return { cleanedText: text, walletSlug: null };
}

/**
 * Deterministic Reverse-Token Message Parser.
 * Zero-LLM, zero-cost, < 0.2ms execution.
 */
export function parseMessage(
  rawText: string,
  referenceNow: Date = new Date()
): ParsedMessage {
  let normalized = rawText.trim().replace(/\s+/g, ' ');
  if (!normalized) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Pesan kosong.',
    };
  }

  // 1. Quick command detection (case-insensitive, strips emojis/outer punctuation)
  const fastNormalized = normalizeFastPathCommand(rawText);
  const aliasedCommand = FAST_PATH_COMMAND_ALIASES[fastNormalized];
  if (aliasedCommand && COMMANDS.has(aliasedCommand)) {
    return {
      kind: 'command',
      command: aliasedCommand,
      rawText,
    };
  }

  // 2. Balance reconciliation command (/setsaldo)
  const reconcileParsed = tryParseReconcile(normalized, rawText);
  if (reconcileParsed) {
    return reconcileParsed;
  }

  // 2b. Natural-language debt payment (payable & receivable) before legacy settle_receivable
  const naturalDebtPayment = tryParseNaturalDebtPayment(normalized, rawText);
  if (naturalDebtPayment) {
    return naturalDebtPayment;
  }

  // 2c. Settle receivable command (lunas / bayar utang <nama>)
  const settleParsed = tryParseSettleReceivable(normalized, rawText);
  if (settleParsed) {
    return settleParsed;
  }

  // 3. Extract optional backdating marker before transfer/transaction parsing
  const backdate = extractBackdate(normalized, referenceNow);
  normalized = backdate.cleanedText;

  if (!normalized) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Format transaksi tidak lengkap.',
    };
  }

  // 4. Transfer / Top-Up detection
  const transferParsed = tryParseTransfer(
    normalized,
    rawText,
    backdate.occurredAt,
    backdate.isBackdated
  );
  if (transferParsed) {
    return transferParsed;
  }

  // 5. Income vs Expense detection via leading '+'
  let type: 'expense' | 'income' = 'expense';
  if (normalized.startsWith('+')) {
    type = 'income';
    normalized = normalized.slice(1).trim();
  }

  if (!normalized) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Format transaksi tidak lengkap.',
    };
  }

  // 6. Extract optional @wallet_slug and #category_slug from any position
  let walletSlug: string | null = null;
  let categorySlug: string | null = null;
  const remainingTokens: string[] = [];

  for (const token of normalized.split(' ')) {
    if (/^@[a-zA-Z0-9_-]+$/.test(token) && walletSlug === null) {
      const rawTag = token.slice(1).toLowerCase();
      walletSlug = resolveWalletAlias(rawTag, true) ?? rawTag;
      continue;
    }
    if (/^#[a-zA-Z0-9_-]+$/.test(token) && categorySlug === null) {
      categorySlug = token.slice(1).toLowerCase();
      continue;
    }
    remainingTokens.push(token);
  }

  let cleanedText = remainingTokens.join(' ').trim();
  if (!cleanedText) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Deskripsi dan nominal transaksi tidak ditemukan.',
    };
  }

  // Check non-expense intent AFTER stripping explicit @wallet / #category tags (e.g. #tagihan)
  if (type === 'expense' && hasNonExpenseIntentKeywords(cleanedText)) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Instruksi non-pengeluaran diteruskan ke AI Agent.',
    };
  }

  // 7. Extract optional trailing natural-language wallet
  if (walletSlug === null) {
    const extracted = extractTrailingNaturalWallet(cleanedText);
    cleanedText = extracted.cleanedText;
    walletSlug = extracted.walletSlug;
  }

  if (/(?:^|\s)-\s*\d/.test(cleanedText)) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Nominal tidak boleh negatif.',
    };
  }

  // 7b. Hard Multiple-Item Guard: single-item parser MUST NEVER swallow messages containing
  // >1 monetary amount tokens or comma/semicolon/newline-separated item lists with amounts.
  if (countMonetaryAmountTokens(cleanedText) > 1) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Pesan mengandung beberapa nominal transaksi (multi-item).',
    };
  }

  const candidateSegments = splitMultiItemTransactionLines(cleanedText);
  if (candidateSegments.length >= 2) {
    const segmentsWithTrailingAmount = candidateSegments.filter((seg) =>
      TRAILING_AMOUNT_REGEX.test(seg)
    );
    if (segmentsWithTrailingAmount.length >= 2) {
      return {
        kind: 'unknown',
        rawText,
        reason: 'Pesan berisi daftar beberapa transaksi terpisah (multi-item).',
      };
    }
  }

  // 8. Extract trailing amount with reverse-token regex
  const match = cleanedText.match(TRAILING_AMOUNT_REGEX);
  if (!match) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Format harus menyertakan deskripsi dan nominal di akhir pesan.',
    };
  }

  const description = match[1].trim();
  const rawNumber = match[2];
  const unit = match[3];

  if (description.length < 1) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Deskripsi transaksi minimal 1 karakter.',
    };
  }

  const amount = convertIndonesianAmount(rawNumber, unit);
  if (amount === null || amount <= 0) {
    return {
      kind: 'unknown',
      rawText,
      reason: 'Nominal transaksi harus lebih dari 0.',
    };
  }

  return {
    kind: 'transaction',
    type,
    amount,
    description,
    walletSlug,
    categorySlug,
    ...(backdate.isBackdated
      ? { occurredAt: backdate.occurredAt, isBackdated: true }
      : {}),
    rawText,
  };
}

export type NaturalBalanceQuery =
  | {
      kind: 'balance_query';
      walletQuery: string | null;
    }
  | {
      kind: 'balance_challenge';
      walletQuery: string | null;
      claimedAmount: number;
    };

const BALANCE_MUTATION_BLOCK_REGEX =
  /\b(?:setsaldo|set|ubah|ganti|koreksi|sesuaikan|atur|reset|tambah|tambahkan|nambah|isi|topup|top\s+up|kurangi|kurangin|potong|turunkan|cocokkan|cocokin|samakan|transfer|tf|pindah|pindahkan|tarik|setor|beli|bayar|utang|hutang|piutang|pinjam|pinjaman|talang|talangi|pengeluaran|pemasukan|transaksi|riwayat|mutasi|laporan|rekap|budget|anggaran)\b/i;

const BALANCE_INQUIRY_CUE_REGEX =
  /\b(?:berapa|cek|periksa|lihat|info|tampilkan|kasih\s+tau|kasih\s+tahu|sisa|sekarang|terbaru|saat\s+ini|total|semua|tinggal|update|terkini|kembali|ulang)\b/i;

const BALANCE_CONVERSATIONAL_OR_COMPLAINT_REGEX =
  /\b(?:salah|beda|berbeda|keliru|kok|kenapa|knp|mengapa|padahal|bukan|lagi|kurang|lebih|minus|aneh|sesuai|cocok|revisi|ralat|kayak(?:nya)?|sepertinya|kelihatannya|kelewat|terlewat|lupa|double|dobel|ganda|selisih|hilang|malah|tapi|tetapi|namun|yakin|beneran|serius|harusnya|seharusnya|kemarin|tadi|barusan|berubah|berkurang|bertambah|kepotong|terpotong)\b/i;

const BALANCE_CLAUSE_PUNCTUATION_REGEX = /[,;:]/;

const BALANCE_CHALLENGE_CUE_REGEX =
  /\b(?:bukankah|bukan\s+kah|apakah\s+benar|benar\s+gak|bener\s+gak|benarkah|masa\s+sih|harusnya|seharusnya|kok\s+bukan|bukannya|(?:ya\s+)?kan(?=\s*(?:\?|$|\d|rp\b)))\b/i;

const BALANCE_STOPWORDS = new Set([
  'berapa',
  'cek',
  'periksa',
  'kembali',
  'ulang',
  'lihat',
  'info',
  'tampilkan',
  'tolong',
  'coba',
  'dong',
  'deh',
  'ya',
  'nih',
  'sih',
  'sisa',
  'saldo',
  'dompet',
  'rekening',
  'akun',
  'uang',
  'di',
  'pada',
  'dari',
  'ke',
  'saya',
  'aku',
  'gue',
  'gw',
  'ku',
  'bos',
  'sekarang',
  'terbaru',
  'terkini',
  'saat',
  'ini',
  'total',
  'semua',
  'seluruh',
  'tinggal',
  'ada',
  'adalah',
  'itu',
  'yaa',
  'kasih',
  'tau',
  'tahu',
  'bukankah',
  'bukan',
  'kah',
  'apakah',
  'benar',
  'bener',
  'gak',
  'ga',
  'nggak',
  'tidak',
  'benarkah',
  'masa',
  'harusnya',
  'seharusnya',
  'kok',
  'bukannya',
  'kan',
  'memang',
  'emang',
  'rp',
  'rupiah',
  'perak',
  'juta',
  'jt',
  'ribu',
  'rb',
  'k',
  'm',
  'miliar',
  'milyar',
]);

function extractWalletQueryFromBalanceText(textWithoutAmount: string): string | null {
  const cleaned = textWithoutAmount
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, ' ')
    .replace(/[^a-zA-Z0-9\s_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (!cleaned) return null;

  // Check multi-word wallet aliases first (e.g. "shopee pay", "sea bank", "go-pay", "uang tunai")
  for (const entry of WALLET_ALIASES) {
    if (entry.alias.includes(' ')) {
      const escaped = entry.alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(cleaned)) {
        return entry.slug;
      }
    }
  }

  const tokens = cleaned.split(' ').filter((t) => t && !BALANCE_STOPWORDS.has(t));
  if (tokens.length === 0) return null;

  // Prefer known wallet alias token if present
  for (const tok of tokens) {
    const aliased = resolveWalletAlias(tok, true);
    if (aliased) return aliased;
  }

  // Otherwise join up to 2 remaining candidate tokens (e.g. "bank jago", "mandiri", "bri")
  return tokens.slice(0, 2).join(' ').trim() || null;
}

/**
 * Deterministically parses natural Indonesian balance inquiry & verification challenges:
 * - "berapa saldo bca saya"
 * - "periksa kembali saldo bca saya"
 * - "cek ulang saldo bca"
 * - "sisa saldo gopay berapa"
 * - "saldo tunai sekarang"
 * - "bukankah saldo bca saya adalah Rp50.000.000"
 *
 * Strictly ignores balance mutation/reconciliation commands (e.g. "saldo bca aslinya 2.450.000",
 * "set saldo bca 5jt", "tambah saldo tunai 500k").
 */
export function parseNaturalBalanceQuery(
  rawText: string
): NaturalBalanceQuery | null {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.includes('\n')) return null;

  const normalized = normalizeFastPathCommand(trimmed);
  if (!normalized) return null;

  const hasBalanceSubject = /\b(?:saldo|isi\s+dompet|sisa\s+uang(?:\s+di\s+dompet)?)\b/i.test(
    normalized
  );
  if (!hasBalanceSubject) return null;

  // Never hijack reconciliation / transaction / debt messages
  if (BALANCE_MUTATION_BLOCK_REGEX.test(normalized)) {
    return null;
  }
  if (/\b(?:aslinya|asli|sebenarnya|real|nyata|riil)\b/i.test(normalized)) {
    return null;
  }

  // Case 1: Challenge / verification question with a claimed Rupiah amount
  // e.g. "bukankah saldo bca saya adalah Rp50.000.000"
  if (BALANCE_CHALLENGE_CUE_REGEX.test(normalized)) {
    const amountMatch = trimmed.match(
      /(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(perak|rupiah|rp|miliar|milyar|ribu|juta|rb|jt|k|m)?(?=$|[\s?!.,])/i
    );
    if (amountMatch) {
      const claimedAmount = convertIndonesianAmount(amountMatch[1], amountMatch[2], true);
      if (claimedAmount !== null && claimedAmount >= 0) {
        const withoutAmount = trimmed.replace(amountMatch[0], ' ');
        const walletQuery = extractWalletQueryFromBalanceText(withoutAmount);
        return {
          kind: 'balance_challenge',
          walletQuery,
          claimedAmount,
        };
      }
    }
  }

  // Case 2: Pure natural balance inquiry (must NOT contain digits, clause punctuation, or complaint/dispute cues)
  if (/\d/.test(normalized)) {
    return null;
  }
  if (
    BALANCE_CLAUSE_PUNCTUATION_REGEX.test(trimmed) ||
    BALANCE_CONVERSATIONAL_OR_COMPLAINT_REGEX.test(normalized)
  ) {
    return null;
  }

  const walletQuery = extractWalletQueryFromBalanceText(trimmed);
  const hasInquiryCue =
    BALANCE_INQUIRY_CUE_REGEX.test(normalized) ||
    trimmed.includes('?') ||
    /^saldo\b/i.test(normalized);

  if (!hasInquiryCue) {
    return null;
  }

  return {
    kind: 'balance_query',
    walletQuery,
  };
}

export interface AmbiguousTransferInfo {
  amount: number;
  knownSide: 'source' | 'target';
  walletSlug: string;
}

/**
 * Detects incomplete transfer commands missing either source or target wallet,
 * e.g. "transfer 100rb ke gopay", "tf ke gopay 100k", "transfer 100rb dari bca", "topup gopay 100rb".
 */
export function parseAmbiguousTransfer(
  rawText: string
): AmbiguousTransferInfo | null {
  const normalized = rawText.trim().replace(/\s+/g, ' ');
  if (!normalized || normalized.includes('\n')) return null;

  const isTopup = /^(?:topup|top\s+up|isi\s+saldo)\s+/i.test(normalized);
  const isTransfer = /^(?:transfer|tf|pindah)\s+/i.test(normalized);
  if (!isTopup && !isTransfer) return null;

  // If full transfer already parses cleanly, it is NOT ambiguous
  const full = tryParseTransfer(normalized, rawText, null, false);
  if (full && full.kind === 'transfer') return null;

  const amounts = extractExplicitAmountsFromText(normalized);
  if (amounts.length !== 1) return null;
  const amount = amounts[0];

  const stripAmt = normalized
    .replace(
      new RegExp(
        `(?:^|\\s)(?:rp\\.?\\s*)?\\d+(?:[.,]\\d+)*(?:\\s*${AMOUNT_UNIT_PATTERN})?(?=\\s|$)`,
        'gi'
      ),
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  if (isTopup) {
    const rest = stripAmt.replace(/^(?:topup|top\s+up|isi\s+saldo)\s+/i, '').trim();
    if (rest && !/\bdari\b/i.test(rest)) {
      const slug = resolveWalletAlias(rest, true) ?? rest.toLowerCase();
      return { amount, knownSide: 'target', walletSlug: slug };
    }
    return null;
  }

  const rest = stripAmt.replace(/^(?:transfer|tf|pindah)\s+/i, '').trim();
  const keMatch = rest.match(/^ke\s+([a-z0-9_-]+(?:\s+[a-z0-9_-]+)?)$/i);
  if (keMatch) {
    const rawW = keMatch[1].trim();
    const slug = resolveWalletAlias(rawW, true) ?? rawW.toLowerCase();
    return { amount, knownSide: 'target', walletSlug: slug };
  }

  const dariMatch = rest.match(/^dari\s+([a-z0-9_-]+(?:\s+[a-z0-9_-]+)?)$/i);
  if (dariMatch) {
    const rawW = dariMatch[1].trim();
    const slug = resolveWalletAlias(rawW, true) ?? rawW.toLowerCase();
    return { amount, knownSide: 'source', walletSlug: slug };
  }

  return null;
}

/**
 * Fallback helper for leading-amount Indonesian transactions like "74 ribu esteh"
 * when AI is unavailable or during Turn-2 wallet clarification resolution.
 */
export function parseFlexibleSingleTransaction(
  rawText: string,
  referenceNow: Date = new Date()
): ParsedMessage {
  const standard = parseMessage(rawText, referenceNow);
  if (standard.kind === 'transaction') return standard;

  let normalized = rawText.trim().replace(/\s+/g, ' ');
  if (!normalized || normalized.includes('\n')) return standard;

  const backdate = extractBackdate(normalized, referenceNow);
  normalized = backdate.cleanedText;
  if (!normalized) return standard;

  let type: 'expense' | 'income' = 'expense';
  if (normalized.startsWith('+')) {
    type = 'income';
    normalized = normalized.slice(1).trim();
  }
  if (type === 'expense' && hasNonExpenseIntentKeywords(normalized)) {
    return standard;
  }

  let walletSlug: string | null = null;
  const extracted = extractTrailingNaturalWallet(normalized, false);
  if (extracted.walletSlug) {
    normalized = extracted.cleanedText;
    walletSlug = extracted.walletSlug;
  }

  const leadingMatch = normalized.match(
    new RegExp(
      `^(?:rp\\.?\\s*)?(\\d+(?:[.,]\\d+)*)\\s*(${AMOUNT_UNIT_PATTERN})?\\s+(.+)$`,
      'i'
    )
  );
  if (!leadingMatch) return standard;

  const amount = convertIndonesianAmount(leadingMatch[1], leadingMatch[2]);
  const description = leadingMatch[3].trim();
  if (!amount || amount <= 0 || !description) return standard;

  return {
    kind: 'transaction',
    type,
    amount,
    description,
    walletSlug,
    categorySlug: null,
    ...(backdate.isBackdated
      ? { occurredAt: backdate.occurredAt, isBackdated: true }
      : {}),
    rawText,
  };
}
