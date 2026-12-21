import { escapeHtml } from '../telegramService';
import type { DebtItem } from '../debtService';
import type { ReceiptMemoryContextEntry } from '../receiptMemoryService';
import type { RecurringBillItem } from '../recurringBillService';
import type { RecentContextTransactionItem } from '../transactions/financialQueryService';
import type {
  PendingReceiptRecord,
  ReceivableRecord,
  WalletRecord,
} from '../../types/domain';
import { extractNumericCandidatesFromText } from './semanticGuardrails';

export const HALLUCINATED_MUTATION_FALLBACK_TEXT =
  'Belum ada perubahan yang tersimpan.\n\nSebutkan ulang detail transaksi, dompet, anggaran, atau pinjaman yang ingin dicatat atau diubah.';

export const UNGROUNDED_DATA_FALLBACK_TEXT =
  'Maaf, angka atau ringkasan tersebut belum berhasil dipastikan dari catatan Anda.\n\nCoba tanyakan ulang dengan periode, nama dompet, atau kategori yang lebih jelas.';

const MUTATION_VERBS_PATTERN =
  '(?:dibersihkan|bersihkan|membersihkan|dihapus|hapus|menghapus|diperbarui|perbarui|memperbarui|diubah|ubah|mengubah|digabungkan|gabungkan|menggabungkan|dibatalkan|batalkan|membatalkan|dicatat|catat|mencatat|dicatet|catet|disimpan|simpan|menyimpan|dimasukkan|masukkan|dimasukin|masukin|ditransfer|transfer|mentransfer|dilunasi|lunasi|melunasi|dibayar|bayar|membayar|disesuaikan|sesuaikan|menyesuaikan|diatur|atur|mengatur|diset|dikoreksi|koreksi|mengoreksi|direvisi|revisi|merevisi|diupdate|di-update|update|mengupdate|dipindahkan|pindahkan|memindahkan|dipotong|potong|memotong|dikembalikan|kembalikan|mengembalikan|ditambahkan|tambahkan|menambahkan|dikurangi|kurangi|mengurangi|ditalangi|talangi|menalangi|displit|ditandai)';

const POSITIVE_MUTATION_CLAIM_REGEX = new RegExp(
  [
    `\\b(?:sudah|udah|telah)\\s+(?:(?:monetra|saya|aku|kami|otomatis|langsung|resmi)\\s+){0,2}${MUTATION_VERBS_PATTERN}\\b`,
    `\\b(?:berhasil|sukses|selesai)\\s+(?:(?:monetra|saya|aku|kami|otomatis|langsung|resmi)\\s+){0,2}${MUTATION_VERBS_PATTERN}\\b`,
    `\\b(?:otomatis|langsung|resmi)\\s+(?:di(?:catat|catet|simpan|masukkan|masukin|hapus|ubah|perbarui|sesuaikan|transfer|lunasi|bayar|potong|tambahkan|kurangi|batalkan|tandai|set|update|-update)|tercatat|tersimpan|terhapus|terpotong|terbayar|terlunasi)\\b`,
    `\\b(?:tercatat|tersimpan|terhapus|terpotong|terupdate|terbayar|terlunasi|tertransfer|terkoreksi|terbatalkan)\\b`,
    `\\b(?:sudah|udah|telah)\\s+(?:masuk|lunas|berubah|bertambah|berkurang|ditandai\\s+(?:lunas|dibayar|selesai))\\b`,
    `\\b(?:saldo|budget|anggaran|transaksi|utang|hutang|piutang|tagihan|pengeluaran|pemasukan|transfer)\\s+(?:[a-z0-9._-]+\\s+){0,3}(?:(?:berhasil|sukses|selesai|sudah|udah|telah|otomatis|langsung|resmi)\\s+){0,2}(?:diperbarui|disesuaikan|diubah|dicatat|dicatet|disimpan|dimasukkan|dimasukin|dihapus|dibatalkan|dilunasi|dibayar|ditransfer|dipotong|ditambahkan|dikurangi|ditandai|diset|diupdate|di-update|lunas)\\b`,
    `\\b(?:siap|oke|ok|beres|done)[,!\\s]+(?:(?:bos|kak)[,!\\s]+)?(?:(?:saya|aku|kami|monetra|otomatis|langsung)\\s+){0,2}(?:sudah\\s+|udah\\s+)?(?:catat|catet|simpan|masukin|masukkan|hapus|ubah|lunasi|transfer|potong|tandai|set)\\b`,
    `\\b(?:beres|done)[,!\\s]+(?:utang|hutang|piutang|tagihan)\\s+\\S+\\s+(?:lunas|dibayar)\\b`,
  ].join('|'),
  'gi'
);

const REASSURANCE_NEGATION_EXCLUSION_REGEX =
  /\b(?:tidak\s+usah|tak\s+usah|tidak\s+perlu|tak\s+perlu|jangan|gak\s+usah|ga\s+usah)\s+(?:khawatir|cemas|bingung|ragu)\b/gi;

const LOCAL_NEGATION_BEFORE_CLAIM_REGEX =
  /(?:^|[\n.!?;,])\s*(?:[^.!?;,\n]{0,45})?\b(?:belum|tidak|gagal|tak|bukan|jangan|dilarang|tanpa|tidak\s+ada|belum\s+ada|tidak\s+jadi|batal)\b(?:\s+\w+){0,5}\s*$/i;

const CONTRASTIVE_CONJUNCTION_REGEX =
  /\b(?:tapi|tetapi|namun|jadi|sehingga|malah|melainkan)\b/gi;

const QUESTION_OR_OFFER_BEFORE_CLAIM_REGEX =
  /(?:apakah|mau|ingin|perlu|boleh|kalau|jika|bila|sebelum|akan|nanti)\s+(?:\w+\s+){0,5}$/i;

const READONLY_OR_DUPLICATE_TERCATAT_PREFIX_REGEX =
  /\b(?:saat\s+ini|sebelumnya|yang|total(?:\s+(?:pengeluaran|pemasukan))?|saldo\s+[a-z0-9._-]+(?:\s+saat\s+ini)?)\s*$/i;

const DUPLICATE_WARNING_BARU_SAJA_SUFFIX_REGEX =
  /^\s*(?:pada\s+\d|beberapa\s+(?:detik|menit)\s+lalu)/i;

const REJECTION_DIBATALKAN_SUFFIX_REGEX =
  /^\s*(?:karena|—|-|:)\s*(?:saldo|dompet|nominal|akan\s+membuat)/i;

function stripInlineMarkdownEmphasis(text: string): string {
  return text
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|[\s(>\[,;:!?])[*_]+(?=\S)/g, '$1')
    .replace(/(?<=\S)[*_]+(?=$|[\s)<\].,;:!?])/g, '');
}

const SPLIT_DRAFT_ONLY_CLAIM_REGEX =
  /^(?:(?:sudah|udah|telah)\s+(?:(?:monetra|saya|aku|kami|otomatis|langsung|resmi)\s+){0,2}(?:dicatat|catet|dicatet|disimpan|dimasukkan|dimasukin)|(?:tercatat|tersimpan))$/i;

const FINALIZED_LEDGER_CONTEXT_REGEX =
  /\b(?:saldo|dompet|rekening|catatan\s+keuangan|transaksi|pengeluaran|pemasukan|utang|hutang|piutang|tagihan|transfer|dipotong|terpotong|dilunasi|terlunasi|dibayar|terbayar|dihapus|terhapus|dibatalkan|budget|anggaran)\b/i;

function getCurrentClause(text: string, startIdx: number, endIdx: number): string {
  const before = text.slice(0, startIdx);
  const after = text.slice(endIdx);
  const leftMatches = [...before.matchAll(/[\n;!?,]|\.\s+/g)];
  const clauseStart = leftMatches.length > 0
    ? leftMatches[leftMatches.length - 1].index! + leftMatches[leftMatches.length - 1][0].length
    : 0;
  const rightMatch = /[\n;!?,]|\.\s+/.exec(after);
  const clauseEnd = rightMatch ? endIdx + rightMatch.index : text.length;
  return text.slice(clauseStart, clauseEnd);
}

/**
 * Per-match anti-action-hallucination detector.
 * Strips inline Markdown emphasis (including single * / _) before matching,
 * checks local negation strictly after contrastive conjunctions ("tapi"/"jadi")
 * while excluding reassurance phrases ("jangan khawatir"),
 * restricts question context to the same clause, and permits read-only/rejection phrasing.
 * Narrow optional exception: `allowSplitDraftProgress` permits draft-only split bill progress
 * clauses (e.g. "Sudah tercatat bagian Saya") while still blocking any ledger/balance/debt claim.
 */
export function detectHallucinatedMutationClaim(
  replyText: string,
  options?: { allowSplitDraftProgress?: boolean }
): boolean {
  if (!replyText || !replyText.trim()) return false;

  const normalized = stripInlineMarkdownEmphasis(replyText);

  POSITIVE_MUTATION_CLAIM_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = POSITIVE_MUTATION_CLAIM_REGEX.exec(normalized)) !== null) {
    const matchedText = match[0];
    if (
      /\b(?:belum|tidak|gagal|tak|bukan|jangan|tanpa)\b/i.test(matchedText)
    ) {
      continue;
    }
    const startIdx = match.index;
    const matchEnd = startIdx + matchedText.length;
    const rawPrefixWindow = normalized.slice(Math.max(0, startIdx - 50), startIdx);
    const tailSnippet = normalized.slice(matchEnd, Math.min(normalized.length, matchEnd + 50));

    // Narrow exception ONLY during an active split bill draft session for draft-only allocation notes
    if (
      options?.allowSplitDraftProgress &&
      SPLIT_DRAFT_ONLY_CLAIM_REGEX.test(matchedText.trim())
    ) {
      const clause = getCurrentClause(normalized, startIdx, matchEnd);
      if (!FINALIZED_LEDGER_CONTEXT_REGEX.test(clause)) {
        continue;
      }
    }

    // Permit legitimate read-only reporting ("saat ini tercatat", "total pengeluaran tercatat")
    // or explicit timestamped duplicate warnings ("baru saja tercatat pada 12:00 WIB")
    if (/^(?:tercatat|tersimpan)$/i.test(matchedText)) {
      if (READONLY_OR_DUPLICATE_TERCATAT_PREFIX_REGEX.test(rawPrefixWindow)) {
        continue;
      }
      if (
        /\bbaru\s+saja\s*$/i.test(rawPrefixWindow) &&
        DUPLICATE_WARNING_BARU_SAJA_SUFFIX_REGEX.test(tailSnippet)
      ) {
        continue;
      }
    }

    // Permit rejection phrasing ("Transaksi dibatalkan karena saldo dompet BCA belum cukup")
    if (
      /\bdibatalkan\b/i.test(matchedText) &&
      REJECTION_DIBATALKAN_SUFFIX_REGEX.test(tailSnippet)
    ) {
      continue;
    }

    // Slice prefix after last contrastive conjunction so "Bukan pakai GoPay tapi sudah dicatat" is NOT negated
    let localPrefix = rawPrefixWindow;
    CONTRASTIVE_CONJUNCTION_REGEX.lastIndex = 0;
    let lastContrastEnd = -1;
    let cMatch: RegExpExecArray | null;
    while ((cMatch = CONTRASTIVE_CONJUNCTION_REGEX.exec(rawPrefixWindow)) !== null) {
      lastContrastEnd = cMatch.index + cMatch[0].length;
    }
    if (lastContrastEnd >= 0) {
      localPrefix = rawPrefixWindow.slice(lastContrastEnd);
    }

    const prefixWithoutReassurance = localPrefix.replace(
      REASSURANCE_NEGATION_EXCLUSION_REGEX,
      ' '
    );
    if (LOCAL_NEGATION_BEFORE_CLAIM_REGEX.test(prefixWithoutReassurance)) {
      continue;
    }

    // Check question/offer ONLY within the current clause (stop at . ! , or newline)
    const sameSentenceTail = normalized.slice(startIdx).split(/[.!\n,]/)[0] ?? '';
    if (
      QUESTION_OR_OFFER_BEFORE_CLAIM_REGEX.test(localPrefix) &&
      sameSentenceTail.includes('?')
    ) {
      continue;
    }
    if (tailSnippet.startsWith('?')) {
      continue;
    }

    return true;
  }

  return false;
}

const RUPIAH_DECIMAL_UNIT_REGEX =
  /\b(?:rp\.?|idr)\s*(\d+(?:[.,]\d{1,3}))\s*(rb|ribu|k|jt|juta|m|miliar|milyar)\b/gi;

const RUPIAH_IN_REPLY_REGEX =
  /\b(?:rp\.?|idr)\s*(\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(rb|ribu|k|jt|juta|m|miliar|milyar|perak|rupiah)?\b/gi;

const NON_RP_UNIT_AMOUNT_REGEX =
  /(?<![a-z0-9.,])(\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,3})?)\s*(rb|ribu|k|jt|juta|miliar|milyar|perak|rupiah)\b/gi;

const NON_RP_GROUPED_OR_LARGE_INT_REGEX =
  /(?<![a-z0-9.,])(\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d{5,})(?:,00|\.00)?(?![a-z0-9])(?![.,]\d)/g;

const BARE_4DIGIT_REGEX = /(?<![a-z0-9.,])(\d{4})(?![a-z0-9.,])/g;

const FINANCIAL_CONTEXT_NEAR_4DIGIT_REGEX =
  /\b(?:saldo|total|pengeluaran|pemasukan|belanja|jajan|sisa|utang|hutang|piutang|tagihan|nominal|sebesar|senilai|selisih|budget|anggaran|biaya|harga|bayar|dibayar|transfer)\b/i;

const DATE_YEAR_CONTEXT_BEFORE_4DIGIT_REGEX =
  /\b(?:tahun|thn|bulan|jan(?:uari)?|feb(?:ruari)?|mar(?:et)?|apr(?:il)?|mei|jun(?:i)?|jul(?:i)?|agu(?:stus)?|agt|sep(?:tember)?|okt(?:ober)?|nov(?:ember)?|des(?:ember)?)\s*$/i;

function parseUnitMultiplier(unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'rb' || u === 'ribu' || u === 'k') return 1_000;
  if (u === 'jt' || u === 'juta') return 1_000_000;
  if (u === 'm' || u === 'miliar' || u === 'milyar') return 1_000_000_000;
  return 1;
}

function parseGroupedOrDecimalWithUnit(rawNum: string, rawUnit: string): number | null {
  const multiplier = parseUnitMultiplier(rawUnit);
  if (multiplier > 1) {
    const isThousandGroupedDot = /^\d{1,3}(?:\.\d{3})+$/.test(rawNum);
    const isThousandGroupedComma = /^\d{1,3}(?:,\d{3})+$/.test(rawNum);
    const isMillionOrBillion = multiplier >= 1_000_000;
    const treatAsDecimal =
      (isMillionOrBillion && /^\d{1,2}[.,]\d{1,3}$/.test(rawNum)) ||
      (!isThousandGroupedDot && !isThousandGroupedComma);
    const normalized = treatAsDecimal
      ? rawNum.replace(',', '.')
      : rawNum.replace(/[.,]/g, '');
    const base = Number.parseFloat(normalized);
    if (!Number.isFinite(base) || base < 0) return null;
    return Math.round(base * multiplier);
  }
  const strippedCents = rawNum.replace(/[.,]00$/, '');
  const isGrouped =
    /^\d{1,3}(?:\.\d{3})+$/.test(strippedCents) ||
    /^\d{1,3}(?:,\d{3})+$/.test(strippedCents);
  const cleaned = isGrouped
    ? strippedCents.replace(/[.,]/g, '')
    : strippedCents.replace(',', '.');
  const val = Number.parseFloat(cleaned);
  return Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
}

function stripDatesAndTimesForGrounding(text: string): string {
  return text
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[tT ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, ' ')
    .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:wib|wita|wit)?\b/gi, ' ');
}

/**
 * Extracts all explicit Rupiah currency values mentioned in an assistant reply,
 * stripping inline markdown emphasis and supporting ID/EN thousands, trailing cents,
 * 3-decimal scaling units ("Rp1,255 juta"), and "rupiah" suffixes.
 */
export function extractRupiahAmountsFromReply(replyText: string): number[] {
  if (!replyText) return [];
  const normalizedReply = stripInlineMarkdownEmphasis(replyText);
  const results: number[] = [];

  // Pass 1: Explicit decimal + multiplier unit ("Rp1.5jt", "Rp2,5rb", "Rp1,255 juta")
  const masked = normalizedReply.replace(
    RUPIAH_DECIMAL_UNIT_REGEX,
    (_full, rawNum: string, rawUnit: string) => {
      const num = parseGroupedOrDecimalWithUnit(rawNum, rawUnit);
      if (num !== null && num >= 0) {
        results.push(num);
      }
      return ' ';
    }
  );

  // Pass 2: Standard Rp/IDR amounts ("Rp50.000", "Rp 1,500,000", "Rp 15000", "Rp200rb", "Rp50.000,00")
  RUPIAH_IN_REPLY_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RUPIAH_IN_REPLY_REGEX.exec(masked)) !== null) {
    const rawInt = match[1];
    const rawDec = match[2];
    const multiplier = parseUnitMultiplier(match[3] || '');
    const digitsInt = rawInt.replace(/[.,]/g, '');

    let num: number;
    if (rawDec && multiplier > 1) {
      const base = Number.parseFloat(`${digitsInt}.${rawDec}`);
      num = Math.round(base * multiplier);
    } else if (rawDec && multiplier === 1) {
      const base = Number.parseFloat(`${digitsInt}.${rawDec}`);
      num = Math.round(base);
    } else {
      const base = Number.parseInt(digitsInt, 10);
      num = Math.round(base * multiplier);
    }

    if (Number.isFinite(num) && num >= 0) {
      results.push(num);
    }
  }

  return results;
}

/**
 * Extracts BOTH Rp/IDR-prefixed figures AND unprefixed Indonesian/English monetary figures
 * (e.g. "50rb", "1,255 juta", "500,000", "50.000,00", "50000 rupiah", "total 5000") so LLMs cannot bypass grounding.
 */
function extractAllMonetaryAmountsFromReply(replyText: string): number[] {
  if (!replyText) return [];
  const normalizedReply = stripInlineMarkdownEmphasis(replyText);
  const results = extractRupiahAmountsFromReply(normalizedReply);

  // Remove already-extracted Rp/IDR spans + dates/times before scanning bare monetary amounts
  const stripped = stripDatesAndTimesForGrounding(
    normalizedReply
      .replace(RUPIAH_DECIMAL_UNIT_REGEX, ' ')
      .replace(RUPIAH_IN_REPLY_REGEX, ' ')
  );

  const afterUnits = stripped.replace(
    NON_RP_UNIT_AMOUNT_REGEX,
    (_full, rawNum: string, rawUnit: string) => {
      const num = parseGroupedOrDecimalWithUnit(rawNum, rawUnit);
      if (num !== null && num > 0) {
        results.push(num);
      }
      return ' ';
    }
  );

  const afterGrouped = afterUnits.replace(
    NON_RP_GROUPED_OR_LARGE_INT_REGEX,
    (_full, rawNum: string) => {
      const num = Number.parseInt(rawNum.replace(/[.,]/g, ''), 10);
      if (Number.isFinite(num) && num >= 1000) {
        results.push(num);
      }
      return ' ';
    }
  );

  // Scan bare 4-digit integers near financial keywords (excluding calendar years like "tahun 2026")
  BARE_4DIGIT_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_4DIGIT_REGEX.exec(afterGrouped)) !== null) {
    const num = Number.parseInt(match[1], 10);
    if (!Number.isFinite(num) || num < 1000) continue;
    const idx = match.index;
    const before35 = afterGrouped.slice(Math.max(0, idx - 35), idx);
    const window70 = afterGrouped.slice(
      Math.max(0, idx - 35),
      Math.min(afterGrouped.length, idx + match[0].length + 35)
    );
    if (
      num >= 1990 &&
      num <= 2099 &&
      DATE_YEAR_CONTEXT_BEFORE_4DIGIT_REGEX.test(before35)
    ) {
      continue;
    }
    if (FINANCIAL_CONTEXT_NEAR_4DIGIT_REGEX.test(window70)) {
      results.push(num);
    }
  }

  return results;
}

const NON_MONETARY_PAYLOAD_KEYS = new Set([
  'tx_count',
  'shown_count',
  'index',
  'percentage',
  'dueThisMonthCount',
  'llmAmount',
  'count',
  'limit',
  'status',
  'httpStatus',
  'qty',
  'item_index',
  'equal_count',
  'daysUntilDue',
  'intervalMonths',
  'dueDay',
]);

function isFailedToolPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const obj = payload as Record<string, unknown>;
  return obj.ok === false || Boolean(obj.error);
}

function collectNumbersRecursively(
  value: unknown,
  target: Set<number>,
  depth: number = 0
): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      target.add(Math.abs(Math.round(value)));
    }
    return;
  }
  if (typeof value === 'string') {
    for (const rp of extractRupiahAmountsFromReply(value)) {
      target.add(rp);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNumbersRecursively(item, target, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (NON_MONETARY_PAYLOAD_KEYS.has(key)) continue;
      collectNumbersRecursively(v, target, depth + 1);
    }
  }
}

const HISTORICAL_OR_AGGREGATE_QUERY_REGEX =
  /\b(?:total\s+(?:pengeluaran|pemasukan|belanja|jajan|transaksi)|(?:pengeluaran|jajan|belanja)\s+(?:minggu|bulan|hari|kemarin|tahun|kategori|makan|transport|belanja|tagihan|jan(?:uari)?|feb(?:ruari)?|mar(?:et)?|apr(?:il)?|mei|jun(?:i)?|jul(?:i)?|agu(?:stus)?|sep(?:tember)?|okt(?:ober)?|nov(?:ember)?|des(?:ember)?)|pemasukan\s+(?:minggu|bulan|hari|kemarin|tahun|jan(?:uari)?|feb(?:ruari)?|mar(?:et)?|apr(?:il)?|mei|jun(?:i)?|jul(?:i)?|agu(?:stus)?|sep(?:tember)?|okt(?:ober)?|nov(?:ember)?|des(?:ember)?)|(?:minggu|bulan|tahun)\s+(?:ini|lalu|kemarin|jan(?:uari)?|feb(?:ruari)?|mar(?:et)?|apr(?:il)?|mei|jun(?:i)?|jul(?:i)?|agu(?:stus)?|sep(?:tember)?|okt(?:ober)?|nov(?:ember)?|des(?:ember)?)\s+(?:habis|keluar|pengeluaran|pemasukan|jajan|belanja|berapa)|(?:uang|duit)\s+(?:keluar|masuk)|cash\s*flow|arus\s+kas|laporan\s+keuangan|paling\s+boros|terbesar|rekap|ringkasan\s+(?:minggu|bulan|hari)|sisa\s+(?:budget|anggaran)|status\s+(?:budget|anggaran)|budget\s+(?:bulan|makan|transport|belanja|hiburan|kesehatan|tagihan)|riwayat\s+transaksi|berapa\s+(?:habis|keluar|pengeluaran|pemasukan|total\s+jajan|total\s+belanja))\b/i;

const CURRENT_DATA_OR_BALANCE_QUESTION_REGEX =
  /\b(?:saldo|berapa\s+(?:saldo|total|sisa|utang|hutang|piutang|tagihan|pengeluaran|pemasukan|budget|anggaran)|cek\s+(?:saldo|utang|hutang|piutang|budget|anggaran|rekap)|benarkah|benar\s+gak|bener\s+gak|bukankah|bukan\s+kah|sisa\s+(?:saldo|utang|hutang|piutang|budget|anggaran)|(?:ya\s+)?kan\s*\??$)\b/i;

const REPLY_SCOPED_REFERENCE_REGEX =
  /\b(?:struk|nota|bon|receipt|pesan\s+ini|pesan\s+di\s+atas|di\s+atas|yang\s+ini|daftar\s+ini|list\s+ini)\b/i;

const CORRECTION_PHRASE_REGEX =
  /\b(?:bukan|sebenarnya|aslinya|tercatat|aktual|saat\s+ini|selisih|berbeda|koreksi|namun|tetapi|tapi|padahal|belum\s+ada|tidak\s+ada|kosong|tidak\s+ditemukan)\b/i;

const READ_TOOLS_FOR_AGGREGATE = new Set([
  'query_financial_data',
  'get_budget_status',
  'get_balances',
]);

export interface GroundingVerificationParams {
  userText: string;
  replyText: string;
  executedTools: string[];
  toolPayloads: unknown[];
  wallets: WalletRecord[];
  activeDebts: DebtItem[];
  receivables: ReceivableRecord[];
  activeRecurringBills?: RecurringBillItem[];
  activeDraft: PendingReceiptRecord | null;
  recentReceiptMemories: ReceiptMemoryContextEntry[];
  recentTransactions: RecentContextTransactionItem[];
  replyTargetContent?: string | null;
  replyTargetPairedContent?: string | null;
  replyTargetReceiptMemory?: ReceiptMemoryContextEntry['receipt_memory'] | null;
}

function addReceiptMemoryAmounts(
  mem: ReceiptMemoryContextEntry['receipt_memory'],
  target: Set<number>
): void {
  target.add(Math.abs(Math.round(Number(mem.total || 0))));
  if (mem.subtotal != null) {
    target.add(Math.abs(Math.round(Number(mem.subtotal))));
  }
  if (mem.tax_or_fee != null) {
    target.add(Math.abs(Math.round(Number(mem.tax_or_fee))));
  }
  if (mem.discount != null) {
    target.add(Math.abs(Math.round(Number(mem.discount))));
  }
  for (const it of mem.items ?? []) {
    target.add(Math.abs(Math.round(Number(it.price || 0))));
    const qty = Math.max(1, Number(it.qty || 1));
    target.add(Math.abs(Math.round(Number(it.price || 0) * qty)));
  }
}

export interface GroundingVerificationResult {
  ok: boolean;
  reason?: 'UNGROUNDED_AGGREGATE_NO_READ_TOOL' | 'FABRICATED_RUPIAH_AMOUNT';
  ungroundedAmounts?: number[];
}

/**
 * Runtime DB Grounding & Anti-Numeric-Fabrication Verifier.
 * Executed identically for BOTH Gemini and OpenAI-compatible fallback final text replies
 * before returning to the user or persisting to `chat_messages`.
 */
export function verifyNumericGrounding(
  params: GroundingVerificationParams
): GroundingVerificationResult {
  const mentionedRp = extractAllMonetaryAmountsFromReply(params.replyText);
  if (mentionedRp.length === 0) {
    return { ok: true };
  }

  const dbGrounded = new Set<number>([0]);

  // 1. Live wallets, total balance, and pairwise/subset sums
  const walletBalances = params.wallets.map((w) => Math.round(Number(w.current_balance || 0)));
  let totalLiquid = 0;
  for (const b of walletBalances) {
    dbGrounded.add(Math.abs(b));
    totalLiquid += b;
  }
  dbGrounded.add(Math.abs(totalLiquid));
  // Pairwise wallet sums (common for "saldo bca + gopay")
  for (let i = 0; i < walletBalances.length; i++) {
    for (let j = i + 1; j < walletBalances.length; j++) {
      dbGrounded.add(Math.abs(walletBalances[i] + walletBalances[j]));
    }
  }

  // 2. Active debts + deduplicated receivables + deterministic Net Worth
  const debtIds = new Set<string>();
  let totalReceivable = 0;
  let totalPayable = 0;
  for (const d of params.activeDebts) {
    debtIds.add(d.id);
    dbGrounded.add(Math.abs(Math.round(d.totalAmount)));
    dbGrounded.add(Math.abs(Math.round(d.paidAmount)));
    dbGrounded.add(Math.abs(Math.round(d.remainingAmount)));
    if (d.status !== 'paid' && d.remainingAmount > 0) {
      if (d.direction === 'receivable') totalReceivable += d.remainingAmount;
      else totalPayable += d.remainingAmount;
    }
  }
  for (const r of params.receivables) {
    if (debtIds.has(r.id)) continue;
    const rem = Math.max(0, Math.round(Number(r.total_amount) - Number(r.paid_amount)));
    dbGrounded.add(Math.abs(Math.round(Number(r.total_amount))));
    dbGrounded.add(Math.abs(Math.round(Number(r.paid_amount))));
    dbGrounded.add(rem);
    totalReceivable += rem;
  }
  dbGrounded.add(Math.abs(Math.round(totalReceivable)));
  dbGrounded.add(Math.abs(Math.round(totalPayable)));

  // 2b. Active recurring bills (amounts + monthly commitment sum)
  if (params.activeRecurringBills && params.activeRecurringBills.length > 0) {
    let totalBillsAmount = 0;
    for (const bill of params.activeRecurringBills) {
      const amt = Math.abs(Math.round(Number(bill.amount || 0)));
      dbGrounded.add(amt);
      totalBillsAmount += amt;
    }
    dbGrounded.add(totalBillsAmount);
  }
  dbGrounded.add(Math.abs(Math.round(totalLiquid + totalReceivable - totalPayable)));
  dbGrounded.add(Math.abs(Math.round(totalReceivable - totalPayable)));

  // 3. Active receipt draft & receipt memories
  if (params.activeDraft) {
    dbGrounded.add(Math.abs(Math.round(Number(params.activeDraft.amount || 0))));
    if (params.activeDraft.subtotal != null) {
      dbGrounded.add(Math.abs(Math.round(Number(params.activeDraft.subtotal))));
    }
    if (params.activeDraft.extra_amount != null) {
      dbGrounded.add(Math.abs(Math.round(Number(params.activeDraft.extra_amount))));
    }
    for (const it of params.activeDraft.items_json ?? []) {
      dbGrounded.add(Math.abs(Math.round(Number(it.subtotal || 0))));
      if (it.unit_price != null) {
        dbGrounded.add(Math.abs(Math.round(Number(it.unit_price))));
      }
    }
  }
  for (const entry of params.recentReceiptMemories) {
    addReceiptMemoryAmounts(entry.receipt_memory, dbGrounded);
  }
  if (params.replyTargetReceiptMemory) {
    addReceiptMemoryAmounts(params.replyTargetReceiptMemory, dbGrounded);
  }

  // 4. Recent context transactions + separated organic expense & income sums (never mix directions)
  let recentExpenseSum = 0;
  let recentIncomeSum = 0;
  for (const tx of params.recentTransactions) {
    const amt = Math.abs(Math.round(Number(tx.amount || 0)));
    dbGrounded.add(amt);
    if (tx.type === 'expense') recentExpenseSum += amt;
    else if (tx.type === 'income') recentIncomeSum += amt;
  }
  if (recentExpenseSum > 0) dbGrounded.add(recentExpenseSum);
  if (recentIncomeSum > 0) dbGrounded.add(recentIncomeSum);

  // 5. Successful tool payloads executed in this turn (never ground numbers from failed/error payloads)
  const validToolPayloads = params.toolPayloads.filter((p) => !isFailedToolPayload(p));
  const toolNumbers = new Set<number>();
  for (const payload of validToolPayloads) {
    collectNumbersRecursively(payload, toolNumbers);
  }
  for (const n of toolNumbers) {
    dbGrounded.add(n);
  }

  // Check A: Historical / aggregate / budget question answered with Rupiah figures WITHOUT calling any read tool.
  // Skip Check A ONLY when replying to a receipt/list WITHOUT asking for current/historical live DB periods or live balances.
  const isAskingCurrentPeriodOrLiveBalance =
    /\b(?:bulan\s+ini|minggu\s+ini|hari\s+ini|sekarang|saat\s+ini|bulan\s+lalu|minggu\s+lalu|kemarin|tahun\s+(?:ini|lalu)|saldo\s+(?:sekarang|saat\s+ini|terbaru|terkini)|berapa\s+saldo|cek\s+saldo)\b/i.test(
      params.userText
    );
  const isReplyScoped =
    Boolean(params.replyTargetReceiptMemory) ||
    (Boolean(params.replyTargetContent) && !isAskingCurrentPeriodOrLiveBalance);
  const calledReadTool = params.executedTools.some((t) =>
    READ_TOOLS_FOR_AGGREGATE.has(t)
  );
  if (
    !isReplyScoped &&
    HISTORICAL_OR_AGGREGATE_QUERY_REGEX.test(params.userText) &&
    !calledReadTool
  ) {
    // Reject any monetary aggregate claim (including Rp0 or coincidental wallet balance) when no read tool was invoked
    return {
      ok: false,
      reason: 'UNGROUNDED_AGGREGATE_NO_READ_TOOL',
      ungroundedAmounts: mentionedRp,
    };
  }

  // 6. Also allow numbers explicitly mentioned by the user (or in replied message + sums) + simple derived differences,
  // EXCEPT:
  // (a) when query_financial_data returned empty (0 rows) and the reply does not negate/refute the user's premise;
  // (b) anti-sycophancy guard: when user asks/challenges balance or financial data, only whitelist userText numbers
  //     if the reply ALSO cites an actual DB-grounded amount AND includes a correction/refutation phrase.
  const fullAllowed = new Set<number>(dbGrounded);
  const queryPayloads = validToolPayloads.filter(
    (p): p is { is_empty?: boolean; tx_count?: number } =>
      typeof p === 'object' &&
      p !== null &&
      ('is_empty' in p || 'tx_count' in p)
  );
  const allQueriesReturnedEmpty =
    params.executedTools.includes('query_financial_data') &&
    queryPayloads.length > 0 &&
    queryPayloads.every((p) => p.is_empty === true || p.tx_count === 0);
  const replyRefutesEmptyClaim =
    /\b(?:belum\s+ada|tidak\s+ada|kosong|0\s+transaksi|tidak\s+ditemukan|bukan)\b/i.test(
      params.replyText
    );

  const isDataOrBalanceQuestion =
    CURRENT_DATA_OR_BALANCE_QUESTION_REGEX.test(params.userText) ||
    HISTORICAL_OR_AGGREGATE_QUERY_REGEX.test(params.userText);
  const replyHasActualDbFigure = mentionedRp.some((amt) =>
    isAmountNearAny(amt, dbGrounded)
  );
  const replyHasCorrectionPhrase = CORRECTION_PHRASE_REGEX.test(params.replyText);

  const allowUserMentionedNumbers =
    (!allQueriesReturnedEmpty || replyRefutesEmptyClaim) &&
    (!isDataOrBalanceQuestion ||
      (replyHasActualDbFigure && replyHasCorrectionPhrase));

  if (allowUserMentionedNumbers) {
    const userDerived = extractNumericCandidatesFromText(params.userText);
    for (const n of userDerived.validDerivedAmounts) {
      fullAllowed.add(Math.abs(Math.round(n)));
      // Allow difference between user-quoted figure and live wallet/debt figures (for anti-sycophancy corrections like "selisih RpX")
      for (const b of walletBalances) {
        fullAllowed.add(Math.abs(b - Math.round(n)));
      }
      fullAllowed.add(Math.abs(totalLiquid - Math.round(n)));
    }
  }
  const addReplyTextAmounts = (replyStr: string | null | undefined) => {
    if (!replyStr) return;
    const replyDerived = extractNumericCandidatesFromText(replyStr);
    for (const n of replyDerived.validDerivedAmounts) {
      fullAllowed.add(Math.abs(Math.round(n)));
    }
    const rpInReply = extractRupiahAmountsFromReply(replyStr);
    let replyRpSum = 0;
    for (const rp of rpInReply) {
      fullAllowed.add(rp);
      replyRpSum += rp;
    }
    if (rpInReply.length > 1) {
      fullAllowed.add(replyRpSum);
      for (let i = 0; i < rpInReply.length; i++) {
        for (let j = i + 1; j < rpInReply.length; j++) {
          fullAllowed.add(rpInReply[i] + rpInReply[j]);
        }
      }
    }
  };
  // Prevent stale balances from old replied messages from leaking into current balance/data answers
  const shouldAllowReplyAmounts =
    !isAskingCurrentPeriodOrLiveBalance ||
    Boolean(params.replyTargetReceiptMemory) ||
    REPLY_SCOPED_REFERENCE_REGEX.test(params.userText);
  if (shouldAllowReplyAmounts) {
    addReplyTextAmounts(params.replyTargetContent);
    addReplyTextAmounts(params.replyTargetPairedContent);
  }

  // Check B: Every monetary amount in reply must be grounded
  const ungrounded = mentionedRp.filter((amt) => !isAmountNearAny(amt, fullAllowed));
  if (ungrounded.length > 0) {
    return {
      ok: false,
      reason: 'FABRICATED_RUPIAH_AMOUNT',
      ungroundedAmounts: ungrounded,
    };
  }

  return { ok: true };
}

function isAmountNearAny(amount: number, allowed: Set<number>): boolean {
  if (allowed.has(amount)) return true;
  if (amount > 10 && (allowed.has(amount - 1) || allowed.has(amount + 1))) {
    return true;
  }
  return false;
}

/**
 * Safely converts plain Markdown (**bold**, `code`) to Telegram HTML after escaping raw HTML entities.
 */
export function formatMarkdownToTelegramHtml(text: string): string {
  if (!text) return '';
  let escaped = escapeHtml(text);
  escaped = escaped.replace(/`([^`\n]+?)`/g, '<code>$1</code>');
  escaped = escaped.replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>');
  return escaped;
}
