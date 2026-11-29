import { describe, expect, it } from 'vitest';
import { SplitBillValidationError, calculateSplitBill } from './splitBillService';

describe('calculateSplitBill - Proportional Tax/Discount & Largest Remainder', () => {
  it('handles Ah Pek Kopitiam receipt (9 Egg Tart 117k, 3 Container 4.5k, PB1 11.7k, Total 133.2k)', () => {
    const result = calculateSplitBill({
      merchant: 'Ah Pek Kopitiam',
      items: [
        { name: 'Egg Tart Original', qty: 9, unit_price: 13000, subtotal: 117000 },
        { name: 'Food Container', qty: 3, unit_price: 1500, subtotal: 4500 },
      ],
      grand_total: 133200,
      mode: 'by_item',
      people: [
        {
          name: 'Saya',
          is_self: true,
          items: [
            { item_index: 0, qty: 4 },
            { item_index: 1, qty: 1 },
          ],
        },
        {
          name: 'Andi',
          is_self: false,
          items: [
            { item_index: 0, qty: 3 },
            { item_index: 1, qty: 1 },
          ],
        },
        {
          name: 'Budi',
          is_self: false,
          items: [
            { item_index: 0, qty: 2 },
            { item_index: 1, qty: 1 },
          ],
        },
      ],
    });

    const totalSum = result.people.reduce((s, p) => s + p.final_amount, 0);
    expect(totalSum).toBe(133200);
    expect(result.my_total + result.others_total).toBe(133200);
    expect(result.unassigned_items).toHaveLength(0);
    expect(result.friends).toHaveLength(2);
  });

  it('handles shared items (share_ratio: 0.5) with exact sum === grand_total', () => {
    const result = calculateSplitBill({
      merchant: 'Sate Taichan',
      items: [
        { name: 'Sate Ayam', qty: 1, unit_price: 35000, subtotal: 35000 },
        { name: 'Lontong', qty: 1, unit_price: 10000, subtotal: 10000 },
      ],
      grand_total: 49501, // odd grand total with 10% tax + 1 rupiah
      mode: 'by_item',
      people: [
        {
          name: 'Saya',
          is_self: true,
          items: [
            { item_index: 0, qty: 1, share_ratio: 0.5 },
            { item_index: 1, qty: 1, share_ratio: 0.5 },
          ],
        },
        {
          name: 'Andi',
          is_self: false,
          items: [
            { item_index: 0, qty: 1, share_ratio: 0.5 },
            { item_index: 1, qty: 1, share_ratio: 0.5 },
          ],
        },
      ],
    });

    const totalSum = result.people.reduce((s, p) => s + p.final_amount, 0);
    expect(totalSum).toBe(49501);
    expect(result.unassigned_items).toHaveLength(0);
  });

  it('handles negative discount (extra_delta < 0) proportionally', () => {
    const result = calculateSplitBill({
      merchant: 'GoFood Promo',
      items: [
        { name: 'Ayam Bakar', qty: 1, unit_price: 60000, subtotal: 60000 },
        { name: 'Es Teh', qty: 1, unit_price: 40000, subtotal: 40000 },
      ],
      grand_total: 85000, // 15k discount
      mode: 'by_item',
      people: [
        { name: 'Saya', is_self: true, items: [{ item_index: 0, qty: 1 }] },
        { name: 'Budi', is_self: false, items: [{ item_index: 1, qty: 1 }] },
      ],
    });

    const totalSum = result.people.reduce((s, p) => s + p.final_amount, 0);
    expect(totalSum).toBe(85000);
    expect(result.people[0].final_amount).toBe(51000); // 60% of 85k
    expect(result.people[1].final_amount).toBe(34000); // 40% of 85k
  });

  it('handles equal split (bagi rata 3 orang) with exact sum === grand_total', () => {
    const result = calculateSplitBill({
      merchant: 'Kopi Nako',
      items: [],
      grand_total: 100000,
      mode: 'equal',
      equal_count: 3,
      people: [
        { name: 'Saya', is_self: true, items: [] },
        { name: 'Andi', is_self: false, items: [] },
        { name: 'Budi', is_self: false, items: [] },
      ],
    });

    const totalSum = result.people.reduce((s, p) => s + p.final_amount, 0);
    expect(totalSum).toBe(100000);
    expect(result.people.map((p) => p.final_amount)).toEqual([33334, 33333, 33333]);
  });
});

describe('calculateSplitBill - Hot Slice Pizza (Fractional Sharing & Validation)', () => {
  const HOT_SLICE_ITEMS = [
    { name: 'Pie Smoked Beef', qty: 1, unit_price: 260000, subtotal: 260000 },
    { name: 'Slice White Creamy', qty: 2, unit_price: 30000, subtotal: 60000 },
    { name: 'Soda 1 - Coke BESAR', qty: 2, unit_price: 18182, subtotal: 36364 },
  ];
  const HOT_SLICE_TOTAL = 392000;

  it('calculates sharing 1 item ("pie dibagi 2 dengan hakim") + 2 slice + soda masing-masing 1', () => {
    const result = calculateSplitBill({
      merchant: 'Hot Slice Pizza',
      items: HOT_SLICE_ITEMS,
      grand_total: HOT_SLICE_TOTAL,
      mode: 'by_item',
      people: [
        {
          name: 'Saya',
          is_self: true,
          items: [
            { item_index: 1, qty: 2 },
            { item_index: 0, qty: 1, share_ratio: 0.5 },
            { item_index: 2, qty: 1 },
          ],
        },
        {
          name: 'Hakim',
          is_self: false,
          items: [
            { item_index: 0, qty: 1, share_ratio: 0.5 },
            { item_index: 2, qty: 1 },
          ],
        },
      ],
    });

    const saya = result.people.find((p) => p.name === 'Saya')!;
    const hakim = result.people.find((p) => p.name === 'Hakim')!;

    expect(saya.items_subtotal).toBe(208182);
    expect(saya.extra_share).toBe(20818);
    expect(saya.final_amount).toBe(229000);

    expect(hakim.items_subtotal).toBe(148182);
    expect(hakim.extra_share).toBe(14818);
    expect(hakim.final_amount).toBe(163000);

    expect(saya.final_amount + hakim.final_amount).toBe(392000);
  });

  it('calculates 1 item divided by 3 people (1/3 each) with exact sum === grand_total', () => {
    const result = calculateSplitBill({
      merchant: 'Hot Slice Pizza',
      items: HOT_SLICE_ITEMS,
      grand_total: HOT_SLICE_TOTAL,
      mode: 'by_item',
      people: [
        {
          name: 'Saya',
          is_self: true,
          items: [
            { item_index: 0, qty: 1, share_numerator: 1, share_denominator: 3 },
            { item_index: 1, qty: 2 },
          ],
        },
        {
          name: 'Hakim',
          is_self: false,
          items: [
            { item_index: 0, qty: 1, share_numerator: 1, share_denominator: 3 },
            { item_index: 2, qty: 1 },
          ],
        },
        {
          name: 'Enji',
          is_self: false,
          items: [
            { item_index: 0, qty: 1, share_numerator: 1, share_denominator: 3 },
            { item_index: 2, qty: 1 },
          ],
        },
      ],
    });

    const totalSum = result.people.reduce((s, p) => s + p.final_amount, 0);
    expect(totalSum).toBe(HOT_SLICE_TOTAL);
  });

  it('throws UNASSIGNED_ITEMS naming Soda when Soda is forgotten', () => {
    try {
      calculateSplitBill({
        merchant: 'Hot Slice Pizza',
        items: HOT_SLICE_ITEMS,
        grand_total: HOT_SLICE_TOTAL,
        mode: 'by_item',
        people: [
          {
            name: 'Saya',
            is_self: true,
            items: [
              { item_index: 1, qty: 2 },
              { item_index: 0, qty: 1, share_ratio: 0.5 },
            ],
          },
          {
            name: 'Hakim',
            is_self: false,
            items: [{ item_index: 0, qty: 1, share_ratio: 0.5 }],
          },
        ],
      });
      expect.unreachable('Should have thrown SplitBillValidationError');
    } catch (err) {
      expect(err).toBeInstanceOf(SplitBillValidationError);
      const valErr = err as SplitBillValidationError;
      expect(valErr.code).toBe('UNASSIGNED_ITEMS');
      expect(valErr.items).toHaveLength(1);
      expect(valErr.items[0].name).toBe('Soda 1 - Coke BESAR');
      expect(valErr.items[0].qtyDiff).toBe(2);
    }
  });
});
