import { formatRupiah } from '../lib/formatter';
import { formatWibDateAndTime } from '../utils/wibDate';
import {
  type ReceiptOcrResult,
  parseIndonesianReceiptAmount,
} from './receiptOcrService';

export const MAX_GEMINI_RECEIPT_MEMORIES = 5;

export interface ReceiptMemoryItem {
  name: string;
  qty: number;
  price: number;
}

export interface ReceiptMemory {
  merchant: string;
  receipt_date: string | null;
  items: ReceiptMemoryItem[];
  subtotal: number | null;
  tax_or_fee: number | null;
  discount: number | null;
  total: number;
  payment_method: string | null;
  summary_text: string;
  raw_notes: string | null;
}

export interface ReceiptMemoryContextEntry {
  id: string;
  created_at: string;
  receipt_memory: ReceiptMemory;
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxLen
    ? `${collapsed.slice(0, maxLen - 3)}...`
    : collapsed;
}

function cleanNullableText(raw: unknown, maxLen: number): string | null {
  const val = cleanText(raw, maxLen);
  return val.length > 0 ? val : null;
}

function parseOptionalNonNegInt(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = parseIndonesianReceiptAmount(raw);
  return parsed >= 0 ? parsed : null;
}

function parsePositiveQty(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw * 100) / 100;
  }
  if (typeof raw === 'string') {
    const num = Number.parseFloat(raw.replace(',', '.').trim());
    if (Number.isFinite(num) && num > 0) {
      return Math.round(num * 100) / 100;
    }
  }
  return 1;
}

function normalizeItems(rawItems: unknown): ReceiptMemoryItem[] {
  if (!Array.isArray(rawItems)) return [];

  const items: ReceiptMemoryItem[] = [];
  for (const entry of rawItems.slice(0, 25)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const name = cleanText(obj.name, 120);
    if (!name) continue;

    const qty = parsePositiveQty(obj.qty);
    const explicitPrice =
      obj.price !== undefined && obj.price !== null && obj.price !== ''
        ? parseIndonesianReceiptAmount(obj.price)
        : 0;
    const unitPrice =
      obj.unit_price !== undefined && obj.unit_price !== null && obj.unit_price !== ''
        ? parseIndonesianReceiptAmount(obj.unit_price)
        : 0;
    const subtotal =
      obj.subtotal !== undefined && obj.subtotal !== null && obj.subtotal !== ''
        ? parseIndonesianReceiptAmount(obj.subtotal)
        : 0;

    let price = explicitPrice;
    if (price <= 0 && unitPrice > 0) {
      price = unitPrice;
    } else if (price <= 0 && subtotal > 0) {
      price = qty > 0 ? Math.round(subtotal / qty) : subtotal;
    }

    items.push({
      name,
      qty,
      price: Math.max(0, price),
    });
  }

  return items;
}

function buildFallbackSummary(memory: {
  merchant: string;
  total: number;
  itemsCount: number;
  paymentMethod: string | null;
  rawNotes: string | null;
}): string {
  const parts: string[] = [];
  if (memory.merchant) {
    parts.push(`Struk ${memory.merchant}`);
  } else {
    parts.push('Foto struk');
  }
  if (memory.total > 0) {
    parts.push(`total ${formatRupiah(memory.total)}`);
  }
  if (memory.itemsCount > 0) {
    parts.push(`(${memory.itemsCount} item)`);
  }
  if (memory.paymentMethod) {
    parts.push(`via ${memory.paymentMethod}`);
  }
  if (memory.total <= 0 && memory.rawNotes) {
    parts.push(`— ${memory.rawNotes}`);
  }
  return cleanText(`${parts.join(' ')}.`, 300);
}

/**
 * Defensively validates & normalizes any partial/malformed receipt_memory payload
 * (from LLM extraction or JSONB storage) into a clean ReceiptMemory object.
 * Returns null only if the input is completely empty or non-object.
 */
export function normalizeReceiptMemory(raw: unknown): ReceiptMemory | null {
  let obj: Record<string, unknown> | null = null;

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }

  if (!obj) return null;

  const items = normalizeItems(obj.items);
  const total = Math.max(
    0,
    parseIndonesianReceiptAmount(obj.total ?? obj.total_amount ?? 0)
  );
  const subtotal = parseOptionalNonNegInt(obj.subtotal);

  let taxOrFee = parseOptionalNonNegInt(obj.tax_or_fee);
  if (taxOrFee === null) {
    const taxAmt = parseIndonesianReceiptAmount(obj.tax_amount ?? 0);
    const serviceAmt = parseIndonesianReceiptAmount(obj.service_charge ?? 0);
    const combined = Math.max(0, taxAmt) + Math.max(0, serviceAmt);
    if (combined > 0) {
      taxOrFee = combined;
    }
  }

  const discount = parseOptionalNonNegInt(obj.discount ?? obj.discount_amount);
  const receiptDate = cleanNullableText(
    obj.receipt_date ?? obj.transaction_date,
    40
  );
  const paymentMethod = cleanNullableText(
    obj.payment_method ?? obj.detected_wallet,
    60
  );
  const rawNotes = cleanNullableText(
    obj.raw_notes ?? obj.rejection_reason,
    400
  );

  const rawMerchant = cleanText(obj.merchant, 120);
  const rawSummary = cleanText(obj.summary_text, 300);

  const hasAnyUsefulSignal =
    rawMerchant.length > 0 ||
    items.length > 0 ||
    total > 0 ||
    rawSummary.length > 0 ||
    rawNotes !== null;

  if (!hasAnyUsefulSignal) {
    return null;
  }

  const merchant = rawMerchant || (total > 0 ? 'Struk Belanja' : 'Foto Unggahan');
  const summaryText =
    rawSummary ||
    buildFallbackSummary({
      merchant,
      total,
      itemsCount: items.length,
      paymentMethod,
      rawNotes,
    });

  return {
    merchant,
    receipt_date: receiptDate,
    items,
    subtotal,
    tax_or_fee: taxOrFee,
    discount,
    total,
    payment_method: paymentMethod,
    summary_text: summaryText,
    raw_notes: rawNotes,
  };
}

/**
 * Builds a normalized ReceiptMemory from OCR extraction results + user caption.
 * Always produces a safe memory payload for valid receipts and non-receipt/question photos.
 */
export function buildReceiptMemoryFromOcr(params: {
  ocr: ReceiptOcrResult;
  resolvedWalletName?: string | null;
  caption?: string;
}): ReceiptMemory | null {
  const { ocr, resolvedWalletName, caption } = params;

  const receiptDateParts = [
    cleanText(ocr.transaction_date, 20),
    cleanText(ocr.receipt_time, 12),
  ].filter(Boolean);
  const receiptDate =
    receiptDateParts.length > 0 ? receiptDateParts.join(' ') : null;

  const taxAndService =
    Math.max(0, ocr.tax_amount || 0) + Math.max(0, ocr.service_charge || 0);

  const noteParts = [
    cleanText(ocr.raw_notes, 240),
    !ocr.is_valid_receipt ? cleanText(ocr.rejection_reason, 180) : '',
    caption ? `Catatan Bos: ${cleanText(caption, 160)}` : '',
  ].filter(Boolean);

  return normalizeReceiptMemory({
    merchant:
      cleanText(ocr.merchant, 120) ||
      (ocr.is_valid_receipt ? 'Struk Belanja' : 'Foto Unggahan'),
    receipt_date: receiptDate,
    items: ocr.items.map((it) => {
      const qty = parsePositiveQty(it.qty);
      const price =
        it.unit_price && it.unit_price > 0
          ? it.unit_price
          : Math.round(it.subtotal / Math.max(qty, 1));
      return {
        name: it.name,
        qty,
        price,
      };
    }),
    subtotal: ocr.subtotal > 0 ? ocr.subtotal : null,
    tax_or_fee: taxAndService > 0 ? taxAndService : null,
    discount: ocr.discount_amount > 0 ? ocr.discount_amount : null,
    total: ocr.total_amount,
    payment_method:
      cleanNullableText(resolvedWalletName, 60) ??
      cleanNullableText(ocr.payment_method, 60) ??
      cleanNullableText(ocr.detected_wallet, 60),
    summary_text: cleanText(ocr.summary_text, 300),
    raw_notes: noteParts.length > 0 ? noteParts.join(' | ') : null,
  });
}

/**
 * Formats up to 5 newest receipt memories (already ordered newest -> oldest)
 * into a concise, token-efficient `[MEMORI 5 STRUK TERAKHIR]` prompt block.
 */
export function formatRecentReceiptMemoriesForPrompt(
  entries: ReceiptMemoryContextEntry[],
  maxEntries: number = MAX_GEMINI_RECEIPT_MEMORIES
): string {
  const sliced = entries
    .map((entry) => ({
      ...entry,
      receipt_memory: normalizeReceiptMemory(entry.receipt_memory),
    }))
    .filter(
      (
        entry
      ): entry is {
        id: string;
        created_at: string;
        receipt_memory: ReceiptMemory;
      } => entry.receipt_memory !== null
    )
    .slice(0, maxEntries);

  if (sliced.length === 0) return '';

  const lines: string[] = [
    '[MEMORI 5 STRUK TERAKHIR]',
    'Data terstruktur dari maksimal 5 struk terakhir yang diunggah Bos (urut dari #1 terbaru hingga terlama). Gunakan data ini untuk menjawab pertanyaan, koreksi, atau perbandingan struk — JANGAN mengarang item/angka di luar daftar ini:',
  ];

  sliced.forEach((entry, idx) => {
    const rank = idx + 1;
    const rankLabel =
      rank === 1
        ? '#1 [Terbaru]'
        : idx === sliced.length - 1
          ? `#${rank} [Terlama]`
          : `#${rank}`;

    const mem = entry.receipt_memory;
    const { date, time } = formatWibDateAndTime(entry.created_at);
    const uploadedWib = date && time ? `${date} ${time} WIB` : 'Waktu tidak diketahui';

    const segments: string[] = [
      rankLabel,
      `Diunggah: ${uploadedWib}`,
      `Toko/Merchant: ${mem.merchant}`,
    ];

    if (mem.receipt_date) {
      segments.push(`Tgl Struk: ${mem.receipt_date}`);
    }

    segments.push(`Total: ${formatRupiah(mem.total)}`);

    if (mem.payment_method) {
      segments.push(`Metode Bayar: ${mem.payment_method}`);
    }

    if (mem.items.length > 0) {
      const itemsText = mem.items
        .map((it) => {
          const lineTotal = Math.round(it.qty * it.price);
          return it.qty > 1
            ? `${it.qty}x ${it.name} @${formatRupiah(it.price)} (${formatRupiah(lineTotal)})`
            : `${it.qty}x ${it.name} (${formatRupiah(it.price)})`;
        })
        .join(', ');
      segments.push(`Item: ${itemsText}`);
    }

    if (mem.subtotal !== null && mem.subtotal > 0) {
      segments.push(`Subtotal: ${formatRupiah(mem.subtotal)}`);
    }
    if (mem.tax_or_fee !== null && mem.tax_or_fee > 0) {
      segments.push(`Pajak/Biaya: ${formatRupiah(mem.tax_or_fee)}`);
    }
    if (mem.discount !== null && mem.discount > 0) {
      segments.push(`Diskon: -${formatRupiah(mem.discount)}`);
    }
    if (mem.summary_text) {
      segments.push(`Ringkasan: ${mem.summary_text}`);
    }
    if (mem.raw_notes) {
      segments.push(`Catatan: ${mem.raw_notes}`);
    }

    lines.push(segments.join(' | '));
  });

  return lines.join('\n');
}
