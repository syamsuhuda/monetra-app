import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import { signAuthToken } from '../services/authService';
import type { Env } from '../types/env';
import { escapeCsvCell, generateTransactionsCsv } from './csvExport';
import { getWibYearRange } from './wibDate';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const AUTH_SECRET = 'test-csv-export-secret-12345';
const USER_ID = 'user-uuid-csv';

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_AUTH_SECRET: AUTH_SECRET,
  APP_USER_ID: USER_ID,
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

describe('getWibYearRange', () => {
  it('returns exact WIB (+07:00) UTC bounds for valid years including leap years', () => {
    expect(getWibYearRange('2024')).toEqual({
      year: '2024',
      startIso: '2023-12-31T17:00:00.000Z',
      endExclusiveIso: '2024-12-31T17:00:00.000Z',
    });
    expect(getWibYearRange('2026')).toEqual({
      year: '2026',
      startIso: '2025-12-31T17:00:00.000Z',
      endExclusiveIso: '2026-12-31T17:00:00.000Z',
    });
  });

  it('rejects malformed or out-of-range years', () => {
    expect(() => getWibYearRange('202')).toThrow();
    expect(() => getWibYearRange('1999')).toThrow();
    expect(() => getWibYearRange('2101')).toThrow();
    expect(() => getWibYearRange('2026-11')).toThrow();
  });
});

describe('csvExport (RFC 4180, BOM, Formula Injection & Summary)', () => {
  it('escapes newlines, delimiters, quotes, and formula injection prefixes safely', () => {
    expect(escapeCsvCell('=SUM(A1:A2)', ',')).toBe("'=SUM(A1:A2)");
    expect(escapeCsvCell('+cmd|calc', ',')).toBe("'+cmd|calc");
    expect(escapeCsvCell('-100', ',')).toBe("'-100");
    expect(escapeCsvCell('@evil', ',')).toBe("'@evil");
    expect(escapeCsvCell('Baris 1\r\nBaris 2', ',')).toBe('Baris 1 Baris 2');
    expect(escapeCsvCell('Kopi, "Susu"', ',')).toBe('"Kopi, ""Susu"""');
    expect(escapeCsvCell(50000, ',', true)).toBe('50000');
  });

  it('generates UTF-8 BOM CSV with separated income/expense/other columns and accurate summary', () => {
    const csv = generateTransactionsCsv({
      periodLabel: 'November 2026',
      delimiter: ';',
      rows: [
        {
          date: '2026-11-01',
          timeWib: '09:00',
          type: 'income',
          description: 'Gaji\nBulanan',
          categoryName: 'Gaji',
          walletName: 'BCA',
          amount: 5000000,
        },
        {
          date: '2026-11-02',
          timeWib: '12:30',
          type: 'expense',
          description: '=Makan;Siang',
          categoryName: 'Makanan & Minuman',
          walletName: 'GoPay',
          amount: 45000,
        },
        {
          date: '2026-11-03',
          timeWib: '15:10',
          type: 'transfer',
          description: 'Topup GoPay',
          categoryName: 'Transfer',
          walletName: 'BCA',
          toWalletName: 'GoPay',
          amount: 200000,
        },
      ],
    });

    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).trimEnd().split('\r\n');

    expect(lines[0]).toBe(
      'Tanggal;Jam (WIB);Jenis;Deskripsi;Kategori;Dompet;Uang Masuk (Rp);Uang Keluar (Rp);Nominal Lainnya (Rp)'
    );
    expect(lines[1]).toBe('2026-11-01;09:00;Uang Masuk;Gaji Bulanan;Gaji;BCA;5000000;;');
    expect(lines[2]).toBe(
      '2026-11-02;12:30;Uang Keluar;"\'=Makan;Siang";Makanan & Minuman;GoPay;;45000;'
    );
    expect(lines[3]).toBe(
      '2026-11-03;15:10;Pindah Saldo;Topup GoPay;Transfer;BCA -> GoPay;;;200000'
    );

    expect(lines[4]).toBe('');
    expect(lines[5]).toBe('RINGKASAN PERIODE;November 2026');
    expect(lines[6]).toBe('Total Uang Masuk (Rp);5000000');
    expect(lines[7]).toBe('Total Uang Keluar (Rp);45000');
    expect(lines[8]).toBe('Selisih (Rp);4955000');
    expect(lines[9]).toBe('Jumlah Catatan;3');
  });
});

describe('GET /api/v1/web/export/csv', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 400 for invalid scope, period, or delimiter', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID, Date.now(), 3600, 1);

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { pin_hash: null, token_version: 1 },
                  error: null,
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    } as never);

    const badScope = await app.request(
      '/api/v1/web/export/csv?scope=weekly&period=2026-11',
      { headers: { Authorization: `Bearer ${token}` } },
      TEST_ENV
    );
    expect(badScope.status).toBe(400);

    const badPeriod = await app.request(
      '/api/v1/web/export/csv?scope=monthly&period=2026-13',
      { headers: { Authorization: `Bearer ${token}` } },
      TEST_ENV
    );
    expect(badPeriod.status).toBe(400);

    const badDelimiter = await app.request(
      '/api/v1/web/export/csv?scope=yearly&period=2026&delimiter=tab',
      { headers: { Authorization: `Bearer ${token}` } },
      TEST_ENV
    );
    expect(badDelimiter.status).toBe(400);
  });

  it('paginates across >1000 rows without truncation and sets CSV download headers', async () => {
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID, Date.now(), 3600, 1);

    const allRows = Array.from({ length: 1250 }, (_, idx) => ({
      id: `tx-${idx + 1}`,
      wallet_id: 'w-bca',
      category_id: 'c-food',
      type: idx % 2 === 0 ? 'expense' : 'income',
      amount: 10000,
      description: `Item ${idx + 1}`,
      transaction_date: '2026-11-10T05:00:00.000Z',
      created_at: '2026-11-10T05:00:00.000Z',
    }));

    const rangeCalls: Array<[number, number]> = [];

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { pin_hash: null, token_version: 1 },
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'users') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: USER_ID,
                    phone_number: '628123',
                    default_wallet_id: 'w-bca',
                    currency: 'IDR',
                    timezone: 'Asia/Jakarta',
                  },
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'wallets') {
          const walletData = [
            {
              id: 'w-bca',
              user_id: USER_ID,
              name: 'BCA',
              slug: 'bca',
              type: 'bank',
              initial_balance: 0,
              current_balance: 0,
              is_archived: false,
            },
          ];
          const walletChain = {
            eq: () => walletChain,
            order: async () => ({
              data: walletData,
              error: null,
            }),
          };
          return {
            select: () => walletChain,
          };
        }
        if (table === 'categories') {
          return {
            select: () => ({
              or: async () => ({
                data: [{ id: 'c-food', name: 'Makanan & Minuman' }],
                error: null,
              }),
            }),
          };
        }
        if (table === 'transactions') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({
                  gte: () => ({
                    lt: () => ({
                      order: () => ({
                        order: () => ({
                          range: async (from: number, to: number) => {
                            rangeCalls.push([from, to]);
                            return {
                              data: allRows.slice(from, to + 1),
                              error: null,
                            };
                          },
                        }),
                      }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    } as never);

    const res = await app.request(
      '/api/v1/web/export/csv?scope=monthly&period=2026-11&delimiter=comma',
      { headers: { Authorization: `Bearer ${token}` } },
      TEST_ENV
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe(
      'attachment; filename="Monetra_Laporan_2026-11.csv"'
    );
    expect(res.headers.get('X-Export-Count')).toBe('1250');
    expect(rangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);

    const rawBytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const body = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(rawBytes);
    expect(body.startsWith('\uFEFF')).toBe(true);
    expect(body).toContain('Jumlah Catatan,1250');
    expect(body).toContain('Total Uang Masuk (Rp),6250000');
    expect(body).toContain('Total Uang Keluar (Rp),6250000');
  });

  it('exports negative adjustment with signedDelta, maps Talangan/Pelunasan labels, and preserves archived wallet names', () => {
    const csv = generateTransactionsCsv({
      periodLabel: 'November 2026',
      delimiter: ',',
      rows: [
        {
          date: '2026-11-10',
          timeWib: '10:00',
          type: 'adjustment',
          description: 'Selisih saldo m-banking',
          categoryName: 'Penyesuaian',
          walletName: 'OVO (Diarsipkan)',
          amount: 125000,
          signedDelta: -125000,
        },
        {
          date: '2026-11-11',
          timeWib: '12:00',
          type: 'talangan',
          description: 'Talangan Budi',
          categoryName: 'Talangan',
          walletName: 'BCA',
          amount: 75000,
        },
        {
          date: '2026-11-12',
          timeWib: '18:00',
          type: 'pelunasan',
          description: 'Pelunasan piutang Budi',
          categoryName: 'Pelunasan',
          walletName: 'BCA',
          amount: 75000,
        },
      ],
    });

    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines[1]).toBe(
      '2026-11-10,10:00,Penyesuaian Saldo,Selisih saldo m-banking,Penyesuaian,OVO (Diarsipkan),,,-125000'
    );
    expect(lines[2]).toBe(
      '2026-11-11,12:00,Talangan,Talangan Budi,Talangan,BCA,,,75000'
    );
    expect(lines[3]).toBe(
      '2026-11-12,18:00,Pelunasan,Pelunasan piutang Budi,Pelunasan,BCA,,,75000'
    );
  });
});
