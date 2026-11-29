import { describe, expect, it } from 'vitest';
import {
  countMonetaryAmountTokens,
  parseMessage,
  parseMultiItemTransactions,
  splitMultiItemTransactionLines,
} from './messageParser';

describe('parseMessage - Deterministic Reverse-Token Parser', () => {
  // 1-3: Standard expenses
  it('parses plain integer expense: "Nasi padang 25000"', () => {
    expect(parseMessage('Nasi padang 25000')).toEqual({
      kind: 'transaction',
      type: 'expense',
      amount: 25000,
      description: 'Nasi padang',
      walletSlug: null,
      categorySlug: null,
      rawText: 'Nasi padang 25000',
    });
  });

  it('parses thousand-separated expense: "Nasi padang 25.000"', () => {
    expect(parseMessage('Nasi padang 25.000')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 25000,
      description: 'Nasi padang',
    });
  });

  it('parses Rp-prefixed expense: "Kopi susu Rp 18.000"', () => {
    expect(parseMessage('Kopi susu Rp 18.000')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 18000,
      description: 'Kopi susu',
    });
  });

  // 4-8: Shorthand & decimals
  it('parses shorthand k: "Kopi 18k"', () => {
    expect(parseMessage('Kopi 18k')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 18000,
      description: 'Kopi',
    });
  });

  it('parses shorthand rb: "Bensin 35rb"', () => {
    expect(parseMessage('Bensin 35rb')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 35000,
      description: 'Bensin',
    });
  });

  it('parses dot decimal jt: "Kos 1.5jt"', () => {
    expect(parseMessage('Kos 1.5jt')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 1500000,
      description: 'Kos',
    });
  });

  it('parses comma decimal jt: "Laptop 5,25jt"', () => {
    expect(parseMessage('Laptop 5,25jt')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 5250000,
      description: 'Laptop',
    });
  });

  it('parses shorthand ribu: "Parkir 2ribu"', () => {
    expect(parseMessage('Parkir 2ribu')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 2000,
      description: 'Parkir',
    });
  });

  it('parses decimal k: "Snack 18.5k"', () => {
    expect(parseMessage('Snack 18.5k')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 18500,
      description: 'Snack',
    });
  });

  it('parses spaced and unspaced units: "sepatu 3 juta seabank", "tas 2.5 juta", "bensin 50 ribu"', () => {
    expect(parseMessage('sepatu 3 juta seabank')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 3000000,
      description: 'sepatu',
      walletSlug: 'seabank',
    });
    expect(parseMessage('sepatu 3jt seabank')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 3000000,
      description: 'sepatu',
      walletSlug: 'seabank',
    });
    expect(parseMessage('tas 2.5 juta')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 2500000,
      description: 'tas',
      walletSlug: null,
    });
    expect(parseMessage('bensin 50 ribu bca')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 50000,
      description: 'bensin',
      walletSlug: 'bca',
    });
  });

  // 10-11: Income
  it('parses income with + prefix: "+Gaji 5000000"', () => {
    expect(parseMessage('+Gaji 5000000')).toEqual({
      kind: 'transaction',
      type: 'income',
      amount: 5000000,
      description: 'Gaji',
      walletSlug: null,
      categorySlug: null,
      rawText: '+Gaji 5000000',
    });
  });

  it('parses income with shorthand: "+Bonus proyek 750rb"', () => {
    expect(parseMessage('+Bonus proyek 750rb')).toEqual({
      kind: 'transaction',
      type: 'income',
      amount: 750000,
      description: 'Bonus proyek',
      walletSlug: null,
      categorySlug: null,
      rawText: '+Bonus proyek 750rb',
    });
  });

  // 12: Number in the middle of description
  it('keeps numbers in description: "Nasi goreng 2 porsi 36k"', () => {
    expect(parseMessage('Nasi goreng 2 porsi 36k')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 36000,
      description: 'Nasi goreng 2 porsi',
    });
  });

  // 13-14: Tags @wallet & #category in any position
  it('extracts @wallet and #category at the end', () => {
    expect(parseMessage('Kopi kenangan 25k @gopay #makanan')).toEqual({
      kind: 'transaction',
      type: 'expense',
      amount: 25000,
      description: 'Kopi kenangan',
      walletSlug: 'gopay',
      categorySlug: 'makanan',
      rawText: 'Kopi kenangan 25k @gopay #makanan',
    });
  });

  it('extracts @wallet and #category from middle/start positions', () => {
    expect(parseMessage('@bca #tagihan   Bayar   listrik  250.000')).toEqual({
      kind: 'transaction',
      type: 'expense',
      amount: 250000,
      description: 'Bayar listrik',
      walletSlug: 'bca',
      categorySlug: 'tagihan',
      rawText: '@bca #tagihan   Bayar   listrik  250.000',
    });
  });

  // 15-19: All 5 quick commands
  it('detects command: saldo', () => {
    expect(parseMessage('  SALDO  ')).toMatchObject({
      kind: 'command',
      command: 'saldo',
    });
  });

  it('detects command: hari ini', () => {
    expect(parseMessage('Hari Ini')).toMatchObject({
      kind: 'command',
      command: 'hari ini',
    });
  });

  it('detects command: bulan ini', () => {
    expect(parseMessage('bulan  ini')).toMatchObject({
      kind: 'command',
      command: 'bulan ini',
    });
  });

  it('detects command: undo', () => {
    expect(parseMessage('undo')).toMatchObject({
      kind: 'command',
      command: 'undo',
    });
  });

  it('detects command: help', () => {
    expect(parseMessage('HELP')).toMatchObject({
      kind: 'command',
      command: 'help',
    });
  });

  // 20-24: Invalid inputs
  it('rejects greeting without amount: "Halo"', () => {
    expect(parseMessage('Halo')).toMatchObject({ kind: 'unknown' });
  });

  it('rejects description without amount: "Kopi"', () => {
    expect(parseMessage('Kopi')).toMatchObject({ kind: 'unknown' });
  });

  it('rejects zero amount: "Kopi 0"', () => {
    expect(parseMessage('Kopi 0')).toMatchObject({ kind: 'unknown' });
  });

  it('rejects amount without description: "25000"', () => {
    expect(parseMessage('25000')).toMatchObject({ kind: 'unknown' });
  });

  it('rejects negative amount: "Kopi -5000"', () => {
    expect(parseMessage('Kopi -5000')).toMatchObject({ kind: 'unknown' });
  });
});

describe('parseMessage - 6 Personal Wallets, Aliases & Natural Connectors', () => {
  it('parses natural trailing wallet without connector: "kopi susu 15k gopay"', () => {
    expect(parseMessage('kopi susu 15k gopay')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 15000,
      description: 'kopi susu',
      walletSlug: 'gopay',
    });
  });

  it('parses ShopeePay alias with connector: "teh 20k pakai spay"', () => {
    expect(parseMessage('teh 20k pakai spay')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 20000,
      description: 'teh',
      walletSlug: 'shopeepay',
    });
  });

  it('parses BCA with QRIS connector: "taksi 35k qris bca"', () => {
    expect(parseMessage('taksi 35k qris bca')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 35000,
      description: 'taksi',
      walletSlug: 'bca',
    });
  });

  it('parses SeaBank with via connector: "makan siang 25k via seabank"', () => {
    expect(parseMessage('makan siang 25k via seabank')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      amount: 25000,
      description: 'makan siang',
      walletSlug: 'seabank',
    });
  });

  it('parses DANA and OVO wallets cleanly', () => {
    expect(parseMessage('nasi uduk 15k dana')).toMatchObject({
      kind: 'transaction',
      amount: 15000,
      description: 'nasi uduk',
      walletSlug: 'dana',
    });
    expect(parseMessage('soto ayam 22k lewat ovo')).toMatchObject({
      kind: 'transaction',
      amount: 22000,
      description: 'soto ayam',
      walletSlug: 'ovo',
    });
  });

  it('leaves walletSlug null when no wallet is mentioned: "parkir 2k"', () => {
    expect(parseMessage('parkir 2k')).toMatchObject({
      kind: 'transaction',
      amount: 2000,
      description: 'parkir',
      walletSlug: null,
    });
  });

  it('prevents false positives on "dana darurat" and "checkout shopee"', () => {
    expect(parseMessage('dana darurat 500k')).toMatchObject({
      kind: 'transaction',
      amount: 500000,
      description: 'dana darurat',
      walletSlug: null,
    });
    expect(parseMessage('checkout shopee 50k')).toMatchObject({
      kind: 'transaction',
      amount: 50000,
      description: 'checkout shopee',
      walletSlug: null,
    });
    expect(parseMessage('belanja 50k via shopee')).toMatchObject({
      kind: 'transaction',
      amount: 50000,
      description: 'belanja',
      walletSlug: 'shopeepay',
    });
  });
});

describe('parseMessage - Transfer & Top-Up Antar-Dompet', () => {
  it('parses "transfer bca ke gopay 200k" and "tf bca gopay 200k"', () => {
    expect(parseMessage('transfer bca ke gopay 200k')).toEqual({
      kind: 'transfer',
      fromWalletSlug: 'bca',
      toWalletSlug: 'gopay',
      amount: 200000,
      adminFee: 0,
      rawText: 'transfer bca ke gopay 200k',
    });
    expect(parseMessage('tf bca gopay 200k')).toEqual({
      kind: 'transfer',
      fromWalletSlug: 'bca',
      toWalletSlug: 'gopay',
      amount: 200000,
      adminFee: 0,
      rawText: 'tf bca gopay 200k',
    });
  });

  it('parses topup & pindah patterns with aliases', () => {
    expect(parseMessage('topup spay dari seabank 150k')).toMatchObject({
      kind: 'transfer',
      fromWalletSlug: 'seabank',
      toWalletSlug: 'shopeepay',
      amount: 150000,
      adminFee: 0,
    });
    expect(parseMessage('top up dana dari bca 100k')).toMatchObject({
      kind: 'transfer',
      fromWalletSlug: 'bca',
      toWalletSlug: 'dana',
      amount: 100000,
      adminFee: 0,
    });
    expect(parseMessage('pindah ovo ke bca 50k')).toMatchObject({
      kind: 'transfer',
      fromWalletSlug: 'ovo',
      toWalletSlug: 'bca',
      amount: 50000,
      adminFee: 0,
    });
  });

  it('parses transfer with optional admin fee: "topup gopay dari bca 100k admin 1k"', () => {
    expect(parseMessage('topup gopay dari bca 100k admin 1k')).toEqual({
      kind: 'transfer',
      fromWalletSlug: 'bca',
      toWalletSlug: 'gopay',
      amount: 100000,
      adminFee: 1000,
      rawText: 'topup gopay dari bca 100k admin 1k',
    });
  });
});

describe('parseMessage - Backdating (Tanggal Lampau)', () => {
  const refDate = new Date('2026-11-20T05:00:00.000Z'); // 20 Nov 2026 12:00 WIB

  it('parses "kemarin bensin 50k bca" and cleans item text', () => {
    expect(parseMessage('kemarin bensin 50k bca', refDate)).toEqual({
      kind: 'transaction',
      type: 'expense',
      amount: 50000,
      description: 'bensin',
      walletSlug: 'bca',
      categorySlug: null,
      occurredAt: '2026-11-19T05:00:00.000Z',
      isBackdated: true,
      rawText: 'kemarin bensin 50k bca',
    });
  });

  it('parses "2 hari lalu makan 30k"', () => {
    expect(parseMessage('2 hari lalu makan 30k', refDate)).toMatchObject({
      kind: 'transaction',
      amount: 30000,
      description: 'makan',
      occurredAt: '2026-11-18T05:00:00.000Z',
      isBackdated: true,
    });
  });

  it('parses "18 nov kopi 18k gopay"', () => {
    expect(parseMessage('18 nov kopi 18k gopay', refDate)).toMatchObject({
      kind: 'transaction',
      amount: 18000,
      description: 'kopi',
      walletSlug: 'gopay',
      occurredAt: '2026-11-18T05:00:00.000Z',
      isBackdated: true,
    });
  });

  it('parses "kopi 18k 18/11"', () => {
    expect(parseMessage('kopi 18k 18/11', refDate)).toMatchObject({
      kind: 'transaction',
      amount: 18000,
      description: 'kopi',
      occurredAt: '2026-11-18T05:00:00.000Z',
      isBackdated: true,
    });
  });

  it('rolls back year when month/day without year is in the future', () => {
    const jan2 = new Date('2027-01-02T05:00:00.000Z');
    expect(parseMessage('28 des makan 50k', jan2)).toMatchObject({
      kind: 'transaction',
      amount: 50000,
      description: 'makan',
      occurredAt: '2026-12-28T05:00:00.000Z',
      isBackdated: true,
    });
  });
});

describe('parseMessage - Rekonsiliasi Saldo (/setsaldo)', () => {
  it('parses "setsaldo bca 2.45jt"', () => {
    expect(parseMessage('setsaldo bca 2.45jt')).toEqual({
      kind: 'reconcile',
      walletSlug: 'bca',
      targetBalance: 2450000,
      rawText: 'setsaldo bca 2.45jt',
    });
  });

  it('parses "/setsaldo spay 50k" with wallet alias', () => {
    expect(parseMessage('/setsaldo spay 50k')).toEqual({
      kind: 'reconcile',
      walletSlug: 'shopeepay',
      targetBalance: 50000,
      rawText: '/setsaldo spay 50k',
    });
  });

  it('parses "setsaldo tunai 0" supporting zero balance', () => {
    expect(parseMessage('setsaldo tunai 0')).toEqual({
      kind: 'reconcile',
      walletSlug: 'tunai',
      targetBalance: 0,
      rawText: 'setsaldo tunai 0',
    });
  });

  it('parses "saldo bca 1.5jt" as reconcile without breaking plain "saldo"', () => {
    expect(parseMessage('saldo bca 1.5jt')).toEqual({
      kind: 'reconcile',
      walletSlug: 'bca',
      targetBalance: 1500000,
      rawText: 'saldo bca 1.5jt',
    });
    expect(parseMessage('saldo')).toMatchObject({
      kind: 'command',
      command: 'saldo',
    });
  });
});

describe('parseMessage - Piutang & Pelunasan (lunas)', () => {
  it('detects /piutang, piutang, pinjaman, ringkasan, and bantuan fast-path commands', () => {
    expect(parseMessage('/piutang')).toMatchObject({
      kind: 'command',
      command: 'piutang',
    });
    expect(parseMessage('piutang')).toMatchObject({
      kind: 'command',
      command: 'piutang',
    });
    expect(parseMessage('pinjaman')).toMatchObject({
      kind: 'command',
      command: 'piutang',
    });
    expect(parseMessage('ringkasan')).toMatchObject({
      kind: 'command',
      command: 'bulan ini',
    });
    expect(parseMessage('bantuan')).toMatchObject({
      kind: 'command',
      command: 'help',
    });
  });

  it('parses "lunas andi" (full settlement to default/origin wallet)', () => {
    expect(parseMessage('lunas andi')).toEqual({
      kind: 'settle_receivable',
      debtorQuery: 'andi',
      amount: null,
      walletSlug: null,
      rawText: 'lunas andi',
    });
  });

  it('parses "lunas andi bca" (full settlement to specific wallet)', () => {
    expect(parseMessage('lunas andi bca')).toEqual({
      kind: 'settle_receivable',
      debtorQuery: 'andi',
      amount: null,
      walletSlug: 'bca',
      rawText: 'lunas andi bca',
    });
  });

  it('parses "lunas andi 50k spay" (partial settlement with amount and wallet alias)', () => {
    expect(parseMessage('lunas andi 50k spay')).toEqual({
      kind: 'settle_receivable',
      debtorQuery: 'andi',
      amount: 50000,
      walletSlug: 'shopeepay',
      rawText: 'lunas andi 50k spay',
    });
  });

  // Multi-item guard & Indonesian decimal comma regression tests
  it('NEVER hijacks 5-item comma-decimal message into a single Rp50.000 transaction and splits cleanly into 5 items (Rp6.400.000)', () => {
    const input1 =
      'belanja tv 2 juta, makanan ramen 350k, parfum 1,5 juta, beli mouse 2,5 juta, chagee 50k';
    const input2 =
      'saya belanja tv 2 juta, makanan ramen 350k, parfum 1,5 juta, beli mouse 2,5 juta, chagee 50k';

    expect(countMonetaryAmountTokens(input1)).toBe(5);
    expect(countMonetaryAmountTokens(input2)).toBe(5);

    // Single-item parser MUST refuse multi-item messages (never return amount: 50000)
    expect(parseMessage(input1).kind).toBe('unknown');
    expect(parseMessage(input2).kind).toBe('unknown');

    // Safe comma splitting NEVER breaks "1,5 juta" or "2,5 juta"
    for (const raw of [input1, input2]) {
      const batch = parseMultiItemTransactions(raw);
      expect(batch).not.toBeNull();
      expect(batch).toHaveLength(5);
      expect(
        batch!.map((item) =>
          item.kind === 'transaction'
            ? { description: item.description, amount: item.amount }
            : null
        )
      ).toEqual([
        { description: 'belanja tv', amount: 2_000_000 },
        { description: 'makanan ramen', amount: 350_000 },
        { description: 'parfum', amount: 1_500_000 },
        { description: 'beli mouse', amount: 2_500_000 },
        { description: 'chagee', amount: 50_000 },
      ]);
      const total = batch!.reduce(
        (sum, item) => sum + (item.kind === 'transaction' ? item.amount : 0),
        0
      );
      expect(total).toBe(6_400_000);
    }
  });

  it('parses single-item comma decimals accurately ("beli parfum 1,5 juta", "beli mouse 2,5 juta bca", "1,5k", "1,5rb")', () => {
    expect(parseMessage('beli parfum 1,5 juta')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      description: 'beli parfum',
      amount: 1_500_000,
      walletSlug: null,
    });

    expect(parseMessage('beli mouse 2,5 juta bca')).toMatchObject({
      kind: 'transaction',
      type: 'expense',
      description: 'beli mouse',
      amount: 2_500_000,
      walletSlug: 'bca',
    });

    expect(parseMessage('parkir 1,5k')).toMatchObject({
      kind: 'transaction',
      amount: 1_500,
    });

    expect(parseMessage('parkir 1,5rb')).toMatchObject({
      kind: 'transaction',
      amount: 1_500,
    });
  });

  it('parses 3-item comma list and multi-line list with mixed comma decimals accurately', () => {
    const comma3 = parseMultiItemTransactions('kopi 25k, bensin 1,5jt, parkir 5rb');
    expect(comma3).toHaveLength(3);
    expect(comma3!.map((i) => (i.kind === 'transaction' ? i.amount : 0))).toEqual([
      25_000,
      1_500_000,
      5_000,
    ]);

    const multiLine = 'belanja tv 2 juta\nparfum 1,5 juta\nbeli mouse 2,5 juta bca\nchagee 50k';
    expect(splitMultiItemTransactionLines(multiLine)).toHaveLength(4);
    const parsedMultiLine = parseMultiItemTransactions(multiLine);
    expect(parsedMultiLine).toHaveLength(4);
    expect(
      parsedMultiLine!.map((i) => (i.kind === 'transaction' ? i.amount : 0))
    ).toEqual([2_000_000, 1_500_000, 2_500_000, 50_000]);
  });
});
