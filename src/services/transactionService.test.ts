import { describe, expect, it } from 'vitest';
import { parseMessage } from '../parser/messageParser';
import type { CategoryRecord } from '../types/domain';
import { type CategoryRuleRow, matchCategoryRule } from './transactionService';

const CAT_MAKANAN: CategoryRecord = {
  id: 'cat-makanan',
  user_id: null,
  name: 'Makanan & Minuman',
  slug: 'makanan',
  type: 'expense',
  icon: '🍔',
  color: '#F97316',
};

const CAT_TRANSPORT: CategoryRecord = {
  id: 'cat-transport',
  user_id: null,
  name: 'Transportasi',
  slug: 'transport',
  type: 'expense',
  icon: '🛵',
  color: '#3B82F6',
};

const CAT_BELANJA: CategoryRecord = {
  id: 'cat-belanja',
  user_id: null,
  name: 'Belanja',
  slug: 'belanja',
  type: 'expense',
  icon: '🛒',
  color: '#EC4899',
};

const CAT_TAGIHAN: CategoryRecord = {
  id: 'cat-tagihan',
  user_id: null,
  name: 'Tagihan & Kos',
  slug: 'tagihan',
  type: 'expense',
  icon: '⚡',
  color: '#EAB308',
};

const CAT_KESEHATAN: CategoryRecord = {
  id: 'cat-kesehatan',
  user_id: null,
  name: 'Kesehatan',
  slug: 'kesehatan',
  type: 'expense',
  icon: '💊',
  color: '#10B981',
};

const CAT_HIBURAN: CategoryRecord = {
  id: 'cat-hiburan',
  user_id: null,
  name: 'Hiburan',
  slug: 'hiburan',
  type: 'expense',
  icon: '🎬',
  color: '#8B5CF6',
};

const SAMPLE_RULES: CategoryRuleRow[] = [
  { keyword: 'grabfood', priority: 30, category: CAT_MAKANAN },
  { keyword: 'kopi', priority: 20, category: CAT_MAKANAN },
  { keyword: 'taksi', priority: 25, category: CAT_TRANSPORT },
  { keyword: 'taxi', priority: 25, category: CAT_TRANSPORT },
  { keyword: 'bluebird', priority: 25, category: CAT_TRANSPORT },
  { keyword: 'ojol', priority: 25, category: CAT_TRANSPORT },
  { keyword: 'grab', priority: 15, category: CAT_TRANSPORT },
  { keyword: 'bensin', priority: 25, category: CAT_TRANSPORT },
  { keyword: 'cuci motor', priority: 25, category: CAT_TRANSPORT },
  { keyword: 'indomaret', priority: 25, category: CAT_BELANJA },
  { keyword: 'token listrik', priority: 30, category: CAT_TAGIHAN },
  { keyword: 'apotek', priority: 25, category: CAT_KESEHATAN },
  { keyword: 'xxi', priority: 25, category: CAT_HIBURAN },
];

describe('Auto-Categorization (matchCategoryRule)', () => {
  it('categorizes "taksi 35k" into Transportasi', () => {
    const parsed = parseMessage('taksi 35k');
    expect(parsed.kind).toBe('transaction');
    if (parsed.kind !== 'transaction') return;

    const category = matchCategoryRule(
      parsed.description,
      parsed.type,
      SAMPLE_RULES
    );
    expect(category?.slug).toBe('transport');
    expect(category?.name).toBe('Transportasi');
  });

  it('is case-insensitive for uppercase/mixed-case inputs', () => {
    expect(matchCategoryRule('TAKSI Bluebird', 'expense', SAMPLE_RULES)?.slug).toBe('transport');
    expect(matchCategoryRule('Ojol Ke Stasiun', 'expense', SAMPLE_RULES)?.slug).toBe('transport');
    expect(matchCategoryRule('CUCI MOTOR', 'expense', SAMPLE_RULES)?.slug).toBe('transport');
    expect(matchCategoryRule('Belanja INDOMARET', 'expense', SAMPLE_RULES)?.slug).toBe('belanja');
    expect(matchCategoryRule('Token Listrik PLN', 'expense', SAMPLE_RULES)?.slug).toBe('tagihan');
    expect(matchCategoryRule('Beli Obat APOTEK', 'expense', SAMPLE_RULES)?.slug).toBe('kesehatan');
    expect(matchCategoryRule('Nonton XXI', 'expense', SAMPLE_RULES)?.slug).toBe('hiburan');
  });

  it('prioritizes specific food delivery keywords over generic transport keywords', () => {
    expect(matchCategoryRule('GrabFood nasi goreng', 'expense', SAMPLE_RULES)?.slug).toBe('makanan');
    expect(matchCategoryRule('Grab ke kantor', 'expense', SAMPLE_RULES)?.slug).toBe('transport');
  });
});
