export const EXPENSE_CATEGORIES = [
  'Makanan & Minuman',
  'Transportasi',
  'Belanja',
  'Tagihan & Utilitas',
  'Hiburan',
  'Kesehatan',
  'Pendidikan',
  'Biaya Admin',
  'Lainnya',
] as const;

export const INCOME_CATEGORIES = [
  'Gaji',
  'Bonus & Hadiah',
  'Freelance',
  'Investasi',
  'Lainnya',
] as const;

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];
export type IncomeCategory = (typeof INCOME_CATEGORIES)[number];

const EXPENSE_SYNONYMS: Array<{ category: ExpenseCategory; keywords: string[] }> = [
  {
    category: 'Makanan & Minuman',
    keywords: [
      'makanan & minuman',
      'makanan dan minuman',
      'makanan',
      'minuman',
      'makan',
      'minum',
      'kuliner',
      'kopi',
      'jajan',
      'cemilan',
      'snack',
      'sarapan',
      'makan siang',
      'makan malam',
      'resto',
      'restoran',
      'cafe',
      'kafe',
      'food',
      'beverage',
      'f&b',
      'gofood',
      'grabfood',
      'shopeefood',
    ],
  },
  {
    category: 'Transportasi',
    keywords: [
      'transportasi',
      'transport',
      'ojol',
      'ojek',
      'gojek',
      'grab',
      'maxim',
      'bensin',
      'bbm',
      'pertamax',
      'pertalite',
      'parkir',
      'tol',
      'kereta',
      'krl',
      'mrt',
      'lrt',
      'transjakarta',
      'bus',
      'pesawat',
      'tiket',
      'taxi',
      'taksi',
      'servis kendaraan',
    ],
  },
  {
    category: 'Belanja',
    keywords: [
      'belanja',
      'shopping',
      'baju',
      'sepatu',
      'pakaian',
      'fashion',
      'elektronik',
      'gadget',
      'tokopedia',
      'shopee',
      'lazada',
      'blibli',
      'minimarket',
      'supermarket',
      'indomaret',
      'alfamart',
      'kebutuhan harian',
      'rumah tangga',
      'skincare',
      'kosmetik',
    ],
  },
  {
    category: 'Tagihan & Utilitas',
    keywords: [
      'tagihan & utilitas',
      'tagihan dan utilitas',
      'tagihan',
      'utilitas',
      'listrik',
      'pln',
      'token',
      'air',
      'pdam',
      'internet',
      'wifi',
      'indihome',
      'biznet',
      'pulsa',
      'kuota',
      'paket data',
      'cicilan',
      'kpr',
      'sewa',
      'kos',
      'kontrakan',
      'pajak',
      'bpjs',
      'asuransi',
      'langganan',
      'subscription',
    ],
  },
  {
    category: 'Hiburan',
    keywords: [
      'hiburan',
      'entertainment',
      'nonton',
      'bioskop',
      'film',
      'netflix',
      'spotify',
      'youtube',
      'game',
      'gaming',
      'konser',
      'liburan',
      'wisata',
      'hotel',
      'staycation',
      'hobi',
    ],
  },
  {
    category: 'Kesehatan',
    keywords: [
      'kesehatan',
      'health',
      'obat',
      'apotek',
      'dokter',
      'rumah sakit',
      'klinik',
      'gigi',
      'vitamin',
      'medical',
      'cek lab',
    ],
  },
  {
    category: 'Pendidikan',
    keywords: [
      'pendidikan',
      'education',
      'kursus',
      'buku',
      'kuliah',
      'sekolah',
      'spp',
      'les',
      'seminar',
      'workshop',
      'udemy',
    ],
  },
  {
    category: 'Biaya Admin',
    keywords: [
      'biaya admin',
      'admin',
      'biaya transfer',
      'transfer fee',
      'materai',
      'denda',
      'bunga bank',
      'pajak bank',
    ],
  },
];

const INCOME_SYNONYMS: Array<{ category: IncomeCategory; keywords: string[] }> = [
  { category: 'Gaji', keywords: ['gaji', 'salary', 'payroll', 'upah'] },
  {
    category: 'Bonus & Hadiah',
    keywords: ['bonus & hadiah', 'bonus', 'hadiah', 'thr', 'insentif', 'cashback', 'gift'],
  },
  { category: 'Freelance', keywords: ['freelance', 'proyek', 'project', 'side job', 'komisi'] },
  {
    category: 'Investasi',
    keywords: ['investasi', 'dividen', 'bunga', 'profit', 'saham', 'reksadana', 'crypto'],
  },
];

export function normalizeExpenseCategory(raw?: string | null): ExpenseCategory {
  if (!raw || typeof raw !== 'string') return 'Lainnya';
  const trimmed = raw.trim();
  if (!trimmed) return 'Lainnya';

  const lower = trimmed.toLowerCase();
  const exact = EXPENSE_CATEGORIES.find((c) => c.toLowerCase() === lower);
  if (exact) return exact;

  for (const entry of EXPENSE_SYNONYMS) {
    for (const kw of entry.keywords) {
      if (lower === kw || lower.includes(kw)) {
        return entry.category;
      }
    }
  }

  return 'Lainnya';
}

export function normalizeIncomeCategory(raw?: string | null): IncomeCategory {
  if (!raw || typeof raw !== 'string') return 'Lainnya';
  const trimmed = raw.trim();
  if (!trimmed) return 'Lainnya';

  const lower = trimmed.toLowerCase();
  const exact = INCOME_CATEGORIES.find((c) => c.toLowerCase() === lower);
  if (exact) return exact;

  for (const entry of INCOME_SYNONYMS) {
    for (const kw of entry.keywords) {
      if (lower === kw || lower.includes(kw)) {
        return entry.category;
      }
    }
  }

  return 'Lainnya';
}
