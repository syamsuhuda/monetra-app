import { formatDateWIB, formatRupiah } from '../lib/formatter';
import { allocateByLargestRemainder } from '../utils/splitBillMath';
import {
  type SplitAssignment,
  type SplitBillResult,
  type SplitPersonInput,
  type SplitReceiptItem,
  calculateSplitBill,
} from './splitBillService';
import type { PendingReceiptItem } from '../types/domain';
import { sanitizePromptDataField } from './ai/promptBuilder';
import {
  type MapSplitResult,
  hasSplitCaptionIntent,
  isBareSplitIntent,
  mapSplitInstructions,
} from './receiptOcrService';
import type { Env } from '../types/env';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface SplitDraftState {
  draft_state: 'partial';
  people: SplitPersonInput[];
}

export interface SplitRemainingItem {
  index: number; // 1-based for display
  item_index: number; // 0-based
  name: string;
  qty: number;
  subtotal: number;
}

export interface SplitOverassignedItem {
  index: number; // 1-based for display
  name: string;
  receiptQty: number;
  assignedQty: number;
  excessQty: number;
}

export interface SplitPersonProgress {
  name: string;
  is_self: boolean;
  items_subtotal: number;
  items_summary: string;
}

export interface SplitDraftProgress {
  itemsSubtotalTotal: number;
  grandTotal: number;
  extraDelta: number;
  people: SplitPersonProgress[];
  remaining: SplitRemainingItem[];
  remainingSubtotal: number;
  overassigned: SplitOverassignedItem[];
  isComplete: boolean;
}

export type SplitTurnOutcome =
  | { kind: 'unhandled' }
  | { kind: 'cancel' }
  | { kind: 'error'; message: string; htmlMessage: string }
  | { kind: 'partial'; draftState: SplitDraftState; progress: SplitDraftProgress; text: string; htmlText: string }
  | { kind: 'complete'; split: SplitBillResult; draftPeople?: SplitPersonInput[] };

const QTY_TOLERANCE = 0.01;

const SELF_WORDS = new Set([
  'saya',
  'aku',
  'gw',
  'gue',
  'me',
  'diri sendiri',
  'bos',
  'syamsu',
  'huda',
  'syamsu huda',
]);

const WORD_NUMBERS: Record<string, number> = {
  satu: 1,
  sebuah: 1,
  seporsi: 1,
  dua: 2,
  tiga: 3,
  empat: 4,
  lima: 5,
  enam: 6,
  tujuh: 7,
  delapan: 8,
  sembilan: 9,
  sepuluh: 10,
  setengah: 0.5,
};

const RESERVED_NON_PERSON_WORDS = new Set([
  'item',
  'no',
  'nomor',
  'sisa',
  'sisanya',
  'semua',
  'total',
  'rata',
  'bagi',
  'dibagi',
  'sharing',
  'patungan',
  'punya',
  'buat',
  'untuk',
  'pakai',
  'pake',
  'dengan',
  'sama',
  'dan',
  'atau',
  'ya',
  'dong',
  'nih',
  'eh',
  'tolong',
  'coba',
  'jadi',
  'bukan',
  'tapi',
  'hapus',
  'cabut',
  'ralat',
  'koreksi',
  'ubah',
  'ganti',
  'batal',
  'simpan',
  'masing',
  'masing-masing',
  'dari',
  'ke',
  'di',
  'yg',
  'yang',
  'ini',
  'itu',
]);

export function isSplitDraftState(value: unknown): value is SplitDraftState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return obj.draft_state === 'partial' && Array.isArray(obj.people);
}

export function isCompleteSplitResult(value: unknown): value is SplitBillResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.grand_total === 'number' &&
    Array.isArray(obj.people) &&
    Array.isArray(obj.friends) &&
    typeof obj.my_total === 'number' &&
    obj.draft_state !== 'partial'
  );
}

export function extractDraftPeople(value: unknown): SplitPersonInput[] {
  if (isSplitDraftState(value)) {
    return value.people.map((p) => ({
      name: p.is_self ? 'Saya' : p.name.trim(),
      is_self: Boolean(p.is_self),
      items: (p.items ?? []).map((it) => ({ ...it })),
    }));
  }
  if (isCompleteSplitResult(value)) {
    const rawDraftPeople = (value as unknown as { draft_people?: SplitPersonInput[] }).draft_people;
    if (Array.isArray(rawDraftPeople)) {
      return rawDraftPeople.map((p) => ({
        name: p.is_self ? 'Saya' : p.name.trim(),
        is_self: Boolean(p.is_self),
        items: (p.items ?? []).map((it) => ({ ...it })),
      }));
    }
  }
  return [];
}

export function normalizeReceiptItemsForSplit(
  items: PendingReceiptItem[]
): SplitReceiptItem[] {
  return items.map((it) => {
    const qty = Number.isFinite(it.qty) && it.qty > 0 ? it.qty : 1;
    const subtotal = Math.round(Number.isFinite(it.subtotal) ? it.subtotal : 0);
    const unitPrice =
      it.unit_price && it.unit_price > 0
        ? it.unit_price
        : Math.round(subtotal / Math.max(qty, 1));
    return {
      name: it.name,
      qty,
      unit_price: unitPrice,
      subtotal,
    };
  });
}

export function formatSplitQtyLabel(qty: number): string {
  if (Math.abs(qty - 0.5) < 0.01) return '1/2';
  if (Math.abs(qty - 1 / 3) < 0.01) return '1/3';
  if (Math.abs(qty - 2 / 3) < 0.01) return '2/3';
  if (Math.abs(qty - 0.25) < 0.01) return '1/4';
  if (Math.abs(qty - 0.75) < 0.01) return '3/4';
  return Number.isInteger(qty) ? String(qty) : qty.toFixed(2).replace(/\.?0+$/, '');
}

function getEffectiveRatio(assign: SplitAssignment): number {
  if (
    assign.share_numerator !== undefined &&
    assign.share_denominator !== undefined &&
    assign.share_denominator > 0
  ) {
    return assign.share_numerator / assign.share_denominator;
  }
  if (assign.share_ratio !== undefined && Number.isFinite(assign.share_ratio) && assign.share_ratio > 0) {
    return assign.share_ratio;
  }
  return 1;
}

function formatPersonName(raw: string): { name: string; is_self: boolean } {
  const cleaned = raw.trim().replace(/^[.,:;\s]+|[.,:;\s]+$/g, '');
  const lower = cleaned.toLowerCase();
  if (SELF_WORDS.has(lower)) {
    return { name: 'Saya', is_self: true };
  }
  const title = cleaned
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
  return { name: title || 'Teman', is_self: false };
}

function isPlausiblePersonName(raw: string): boolean {
  const cleaned = raw.trim().replace(/^[.,:;\s]+|[.,:;\s]+$/g, '');
  if (!cleaned || cleaned.length > 28) return false;
  if (/\d/.test(cleaned)) return false;
  const words = cleaned.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 2) return false;
  if (words.every((w) => SELF_WORDS.has(w))) return true;
  return words.every(
    (w) => /^[a-z][a-z.'-]*$/i.test(w) && !RESERVED_NON_PERSON_WORDS.has(w)
  );
}

function normalizeMatchText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(raw: string): string[] {
  return normalizeMatchText(raw)
    .split(' ')
    .filter((t) => t.length > 0);
}

type ItemMatchResult =
  | { kind: 'matched'; index: number }
  | { kind: 'ambiguous'; candidates: Array<{ index: number; name: string }> }
  | { kind: 'none' };

function matchReceiptItemIndex(
  rawQuery: string,
  items: SplitReceiptItem[]
): ItemMatchResult {
  const cleaned = normalizeMatchText(rawQuery);
  if (!cleaned || items.length === 0) return { kind: 'none' };

  const numMatch = /^(?:item|no|nomor)?\s*(\d+)$/i.exec(cleaned);
  if (numMatch) {
    const idx = Number.parseInt(numMatch[1], 10) - 1;
    if (idx >= 0 && idx < items.length) {
      return { kind: 'matched', index: idx };
    }
    return { kind: 'none' };
  }

  const queryTokens = tokenize(cleaned).filter(
    (t) => !['porsi', 'buah', 'pcs', 'pc', 'biji', 'gelas', 'mangkok', 'botol', 'bungkus', 'x'].includes(t)
  );
  if (queryTokens.length === 0) return { kind: 'none' };

  const scored: Array<{ index: number; name: string; score: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const itemNorm = normalizeMatchText(items[i].name);
    const itemTokens = tokenize(items[i].name);
    let score = 0;

    if (itemNorm === cleaned) {
      score = 1000;
    } else if (itemNorm.includes(cleaned) && cleaned.length >= 3) {
      score = 700 + Math.round((cleaned.length / Math.max(itemNorm.length, 1)) * 100);
    } else {
      let matchedTokens = 0;
      let prefixBonus = 0;
      for (const qt of queryTokens) {
        if (itemTokens.includes(qt)) {
          matchedTokens += 1;
          prefixBonus += 10;
        } else if (qt.length >= 3 && itemTokens.some((it) => it.startsWith(qt) || (it.length >= 3 && qt.startsWith(it)))) {
          matchedTokens += 1;
          prefixBonus += 4;
        }
      }
      if (matchedTokens === queryTokens.length) {
        score = 400 + Math.round((matchedTokens / Math.max(itemTokens.length, 1)) * 100) + prefixBonus;
      } else if (
        queryTokens.length >= 2 &&
        matchedTokens >= queryTokens.length - 1 &&
        matchedTokens / queryTokens.length >= 0.6
      ) {
        // Require high overlap when one word is abbreviated or missing
        score = 200 + Math.round((matchedTokens / Math.max(itemTokens.length, 1)) * 80);
      }
    }

    if (score > 0) {
      scored.push({ index: i, name: items[i].name, score });
    }
  }

  if (scored.length === 0) return { kind: 'none' };
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const top = scored[0];
  const exactTies = scored.filter((s) => s.score === top.score);
  if (exactTies.length > 1 && top.score < 1000) {
    return {
      kind: 'ambiguous',
      candidates: exactTies.map((t) => ({ index: t.index + 1, name: t.name })),
    };
  }
  return { kind: 'matched', index: top.index };
}

function mergeSplitPeopleList(
  base: SplitPersonInput[],
  incoming: SplitPersonInput[],
  mode: 'add' | 'replace_person' = 'add'
): SplitPersonInput[] {
  const map = new Map<string, SplitPersonInput>();
  const ordered: SplitPersonInput[] = [];

  const getKey = (p: SplitPersonInput) =>
    p.is_self ? '__self__' : `friend:${p.name.trim().toLowerCase()}`;

  for (const person of base) {
    const key = getKey(person);
    if (!map.has(key)) {
      const cloned: SplitPersonInput = {
        name: person.is_self ? 'Saya' : person.name.trim(),
        is_self: Boolean(person.is_self),
        items: (person.items ?? []).map((it) => ({ ...it })),
      };
      map.set(key, cloned);
      ordered.push(cloned);
    } else {
      map.get(key)!.items.push(...(person.items ?? []).map((it) => ({ ...it })));
    }
  }

  for (const person of incoming) {
    const key = getKey(person);
    const clonedItems = (person.items ?? []).map((it) => ({ ...it }));
    const existing = map.get(key);
    if (existing) {
      if (mode === 'replace_person') {
        existing.items = clonedItems;
      } else {
        existing.items.push(...clonedItems);
      }
    } else {
      const cloned: SplitPersonInput = {
        name: person.is_self ? 'Saya' : person.name.trim(),
        is_self: Boolean(person.is_self),
        items: clonedItems,
      };
      map.set(key, cloned);
      ordered.push(cloned);
    }
  }

  return ordered.filter((p) => p.items.length > 0);
}

export function mergeIncomingSplitPeople(
  existingPeople: SplitPersonInput[],
  incomingPeople: SplitPersonInput[],
  mode: 'add' | 'replace_person' = 'replace_person'
): SplitPersonInput[] {
  return mergeSplitPeopleList(existingPeople, incomingPeople, mode);
}

/**
 * Deterministic progress calculator for partial/multi-turn split bills.
 * Uses Largest Remainder balancing when fractional shares exist so:
 * SUM(people.items_subtotal) + remainingSubtotal === SUM(items.subtotal).
 */
export function computeSplitDraftProgress(
  items: SplitReceiptItem[],
  grandTotal: number,
  peopleInput: SplitPersonInput[]
): SplitDraftProgress {
  const safeGrandTotal = Math.round(Number.isFinite(grandTotal) ? grandTotal : 0);
  const itemsSubtotalTotal = Math.round(
    items.reduce((sum, it) => sum + (Number.isFinite(it.subtotal) ? it.subtotal : 0), 0)
  );
  const extraDelta = safeGrandTotal - itemsSubtotalTotal;

  const merged = mergeSplitPeopleList([], peopleInput, 'add');
  const assignedQtyPerItem = new Array<number>(items.length).fill(0);

  const rawPeople = merged.map((person) => {
    let rawSubtotal = 0;
    const summaryMap = new Map<string, number>();
    const summaryOrder: string[] = [];

    for (const assign of person.items) {
      const item = items[assign.item_index];
      if (!item) continue;
      if (!Number.isFinite(assign.qty) || assign.qty <= 0) continue;
      const ratio = getEffectiveRatio(assign);
      const itemQty = Number.isFinite(item.qty) && item.qty > 0 ? item.qty : 1;
      const effectiveQty = assign.qty * ratio;

      assignedQtyPerItem[assign.item_index] += effectiveQty;
      rawSubtotal += (effectiveQty / itemQty) * item.subtotal;

      const existingQty = summaryMap.get(item.name);
      if (existingQty === undefined) {
        summaryMap.set(item.name, effectiveQty);
        summaryOrder.push(item.name);
      } else {
        summaryMap.set(item.name, existingQty + effectiveQty);
      }
    }

    const summaryParts = summaryOrder.map((name) => {
      const qty = summaryMap.get(name) ?? 0;
      const label = formatSplitQtyLabel(qty);
      return qty === 1 ? name : `${label}x ${name}`;
    });

    return {
      name: person.is_self ? 'Saya' : person.name,
      is_self: person.is_self,
      rawSubtotal,
      summary: summaryParts.join(', ') || '-',
    };
  });

  const overassigned: SplitOverassignedItem[] = [];
  const remaining: SplitRemainingItem[] = [];
  let rawRemainingTotal = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemQty = Number.isFinite(item.qty) && item.qty > 0 ? item.qty : 1;
    const allocated = assignedQtyPerItem[i];

    if (allocated - itemQty > QTY_TOLERANCE) {
      overassigned.push({
        index: i + 1,
        name: item.name,
        receiptQty: Number(itemQty.toFixed(2)),
        assignedQty: Number(allocated.toFixed(2)),
        excessQty: Number((allocated - itemQty).toFixed(2)),
      });
    } else if (itemQty - allocated > QTY_TOLERANCE) {
      const remQty = Number((itemQty - allocated).toFixed(4));
      const remRawSub = (remQty / itemQty) * item.subtotal;
      rawRemainingTotal += remRawSub;
      remaining.push({
        index: i + 1,
        item_index: i,
        name: item.name,
        qty: Number(remQty.toFixed(2)),
        subtotal: Math.round(remRawSub),
      });
    }
  }

  const allWeights = [...rawPeople.map((p) => Math.max(0, p.rawSubtotal))];
  if (remaining.length > 0) {
    allWeights.push(Math.max(0, rawRemainingTotal));
  }

  const hasExactInts =
    rawPeople.every((p) => Math.abs(p.rawSubtotal - Math.round(p.rawSubtotal)) < 1e-6) &&
    Math.abs(rawRemainingTotal - Math.round(rawRemainingTotal)) < 1e-6 &&
    rawPeople.reduce((s, p) => s + Math.round(p.rawSubtotal), 0) +
      Math.round(rawRemainingTotal) ===
      itemsSubtotalTotal;

  const balanced =
    allWeights.length > 0 && !hasExactInts && overassigned.length === 0
      ? allocateByLargestRemainder(itemsSubtotalTotal, allWeights)
      : null;

  const people: SplitPersonProgress[] = rawPeople.map((p, idx) => ({
    name: p.name,
    is_self: p.is_self,
    items_subtotal: balanced ? balanced[idx] : Math.round(p.rawSubtotal),
    items_summary: p.summary,
  }));

  const remainingSubtotal =
    remaining.length === 0
      ? 0
      : balanced
        ? balanced[balanced.length - 1]
        : Math.round(rawRemainingTotal);

  if (remaining.length > 0) {
    const remItemSum = remaining.reduce((s, r) => s + r.subtotal, 0);
    if (remItemSum !== remainingSubtotal) {
      const rebalancedRem = allocateByLargestRemainder(
        remainingSubtotal,
        remaining.map((r) => Math.max(0, r.subtotal))
      );
      remaining.forEach((r, idx) => {
        r.subtotal = rebalancedRem[idx];
      });
    }
  }

  return {
    itemsSubtotalTotal,
    grandTotal: safeGrandTotal,
    extraDelta,
    people,
    remaining,
    remainingSubtotal,
    overassigned,
    isComplete: overassigned.length === 0 && remaining.length === 0 && people.length > 0,
  };
}

/**
 * Single clean opening summary for entering split bill mode (no duplicate item lists,
 * no empty-participants validation error, no irrelevant static examples).
 */
export function formatSplitOpeningText(params: {
  merchant: string;
  items: PendingReceiptItem[];
  grandTotal: number;
  subtotal?: number | null;
  extraAmount?: number | null;
  occurredAt?: string | Date;
  walletName?: string;
  timeZone?: string;
  lowConfidence?: boolean;
}): string {
  const { merchant, items, grandTotal } = params;
  const computedItemsSum = Math.round(
    items.reduce((s, it) => s + (Number.isFinite(it.subtotal) ? it.subtotal : 0), 0)
  );
  const subtotalVal =
    params.subtotal && params.subtotal > 0 ? Math.round(params.subtotal) : computedItemsSum;
  const extraVal =
    subtotalVal > 0 && subtotalVal !== Math.round(grandTotal)
      ? Math.round(params.extraAmount ?? grandTotal - subtotalVal)
      : 0;

  const lines: string[] = [
    `✂️ **Split Bill — ${merchant.trim() || 'Struk Belanja'}**`,
  ];

  const metaLines: string[] = [];
  if (params.occurredAt && params.timeZone) {
    metaLines.push(`• Tanggal: ${formatDateWIB(params.occurredAt, params.timeZone)}`);
  }
  if (params.walletName) {
    metaLines.push(`• Dompet: ${params.walletName}`);
  }
  if (metaLines.length > 0) {
    lines.push('', ...metaLines);
  }

  if (items.length > 0) {
    lines.push(
      '',
      '**Daftar Item:**',
      ...items.map(
        (it, idx) =>
          `${idx + 1}. ${formatSplitQtyLabel(it.qty || 1)}x ${it.name} — ${formatRupiah(Math.round(it.subtotal))}`
      )
    );
  }

  const totalLines: string[] = [];
  if (subtotalVal > 0 && extraVal !== 0) {
    const sign = extraVal >= 0 ? '+' : '-';
    const extraLabel = extraVal >= 0 ? 'Pajak/Biaya' : 'Diskon';
    totalLines.push(`• Subtotal: ${formatRupiah(subtotalVal)}`);
    totalLines.push(`• ${extraLabel}: ${sign}${formatRupiah(Math.abs(extraVal))}`);
  }
  totalLines.push(`**Total Bayar: ${formatRupiah(Math.round(grandTotal))}**`);
  lines.push('', ...totalLines);

  if (params.lowConfidence) {
    lines.push(
      '',
      '⚠️ Foto struk agak buram — cek lagi item dan totalnya sebelum menyimpan.'
    );
  }

  lines.push(
    '',
    'Sebutkan bagianmu dulu, bagi per orang, atau ketik **bagi rata N orang**. Ketik **batal** untuk membatalkan.'
  );
  return lines.join('\n');
}

export function formatSplitOpeningHtml(params: {
  merchant: string;
  items: PendingReceiptItem[];
  grandTotal: number;
  subtotal?: number | null;
  extraAmount?: number | null;
  occurredAt?: string | Date;
  walletName?: string;
  timeZone?: string;
  lowConfidence?: boolean;
}): string {
  const { merchant, items, grandTotal } = params;
  const computedItemsSum = Math.round(
    items.reduce((s, it) => s + (Number.isFinite(it.subtotal) ? it.subtotal : 0), 0)
  );
  const subtotalVal =
    params.subtotal && params.subtotal > 0 ? Math.round(params.subtotal) : computedItemsSum;
  const extraVal =
    subtotalVal > 0 && subtotalVal !== Math.round(grandTotal)
      ? Math.round(params.extraAmount ?? grandTotal - subtotalVal)
      : 0;

  const lines: string[] = [
    `✂️ <b>Split Bill — ${escapeHtml(merchant.trim() || 'Struk Belanja')}</b>`,
  ];

  const metaLines: string[] = [];
  if (params.occurredAt && params.timeZone) {
    metaLines.push(`• Tanggal: ${escapeHtml(formatDateWIB(params.occurredAt, params.timeZone))}`);
  }
  if (params.walletName) {
    metaLines.push(`• Dompet: ${escapeHtml(params.walletName)}`);
  }
  if (metaLines.length > 0) {
    lines.push('', ...metaLines);
  }

  if (items.length > 0) {
    lines.push(
      '',
      '<b>Daftar Item:</b>',
      ...items.map(
        (it, idx) =>
          `${idx + 1}. ${escapeHtml(formatSplitQtyLabel(it.qty || 1))}x ${escapeHtml(it.name)} — ${escapeHtml(formatRupiah(Math.round(it.subtotal)))}`
      )
    );
  }

  const totalLines: string[] = [];
  if (subtotalVal > 0 && extraVal !== 0) {
    const sign = extraVal >= 0 ? '+' : '-';
    const extraLabel = extraVal >= 0 ? 'Pajak/Biaya' : 'Diskon';
    totalLines.push(`• Subtotal: ${escapeHtml(formatRupiah(subtotalVal))}`);
    totalLines.push(
      `• ${extraLabel}: ${sign}${escapeHtml(formatRupiah(Math.abs(extraVal)))}`
    );
  }
  totalLines.push(`<b>Total Bayar: ${escapeHtml(formatRupiah(Math.round(grandTotal)))}</b>`);
  lines.push('', ...totalLines);

  if (params.lowConfidence) {
    lines.push(
      '',
      '⚠️ <i>Foto struk agak buram — cek lagi item dan totalnya sebelum menyimpan.</i>'
    );
  }

  lines.push(
    '',
    'Sebutkan bagianmu dulu, bagi per orang, atau ketik <b>bagi rata N orang</b>. Ketik <b>batal</b> untuk membatalkan.'
  );
  return lines.join('\n');
}

export function formatSplitPartialProgressText(
  merchant: string,
  progress: SplitDraftProgress
): string {
  const lines: string[] = [
    `✂️ **Progres Split Bill — ${merchant.trim() || 'Struk Belanja'}**`,
    '',
    '**Sudah tercatat:**',
    ...progress.people.map(
      (p) => `• **${p.name}**: ${formatRupiah(p.items_subtotal)} (${p.items_summary})`
    ),
    '',
    `**Sisa item belum terbagi (${formatRupiah(progress.remainingSubtotal)}):**`,
    ...progress.remaining.map(
      (r) => `• ${formatSplitQtyLabel(r.qty)}x ${r.name} — ${formatRupiah(r.subtotal)}`
    ),
    '',
    'Sisanya punya siapa? Sebut nama teman, rincian per orang, atau ketik **sisanya bagi rata**.',
  ];
  return lines.join('\n');
}

export function formatSplitPartialProgressHtml(
  merchant: string,
  progress: SplitDraftProgress
): string {
  const lines: string[] = [
    `✂️ <b>Progres Split Bill — ${escapeHtml(merchant.trim() || 'Struk Belanja')}</b>`,
    '',
    '<b>Sudah tercatat:</b>',
    ...progress.people.map(
      (p) =>
        `• <b>${escapeHtml(p.name)}</b>: ${escapeHtml(formatRupiah(p.items_subtotal))} (${escapeHtml(p.items_summary)})`
    ),
    '',
    `<b>Sisa item belum terbagi (${escapeHtml(formatRupiah(progress.remainingSubtotal))}):</b>`,
    ...progress.remaining.map(
      (r) =>
        `• ${escapeHtml(formatSplitQtyLabel(r.qty))}x ${escapeHtml(r.name)} — ${escapeHtml(formatRupiah(r.subtotal))}`
    ),
    '',
    'Sisanya punya siapa? Sebut nama teman, rincian per orang, atau ketik <b>sisanya bagi rata</b>.',
  ];
  return lines.join('\n');
}

export function formatSplitReadyText(params: {
  merchant: string;
  occurredAt?: string | Date;
  walletName: string;
  split: SplitBillResult;
  timeZone?: string;
  includeConfirmPrompt?: boolean;
}): string {
  const { split, walletName } = params;
  const hasExtra = split.extra_delta !== 0;
  const extraLabel = split.extra_delta >= 0 ? 'Pajak/Biaya' : 'Diskon';
  const extraSign = split.extra_delta >= 0 ? '+' : '-';

  const metaLines: string[] = [];
  if (params.occurredAt && params.timeZone) {
    metaLines.push(`• Tanggal: ${formatDateWIB(params.occurredAt, params.timeZone)}`);
  }
  metaLines.push(`• Dompet: ${walletName}`);
  if (hasExtra) {
    metaLines.push(`• Subtotal: ${formatRupiah(split.assigned_subtotal)}`);
    metaLines.push(`• ${extraLabel}: ${extraSign}${formatRupiah(Math.abs(split.extra_delta))}`);
  }
  metaLines.push(`• Total Bayar: **${formatRupiah(split.grand_total)}**`);

  const personLines: string[] = [];
  for (const p of split.people) {
    const breakdown =
      p.extra_share !== 0
        ? ` (${formatRupiah(p.items_subtotal)} ${p.extra_share >= 0 ? '+' : '-'}${formatRupiah(Math.abs(p.extra_share))} ${p.extra_share >= 0 ? 'pajak/biaya' : 'diskon'})`
        : '';
    personLines.push(`• **${p.name}**: **${formatRupiah(p.final_amount)}**${breakdown}`);
    if (p.items_summary && p.items_summary !== '-') {
      personLines.push(`  ${p.items_summary}`);
    }
  }

  const confirmLines: string[] = [
    '**Ringkasan Catatan:**',
    `• Dibayar dulu oleh: Saya (${walletName})`,
    `• Pengeluaran pribadi: **${formatRupiah(split.my_total)}**`,
  ];
  if (split.friends.length > 0) {
    if (split.friends.length <= 5) {
      for (const f of split.friends) {
        confirmLines.push(`• Piutang ${f.name}: **${formatRupiah(f.final_amount)}**`);
      }
    } else {
      confirmLines.push(`• Total piutang (${split.friends.length} teman): **${formatRupiah(split.others_total)}**`);
    }
  }

  const lines = [
    `✂️ **Hasil Split Bill — ${params.merchant.trim() || 'Struk Belanja'}**`,
    '',
    ...metaLines,
    '',
    '**Rincian Per Orang:**',
    ...personLines,
    '',
    ...confirmLines,
  ];

  if (params.includeConfirmPrompt !== false) {
    lines.push(
      '',
      'Ketik **simpan** untuk mencatat, kirim koreksi jika ada yang berubah, atau **batal**.'
    );
  }

  return lines.join('\n');
}

function parseQtyToken(raw: string | undefined): number | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower in WORD_NUMBERS) return WORD_NUMBERS[lower];
  if (lower.includes('/')) {
    const [num, den] = lower.split('/').map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return num / den;
    }
  }
  const normalized = lower.replace(',', '.');
  const val = Number.parseFloat(normalized);
  return Number.isFinite(val) && val > 0 ? val : null;
}

function parseNamedPeopleList(raw: string): Array<{ name: string; is_self: boolean }> | null {
  const cleaned = raw
    .replace(/\b(?:dan|sama|dengan|serta)\b/gi, ',')
    .replace(/&/g, ',')
    .trim();
  const parts = cleaned
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const people: Array<{ name: string; is_self: boolean }> = [];
  for (const part of parts) {
    if (!isPlausiblePersonName(part)) return null;
    const formatted = formatPersonName(part);
    if (
      !people.some((p) =>
        formatted.is_self ? p.is_self : p.name.toLowerCase() === formatted.name.toLowerCase()
      )
    ) {
      people.push(formatted);
    }
  }
  return people.length > 0 ? people : null;
}

function buildRemainingAssignments(
  items: SplitReceiptItem[],
  currentPeople: SplitPersonInput[]
): Array<{ item_index: number; qty: number }> {
  const progress = computeSplitDraftProgress(items, 0, currentPeople);
  return progress.remaining.map((r) => ({
    item_index: r.item_index,
    qty: r.qty,
  }));
}

function splitTopLevelClauses(instruction: string): string[] {
  const normalized = instruction
    .replace(/\r?\n/g, ',')
    .replace(/\s*;\s*/g, ',')
    .trim();

  // Protect "dan" inside "bagi 2 sama budi dan andi" or "bagi rata budi dan andi"
  const rawParts = normalized
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return rawParts;
}

function parseItemPhrase(
  phrase: string,
  items: SplitReceiptItem[]
):
  | { kind: 'ok'; item_index: number; qty: number }
  | { kind: 'ambiguous'; candidates: Array<{ index: number; name: string }> }
  | { kind: 'invalid_qty'; message: string }
  | { kind: 'none' } {
  const cleaned = phrase
    .trim()
    .replace(/^(?:dan|sama|plus|\+|juga|serta)\s+/i, '')
    .replace(/^(?:ambil|pesan|pesen|makan|minum|punya)\s+/i, '')
    .replace(/[.!?]+$/g, '')
    .trim();
  if (!cleaned) return { kind: 'none' };

  // Pattern: "1 dari 2 siao mai ayam"
  const ofMatch = /^(\d+(?:[.,]\d+)?|satu|dua|tiga|empat|lima)\s+dari\s+(\d+(?:[.,]\d+)?)\s+(.+)$/i.exec(
    cleaned
  );
  if (ofMatch) {
    const qty = parseQtyToken(ofMatch[1]);
    const itemName = ofMatch[3].trim();
    const matched = matchReceiptItemIndex(itemName, items);
    if (matched.kind === 'matched' && qty !== null) {
      return { kind: 'ok', item_index: matched.index, qty };
    }
    if (matched.kind === 'ambiguous') return matched;
    return { kind: 'none' };
  }

  // Pattern: "2 km udang", "2x km udang", "dua bakpao", "1 item 3"
  const leadQtyMatch = /^(\d+(?:[.,]\d+)?|\d+\/\d+|satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan|sepuluh|setengah)\s*x?\s+(.+)$/i.exec(
    cleaned
  );
  if (leadQtyMatch) {
    const qty = parseQtyToken(leadQtyMatch[1]);
    const rest = leadQtyMatch[2].trim();
    const matched = matchReceiptItemIndex(rest, items);
    if (matched.kind === 'matched' && qty !== null) {
      return { kind: 'ok', item_index: matched.index, qty };
    }
    if (matched.kind === 'ambiguous') return matched;
  }

  // Pattern: "item 1 2x" or "mineral water 2"
  const trailQtyMatch = /^(.+?)\s+(\d+(?:[.,]\d+)?)\s*x?$/i.exec(cleaned);
  if (trailQtyMatch && !/^(?:item|no|nomor)$/i.test(trailQtyMatch[1].trim())) {
    const qty = parseQtyToken(trailQtyMatch[2]);
    const matched = matchReceiptItemIndex(trailQtyMatch[1].trim(), items);
    if (matched.kind === 'matched' && qty !== null) {
      return { kind: 'ok', item_index: matched.index, qty };
    }
    if (matched.kind === 'ambiguous') return matched;
  }

  // Bare item name (e.g. "mineral water", "item 1")
  const bare = matchReceiptItemIndex(cleaned, items);
  if (bare.kind === 'matched') {
    return { kind: 'ok', item_index: bare.index, qty: 1 };
  }
  if (bare.kind === 'ambiguous') return bare;

  return { kind: 'none' };
}

function finalizeSplitState(params: {
  merchant: string;
  items: SplitReceiptItem[];
  grandTotal: number;
  people: SplitPersonInput[];
}): SplitTurnOutcome {
  const { merchant, items, grandTotal, people } = params;
  const progress = computeSplitDraftProgress(items, grandTotal, people);

  if (progress.overassigned.length > 0) {
    const errLines = progress.overassigned.map(
      (o) =>
        `• ${o.name}: tercatat ${formatSplitQtyLabel(o.assignedQty)}x, padahal di struk hanya ${formatSplitQtyLabel(o.receiptQty)}x.`
    );
    const plain = [
      '⚠️ Jumlah pembagian melebihi isi struk:',
      '',
      ...errLines,
      '',
      'Bagian sebelumnya belum diubah. Kirim ulang jumlah yang sesuai.',
    ].join('\n');
    const html = [
      '⚠️ <b>Jumlah pembagian melebihi isi struk:</b>',
      '',
      ...progress.overassigned.map(
        (o) =>
          `• ${escapeHtml(o.name)}: tercatat ${escapeHtml(formatSplitQtyLabel(o.assignedQty))}x, padahal di struk hanya ${escapeHtml(formatSplitQtyLabel(o.receiptQty))}x.`
      ),
      '',
      'Bagian sebelumnya belum diubah. Kirim ulang jumlah yang sesuai.',
    ].join('\n');
    return { kind: 'error', message: plain, htmlMessage: html };
  }

  if (progress.isComplete) {
    const mergedPeople = mergeSplitPeopleList([], people, 'add');
    const split = calculateSplitBill({
      merchant,
      items,
      grand_total: grandTotal,
      mode: 'by_item',
      people: mergedPeople,
    });
    return { kind: 'complete', split, draftPeople: mergedPeople };
  }

  const draftState: SplitDraftState = {
    draft_state: 'partial',
    people: mergeSplitPeopleList([], people, 'add'),
  };
  return {
    kind: 'partial',
    draftState,
    progress,
    text: formatSplitPartialProgressText(merchant, progress),
    htmlText: formatSplitPartialProgressHtml(merchant, progress),
  };
}

function buildAmbiguousError(
  candidates: Array<{ index: number; name: string }>
): SplitTurnOutcome {
  const list = candidates.map((c) => `${c.index}. ${c.name}`).join('\n');
  const msg = `⚠️ Nama item cocok dengan beberapa baris:\n\n${list}\n\nSebutkan nomor itemnya agar pas.`;
  return {
    kind: 'error',
    message: msg,
    htmlMessage: `⚠️ Nama item cocok dengan beberapa baris:\n\n${escapeHtml(list)}\n\nSebutkan nomor itemnya agar pas.`,
  };
}

function replacePersonItem(
  existingPeople: SplitPersonInput[],
  person: { name: string; is_self: boolean },
  itemIndex: number,
  nextQty: number | null
): SplitPersonInput[] {
  const cloned = existingPeople.map((p) => ({
    ...p,
    items: (p.items ?? []).map((it) => ({ ...it })),
  }));
  const target = cloned.find((p) =>
    person.is_self ? p.is_self : !p.is_self && p.name.toLowerCase() === person.name.toLowerCase()
  );

  if (!target) {
    if (nextQty === null) return cloned;
    cloned.push({
      name: person.name,
      is_self: person.is_self,
      items: [{ item_index: itemIndex, qty: nextQty, share_ratio: 1 }],
    });
    return cloned;
  }

  target.items = target.items.filter((it) => it.item_index !== itemIndex);
  if (nextQty !== null) {
    target.items.push({ item_index: itemIndex, qty: nextQty, share_ratio: 1 });
  }
  return cloned.filter((p) => p.items.length > 0);
}

/**
 * Checks whether a text looks like a split bill command/revision while a completed
 * `split_ready` draft is waiting confirmation, avoiding hijacking normal expense messages.
 */
export function isSplitRevisionLikeMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    /^(?:eh\s+|ralat|koreksi|ubah|ganti|bukan\s+|hapus\s+.*dari|cabut\s+.*dari|sisa(?:nya)?\b|bagi\s+rata\b|split\s+rata\b|patungan\s+rata\b)/i.test(
      trimmed
    ) || /\b(?:dibagi|bagi\s+\d+|sharing|sisanya)\b/i.test(trimmed)
  );
}

/**
 * Deterministic multi-turn split bill parser & state transition engine.
 * Handles: cancel, equal split, remainder assignment, rename participant,
 * mid-session item correction/removal, shared items, partial claims, and overassignment validation.
 */
export function parseAndApplySplitTurn(params: {
  merchant: string;
  items: PendingReceiptItem[];
  grandTotal: number;
  existingPeople: SplitPersonInput[];
  instruction: string;
}): SplitTurnOutcome {
  const items = normalizeReceiptItemsForSplit(params.items);
  const grandTotal = Math.round(params.grandTotal);
  const trimmed = params.instruction.trim().replace(/\s+/g, ' ');
  if (!trimmed) return { kind: 'unhandled' };

  // 1. Cancel split
  if (/^(?:\/?batal|batalin|cancel|gak\s*jadi|ga\s*jadi)$/i.test(trimmed)) {
    return { kind: 'cancel' };
  }

  // 2. Whole-bill equal split ("bagi rata 3", "bagi rata 3 orang", "bagi rata budi dan andi")
  const equalCountMatch =
    /^(?:tolong\s+|coba\s+|mau\s+)?(?:bagi\s+rata|split\s+rata|patungan\s+rata)\s+(\d+)(?:\s*(?:orang|org|peserta))?[.!?]*$/i.exec(
      trimmed
    );
  if (equalCountMatch) {
    const count = Number.parseInt(equalCountMatch[1], 10);
    try {
      const split = calculateSplitBill({
        merchant: params.merchant,
        items,
        grand_total: grandTotal,
        mode: 'equal',
        equal_count: count,
        people: params.existingPeople,
      });
      return { kind: 'complete', split };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Jumlah peserta bagi rata tidak valid.';
      return { kind: 'error', message: `⚠️ ${msg}`, htmlMessage: `⚠️ ${escapeHtml(msg)}` };
    }
  }

  const equalNamesMatch =
    /^(?:tolong\s+|coba\s+|mau\s+)?(?:bagi\s+rata|split\s+rata|patungan\s+rata)\s+(?:(dengan|sama|bareng)\s+)?([a-zA-Z][a-zA-Z\s,&]+)[.!?]*$/i.exec(
      trimmed
    );
  if (equalNamesMatch && !/\bsisa/i.test(trimmed)) {
    const hasWithSelf = Boolean(equalNamesMatch[1]);
    const parsedPeople = parseNamedPeopleList(equalNamesMatch[2]);
    if (parsedPeople && parsedPeople.length > 0) {
      const finalList = [...parsedPeople];
      if (!finalList.some((p) => p.is_self) && hasWithSelf) {
        finalList.unshift({ name: 'Saya', is_self: true });
      }
      if (finalList.length >= 2) {
        const split = calculateSplitBill({
          merchant: params.merchant,
          items,
          grand_total: grandTotal,
          mode: 'equal',
          equal_count: finalList.length,
          people: finalList.map((p) => ({ name: p.name, is_self: p.is_self, items: [] })),
        });
        return { kind: 'complete', split };
      }
    }
  }

  if (/^(?:bagi\s+rata|split\s+rata|patungan\s+rata)[.!?]*$/i.test(trimmed)) {
    if (params.existingPeople.length >= 2) {
      const split = calculateSplitBill({
        merchant: params.merchant,
        items,
        grand_total: grandTotal,
        mode: 'equal',
        equal_count: params.existingPeople.length,
        people: params.existingPeople,
      });
      return { kind: 'complete', split };
    }
    const msg = 'Mau dibagi rata untuk berapa orang? Contoh: **bagi rata 3**.';
    return {
      kind: 'error',
      message: msg,
      htmlMessage: 'Mau dibagi rata untuk berapa orang? Contoh: <b>bagi rata 3</b>.',
    };
  }

  // 3. Rename participant ("ganti Budi jadi Andi", "bukan Budi tapi Andi")
  const renameMatch =
    /^(?:eh\s+|tolong\s+|coba\s+)?(?:ganti|ubah(?:\s+nama)?|ralat|koreksi)\s+([a-zA-Z][a-zA-Z\s]{0,24}?)\s+(?:jadi|ke|menjadi)\s+([a-zA-Z][a-zA-Z\s]{0,24})[.!?]*$/i.exec(
      trimmed
    ) ??
    /^(?:bukan)\s+([a-zA-Z][a-zA-Z\s]{0,24}?)\s+(?:tapi|melainkan)\s+([a-zA-Z][a-zA-Z\s]{0,24})[.!?]*$/i.exec(
      trimmed
    );
  if (renameMatch && params.existingPeople.length > 0) {
    const oldRaw = renameMatch[1].trim();
    const newRaw = renameMatch[2].trim();
    if (isPlausiblePersonName(oldRaw) && isPlausiblePersonName(newRaw)) {
      const oldPerson = formatPersonName(oldRaw);
      const newPerson = formatPersonName(newRaw);
      const existsIdx = params.existingPeople.findIndex((p) =>
        oldPerson.is_self
          ? p.is_self
          : !p.is_self && p.name.toLowerCase() === oldPerson.name.toLowerCase()
      );
      if (existsIdx >= 0) {
        const renamed = params.existingPeople.map((p, idx) =>
          idx === existsIdx
            ? { ...p, name: newPerson.name, is_self: newPerson.is_self }
            : { ...p, items: [...p.items] }
        );
        return finalizeSplitState({
          merchant: params.merchant,
          items,
          grandTotal,
          people: mergeSplitPeopleList([], renamed, 'add'),
        });
      }
    }
  }

  // 4. Mid-session item removal ("hapus mineral water dari saya", "mineral water bukan punya saya")
  const removeMatch =
    /^(?:eh\s+|tolong\s+)?(?:hapus|cabut)\s+(.+?)\s+dari\s+(?:punya\s+|bagian\s+)?([a-zA-Z][a-zA-Z\s]{0,24})[.!?]*$/i.exec(
      trimmed
    ) ??
    /^(?:eh\s+)?(.+?)\s+bukan\s+(?:punya|bagian)\s+([a-zA-Z][a-zA-Z\s]{0,24})[.!?]*$/i.exec(
      trimmed
    );
  if (removeMatch && params.existingPeople.length > 0) {
    const itemQuery = removeMatch[1].trim();
    const personRaw = removeMatch[2].trim();
    if (isPlausiblePersonName(personRaw)) {
      const matched = matchReceiptItemIndex(itemQuery, items);
      if (matched.kind === 'ambiguous') return buildAmbiguousError(matched.candidates);
      if (matched.kind === 'matched') {
        const person = formatPersonName(personRaw);
        const nextPeople = replacePersonItem(params.existingPeople, person, matched.index, null);
        if (nextPeople.length === 0) {
          const msg = formatSplitOpeningText({
            merchant: params.merchant,
            items: params.items,
            grandTotal,
          });
          const html = formatSplitOpeningHtml({
            merchant: params.merchant,
            items: params.items,
            grandTotal,
          });
          return {
            kind: 'partial',
            draftState: { draft_state: 'partial', people: [] },
            progress: computeSplitDraftProgress(items, grandTotal, []),
            text: msg,
            htmlText: html,
          };
        }
        return finalizeSplitState({
          merchant: params.merchant,
          items,
          grandTotal,
          people: nextPeople,
        });
      }
    }
  }

  // 5. Mid-session item correction ("eh mineral water saya 2", "ralat mineral water saya jadi 2", "koreksi saya mineral water 2")
  const isCorrectionPrefix = /^(?:eh|ralat|koreksi|ubah|ganti|revisi|maksudnya)\b/i.test(trimmed);
  const stripCorrPrefix = trimmed
    .replace(/^(?:eh|ralat|koreksi|ubah|ganti|revisi|maksudnya)[,:\s]+/i, '')
    .replace(/[.!?]+$/g, '')
    .trim();

  // Pattern A: "<item> (punya|bagian)? <person> (jadi|ke|menjadi)? <qty>"
  const corrItemPersonQty =
    /^(.+?)\s+(?:punya\s+|bagian\s+)?([a-zA-Z]+)\s+(?:(jadi|ke|menjadi)\s+)?(\d+(?:[.,]\d+)?|satu|dua|tiga|empat|lima|0)[.!?]*$/i.exec(
      stripCorrPrefix
    );
  if (corrItemPersonQty && (isCorrectionPrefix || Boolean(corrItemPersonQty[3]))) {
    const itemQuery = corrItemPersonQty[1].trim();
    const personRaw = corrItemPersonQty[2].trim();
    const qtyRaw = corrItemPersonQty[4].trim();
    if (isPlausiblePersonName(personRaw)) {
      const matched = matchReceiptItemIndex(itemQuery, items);
      if (matched.kind === 'ambiguous') return buildAmbiguousError(matched.candidates);
      if (matched.kind === 'matched') {
        const qty = qtyRaw === '0' ? null : parseQtyToken(qtyRaw);
        if (qtyRaw === '0' || qty !== null) {
          const person = formatPersonName(personRaw);
          const nextPeople = replacePersonItem(params.existingPeople, person, matched.index, qty);
          return finalizeSplitState({
            merchant: params.merchant,
            items,
            grandTotal,
            people: nextPeople,
          });
        }
      }
    }
  }

  // Pattern B: "<person> <item> (jadi|ke|menjadi) <qty>" or "<corr> <person> <qty> <item>"
  const corrPersonItemQty =
    /^(?:punya\s+|bagian\s+)?([a-zA-Z]+)\s+(.+?)\s+(?:(jadi|ke|menjadi)\s+)(\d+(?:[.,]\d+)?|satu|dua|tiga|empat|lima|0)[.!?]*$/i.exec(
      stripCorrPrefix
    );
  if (corrPersonItemQty && isPlausiblePersonName(corrPersonItemQty[1])) {
    const personRaw = corrPersonItemQty[1].trim();
    const itemQuery = corrPersonItemQty[2].trim();
    const qtyRaw = corrPersonItemQty[4].trim();
    const matched = matchReceiptItemIndex(itemQuery, items);
    if (matched.kind === 'ambiguous') return buildAmbiguousError(matched.candidates);
    if (matched.kind === 'matched') {
      const qty = qtyRaw === '0' ? null : parseQtyToken(qtyRaw);
      if (qtyRaw === '0' || qty !== null) {
        const person = formatPersonName(personRaw);
        const nextPeople = replacePersonItem(params.existingPeople, person, matched.index, qty);
        return finalizeSplitState({
          merchant: params.merchant,
          items,
          grandTotal,
          people: nextPeople,
        });
      }
    }
  }

  if (isCorrectionPrefix) {
    const corrPersonQtyItem =
      /^(?:punya\s+|bagian\s+)?([a-zA-Z]+)\s+(?:jadi\s+)?(\d+(?:[.,]\d+)?|satu|dua|tiga|empat|lima)\s*x?\s+(.+)$/i.exec(
        stripCorrPrefix
      );
    if (corrPersonQtyItem && isPlausiblePersonName(corrPersonQtyItem[1])) {
      const matched = matchReceiptItemIndex(corrPersonQtyItem[3].trim(), items);
      if (matched.kind === 'ambiguous') return buildAmbiguousError(matched.candidates);
      if (matched.kind === 'matched') {
        const qty = parseQtyToken(corrPersonQtyItem[2]);
        if (qty !== null) {
          const person = formatPersonName(corrPersonQtyItem[1]);
          const nextPeople = replacePersonItem(params.existingPeople, person, matched.index, qty);
          return finalizeSplitState({
            merchant: params.merchant,
            items,
            grandTotal,
            people: nextPeople,
          });
        }
      }
    }
  }

  // 6. Multi-clause parsing (partial claims, shared items, masing-masing, remainder)
  const clauses = splitTopLevelClauses(trimmed);
  let workingPeople = params.existingPeople.map((p) => ({
    ...p,
    items: (p.items ?? []).map((it) => ({ ...it })),
  }));
  let activePerson: { name: string; is_self: boolean } | null = null;
  let parsedAny = false;

  for (let cIdx = 0; cIdx < clauses.length; cIdx++) {
    let clause = clauses[cIdx]
      .replace(/^(?:split(?:\s+bill)?|patungan)\s*:\s*/i, '')
      .replace(/^(?:dan|juga|plus|\+|lalu|terus|kemudian)\s+/i, '')
      .trim();
    if (!clause) continue;

    // 6a. Remainder split equal: "sisanya bagi rata Budi, Andi" / "sisanya bagi rata dengan Budi" / "sisanya bagi rata"
    const remEqualMatch =
      /^sisa(?:nya)?\s+(?:bagi\s+rata|dibagi\s+rata|patungan)(?:\s+(?:(dengan|sama|bareng)\s+)?(.+))?$/i.exec(
        clause
      );
    if (remEqualMatch) {
      const hasWithSelf = Boolean(remEqualMatch[1]);
      const namesRaw = remEqualMatch[2]?.trim();
      let targets: Array<{ name: string; is_self: boolean }> = [];

      if (namesRaw) {
        // Handle trailing comma-separated names merged across remaining clauses
        let combinedNames = namesRaw;
        while (cIdx + 1 < clauses.length && isPlausiblePersonName(clauses[cIdx + 1].replace(/^dan\s+/i, '').trim())) {
          combinedNames += `, ${clauses[cIdx + 1].replace(/^dan\s+/i, '').trim()}`;
          cIdx += 1;
        }
        const parsedNames = parseNamedPeopleList(combinedNames);
        if (!parsedNames) return { kind: 'unhandled' };
        targets = parsedNames;
        if (hasWithSelf && !targets.some((t) => t.is_self)) {
          targets.unshift({ name: 'Saya', is_self: true });
        }
      } else {
        targets = workingPeople.map((p) => ({ name: p.name, is_self: p.is_self }));
      }

      if (targets.length < 2) {
        const msg =
          'Sebutkan minimal 2 nama untuk membagi rata sisa item (contoh: **sisanya bagi rata Budi dan Andi**).';
        return { kind: 'error', message: msg, htmlMessage: msg.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>') };
      }

      const remItems = buildRemainingAssignments(items, workingPeople);
      if (remItems.length === 0) {
        return finalizeSplitState({
          merchant: params.merchant,
          items,
          grandTotal,
          people: workingPeople,
        });
      }

      const incoming: SplitPersonInput[] = targets.map((t) => ({
        name: t.name,
        is_self: t.is_self,
        items: remItems.map((r) => ({
          item_index: r.item_index,
          qty: r.qty,
          share_numerator: 1,
          share_denominator: targets.length,
        })),
      }));
      workingPeople = mergeSplitPeopleList(workingPeople, incoming, 'add');
      parsedAny = true;
      continue;
    }

    // 6b. Remainder single person: "sisanya punya Budi", "sisanya Budi", "Budi sisanya", "sisa buat Andi"
    const remSingleA =
      /^sisa(?:nya)?\s+(?:punya|buat|untuk|ke|milik|yang\s+ambil)?\s*([a-zA-Z][a-zA-Z\s]{0,24})[.!?]*$/i.exec(
        clause
      );
    const remSingleB =
      /^([a-zA-Z][a-zA-Z\s]{0,24}?)\s+(?:ambil\s+|bayar\s+|punya\s+)?sisa(?:nya)?[.!?]*$/i.exec(
        clause
      );
    const remPersonRaw = remSingleA?.[1]?.trim() ?? remSingleB?.[1]?.trim();
    if (remPersonRaw && isPlausiblePersonName(remPersonRaw)) {
      const target = formatPersonName(remPersonRaw);
      const remItems = buildRemainingAssignments(items, workingPeople);
      if (remItems.length > 0) {
        workingPeople = mergeSplitPeopleList(
          workingPeople,
          [{ name: target.name, is_self: target.is_self, items: remItems }],
          'add'
        );
      }
      parsedAny = true;
      continue;
    }

    // 6c. "masing-masing" pattern: "soda masing-masing 1"
    const eachMatch =
      /^(.+?)\s+masing[\s-]masing\s+(\d+(?:[.,]\d+)?|satu|dua|tiga)[.!?]*$/i.exec(clause) ??
      /^masing[\s-]masing\s+(\d+(?:[.,]\d+)?|satu|dua|tiga)\s+(.+?)[.!?]*$/i.exec(clause);
    if (eachMatch) {
      const isItemFirst = /^.+?\s+masing/i.test(clause);
      const itemQuery = (isItemFirst ? eachMatch[1] : eachMatch[2]).trim();
      const qty = parseQtyToken(isItemFirst ? eachMatch[2] : eachMatch[1]);
      const matched = matchReceiptItemIndex(itemQuery, items);
      if (matched.kind === 'ambiguous') return buildAmbiguousError(matched.candidates);
      if (matched.kind === 'matched' && qty !== null && workingPeople.length >= 2) {
        workingPeople = mergeSplitPeopleList(
          workingPeople,
          workingPeople.map((p) => ({
            name: p.name,
            is_self: p.is_self,
            items: [{ item_index: matched.index, qty, share_ratio: 1 }],
          })),
          'add'
        );
        parsedAny = true;
        continue;
      }
      return { kind: 'unhandled' };
    }

    // 6d. Shared item pattern: "1 bakpao bagi 2 sama budi", "pie dibagi 2 dengan hakim", "1 bakpao sharing berdua sama budi"
    const shareMatch =
      /^(.+?)\s+(?:dibagi|bagi|sharing)\s+(\d+|berdua|bertiga|berempat)\s+(?:dengan|sama|bareng)\s+(.+?)[.!?]*$/i.exec(
        clause
      );
    if (shareMatch) {
      const itemPart = shareMatch[1].trim();
      const denomRaw = shareMatch[2].toLowerCase();
      const denom =
        denomRaw === 'berdua'
          ? 2
          : denomRaw === 'bertiga'
            ? 3
            : denomRaw === 'berempat'
              ? 4
              : Number.parseInt(denomRaw, 10);
      const otherNames = parseNamedPeopleList(shareMatch[3]);
      if (!otherNames || !Number.isFinite(denom) || denom < 2 || denom > 20) {
        return { kind: 'unhandled' };
      }

      // Optional leading owner before item (e.g. "saya 1 bakpao bagi 2 sama budi")
      let leadPerson: { name: string; is_self: boolean } | null = null;
      let cleanItemPart = itemPart;
      const itemWords = itemPart.split(/\s+/);
      if (itemWords.length >= 2 && isPlausiblePersonName(itemWords[0]) && SELF_WORDS.has(itemWords[0].toLowerCase())) {
        leadPerson = formatPersonName(itemWords[0]);
        cleanItemPart = itemWords.slice(1).join(' ');
      }

      const parsedItem = parseItemPhrase(cleanItemPart, items);
      if (parsedItem.kind === 'ambiguous') return buildAmbiguousError(parsedItem.candidates);
      if (parsedItem.kind !== 'ok') return { kind: 'unhandled' };

      const participants: Array<{ name: string; is_self: boolean }> = [];
      const primarySharer: { name: string; is_self: boolean } =
        leadPerson ?? activePerson ?? { name: 'Saya', is_self: true };
      participants.push(primarySharer);
      for (const other of otherNames) {
        if (
          !participants.some((p) =>
            other.is_self ? p.is_self : p.name.toLowerCase() === other.name.toLowerCase()
          )
        ) {
          participants.push(other);
        }
      }
      if (participants.length !== denom) {
        return { kind: 'unhandled' };
      }

      const incoming: SplitPersonInput[] = participants.map((p) => ({
        name: p.name,
        is_self: p.is_self,
        items: [
          {
            item_index: parsedItem.item_index,
            qty: parsedItem.qty,
            share_numerator: 1,
            share_denominator: denom,
          },
        ],
      }));
      workingPeople = mergeSplitPeopleList(workingPeople, incoming, 'add');
      activePerson = primarySharer;
      parsedAny = true;
      continue;
    }

    // 6e. Person + item phrase (e.g. "saya 2 km udang", "budi 1 mineral water", or continuation "1 mineral water")
    const personLeadMatch =
      /^(?:bagian\s+|punya\s+)?([a-zA-Z]+)(?:\s*:\s*|\s+)(.+)$/.exec(clause);
    let candidateItemStr = clause;
    if (personLeadMatch && isPlausiblePersonName(personLeadMatch[1])) {
      const candidatePerson = formatPersonName(personLeadMatch[1]);
      // Ensure the leading word isn't actually part of a receipt item name (e.g. "mineral water")
      const fullAsItem = matchReceiptItemIndex(clause, items);
      if (fullAsItem.kind !== 'matched') {
        activePerson = candidatePerson;
        candidateItemStr = personLeadMatch[2].trim();
      }
    }

    if (!activePerson) {
      return { kind: 'unhandled' };
    }

    // Split sub-items joined by " dan " if the clause itself wasn't a single item match
    const wholeMatch = parseItemPhrase(candidateItemStr, items);
    if (wholeMatch.kind === 'ok') {
      workingPeople = mergeSplitPeopleList(
        workingPeople,
        [
          {
            name: activePerson.name,
            is_self: activePerson.is_self,
            items: [{ item_index: wholeMatch.item_index, qty: wholeMatch.qty, share_ratio: 1 }],
          },
        ],
        'add'
      );
      parsedAny = true;
      continue;
    }
    if (wholeMatch.kind === 'ambiguous') {
      return buildAmbiguousError(wholeMatch.candidates);
    }

    const subParts = candidateItemStr
      .split(/\s+(?:dan|\+|plus|serta)\s+/i)
      .map((s) => s.trim())
      .filter(Boolean);
    if (subParts.length <= 1) {
      return { kind: 'unhandled' };
    }

    const subAssignments: SplitAssignment[] = [];
    for (const sub of subParts) {
      const parsedSub = parseItemPhrase(sub, items);
      if (parsedSub.kind === 'ambiguous') return buildAmbiguousError(parsedSub.candidates);
      if (parsedSub.kind !== 'ok') return { kind: 'unhandled' };
      subAssignments.push({
        item_index: parsedSub.item_index,
        qty: parsedSub.qty,
        share_ratio: 1,
      });
    }

    workingPeople = mergeSplitPeopleList(
      workingPeople,
      [
        {
          name: activePerson.name,
          is_self: activePerson.is_self,
          items: subAssignments,
        },
      ],
      'add'
    );
    parsedAny = true;
  }

  if (!parsedAny) {
    return { kind: 'unhandled' };
  }

  return finalizeSplitState({
    merchant: params.merchant,
    items,
    grandTotal,
    people: workingPeople,
  });
}

/**
 * Formats deterministic tool payload for AI Agent when `apply_split_bill` saves a partial draft,
 * ensuring the LLM never has to guess remaining subtotals or person subtotals.
 */
export function buildPartialSplitToolSummary(
  merchant: string,
  progress: SplitDraftProgress
): {
  merchant: string;
  items_subtotal_total: number;
  grand_total: number;
  extra_delta: number;
  assigned_people: Array<{ name: string; items_summary: string; subtotal: number }>;
  remaining_subtotal: number;
  remaining_items: SplitRemainingItem[];
  formatted_reply: string;
} {
  return {
    merchant: sanitizePromptDataField(merchant, 100),
    items_subtotal_total: progress.itemsSubtotalTotal,
    grand_total: progress.grandTotal,
    extra_delta: progress.extraDelta,
    assigned_people: progress.people.map((p) => ({
      name: p.name,
      items_summary: p.items_summary,
      subtotal: p.items_subtotal,
    })),
    remaining_subtotal: progress.remainingSubtotal,
    remaining_items: progress.remaining,
    formatted_reply: formatSplitPartialProgressText(merchant, progress),
  };
}

export function formatSplitReadyHtml(params: {
  merchant: string;
  occurredAt?: string | Date;
  walletName: string;
  categoryIcon?: string;
  categoryName?: string;
  split: SplitBillResult;
  timeZone?: string;
  includeConfirmPrompt?: boolean;
}): string {
  const { split, walletName } = params;
  const hasExtra = split.extra_delta !== 0;
  const extraLabel = split.extra_delta >= 0 ? 'Pajak/Biaya' : 'Diskon';
  const extraSign = split.extra_delta >= 0 ? '+' : '-';

  const metaLines: string[] = [];
  if (params.occurredAt && params.timeZone) {
    metaLines.push(`• Tanggal: ${escapeHtml(formatDateWIB(params.occurredAt, params.timeZone))}`);
  }
  metaLines.push(`• Dompet: ${escapeHtml(walletName)}`);
  if (params.categoryName) {
    const iconPrefix = params.categoryIcon ? `${escapeHtml(params.categoryIcon)} ` : '';
    metaLines.push(`• Kategori: ${iconPrefix}${escapeHtml(params.categoryName)}`);
  }
  if (hasExtra) {
    metaLines.push(`• Subtotal: ${escapeHtml(formatRupiah(split.assigned_subtotal))}`);
    metaLines.push(`• ${extraLabel}: ${extraSign}${escapeHtml(formatRupiah(Math.abs(split.extra_delta)))}`);
  }
  metaLines.push(`• Total Bayar: <b>${escapeHtml(formatRupiah(split.grand_total))}</b>`);

  const personLines: string[] = [];
  for (const p of split.people) {
    const extraNote =
      p.extra_share !== 0
        ? ` (${escapeHtml(formatRupiah(p.items_subtotal))} ${p.extra_share >= 0 ? '+' : '-'}${escapeHtml(formatRupiah(Math.abs(p.extra_share)))} ${p.extra_share >= 0 ? 'pajak/biaya' : 'diskon'})`
        : '';
    personLines.push(
      `• <b>${escapeHtml(p.name)}</b>: <b>${escapeHtml(formatRupiah(p.final_amount))}</b>${extraNote}`
    );
    if (p.items_summary && p.items_summary !== '-') {
      personLines.push(`  <i>${escapeHtml(p.items_summary)}</i>`);
    }
  }

  const confirmLines: string[] = [
    '<b>Ringkasan Catatan:</b>',
    `• Dibayar dulu oleh: Saya (${escapeHtml(walletName)})`,
    `• Pengeluaran pribadi: <b>${escapeHtml(formatRupiah(split.my_total))}</b>`,
  ];
  if (split.friends.length > 0) {
    if (split.friends.length <= 5) {
      for (const f of split.friends) {
        confirmLines.push(
          `• Piutang ${escapeHtml(f.name)}: <b>${escapeHtml(formatRupiah(f.final_amount))}</b>`
        );
      }
    } else {
      confirmLines.push(
        `• Total piutang (${split.friends.length} teman): <b>${escapeHtml(formatRupiah(split.others_total))}</b>`
      );
    }
  }

  const lines = [
    `✂️ <b>Hasil Split Bill — ${escapeHtml(params.merchant.trim() || 'Struk Belanja')}</b>`,
    '',
    ...metaLines,
    '',
    '<b>Rincian Per Orang:</b>',
    ...personLines,
    '',
    ...confirmLines,
  ];

  if (split.unassigned_items.length > 0) {
    lines.push(
      '',
      `⚠️ <i>Item belum terbagi: ${escapeHtml(split.unassigned_items.join(', '))}</i>`
    );
  }

  if (params.includeConfirmPrompt) {
    lines.push(
      '',
      'Ketik <b>simpan</b> untuk mencatat, kirim koreksi jika ada yang berubah, atau <b>batal</b>.'
    );
  }

  return lines.join('\n');
}

export interface InitialCaptionSplitResolution {
  status: 'pending' | 'awaiting_split' | 'split_ready';
  splitResult: SplitBillResult | null;
  draftState: SplitDraftState | null;
  partialProgress: SplitDraftProgress | null;
  validationError: string | null;
  isBareSplit: boolean;
}

/**
 * Shared receipt-upload split bill initializer for Web, WhatsApp, and Telegram.
 * - Bare caption ("split bill", "patungan", "split bca") opens awaiting_split with 0 AI calls & 0 errors.
 * - Deterministic instructions ("bagi rata 3", "saya 2 km udang, sisanya budi") run locally without LLM.
 * - Partial instructions save SplitDraftState instead of throwing empty/unassigned errors.
 */
export async function resolveInitialSplitFromCaption(params: {
  env: Pick<Env, 'AI_API_KEY' | 'AI_AGENT_MODEL' | 'AI_VISION_MODEL'> &
    Partial<Pick<Env, 'AI_FALLBACK_MODEL' | 'GEMINI_FALLBACK_MODELS'>>;
  merchant: string;
  items: PendingReceiptItem[];
  grandTotal: number;
  caption?: string;
  walletNames?: string[];
  mapFn?: (
    env: Pick<Env, 'AI_API_KEY' | 'AI_AGENT_MODEL' | 'AI_VISION_MODEL'> &
      Partial<Pick<Env, 'AI_FALLBACK_MODEL' | 'GEMINI_FALLBACK_MODELS'>>,
    items: PendingReceiptItem[],
    grandTotal: number,
    instruction: string
  ) => Promise<MapSplitResult>;
}): Promise<InitialCaptionSplitResolution> {
  const { caption, merchant, items, grandTotal, walletNames = [] } = params;
  if (!caption || !hasSplitCaptionIntent(caption)) {
    return {
      status: 'pending',
      splitResult: null,
      draftState: null,
      partialProgress: null,
      validationError: null,
      isBareSplit: false,
    };
  }

  if (isBareSplitIntent(caption, walletNames)) {
    return {
      status: 'awaiting_split',
      splitResult: null,
      draftState: null,
      partialProgress: null,
      validationError: null,
      isBareSplit: true,
    };
  }

  const deterministic = parseAndApplySplitTurn({
    merchant,
    items,
    grandTotal,
    existingPeople: [],
    instruction: caption,
  });

  if (deterministic.kind === 'complete') {
    return {
      status: 'split_ready',
      splitResult: deterministic.split,
      draftState: null,
      partialProgress: null,
      validationError: null,
      isBareSplit: false,
    };
  }
  if (deterministic.kind === 'partial') {
    return {
      status: 'awaiting_split',
      splitResult: null,
      draftState: deterministic.draftState,
      partialProgress: deterministic.progress,
      validationError: null,
      isBareSplit: false,
    };
  }
  if (deterministic.kind === 'error') {
    return {
      status: 'awaiting_split',
      splitResult: null,
      draftState: null,
      partialProgress: null,
      validationError: deterministic.message,
      isBareSplit: false,
    };
  }

  const mapFn = params.mapFn ?? mapSplitInstructions;
  const mapped = await mapFn(params.env, items, grandTotal, caption);
  if (!mapped.ok || (mapped.mapping.mode === 'by_item' && mapped.mapping.people.length === 0)) {
    return {
      status: 'awaiting_split',
      splitResult: null,
      draftState: null,
      partialProgress: null,
      validationError: null,
      isBareSplit: true,
    };
  }

  const normalizedItems = normalizeReceiptItemsForSplit(items);
  if (mapped.mapping.mode === 'equal') {
    try {
      const split = calculateSplitBill({
        merchant,
        items: normalizedItems,
        grand_total: grandTotal,
        mode: 'equal',
        equal_count: mapped.mapping.equal_count,
        people: mapped.mapping.people,
      });
      return {
        status: 'split_ready',
        splitResult: split,
        draftState: null,
        partialProgress: null,
        validationError: null,
        isBareSplit: false,
      };
    } catch (err) {
      return {
        status: 'awaiting_split',
        splitResult: null,
        draftState: null,
        partialProgress: null,
        validationError: err instanceof Error ? err.message : null,
        isBareSplit: false,
      };
    }
  }

  const finalized = finalizeSplitState({
    merchant,
    items: normalizedItems,
    grandTotal,
    people: mapped.mapping.people,
  });
  if (finalized.kind === 'complete') {
    return {
      status: 'split_ready',
      splitResult: finalized.split,
      draftState: null,
      partialProgress: null,
      validationError: null,
      isBareSplit: false,
    };
  }
  if (finalized.kind === 'partial') {
    return {
      status: 'awaiting_split',
      splitResult: null,
      draftState: finalized.draftState,
      partialProgress: finalized.progress,
      validationError: null,
      isBareSplit: false,
    };
  }
  if (finalized.kind === 'error') {
    return {
      status: 'awaiting_split',
      splitResult: null,
      draftState: null,
      partialProgress: null,
      validationError: finalized.message,
      isBareSplit: false,
    };
  }

  return {
    status: 'awaiting_split',
    splitResult: null,
    draftState: null,
    partialProgress: null,
    validationError: null,
    isBareSplit: true,
  };
}
