import { formatRupiah } from '../lib/formatter';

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
  const grandTotal = Math.round(input.grand_total);
  if (grandTotal <= 0) {
    throw new Error('Grand total harus lebih dari 0.');
  }

  if (input.mode === 'equal') {
    const count = Math.max(2, Math.round(input.equal_count ?? (input.people.length || 2)));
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

  const assignedQtyPerItem = new Array<number>(input.items.length).fill(0);
  const rawPeople = input.people.map((person) => {
    let itemsSubtotal = 0;
    const summaryParts: string[] = [];

    for (const assign of person.items) {
      const item = input.items[assign.item_index];
      if (!item || assign.qty <= 0) continue;

      const ratio =
        assign.share_numerator && assign.share_denominator && assign.share_denominator > 0
          ? assign.share_numerator / assign.share_denominator
          : assign.share_ratio && assign.share_ratio > 0
            ? assign.share_ratio
            : 1;

      const itemQty = item.qty > 0 ? item.qty : 1;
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
    const itemQty = item.qty > 0 ? item.qty : 1;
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
        subtotal: item.subtotal,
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
  const extraDelta = grandTotal - totalAssignedSubtotal;

  // Compute exact unrounded total per person, then apply Largest Remainder Method
  const exactTotals = rawPeople.map((p) => {
    const rawExtra =
      totalAssignedSubtotal > 0
        ? (p.itemsSubtotal / totalAssignedSubtotal) * extraDelta
        : extraDelta / rawPeople.length;
    const exactFinal = p.itemsSubtotal + rawExtra;
    const floored = Math.floor(exactFinal);
    return {
      ...p,
      rawExtra,
      exactFinal,
      floored,
      fraction: exactFinal - floored,
    };
  });

  const sumFloored = exactTotals.reduce((s, p) => s + p.floored, 0);
  const diffToDistribute = grandTotal - sumFloored;

  const indices = exactTotals.map((_, idx) => idx);
  if (diffToDistribute >= 0) {
    indices.sort((a, b) => exactTotals[b].fraction - exactTotals[a].fraction);
  } else {
    indices.sort((a, b) => exactTotals[a].fraction - exactTotals[b].fraction);
  }

  const finalAmounts = exactTotals.map((p) => p.floored);
  for (let k = 0; k < Math.abs(diffToDistribute); k++) {
    const targetIdx = indices[k % indices.length];
    finalAmounts[targetIdx] += diffToDistribute > 0 ? 1 : -1;
  }

  // Allocate integer items_subtotal via Largest Remainder so sum(items_subtotal) matches
  // Math.round(totalAssignedSubtotal) and a zero-extra odd split never shows a bogus -Rp1 extra_share.
  const roundedTotalSubtotal = Math.round(totalAssignedSubtotal);
  const subFloored = exactTotals.map((p) => Math.floor(p.itemsSubtotal));
  const subDiff =
    roundedTotalSubtotal - subFloored.reduce((s, v) => s + v, 0);
  const subIndices = exactTotals.map((_, idx) => idx);
  if (subDiff >= 0) {
    subIndices.sort(
      (a, b) =>
        (exactTotals[b].itemsSubtotal - subFloored[b]) -
        (exactTotals[a].itemsSubtotal - subFloored[a])
    );
  } else {
    subIndices.sort(
      (a, b) =>
        (exactTotals[a].itemsSubtotal - subFloored[a]) -
        (exactTotals[b].itemsSubtotal - subFloored[b])
    );
  }
  const integerSubtotals = [...subFloored];
  for (let k = 0; k < Math.abs(subDiff); k++) {
    const targetIdx = subIndices[k % subIndices.length];
    integerSubtotals[targetIdx] += subDiff > 0 ? 1 : -1;
  }

  const people: SplitPersonResult[] = exactTotals.map((p, idx) => {
    const finalAmount = finalAmounts[idx];
    const itemsSubtotalInt =
      Math.round(extraDelta) === 0 ? finalAmount : integerSubtotals[idx];
    return {
      name: p.name,
      is_self: p.is_self,
      items_subtotal: itemsSubtotalInt,
      extra_share: finalAmount - itemsSubtotalInt,
      final_amount: finalAmount,
      items_summary: p.summary,
    };
  });

  return buildResultObject(
    input.merchant,
    grandTotal,
    Math.round(totalAssignedSubtotal),
    Math.round(extraDelta),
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
