import type {
  PendingReceiptItem,
  SplitBillShareParticipant,
  SplitBillShareParticipantItem,
  SplitBillSharePayload,
} from '../types/domain';
import type { SplitBillResult } from '../services/splitBillService';

/**
 * Distributes an integer Rupiah amount proportionally across `weights` using the
 * Largest Remainder Method (Hamilton method).
 * Guarantees:
 * - Every allocated share is a finite integer Rupiah.
 * - Sum of all allocated shares === Math.round(totalInteger) down to Rp1.
 */
export function allocateByLargestRemainder(
  totalInteger: number,
  weights: number[]
): number[] {
  const count = weights.length;
  if (count === 0) return [];

  const target = Math.round(Number.isFinite(totalInteger) ? totalInteger : 0);
  const safeWeights = weights.map((w) =>
    Number.isFinite(w) && w > 0 ? w : 0
  );
  const weightSum = safeWeights.reduce((s, w) => s + w, 0);

  const exactShares = safeWeights.map((w) =>
    weightSum > 0 ? (w / weightSum) * target : target / count
  );

  // Truncate toward zero so negative targets (discounts) stay <= 0 and positive targets stay >= 0
  const base = exactShares.map((v) => Math.trunc(v));
  const remainders = exactShares.map((v, idx) => ({
    idx,
    frac: Math.abs(v - base[idx]),
  }));

  const currentSum = base.reduce((s, v) => s + v, 0);
  const diff = target - currentSum;

  if (diff !== 0) {
    remainders.sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    const step = diff > 0 ? 1 : -1;
    for (let i = 0; i < Math.abs(diff); i++) {
      base[remainders[i % count].idx] += step;
    }
  }

  return base;
}

/**
 * Splits `grandTotal` equally across `count` participants using Largest Remainder Method.
 * Guarantees integer Rupiah values summing to exact `grandTotal`.
 */
export function distributeEqualRupiah(
  grandTotal: number,
  count: number
): number[] {
  const safeCount = Math.max(1, Number.isFinite(count) ? Math.round(count) : 1);
  const safeTotal = Math.max(0, Math.round(Number.isFinite(grandTotal) ? grandTotal : 0));
  const base = Math.floor(safeTotal / safeCount);
  const remainder = safeTotal - base * safeCount;
  return Array.from({ length: safeCount }, (_, i) => base + (i < remainder ? 1 : 0));
}

function parseParticipantItemsSummary(
  summary: string,
  draftItems: PendingReceiptItem[],
  personSubtotal: number
): SplitBillShareParticipantItem[] | undefined {
  const trimmed = summary.trim();
  if (!trimmed || trimmed === '-' || /^bagi rata\b/i.test(trimmed)) {
    return undefined;
  }

  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;

  const parsedItems: SplitBillShareParticipantItem[] = [];
  for (const part of parts) {
    const qtyMatch = /^(\d+(?:\/\d+)?(?:\.\d+)?)x\s+(.+)$/i.exec(part);
    const qtyLabel = qtyMatch?.[1];
    const itemName = (qtyMatch ? qtyMatch[2] : part).trim();

    let qtyNum: number | undefined;
    if (qtyLabel) {
      if (qtyLabel.includes('/')) {
        const [num, den] = qtyLabel.split('/').map(Number);
        if (num > 0 && den > 0) qtyNum = Number((num / den).toFixed(2));
      } else {
        const parsed = Number(qtyLabel);
        if (Number.isFinite(parsed) && parsed > 0) qtyNum = parsed;
      }
    }

    const matchedDraftItem = draftItems.find(
      (it) => it.name.trim().toLowerCase() === itemName.toLowerCase()
    );
    const estimatedUnit =
      matchedDraftItem && matchedDraftItem.qty > 0
        ? matchedDraftItem.subtotal / matchedDraftItem.qty
        : 0;
    const rawAmount =
      estimatedUnit > 0
        ? Math.round(estimatedUnit * (qtyNum ?? 1))
        : 0;

    parsedItems.push({
      name: itemName,
      ...(qtyNum !== undefined && qtyNum !== 1 ? { qty: qtyNum } : {}),
      amount: rawAmount,
    });
  }

  // Rebalance parsed item amounts using Largest Remainder if subtotal is known
  const knownSum = parsedItems.reduce((s, it) => s + it.amount, 0);
  if (personSubtotal > 0 && parsedItems.length > 0) {
    if (knownSum <= 0) {
      const equalized = distributeEqualRupiah(personSubtotal, parsedItems.length);
      parsedItems.forEach((it, idx) => {
        it.amount = equalized[idx];
      });
    } else if (knownSum !== Math.round(personSubtotal)) {
      const weights = parsedItems.map((it) => (it.amount > 0 ? it.amount : 1));
      const rebalanced = allocateByLargestRemainder(personSubtotal, weights);
      parsedItems.forEach((it, idx) => {
        it.amount = rebalanced[idx];
      });
    }
  }

  return parsedItems;
}

/**
 * Converts a `SplitBillResult` (and optional receipt draft metadata) into a
 * normalized, rounded `SplitBillSharePayload` where `SUM(totalAmount) === grandTotal`.
 */
export function buildSplitBillSharePayloadFromDraft(params: {
  merchant: string;
  occurredAt: string;
  split: SplitBillResult;
  draftItems?: PendingReceiptItem[];
  extraAmount?: number;
  hostName?: string;
}): SplitBillSharePayload {
  const {
    merchant,
    occurredAt,
    split,
    draftItems = [],
    extraAmount,
    hostName = 'Saya',
  } = params;

  const grandTotal = Math.max(
    1,
    Math.round(Number.isFinite(split.grand_total) ? split.grand_total : 1)
  );
  const rawPeople = split.people.length > 0
    ? split.people
    : [
        {
          name: hostName,
          is_self: true,
          items_subtotal: grandTotal,
          extra_share: 0,
          final_amount: grandTotal,
          items_summary: '-',
        },
      ];

  const isEqualMode = rawPeople.every((p) =>
    /^bagi rata\b/i.test((p.items_summary ?? '').trim())
  );

  // Guarantee SUM(totalAmount) === grandTotal via Largest Remainder rebalancing
  const weights = rawPeople.map((p) => Math.max(0, Math.round(p.final_amount)));
  const weightSum = weights.reduce((s, w) => s + w, 0);
  const normalizedTotals =
    weightSum === grandTotal
      ? weights
      : allocateByLargestRemainder(
          grandTotal,
          weightSum > 0 ? weights : rawPeople.map(() => 1)
        );

  const delta = Math.round(
    extraAmount !== undefined && extraAmount !== null && extraAmount !== 0
      ? extraAmount
      : (split.extra_delta ?? extraAmount ?? 0)
  );
  const taxAndService = delta > 0 ? delta : 0;
  const discountAmount = delta < 0 ? Math.abs(delta) : 0;

  const participants: SplitBillShareParticipant[] = rawPeople.map((p, idx) => {
    const totalAmount = Math.max(0, normalizedTotals[idx] ?? 0);
    const rawExtra = Math.round(p.extra_share ?? 0);
    const items = isEqualMode
      ? undefined
      : parseParticipantItemsSummary(
          p.items_summary ?? '',
          draftItems,
          Math.max(0, Math.round(p.items_subtotal))
        );

    const subtotal =
      !isEqualMode && items && items.length > 0
        ? Math.max(0, Math.round(p.items_subtotal))
        : undefined;

    return {
      name: p.is_self ? hostName : p.name.trim() || `Teman ${idx + 1}`,
      isHost: Boolean(p.is_self),
      ...(items && items.length > 0 ? { items } : {}),
      ...(subtotal !== undefined ? { subtotal } : {}),
      ...(rawExtra > 0 ? { extraShare: rawExtra } : {}),
      ...(rawExtra < 0 ? { discountShare: Math.abs(rawExtra) } : {}),
      totalAmount,
      ...(p.is_self ? { isPaid: true } : {}),
    };
  });

  return {
    title: merchant.trim() || 'Patungan',
    dateIso: occurredAt || new Date().toISOString(),
    splitMode: isEqualMode ? 'equal' : 'itemized',
    grandTotal,
    ...(split.assigned_subtotal > 0 && split.assigned_subtotal !== grandTotal
      ? { subtotal: Math.round(split.assigned_subtotal) }
      : {}),
    ...(taxAndService > 0 ? { taxAmount: taxAndService } : {}),
    ...(discountAmount > 0 ? { discountAmount } : {}),
    hostName,
    participants,
  };
}

/**
 * Defensively normalizes a raw JSONB `split_bill_payload` from PostgreSQL.
 * Returns `null` if malformed so chat history loading never crashes.
 */
export function normalizeSplitBillSharePayload(
  raw: unknown
): SplitBillSharePayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  const grandTotal = Math.round(Number(obj.grandTotal ?? 0));
  if (!title || !Number.isSafeInteger(grandTotal) || grandTotal <= 0) {
    return null;
  }

  const rawParticipants = Array.isArray(obj.participants)
    ? obj.participants
    : [];
  if (rawParticipants.length === 0) return null;

  const participants: SplitBillShareParticipant[] = [];
  for (const item of rawParticipants) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    const totalAmount = Math.round(Number(p.totalAmount ?? 0));
    if (!name || !Number.isSafeInteger(totalAmount) || totalAmount < 0) continue;

    const rawItems = Array.isArray(p.items) ? p.items : undefined;
    const items = rawItems
      ?.filter(
        (it): it is Record<string, unknown> =>
          Boolean(it) && typeof it === 'object' && !Array.isArray(it)
      )
      .map((it) => ({
        name: String(it.name ?? '').trim() || 'Item',
        ...(typeof it.qty === 'number' && it.qty > 0 ? { qty: it.qty } : {}),
        amount: Math.max(0, Math.round(Number(it.amount ?? 0))),
      }));

    participants.push({
      name,
      isHost: Boolean(p.isHost),
      ...(items && items.length > 0 ? { items } : {}),
      ...(typeof p.subtotal === 'number' && p.subtotal >= 0
        ? { subtotal: Math.round(p.subtotal) }
        : {}),
      ...(typeof p.extraShare === 'number' && p.extraShare > 0
        ? { extraShare: Math.round(p.extraShare) }
        : {}),
      ...(typeof p.discountShare === 'number' && p.discountShare > 0
        ? { discountShare: Math.round(p.discountShare) }
        : {}),
      totalAmount,
      ...(typeof p.isPaid === 'boolean' ? { isPaid: p.isPaid } : {}),
    });
  }

  if (participants.length === 0) return null;

  const splitMode =
    obj.splitMode === 'itemized' ||
    obj.splitMode === 'equal' ||
    obj.splitMode === 'custom'
      ? obj.splitMode
      : 'equal';

  return {
    title,
    dateIso:
      typeof obj.dateIso === 'string' && obj.dateIso.trim()
        ? obj.dateIso.trim()
        : new Date().toISOString(),
    splitMode,
    grandTotal,
    ...(typeof obj.subtotal === 'number' && obj.subtotal > 0
      ? { subtotal: Math.round(obj.subtotal) }
      : {}),
    ...(typeof obj.taxAmount === 'number' && obj.taxAmount > 0
      ? { taxAmount: Math.round(obj.taxAmount) }
      : {}),
    ...(typeof obj.serviceAmount === 'number' && obj.serviceAmount > 0
      ? { serviceAmount: Math.round(obj.serviceAmount) }
      : {}),
    ...(typeof obj.discountAmount === 'number' && obj.discountAmount > 0
      ? { discountAmount: Math.round(obj.discountAmount) }
      : {}),
    ...(typeof obj.hostName === 'string' && obj.hostName.trim()
      ? { hostName: obj.hostName.trim() }
      : {}),
    participants,
  };
}
