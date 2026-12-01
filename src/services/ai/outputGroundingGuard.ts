import { escapeHtml } from '../telegramService';
import type { DebtItem } from '../debtService';
import type { ReceiptMemoryContextEntry } from '../receiptMemoryService';
import type { RecentContextTransactionItem } from '../transactions/financialQueryService';
import type {
  PendingReceiptRecord,
  ReceivableRecord,
  WalletRecord,
} from '../../types/domain';
import { extractNumericCandidatesFromText } from './semanticGuardrails';

export const HALLUCINATED_MUTATION_FALLBACK_TEXT =
  'Belum ada perubahan yang tersimpan ke database, Bos. Sebutkan ulang detail transaksi, dompet, budget, atau pinjaman yang ingin dicatat/diubah agar Monetra proses dengan akurat.';

export const UNGROUNDED_DATA_FALLBACK_TEXT =
  'Maaf Bos, angka atau ringkasan tersebut belum berhasil diverifikasi dari database. Coba tanyakan ulang dengan periode atau nama dompet/kategori yang jelas agar Monetra cek langsung ke data aktual ya.';

const MUTATION_VERBS_PATTERN =
  '(?:dibersihkan|bersihkan|membersihkan|dihapus|hapus|menghapus|diperbarui|perbarui|memperbarui|diubah|ubah|mengubah|digabungkan|gabungkan|menggabungkan|dibatalkan|batalkan|membatalkan|dicatat|catat|mencatat|disimpan|simpan|menyimpan|ditransfer|transfer|mentransfer|dilunasi|lunasi|melunasi|dibayar|bayar|membayar|disesuaikan|sesuaikan|menyesuaikan|diatur|atur|mengatur|dikoreksi|koreksi|mengoreksi|direvisi|revisi|merevisi|diupdate|update|mengupdate|dipindahkan|pindahkan|memindahkan|dipotong|potong|memotong|dikembalikan|kembalikan|mengembalikan|ditambahkan|tambahkan|menambahkan|dikurangi|kurangi|mengurangi|ditalangi|talangi|menalangi|displit)';

const POSITIVE_MUTATION_CLAIM_REGEX = new RegExp(
  [
    `\\b(?:sudah|udah|telah)\\s+(?:monetra\\s+|saya\\s+|aku\\s+|kami\\s+)?${MUTATION_VERBS_PATTERN}\\b`,
    `\\bberhasil\\s+(?:monetra\\s+)?${MUTATION_VERBS_PATTERN}\\b`,
    `\\b(?:tercatat|tersimpan|terhapus|terpotong|terupdate|terbayar|terlunasi|tertransfer|terkoreksi|terbatalkan)\\b`,
    `\\b(?:sudah|udah|telah)\\s+(?:masuk|lunas|berubah|bertambah|berkurang)\\b`,
    `\\b(?:saldo|budget|anggaran|transaksi|utang|hutang|piutang)\\s+(?:[a-z0-9._-]+\\s+){0,3}(?:berhasil\\s+|sudah\\s+|udah\\s+|telah\\s+)?(?:diperbarui|disesuaikan|diubah|dicatat|dihapus|dibatalkan|dilunasi|ditransfer|dipotong|ditambahkan|dikurangi|lunas)\\b`,
  ].join('|'),
  'gi'
);

const LOCAL_NEGATION_BEFORE_CLAIM_REGEX =
  /(?:^|[\n.!?;,])\s*(?:[^.!?;,\n]{0,45})?\b(?:belum|tidak|gagal|tak|bukan|jangan|dilarang|tanpa|tidak\s+ada|belum\s+ada|tidak\s+jadi|batal)\b(?:\s+\w+){0,5}\s*$/i;

const QUESTION_OR_OFFER_BEFORE_CLAIM_REGEX =
  /(?:apakah|mau|ingin|perlu|boleh|kalau|jika|bila|sebelum|akan|nanti|untuk)\s+(?:\w+\s+){0,5}$/i;

/**
 * Per-match anti-action-hallucination detector.
 * Checks local negation/question context strictly before EACH positive mutation claim
 * (eliminating global negation bypasses such as "Transaksi lama tidak dihapus, tapi transaksi baru sudah dicatat").
 */
export function detectHallucinatedMutationClaim(replyText: string): boolean {
  if (!replyText || !replyText.trim()) return false;

  POSITIVE_MUTATION_CLAIM_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = POSITIVE_MUTATION_CLAIM_REGEX.exec(replyText)) !== null) {
    if (
      /\b(?:belum|tidak|gagal|tak|bukan|jangan|tanpa)\b/i.test(match[0])
    ) {
      continue;
    }
    const startIdx = match.index;
    const matchEnd = startIdx + match[0].length;
    const prefixWindow = replyText.slice(Math.max(0, startIdx - 50), startIdx);
    const tailSnippet = replyText.slice(matchEnd, Math.min(replyText.length, matchEnd + 3));

    if (LOCAL_NEGATION_BEFORE_CLAIM_REGEX.test(prefixWindow)) {
      continue;
    }
    if (
      QUESTION_OR_OFFER_BEFORE_CLAIM_REGEX.test(prefixWindow) &&
      replyText.slice(startIdx, Math.min(replyText.length, matchEnd + 60)).includes('?')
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

const RUPIAH_IN_REPLY_REGEX =
  /\brp\.?\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?\s*(rb|ribu|k|jt|juta|m|miliar|milyar|perak)?\b/gi;

/**
 * Extracts all explicit Rupiah currency values mentioned in an assistant reply.
 */
export function extractRupiahAmountsFromReply(replyText: string): number[] {
  if (!replyText) return [];
  const results: number[] = [];
  RUPIAH_IN_REPLY_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = RUPIAH_IN_REPLY_REGEX.exec(replyText)) !== null) {
    const rawInt = match[1];
    const rawDec = match[2];
    const rawUnit = (match[3] || '').toLowerCase();

    let multiplier = 1;
    if (rawUnit === 'rb' || rawUnit === 'ribu' || rawUnit === 'k') {
      multiplier = 1_000;
    } else if (rawUnit === 'jt' || rawUnit === 'juta') {
      multiplier = 1_000_000;
    } else if (rawUnit === 'm' || rawUnit === 'miliar' || rawUnit === 'milyar') {
      multiplier = 1_000_000_000;
    }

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
  /\b(?:total\s+(?:pengeluaran|pemasukan|belanja|jajan|transaksi)|pengeluaran\s+(?:minggu|bulan|hari|kemarin|tahun|kategori|makan|transport|belanja|tagihan)|pemasukan\s+(?:minggu|bulan|hari|kemarin|tahun)|paling\s+boros|terbesar|rekap|ringkasan\s+(?:minggu|bulan|hari)|sisa\s+(?:budget|anggaran)|status\s+(?:budget|anggaran)|budget\s+(?:bulan|makan|transport|belanja|hiburan|kesehatan|tagihan)|riwayat\s+transaksi|berapa\s+(?:habis|keluar|pengeluaran|pemasukan|total\s+jajan|total\s+belanja))\b/i;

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
  const mentionedRp = extractRupiahAmountsFromReply(params.replyText);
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
    const unverifiedAggregateAmounts = mentionedRp.filter(
      (amt) => amt > 0 && !isAmountNearAny(amt, dbGrounded)
    );
    if (unverifiedAggregateAmounts.length > 0) {
      return {
        ok: false,
        reason: 'UNGROUNDED_AGGREGATE_NO_READ_TOOL',
        ungroundedAmounts: unverifiedAggregateAmounts,
      };
    }
  }

  // 6. Also allow numbers explicitly mentioned by the user (or in replied message + sums) + simple derived differences
  const fullAllowed = new Set<number>(dbGrounded);
  const userDerived = extractNumericCandidatesFromText(params.userText);
  for (const n of userDerived.validDerivedAmounts) {
    fullAllowed.add(Math.abs(Math.round(n)));
    // Allow difference between user-quoted figure and live wallet/debt figures (for anti-sycophancy corrections like "selisih RpX")
    for (const b of walletBalances) {
      fullAllowed.add(Math.abs(b - Math.round(n)));
    }
    fullAllowed.add(Math.abs(totalLiquid - Math.round(n)));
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

  // Check B: Every Rupiah amount in reply must be grounded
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
  if (allowed.has(amount - 1) || allowed.has(amount + 1)) return true;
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
