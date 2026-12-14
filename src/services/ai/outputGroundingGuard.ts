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
  '(?:dibersihkan|bersihkan|membersihkan|dihapus|hapus|menghapus|diperbarui|perbarui|memperbarui|diubah|ubah|mengubah|digabungkan|gabungkan|menggabungkan|dibatalkan|batalkan|membatalkan|dicatat|catat|mencatat|disimpan|simpan|menyimpan|ditransfer|transfer|mentransfer|dilunasi|lunasi|melunasi|dibayar|bayar|membayar|disesuaikan|sesuaikan|menyesuaikan|diatur|atur|mengatur|dikoreksi|koreksi|mengoreksi|direvisi|revisi|merevisi|diupdate|update|mengupdate|dipindahkan|pindahkan|memindahkan|dipotong|potong|memotong|dikembalikan|kembalikan|mengembalikan|ditambahkan|tambahkan|menambahkan|dikurangi|kurangi|mengurangi|ditalangi|talangi|menalangi|displit)';

const POSITIVE_MUTATION_CLAIM_REGEX = new RegExp(
  [
    `\\b(?:sudah|udah|telah)\\s+(?:monetra\\s+|saya\\s+|aku\\s+|kami\\s+)?${MUTATION_VERBS_PATTERN}\\b`,
    `\\bberhasil\\s+(?:monetra\\s+)?${MUTATION_VERBS_PATTERN}\\b`,
    `\\b(?:tercatat|tersimpan|terhapus|terpotong|terupdate|terbayar|terlunasi|tertransfer|terkoreksi|terbatalkan)\\b`,
    `\\b(?:sudah|udah|telah)\\s+(?:masuk|lunas|berubah|bertambah|berkurang)\\b`,
    `\\b(?:saldo|budget|anggaran|transaksi|utang|hutang|piutang)\\s+(?:[a-z0-9._-]+\\s+){0,3}(?:berhasil\\s+|sudah\\s+|udah\\s+|telah\\s+)?(?:diperbarui|disesuaikan|diubah|dicatat|dihapus|dibatalkan|dilunasi|ditransfer|dipotong|ditambahkan|dikurangi|lunas)\\b`,
    `\\b(?:siap|oke|ok|beres|done)[,!\\s]+(?:(?:bos|kak)[,!\\s]+)?(?:saya\\s+|aku\\s+|monetra\\s+)?(?:sudah\\s+|udah\\s+)?(?:catat|simpan|hapus|ubah|lunasi|transfer|potong)\\b`,
    `\\b(?:beres|done)[,!\\s]+(?:utang|hutang|piutang)\\s+\\S+\\s+lunas\\b`,
  ].join('|'),
  'gi'
);

const LOCAL_NEGATION_BEFORE_CLAIM_REGEX =
  /(?:^|[\n.!?;,])\s*(?:[^.!?;,\n]{0,45})?\b(?:belum|tidak|gagal|tak|bukan|jangan|dilarang|tanpa|tidak\s+ada|belum\s+ada|tidak\s+jadi|batal)\b(?:\s+\w+){0,5}\s*$/i;

const CONTRASTIVE_CONJUNCTION_REGEX =
  /\b(?:tapi|tetapi|namun|jadi|sehingga|malah|melainkan)\b/gi;

const QUESTION_OR_OFFER_BEFORE_CLAIM_REGEX =
  /(?:apakah|mau|ingin|perlu|boleh|kalau|jika|bila|sebelum|akan|nanti|untuk)\s+(?:\w+\s+){0,5}$/i;

const READONLY_OR_DUPLICATE_TERCATAT_PREFIX_REGEX =
  /\b(?:baru\s+saja|saat\s+ini|sebelumnya|yang|pengeluaran|pemasukan|total|saldo\s+[a-z0-9._-]+(?:\s+saat\s+ini)?)\s*$/i;

const REJECTION_DIBATALKAN_SUFFIX_REGEX =
  /^\s*(?:karena|—|-|:)\s*(?:saldo|dompet|nominal|akan\s+membuat)/i;

/**
 * Per-match anti-action-hallucination detector.
 * Strips inline Markdown emphasis before matching (defeating "**dicatat**" splits),
 * checks local negation strictly after contrastive conjunctions ("tapi"/"jadi"),
 * restricts question context to the same sentence, and permits read-only/duplicate/rejection phrasing.
 */
export function detectHallucinatedMutationClaim(replyText: string): boolean {
  if (!replyText || !replyText.trim()) return false;

  const normalized = replyText.replace(/\*\*|__|`/g, '');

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

    // Permit legitimate read-only reporting or duplicate warnings ("baru saja tercatat", "pengeluaran tercatat", "saat ini tercatat")
    if (
      /^(?:tercatat|tersimpan)$/i.test(matchedText) &&
      READONLY_OR_DUPLICATE_TERCATAT_PREFIX_REGEX.test(rawPrefixWindow)
    ) {
      continue;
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

    if (LOCAL_NEGATION_BEFORE_CLAIM_REGEX.test(localPrefix)) {
      continue;
    }

    // Check question/offer ONLY within the current sentence (stop at . ! or newline)
    const sameSentenceTail = normalized.slice(startIdx).split(/[.!\n]/)[0] ?? '';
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
  /\b(?:rp\.?|idr)\s*(\d+(?:[.,]\d{1,2}))\s*(rb|ribu|k|jt|juta|m|miliar|milyar)\b/gi;

const RUPIAH_IN_REPLY_REGEX =
  /\b(?:rp\.?|idr)\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?\s*(rb|ribu|k|jt|juta|m|miliar|milyar|perak)?\b/gi;

const NON_RP_UNIT_AMOUNT_REGEX =
  /(?<![a-z0-9.,])(\d+(?:[.,]\d{1,2})?)\s*(rb|ribu|k|jt|juta|miliar|milyar|perak)\b/gi;

const NON_RP_GROUPED_OR_LARGE_INT_REGEX =
  /(?<![a-z0-9.,])(\d{1,3}(?:\.\d{3})+|\d{5,})(?![a-z0-9])(?![.,]\d)/g;

function parseUnitMultiplier(unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'rb' || u === 'ribu' || u === 'k') return 1_000;
  if (u === 'jt' || u === 'juta') return 1_000_000;
  if (u === 'm' || u === 'miliar' || u === 'milyar') return 1_000_000_000;
  return 1;
}

function stripDatesAndTimesForGrounding(text: string): string {
  return text
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[tT ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, ' ')
    .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:wib|wita|wit)?\b/gi, ' ');
}

/**
 * Extracts all explicit Rupiah currency values mentioned in an assistant reply,
 * supporting both comma and dot decimal shorthands (e.g. "Rp1,5jt", "Rp1.5jt", "IDR 50.000").
 */
export function extractRupiahAmountsFromReply(replyText: string): number[] {
  if (!replyText) return [];
  const results: number[] = [];

  // Pass 1: Explicit decimal + multiplier unit ("Rp1.5jt", "Rp2,5rb") so "Rp1.5jt" never parses as 1
  const masked = replyText.replace(
    RUPIAH_DECIMAL_UNIT_REGEX,
    (_full, rawNum: string, rawUnit: string) => {
      const base = Number.parseFloat(rawNum.replace(',', '.'));
      const num = Math.round(base * parseUnitMultiplier(rawUnit));
      if (Number.isFinite(num) && num >= 0) {
        results.push(num);
      }
      return ' ';
    }
  );

  // Pass 2: Standard Rp/IDR amounts ("Rp50.000", "Rp 15000", "Rp200rb", "Rp50.000,00")
  RUPIAH_IN_REPLY_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RUPIAH_IN_REPLY_REGEX.exec(masked)) !== null) {
    const rawInt = match[1];
    const rawDec = match[2];
    const multiplier = parseUnitMultiplier(match[3] || '');

    let num: number;
    if (rawDec && multiplier > 1) {
      const base = Number.parseFloat(`${rawInt.replace(/\./g, '')}.${rawDec}`);
      num = Math.round(base * multiplier);
    } else if (rawDec && multiplier === 1) {
      const base = Number.parseFloat(`${rawInt.replace(/\./g, '')}.${rawDec}`);
      num = Math.round(base);
    } else {
      const base = Number.parseInt(rawInt.replace(/\./g, ''), 10);
      num = Math.round(base * multiplier);
    }

    if (Number.isFinite(num) && num >= 0) {
      results.push(num);
    }
  }

  return results;
}

/**
 * Extracts BOTH Rp/IDR-prefixed figures AND unprefixed Indonesian monetary figures
 * (e.g. "50rb", "1,5jt", "200k", "50.000", "125000") so LLMs cannot bypass grounding by dropping "Rp".
 */
function extractAllMonetaryAmountsFromReply(replyText: string): number[] {
  if (!replyText) return [];
  const results = extractRupiahAmountsFromReply(replyText);

  // Remove already-extracted Rp/IDR spans + dates/times before scanning bare monetary amounts
  const stripped = stripDatesAndTimesForGrounding(
    replyText
      .replace(RUPIAH_DECIMAL_UNIT_REGEX, ' ')
      .replace(RUPIAH_IN_REPLY_REGEX, ' ')
  );

  const afterUnits = stripped.replace(
    NON_RP_UNIT_AMOUNT_REGEX,
    (_full, rawNum: string, rawUnit: string) => {
      const base = Number.parseFloat(rawNum.replace(',', '.'));
      const num = Math.round(base * parseUnitMultiplier(rawUnit));
      if (Number.isFinite(num) && num > 0) {
        results.push(num);
      }
      return ' ';
    }
  );

  NON_RP_GROUPED_OR_LARGE_INT_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NON_RP_GROUPED_OR_LARGE_INT_REGEX.exec(afterUnits)) !== null) {
    const num = Number.parseInt(match[1].replace(/\./g, ''), 10);
    if (Number.isFinite(num) && num >= 1000) {
      results.push(num);
    }
  }

  return results;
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
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectNumbersRecursively(v, target, depth + 1);
    }
  }
}

const HISTORICAL_OR_AGGREGATE_QUERY_REGEX =
  /\b(?:total\s+(?:pengeluaran|pemasukan|belanja|jajan|transaksi)|(?:pengeluaran|jajan|belanja)\s+(?:minggu|bulan|hari|kemarin|tahun|kategori|makan|transport|belanja|tagihan)|pemasukan\s+(?:minggu|bulan|hari|kemarin|tahun)|(?:minggu|bulan|tahun)\s+(?:ini|lalu|kemarin)\s+(?:habis|keluar|pengeluaran|pemasukan|jajan|belanja)|paling\s+boros|terbesar|rekap|ringkasan\s+(?:minggu|bulan|hari)|sisa\s+(?:budget|anggaran)|status\s+(?:budget|anggaran)|budget\s+(?:bulan|makan|transport|belanja|hiburan|kesehatan|tagihan)|riwayat\s+transaksi|berapa\s+(?:habis|keluar|pengeluaran|pemasukan|total\s+jajan|total\s+belanja))\b/i;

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

  // 4. Recent context transactions + sum
  let recentSum = 0;
  for (const tx of params.recentTransactions) {
    const amt = Math.abs(Math.round(Number(tx.amount || 0)));
    dbGrounded.add(amt);
    recentSum += amt;
  }
  if (recentSum > 0) dbGrounded.add(recentSum);

  // 5. All tool payloads executed in this turn
  const toolNumbers = new Set<number>();
  for (const payload of params.toolPayloads) {
    collectNumbersRecursively(payload, toolNumbers);
  }
  for (const n of toolNumbers) {
    dbGrounded.add(n);
  }

  // Check A: Historical / aggregate / budget question answered with Rupiah figures WITHOUT calling any read tool
  // Skip Check A when the user is explicitly replying to an existing message or receipt memory (e.g. "rekap" of a pasted list).
  const isReplyScoped = Boolean(
    params.replyTargetContent || params.replyTargetReceiptMemory
  );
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
  // EXCEPT when query_financial_data returned empty (0 rows) and the reply does not negate/refute the user's premise.
  const fullAllowed = new Set<number>(dbGrounded);
  const queryPayloads = params.toolPayloads.filter(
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
  const allowUserMentionedNumbers =
    !allQueriesReturnedEmpty || replyRefutesEmptyClaim;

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
  addReplyTextAmounts(params.replyTargetContent);
  addReplyTextAmounts(params.replyTargetPairedContent);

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
