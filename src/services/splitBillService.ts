import { formatRupiah } from '../lib/formatter';
import { allocateByLargestRemainder } from '../utils/splitBillMath';

export interface SplitReceiptItem {
  name: string;
  qty: number;
  unit_price: number;
  subtotal: number;
}

export interface SplitAssignment {
  item_index: number; // 0-based index into receipt.items
  qty: number;
  share_ratio?: number; // e.g., 0.5 for shared item between 2 people
  share_numerator?: number;
  share_denominator?: number;
}

export interface SplitPersonInput {
  name: string;
  is_self: boolean;
  items: SplitAssignment[];
}

export interface SplitBillInput {
  merchant: string;
  items: SplitReceiptItem[];
  grand_total: number;
  mode: 'by_item' | 'equal';
  equal_count?: number;
  people: SplitPersonInput[];
}

export interface SplitPersonResult {
  name: string;
  is_self: boolean;
  items_subtotal: number;
  extra_share: number;
  final_amount: number;
  items_summary: string;
}

export interface SplitBillResult {
  merchant: string;
  grand_total: number;
  assigned_subtotal: number;
  extra_delta: number;
  my_total: number;
  others_total: number;
  people: SplitPersonResult[];
  friends: SplitPersonResult[];
  unassigned_items: string[];
  share_text: string;
  draft_people?: SplitPersonInput[];
}

export interface SplitValidationItemDetail {
  index: number; // 1-based for display
  name: string;
  qtyDiff: number;
  subtotal: number;
}

export class SplitBillValidationError extends Error {
  constructor(
    public readonly code: 'UNASSIGNED_ITEMS' | 'OVERASSIGNED_ITEMS',
    public readonly items: SplitValidationItemDetail[],
    message: string
  ) {
    super(message);
    this.name = 'SplitBillValidationError';
  }
}

const QTY_TOLERANCE = 0.01;

function formatShareQty(qty: number): string {
  if (Math.abs(qty - 0.5) < 0.01) return '1/2';
  if (Math.abs(qty - 1 / 3) < 0.01) return '1/3';
  if (Math.abs(qty - 0.25) < 0.01) return '1/4';
  return Number.isInteger(qty) ? String(qty) : qty.toFixed(2);
}

/**
 * Deterministic Split Bill Math Engine (Largest Remainder Method).
 * Supports fractional/decimal sharing and validates unassigned/overassigned items.
 * Guarantees SUM(person.final_amount) === grand_total down to Rp1.
 */
export function calculateSplitBill(input: SplitBillInput): SplitBillResult {
  if (!Number.isFinite(input.grand_total)) {
    throw new Error('Grand total harus berupa angka yang valid.');
  }
  const grandTotal = Math.round(input.grand_total);
  if (grandTotal <= 0) {
    throw new Error('Grand total harus lebih dari 0.');
  }

  if (input.mode === 'equal') {
    const rawEqualCount = input.equal_count ?? (input.people.length || 2);
    if (!Number.isFinite(rawEqualCount)) {
      throw new Error('Jumlah peserta patungan tidak valid.');
    }
    const maxAllowedEqual = Math.min(50, grandTotal);
    const roundedCount = Math.round(rawEqualCount);
    if (roundedCount < 2 || roundedCount > maxAllowedEqual) {
      throw new Error(
        `Jumlah peserta bagi rata harus antara 2 sampai ${maxAllowedEqual} orang.`
      );
    }
    const count = roundedCount;
    const names: Array<{ name: string; is_self: boolean }> = [];

    if (input.people.length >= count) {
      for (let i = 0; i < count; i++) {
        names.push({ name: input.people[i].name, is_self: input.people[i].is_self });
      }
    } else {
      names.push({ name: 'Saya', is_self: true });
      for (let i = 1; i < count; i++) {
        const provided = input.people.find(
          (p) => !p.is_self && !names.some((n) => n.name === p.name)
        );
        names.push({ name: provided?.name ?? `Teman ${i}`, is_self: false });
      }
    }

    const base = Math.floor(grandTotal / count);
    const remainder = grandTotal - base * count;

    const people: SplitPersonResult[] = names.map((p, idx) => {
      const finalAmount = base + (idx < remainder ? 1 : 0);
      return {
        name: p.name,
        is_self: p.is_self,
        items_subtotal: finalAmount,
        extra_share: 0,
        final_amount: finalAmount,
        items_summary: `Bagi rata ${count} orang`,
      };
    });

    return buildResultObject(input.merchant, grandTotal, grandTotal, 0, people, []);
  }

  // mode === 'by_item'
  if (input.people.length === 0) {
    throw new Error('Daftar pembagian orang tidak boleh kosong.');
  }

  // Merge duplicate participants (same normalized name or duplicate is_self) cleanly
  const mergedPeopleMap = new Map<string, SplitPersonInput>();
  const mergedPeople: SplitPersonInput[] = [];
  for (const person of input.people) {
    const cleanName = person.name.trim() || (person.is_self ? 'Saya' : 'Teman');
    const key = person.is_self ? '__self__' : `friend:${cleanName.toLowerCase()}`;
    const existing = mergedPeopleMap.get(key);
    if (existing) {
      existing.items.push(...(person.items ?? []));
    } else {
      const cloned: SplitPersonInput = {
        name: person.is_self ? 'Saya' : cleanName,
        is_self: Boolean(person.is_self),
        items: [...(person.items ?? [])],
      };
      mergedPeopleMap.set(key, cloned);
      mergedPeople.push(cloned);
    }
  }

  const assignedQtyPerItem = new Array<number>(input.items.length).fill(0);
  const rawPeople = mergedPeople.map((person) => {
    let itemsSubtotal = 0;
    const summaryParts: string[] = [];

    for (const assign of person.items) {
      const item = input.items[assign.item_index];
      if (!item) continue;
      if (!Number.isFinite(assign.qty) || assign.qty <= 0) {
        throw new Error('Jumlah item pembagian harus lebih dari 0.');
      }
      if (!Number.isFinite(item.subtotal)) {
        throw new Error(`Subtotal item "${item.name}" tidak valid.`);
      }

      if (assign.share_numerator !== undefined) {
        if (!Number.isFinite(assign.share_numerator) || assign.share_numerator <= 0) {
          throw new Error('Nilai pembilang pembagian item (share_numerator) harus lebih dari 0.');
        }
      }
      if (assign.share_denominator !== undefined) {
        if (!Number.isFinite(assign.share_denominator) || assign.share_denominator <= 0) {
          throw new Error('Nilai penyebut pembagian item (share_denominator) harus lebih dari 0.');
        }
      }
      if (assign.share_ratio !== undefined) {
        if (!Number.isFinite(assign.share_ratio) || assign.share_ratio <= 0) {
          throw new Error('Rasio pembagian item (share_ratio) harus lebih dari 0.');
        }
      }

      const ratio =
        assign.share_numerator !== undefined && assign.share_denominator !== undefined
          ? assign.share_numerator / assign.share_denominator
          : assign.share_ratio !== undefined
            ? assign.share_ratio
            : 1;

      const itemQty = Number.isFinite(item.qty) && item.qty > 0 ? item.qty : 1;
      const effectiveQty = assign.qty * ratio;
      assignedQtyPerItem[assign.item_index] += effectiveQty;

      // Exact proportional item cost
      const lineAmount = (effectiveQty / itemQty) * item.subtotal;
      itemsSubtotal += lineAmount;

      if (ratio < 1 - QTY_TOLERANCE || !Number.isInteger(assign.qty)) {
        summaryParts.push(`${formatShareQty(effectiveQty)}x ${item.name}`);
      } else if (effectiveQty !== 1) {
        summaryParts.push(`${effectiveQty}x ${item.name}`);
      } else {
        summaryParts.push(item.name);
      }
    }

    return {
      name: person.name.trim() || (person.is_self ? 'Saya' : 'Teman'),
      is_self: person.is_self,
      itemsSubtotal,
      summary: summaryParts.join(', ') || '-',
    };
  });

  const overassigned: SplitValidationItemDetail[] = [];
  const unassigned: SplitValidationItemDetail[] = [];

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    const itemQty = Number.isFinite(item.qty) && item.qty > 0 ? item.qty : 1;
    const allocated = assignedQtyPerItem[i];

    if (allocated - itemQty > QTY_TOLERANCE) {
      overassigned.push({
        index: i + 1,
        name: item.name,
        qtyDiff: Number((allocated - itemQty).toFixed(2)),
        subtotal: item.subtotal,
      });
    } else if (itemQty - allocated > QTY_TOLERANCE) {
      unassigned.push({
        index: i + 1,
        name: item.name,
        qtyDiff: Number((itemQty - allocated).toFixed(2)),
        subtotal: Math.round(((itemQty - allocated) / itemQty) * item.subtotal),
      });
    }
  }

  if (overassigned.length > 0) {
    throw new SplitBillValidationError(
      'OVERASSIGNED_ITEMS',
      overassigned,
      'Jumlah pembagian item melebihi jumlah pada struk.'
    );
  }

  if (unassigned.length > 0) {
    throw new SplitBillValidationError(
      'UNASSIGNED_ITEMS',
      unassigned,
      'Masih ada item pada struk yang belum dibagi.'
    );
  }

  const totalAssignedSubtotal = rawPeople.reduce((s, p) => s + p.itemsSubtotal, 0);
  const roundedTotalSubtotal = Math.round(totalAssignedSubtotal);
  const extraDelta = grandTotal - roundedTotalSubtotal;

  // 1-pass Largest Remainder for integer items_subtotal + 1-pass Largest Remainder for extra_share
  // Guarantees:
  // - SUM(items_subtotal) === roundedTotalSubtotal
  // - SUM(extra_share) === extraDelta (and every person's extra_share has the same sign as extraDelta, 0 drift!)
  // - SUM(final_amount) === grandTotal down to Rp1
  const weights = rawPeople.map((p) => (p.itemsSubtotal > 0 ? p.itemsSubtotal : 0));
  const integerSubtotals = allocateByLargestRemainder(roundedTotalSubtotal, weights);
  const extraShares =
    extraDelta === 0
      ? rawPeople.map(() => 0)
      : allocateByLargestRemainder(extraDelta, weights);

  const people: SplitPersonResult[] = rawPeople.map((p, idx) => {
    const itemsSubtotalInt = integerSubtotals[idx];
    const extraShareInt = extraShares[idx];
    const finalAmount = itemsSubtotalInt + extraShareInt;
    return {
      name: p.name,
      is_self: p.is_self,
      items_subtotal: itemsSubtotalInt,
      extra_share: extraShareInt,
      final_amount: finalAmount,
      items_summary: p.summary,
    };
  });

  return buildResultObject(
    input.merchant,
    grandTotal,
    roundedTotalSubtotal,
    extraDelta,
    people,
    []
  );
}

function buildResultObject(
  merchant: string,
  grandTotal: number,
  assignedSubtotal: number,
  extraDelta: number,
  people: SplitPersonResult[],
  unassignedItems: string[]
): SplitBillResult {
  const myTotal = people
    .filter((p) => p.is_self)
    .reduce((s, p) => s + p.final_amount, 0);
  const friends = people.filter((p) => !p.is_self);
  const othersTotal = grandTotal - myTotal;

  const shareLines = [
    `Split Bill ${merchant} (Total ${formatRupiah(grandTotal)}):`,
    ...people.map(
      (p) => `- ${p.name}: ${formatRupiah(p.final_amount)} (${p.items_summary})`
    ),
  ];

  return {
    merchant,
    grand_total: grandTotal,
    assigned_subtotal: assignedSubtotal,
    extra_delta: extraDelta,
    my_total: myTotal,
    others_total: othersTotal,
    people,
    friends,
    unassigned_items: unassignedItems,
    share_text: shareLines.join('\n'),
  };
}
