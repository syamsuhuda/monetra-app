import { describe, expect, it } from 'vitest';
import { parseMessage } from './messageParser';
import { matchDictionaryCategorySlug } from './categoryMatcher';

function categorizeFromMessage(rawText: string): string | null {
  const parsed = parseMessage(rawText);
  if (parsed.kind !== 'transaction') {
    throw new Error(`Expected transaction for "${rawText}", got ${parsed.kind}`);
  }
  return matchDictionaryCategorySlug(parsed.description, parsed.type);
}

describe('Massive Auto-Categorization Dictionary & Anti-False-Positive Engine', () => {
  it('categorizes "teh 20k" into Makanan & Minuman (makanan)', () => {
    expect(categorizeFromMessage('teh 20k')).toBe('makanan');
    expect(categorizeFromMessage('es teh manis 8k')).toBe('makanan');
    expect(categorizeFromMessage('esteh 5k')).toBe('makanan');
  });

  it('categorizes "taksi 35k" and "gojek 18k" into Transportasi (transport)', () => {
    expect(categorizeFromMessage('taksi 35k')).toBe('transport');
    expect(categorizeFromMessage('gojek 18k')).toBe('transport');
  });

  it('categorizes viral & local culinary into Makanan & Minuman (makanan)', () => {
    expect(categorizeFromMessage('cromboloni 32k')).toBe('makanan');
    expect(categorizeFromMessage('mixue 16k')).toBe('makanan');
    expect(categorizeFromMessage('mie gacoan 25k')).toBe('makanan');
    expect(categorizeFromMessage('cokelat dubai 85k')).toBe('makanan');
    expect(categorizeFromMessage('nasgor 20k')).toBe('makanan');
    expect(categorizeFromMessage('kopsus 22k')).toBe('makanan');
  });

  it('prevents false positives on short keywords inside longer words', () => {
    // "pesawat" contains "es" -> must be Transportasi, NOT Makanan
    expect(categorizeFromMessage('pesawat 850k')).toBe('transport');

    // "botol minum" contains "tol" and "minum" -> longest-phrase-first matches Belanja ("botol minum")
    expect(categorizeFromMessage('botol minum 45k')).toBe('belanja');

    // "kue rebus" contains "bus" -> must be Makanan & Minuman, NOT Transportasi
    expect(categorizeFromMessage('kue rebus 15k')).toBe('makanan');

    // "tugas kuliah" contains "gas" -> must be Pendidikan, NOT Belanja
    expect(categorizeFromMessage('tugas kuliah 100k')).toBe('pendidikan');

    // "polisi" contains "oli" -> must NOT match Transportasi
    expect(categorizeFromMessage('surat polisi 50k')).toBeNull();
  });

  it('handles punctuation, mixed case, and income categories', () => {
    expect(categorizeFromMessage('Bayar Kos, Oktober! 1.5jt')).toBe('tagihan');
    expect(categorizeFromMessage('Obat Batuk (Apotek) 35k')).toBe('kesehatan');
    expect(categorizeFromMessage('Sedekah Jumat 50k')).toBe('sosial');
    expect(categorizeFromMessage('Netflix Premium 54k')).toBe('hiburan');
    expect(categorizeFromMessage('+Gajian bulan ini 8jt')).toBe('gaji');
    expect(categorizeFromMessage('+Reimburse transport 120k')).toBe('bonus');
  });
});
