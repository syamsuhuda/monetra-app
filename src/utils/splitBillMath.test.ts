import { describe, expect, it } from 'vitest';
import { calculateSplitBill } from '../services/splitBillService';
import {
  allocateByLargestRemainder,
  buildSplitBillSharePayloadFromDraft,
  distributeEqualRupiah,
  normalizeSplitBillSharePayload,
} from './splitBillMath';

describe('splitBillMath — Largest Remainder Method & Share Payload Builder', () => {
  it('divides Rp100.000 by 3 using Largest Remainder Method so sum === Rp100.000 exactly', () => {
    const shares = distributeEqualRupiah(100_000, 3);
    expect(shares).toEqual([33_334, 33_333, 33_333]);
    expect(shares.every((n) => Number.isInteger(n) && n > 0)).toBe(true);
    expect(shares.reduce((s, n) => s + n, 0)).toBe(100_000);
  });

  it('allocates odd grandTotal (Rp77.777 + 10% tax + 5% service - Rp10.000 discount) with zero Rp1 rounding drift', () => {
    // Base items: Andi 31.111, Budi 25.555, Saya 21.111 -> subtotal = 77.777
    // Tax 10% (7.778) + Service 5% (3.889) - Discount (10.000) => grandTotal = 79.444
    const subtotals = [31_111, 25_555, 21_111];
    const subtotalSum = subtotals.reduce((s, n) => s + n, 0);
    expect(subtotalSum).toBe(77_777);

    const tax = Math.round(subtotalSum * 0.1);
    const service = Math.round(subtotalSum * 0.05);
    const discount = 10_000;
    const netDelta = tax + service - discount; // +1.667
    const grandTotal = subtotalSum + netDelta; // 79.444

    const extraShares = allocateByLargestRemainder(netDelta, subtotals);
    const finalTotals = subtotals.map((sub, i) => sub + extraShares[i]);

    expect(finalTotals.every((n) => Number.isInteger(n) && n > 0)).toBe(true);
    expect(finalTotals.reduce((s, n) => s + n, 0)).toBe(grandTotal);
  });

  it('builds normalized SplitBillSharePayload from SplitBillResult preserving itemized breakdown and exact sum', () => {
    const split = calculateSplitBill({
      merchant: 'Kopi Kenangan',
      grand_total: 115_000,
      mode: 'by_item',
      items: [
        { name: 'Kopi Susu', qty: 1, unit_price: 24_000, subtotal: 24_000 },
        { name: 'Croissant', qty: 1, unit_price: 20_000, subtotal: 20_000 },
        { name: 'Matcha Latte', qty: 1, unit_price: 28_500, subtotal: 28_500 },
        { name: 'Americano', qty: 1, unit_price: 32_000, subtotal: 32_000 },
      ],
      people: [
        {
          name: 'Andi',
          is_self: false,
          items: [
            { item_index: 0, qty: 1 },
            { item_index: 1, qty: 1 },
          ],
        },
        {
          name: 'Budi',
          is_self: false,
          items: [{ item_index: 2, qty: 1 }],
        },
        {
          name: 'Saya',
          is_self: true,
          items: [{ item_index: 3, qty: 1 }],
        },
      ],
    });

    const payload = buildSplitBillSharePayloadFromDraft({
      merchant: 'Kopi Kenangan',
      occurredAt: '2026-11-22T12:00:00.000Z',
      split,
      draftItems: [
        { name: 'Kopi Susu', qty: 1, unit_price: 24_000, subtotal: 24_000 },
        { name: 'Croissant', qty: 1, unit_price: 20_000, subtotal: 20_000 },
        { name: 'Matcha Latte', qty: 1, unit_price: 28_500, subtotal: 28_500 },
        { name: 'Americano', qty: 1, unit_price: 32_000, subtotal: 32_000 },
      ],
      extraAmount: 10_500,
    });

    expect(payload.title).toBe('Kopi Kenangan');
    expect(payload.splitMode).toBe('itemized');
    expect(payload.grandTotal).toBe(115_000);
    expect(payload.taxAmount).toBe(10_500);

    const sum = payload.participants.reduce((s, p) => s + p.totalAmount, 0);
    expect(sum).toBe(115_000);

    const andi = payload.participants.find((p) => p.name === 'Andi');
    expect(andi?.isHost).toBe(false);
    expect(andi?.items?.map((i) => i.name)).toEqual(['Kopi Susu', 'Croissant']);
    expect(andi?.extraShare).toBeGreaterThan(0);

    const host = payload.participants.find((p) => p.isHost);
    expect(host?.isPaid).toBe(true);
  });

  it('defensively rejects malformed split_bill_payload JSONB values', () => {
    expect(normalizeSplitBillSharePayload(null)).toBeNull();
    expect(normalizeSplitBillSharePayload({ title: '', grandTotal: 1000 })).toBeNull();
    expect(normalizeSplitBillSharePayload({ title: 'Test', grandTotal: -5, participants: [] })).toBeNull();
  });
});
