-- =============================================================================
-- Seed Dummy Transactions (1 Full Month: 1 Oct 2026 - 31 Oct 2026 WIB) for CSV QA
-- =============================================================================
-- Safe, atomic (BEGIN ... COMMIT), idempotent, and zero-drift:
--   - Auto-detects primary user in public.users (or set v_user_id manually if >1 user).
--   - Auto-detects up to 3 active wallets (is_archived = false; NEVER touches archived wallets).
--   - Anti-duplicate guard: aborts if '[DUMMY_CSV_1M]' rows already exist for v_user_id.
--   - Inserts ~121 active + 3 soft-deleted realistic transactions across all 31 days
--     (1 Oct 2026 - 31 Oct 2026 WIB / +07:00), covering income, recurring bills,
--     daily expenses, weekend lifestyle, transfers + admin fees, talangan & pelunasan,
--     positive & negative adjustments, CSV quotes/commas, 4 CSV formula-injection
--     payloads, WIB late-night boundary (31 Oct 23:50 WIB), and soft-deleted rows.
--   - Recomputes wallets.current_balance using initial_balance + compute_wallet_ledger_net()
--     and enforces check_ledger_integrity_for_user() drift = 0 before COMMIT.
-- =============================================================================

BEGIN;

DO $$
DECLARE
  -- Opsional: isi UUID user spesifik jika public.users memiliki > 1 baris.
  -- Jika NULL, skrip otomatis memilih user pertama berdasarkan created_at ASC.
  v_user_id UUID := NULL;

  v_wallet_1 UUID := NULL; -- Dompet utama (Bank)
  v_wallet_2 UUID := NULL; -- Dompet kedua (E-Wallet), fallback ke v_wallet_1 untuk non-transfer
  v_wallet_3 UUID := NULL; -- Dompet ketiga (Tunai), fallback ke v_wallet_2/v_wallet_1
  v_w2 UUID := NULL;
  v_w3 UUID := NULL;

  v_cat_income UUID := NULL;
  v_cat_food UUID := NULL;
  v_cat_transport UUID := NULL;
  v_cat_shopping UUID := NULL;
  v_cat_bills UUID := NULL;
  v_cat_ent UUID := NULL;
  v_cat_other UUID := NULL;

  v_existing_dummy_count INT := 0;
  v_active_inserted INT := 0;
  v_deleted_inserted INT := 0;
  v_drift_count INT := 0;
  v_wallet_rec RECORD;
  v_row RECORD;
BEGIN
  -- 1. Resolusi user utama
  IF v_user_id IS NULL THEN
    SELECT id INTO v_user_id
    FROM public.users
    ORDER BY created_at ASC, id ASC
    LIMIT 1;
  END IF;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Tidak ada user ditemukan di public.users. Pastikan akun sudah dibuat.';
  END IF;

  PERFORM 1 FROM public.users WHERE id = v_user_id FOR UPDATE;

  -- 2. Proteksi Anti-Duplikat
  SELECT COUNT(*)::INT INTO v_existing_dummy_count
  FROM public.transactions
  WHERE user_id = v_user_id
    AND description LIKE '%[DUMMY_CSV_1M]%';

  IF v_existing_dummy_count > 0 THEN
    RAISE EXCEPTION 'Data dummy [DUMMY_CSV_1M] sudah ada (% baris) untuk user %. Jalankan cleanup_dummy_csv_1month.sql terlebih dahulu.',
      v_existing_dummy_count, v_user_id;
  END IF;

  -- 3. Resolusi hingga 3 dompet AKTIF (is_archived = false)
  SELECT id INTO v_wallet_1
  FROM public.wallets
  WHERE user_id = v_user_id AND is_archived = false
  ORDER BY created_at ASC, id ASC
  LIMIT 1;

  IF v_wallet_1 IS NULL THEN
    RAISE EXCEPTION 'User % tidak memiliki dompet aktif (is_archived = false).', v_user_id;
  END IF;

  SELECT id INTO v_wallet_2
  FROM public.wallets
  WHERE user_id = v_user_id AND is_archived = false AND id <> v_wallet_1
  ORDER BY created_at ASC, id ASC
  LIMIT 1;

  IF v_wallet_2 IS NOT NULL THEN
    SELECT id INTO v_wallet_3
    FROM public.wallets
    WHERE user_id = v_user_id AND is_archived = false AND id NOT IN (v_wallet_1, v_wallet_2)
    ORDER BY created_at ASC, id ASC
    LIMIT 1;
  END IF;

  v_w2 := COALESCE(v_wallet_2, v_wallet_1);
  v_w3 := COALESCE(v_wallet_3, v_w2, v_wallet_1);

  -- 4. Resolusi kategori dinamis dari public.categories
  SELECT id INTO v_cat_income
  FROM public.categories
  WHERE type = 'income' AND (user_id IS NULL OR user_id = v_user_id)
  ORDER BY CASE WHEN slug IN ('gaji', 'salary', 'freelance', 'lainnya-in', 'lainnya') THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  SELECT id INTO v_cat_other
  FROM public.categories
  WHERE type = 'expense' AND (user_id IS NULL OR user_id = v_user_id)
  ORDER BY CASE WHEN slug IN ('lainnya', 'other', 'lain-lain') THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  SELECT id INTO v_cat_food
  FROM public.categories
  WHERE type = 'expense' AND (user_id IS NULL OR user_id = v_user_id)
  ORDER BY CASE WHEN slug IN ('makanan', 'makanan-minuman', 'food', 'kuliner') THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  SELECT id INTO v_cat_transport
  FROM public.categories
  WHERE type = 'expense' AND (user_id IS NULL OR user_id = v_user_id)
  ORDER BY CASE WHEN slug IN ('transportasi', 'transport', 'bensin') THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  SELECT id INTO v_cat_shopping
  FROM public.categories
  WHERE type = 'expense' AND (user_id IS NULL OR user_id = v_user_id)
  ORDER BY CASE WHEN slug IN ('belanja', 'shopping', 'kebutuhan') THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  SELECT id INTO v_cat_bills
  FROM public.categories
  WHERE type = 'expense' AND (user_id IS NULL OR user_id = v_user_id)
  ORDER BY CASE WHEN slug IN ('tagihan', 'utilitas', 'bills', 'listrik') THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  SELECT id INTO v_cat_ent
  FROM public.categories
  WHERE type = 'expense' AND (user_id IS NULL OR user_id = v_user_id)
  ORDER BY CASE WHEN slug IN ('hiburan', 'entertainment', 'lifestyle') THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1;

  v_cat_food := COALESCE(v_cat_food, v_cat_other);
  v_cat_transport := COALESCE(v_cat_transport, v_cat_other);
  v_cat_shopping := COALESCE(v_cat_shopping, v_cat_other);
  v_cat_bills := COALESCE(v_cat_bills, v_cat_other);
  v_cat_ent := COALESCE(v_cat_ent, v_cat_other);

  IF v_cat_income IS NULL OR v_cat_other IS NULL THEN
    RAISE EXCEPTION 'Kategori sistem/user tidak lengkap (income=%, expense=%).', v_cat_income, v_cat_other;
  END IF;

  -- ===========================================================================
  -- 5A. PEMASUKAN (4 transaksi), TAGIHAN BULANAN (7 transaksi), HARIAN TGL 1-31
  --     OKT (75 transaksi), AKHIR PEKAN (10 transaksi), TALANGAN & PELUNASAN (6),
  --     ADJUSTMENT (3), DAN EDGE CASES CSV (6) = 111 transaksi non-transfer aktif
  -- ===========================================================================
  FOR v_row IN
    SELECT * FROM (
      VALUES
        -- === a) Pemasukan (4 transaksi) ===
        ('2026-10-01T08:00:00+07:00', 'income',   8500000::BIGINT, NULL::BIGINT, 1, 'income',    '[DUMMY_CSV_1M] Gaji Bulanan Oktober'),
        ('2026-10-12T14:30:00+07:00', 'income',   1750000::BIGINT, NULL::BIGINT, 1, 'income',    '[DUMMY_CSV_1M] Proyek Freelance Web'),
        ('2026-10-20T11:00:00+07:00', 'income',     85000::BIGINT, NULL::BIGINT, 1, 'income',    '[DUMMY_CSV_1M] Cashback & Bunga Tabungan'),
        ('2026-10-27T16:15:00+07:00', 'income',    140000::BIGINT, NULL::BIGINT, 2, 'income',    '[DUMMY_CSV_1M] Refund Pembatalan Pesanan'),

        -- === b) Tagihan & Rutin Bulanan (7 transaksi, tgl 1-10 Okt) ===
        ('2026-10-01T09:15:00+07:00', 'expense',  1850000::BIGINT, NULL::BIGINT, 1, 'bills',     '[DUMMY_CSV_1M] Sewa & Iuran Bulanan'),
        ('2026-10-02T08:30:00+07:00', 'expense',   350000::BIGINT, NULL::BIGINT, 1, 'bills',     '[DUMMY_CSV_1M] Token Listrik PLN'),
        ('2026-10-03T09:00:00+07:00', 'expense',   395000::BIGINT, NULL::BIGINT, 1, 'bills',     '[DUMMY_CSV_1M] Internet Wi-Fi Rumah'),
        ('2026-10-04T10:15:00+07:00', 'expense',   100000::BIGINT, NULL::BIGINT, 2, 'bills',     '[DUMMY_CSV_1M] Paket Data Seluler'),
        ('2026-10-05T11:20:00+07:00', 'expense',   119000::BIGINT, NULL::BIGINT, 2, 'bills',     '[DUMMY_CSV_1M] Langganan Cloud & Musik'),
        ('2026-10-08T17:45:00+07:00', 'expense',    64000::BIGINT, NULL::BIGINT, 3, 'other',     '[DUMMY_CSV_1M] Laundry Kiloan Mingguan'),
        ('2026-10-10T16:40:00+07:00', 'expense',   185000::BIGINT, NULL::BIGINT, 2, 'shopping',  '[DUMMY_CSV_1M] Kebutuhan Kebersihan & Skincare'),

        -- === c) Pengeluaran Harian Penuh Tgl 1-31 Okt 2026 (75 transaksi) ===
        -- Tgl 1 Okt
        ('2026-10-01T12:15:00+07:00', 'expense',    32000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Makan Siang Warteg Bahari'),
        ('2026-10-01T17:30:00+07:00', 'expense',    24000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Kopi Susu Gula Aren'),
        -- Tgl 2 Okt
        ('2026-10-02T07:45:00+07:00', 'expense',    18000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Sarapan Bubur Ayam'),
        ('2026-10-02T12:40:00+07:00', 'expense',    42000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Nasi Padang Rendang'),
        ('2026-10-02T19:45:00+07:00', 'expense',    50000::BIGINT, NULL::BIGINT, 3, 'transport', '[DUMMY_CSV_1M] Isi Bensin Pertalite'),
        -- Tgl 3 Okt
        ('2026-10-03T08:15:00+07:00', 'expense',    22000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Roti Bakar & Teh Hangat'),
        ('2026-10-03T13:10:00+07:00', 'expense',    68000::BIGINT, NULL::BIGINT, 2, 'shopping',  '[DUMMY_CSV_1M] Belanja Minimarket Air & Snack'),
        -- Tgl 4 Okt
        ('2026-10-04T08:40:00+07:00', 'expense',    28000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Lontong Sayur Pagi'),
        ('2026-10-04T18:10:00+07:00', 'expense',    35000::BIGINT, NULL::BIGINT, 2, 'transport', '[DUMMY_CSV_1M] Ojol Pulang Kampung'),
        -- Tgl 5 Okt
        ('2026-10-05T07:50:00+07:00', 'expense',    15000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Gorengan & Kopi Pagi'),
        ('2026-10-05T12:30:00+07:00', 'expense',    38000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Ayam Geprek Sambal Matah'),
        ('2026-10-05T20:15:00+07:00', 'expense',    45000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Nasi Goreng Kambing'),
        -- Tgl 6 Okt
        ('2026-10-06T08:20:00+07:00', 'expense',    26000::BIGINT, NULL::BIGINT, 2, 'transport', '[DUMMY_CSV_1M] Ojol Berangkat Kantor'),
        ('2026-10-06T12:45:00+07:00', 'expense',    44000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Soto Betawi Daging'),
        ('2026-10-06T18:20:00+07:00', 'expense',    12000::BIGINT, NULL::BIGINT, 3, 'transport', '[DUMMY_CSV_1M] Parkir & Tol'),
        -- Tgl 7 Okt
        ('2026-10-07T08:05:00+07:00', 'expense',    20000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Nasi Uduk Pagi'),
        ('2026-10-07T13:05:00+07:00', 'expense',    55000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Mie Ayam Bakso Spesial'),
        ('2026-10-07T20:40:00+07:00', 'expense',    72000::BIGINT, NULL::BIGINT, 1, 'other',     '[DUMMY_CSV_1M] Obat Vitamin di Apotek'),
        -- Tgl 8 Okt
        ('2026-10-08T08:30:00+07:00', 'expense',    25000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Americano Dingin'),
        ('2026-10-08T12:25:00+07:00', 'expense',    39000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Pecel Lele Lamongan'),
        -- Tgl 9 Okt
        ('2026-10-09T09:10:00+07:00', 'expense',    19000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Kue Basah & Teh Tarik'),
        ('2026-10-09T12:50:00+07:00', 'expense',    48000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Rice Bowl Chicken Teriyaki'),
        ('2026-10-09T21:00:00+07:00', 'expense',    60000::BIGINT, NULL::BIGINT, 3, 'transport', '[DUMMY_CSV_1M] Isi Bensin Motor'),
        -- Tgl 10 Okt
        ('2026-10-10T08:45:00+07:00', 'expense',    30000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Kupat Tahu Bandung'),
        ('2026-10-10T12:20:00+07:00', 'expense',    52000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Sate Ayam Madura'),
        -- Tgl 11 Okt
        ('2026-10-11T09:00:00+07:00', 'expense',    27000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Croissant & Matcha'),
        ('2026-10-11T19:30:00+07:00', 'expense',    85000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Ramen Kuah Kaldu'),
        -- Tgl 12 Okt
        ('2026-10-12T08:10:00+07:00', 'expense',    24000::BIGINT, NULL::BIGINT, 2, 'transport', '[DUMMY_CSV_1M] Ojol ke Stasiun'),
        ('2026-10-12T12:35:00+07:00', 'expense',    41000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Gudeg Jogja Komplit'),
        ('2026-10-12T20:05:00+07:00', 'expense',    33000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Martabak Telor Mini'),
        -- Tgl 13 Okt
        ('2026-10-13T07:55:00+07:00', 'expense',    16000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Nasi Kuning Pagi'),
        ('2026-10-13T12:40:00+07:00', 'expense',    46000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Rawon Daging Surabaya'),
        -- Tgl 14 Okt
        ('2026-10-14T08:25:00+07:00', 'expense',    28000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Kopi Kenangan Mantan'),
        ('2026-10-14T17:15:00+07:00', 'expense',    55000::BIGINT, NULL::BIGINT, 3, 'shopping',  '[DUMMY_CSV_1M] Beli Galon & Deterjen'),
        ('2026-10-14T20:30:00+07:00', 'expense',    36000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Bakmi Jawa Goreng'),
        -- Tgl 15 Okt
        ('2026-10-15T08:00:00+07:00', 'expense',    22000::BIGINT, NULL::BIGINT, 2, 'transport', '[DUMMY_CSV_1M] Saldo KRL & Busway'),
        ('2026-10-15T19:40:00+07:00', 'expense',    94000::BIGINT, NULL::BIGINT, 1, 'shopping',  '[DUMMY_CSV_1M] Belanja Buah & Sayur Supermarket'),
        -- Tgl 16 Okt
        ('2026-10-16T08:35:00+07:00', 'expense',    17000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Siomay Bandung'),
        ('2026-10-16T12:55:00+07:00', 'expense',    43000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Bebek Goreng Kremes'),
        -- Tgl 17 Okt
        ('2026-10-17T09:20:00+07:00', 'expense',    31000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Dimsum Kukus Pagi'),
        ('2026-10-17T16:50:00+07:00', 'expense',    29000::BIGINT, NULL::BIGINT, 2, 'transport', '[DUMMY_CSV_1M] Ojol Sore'),
        -- Tgl 18 Okt
        ('2026-10-18T08:50:00+07:00', 'expense',    25000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Soto Ayam Lamongan'),
        ('2026-10-18T20:10:00+07:00', 'expense',    78000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Pizza Slice & Soda'),
        -- Tgl 19 Okt
        ('2026-10-19T07:40:00+07:00', 'expense',    18000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Roti Gandum & Susu'),
        ('2026-10-19T12:30:00+07:00', 'expense',    37000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Gado-Gado Siram'),
        ('2026-10-19T18:10:00+07:00', 'expense',     5000::BIGINT, NULL::BIGINT, 3, 'transport', '[DUMMY_CSV_1M] Parkir Minimarket'),
        -- Tgl 20 Okt
        ('2026-10-20T08:15:00+07:00', 'expense',    23000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Oat Latte Pagi'),
        ('2026-10-20T12:45:00+07:00', 'expense',    49000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Beef Bowl Yakiniku'),
        -- Tgl 21 Okt
        ('2026-10-21T08:30:00+07:00', 'expense',    21000::BIGINT, NULL::BIGINT, 3, 'transport', '[DUMMY_CSV_1M] Ojol Pagi'),
        ('2026-10-21T12:20:00+07:00', 'expense',    34000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Ketoprak Telor'),
        -- Tgl 22 Okt
        ('2026-10-22T07:50:00+07:00', 'expense',    16000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Kue Putu & Kopi Tubruk'),
        ('2026-10-22T12:40:00+07:00', 'expense',    45000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Ayam Bakar Taliwang'),
        -- Tgl 23 Okt
        ('2026-10-23T08:20:00+07:00', 'expense',    55000::BIGINT, NULL::BIGINT, 3, 'transport', '[DUMMY_CSV_1M] Isi Bensin Pertamax'),
        ('2026-10-23T13:00:00+07:00', 'expense',    42000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Pempek Kapal Selam'),
        ('2026-10-23T20:20:00+07:00', 'expense',    62000::BIGINT, NULL::BIGINT, 1, 'shopping',  '[DUMMY_CSV_1M] Alat Tulis & Kertas'),
        -- Tgl 24 Okt
        ('2026-10-24T09:10:00+07:00', 'expense',    29000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Bubur Kacang Hijau'),
        ('2026-10-24T17:30:00+07:00', 'expense',    40000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Boba Brown Sugar'),
        -- Tgl 25 Okt
        ('2026-10-25T08:45:00+07:00', 'expense',    35000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Laksa Ayam'),
        ('2026-10-25T19:50:00+07:00', 'expense',   115000::BIGINT, NULL::BIGINT, 1, 'food',      '[DUMMY_CSV_1M] Steak Ayam & Kentang'),
        -- Tgl 26 Okt
        ('2026-10-26T08:05:00+07:00', 'expense',    24000::BIGINT, NULL::BIGINT, 2, 'transport', '[DUMMY_CSV_1M] Ojol Kantor Pagi'),
        ('2026-10-26T12:35:00+07:00', 'expense',    39000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Nasi Campur Bali'),
        -- Tgl 27 Okt
        ('2026-10-27T08:25:00+07:00', 'expense',    20000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Toast & Telur Rebus'),
        ('2026-10-27T12:50:00+07:00', 'expense',    54000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Katsu Curry Rice'),
        ('2026-10-27T21:15:00+07:00', 'expense',    28000::BIGINT, NULL::BIGINT, 3, 'other',     '[DUMMY_CSV_1M] Potong Rambut Barbershop'),
        -- Tgl 28 Okt
        ('2026-10-28T08:10:00+07:00', 'expense',    18000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Nasi Pecel Madiun'),
        ('2026-10-28T13:15:00+07:00', 'expense',    47000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Tom Yum Seafood'),
        -- Tgl 29 Okt
        ('2026-10-29T08:30:00+07:00', 'expense',    25000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Cappuccino Panas'),
        ('2026-10-29T12:25:00+07:00', 'expense',    36000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Tongseng Sapi'),
        ('2026-10-29T17:45:00+07:00', 'expense',   125000::BIGINT, NULL::BIGINT, 1, 'transport', '[DUMMY_CSV_1M] Ganti Oli & Servis Ringan'),
        -- Tgl 30 Okt
        ('2026-10-30T08:00:00+07:00', 'expense',    19000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Batagor Kuah'),
        ('2026-10-30T12:40:00+07:00', 'expense',    51000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Ayam Panggang Madu'),
        ('2026-10-30T20:10:00+07:00', 'expense',    89000::BIGINT, NULL::BIGINT, 2, 'shopping',  '[DUMMY_CSV_1M] Belanja Kebutuhan Bulanan Tambahan'),
        -- Tgl 31 Okt
        ('2026-10-31T08:40:00+07:00', 'expense',    26000::BIGINT, NULL::BIGINT, 3, 'food',      '[DUMMY_CSV_1M] Nasi Lemak Komplit'),
        ('2026-10-31T13:10:00+07:00', 'expense',    58000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Ramen Spicy Miso'),
        ('2026-10-31T17:20:00+07:00', 'expense',    32000::BIGINT, NULL::BIGINT, 2, 'transport', '[DUMMY_CSV_1M] Ojol Sore Akhir Bulan'),

        -- === d) Belanja & Lifestyle Akhir Pekan (10 transaksi: tgl 3-4, 10-11, 17-18, 24-25, 31 Okt) ===
        ('2026-10-03T19:45:00+07:00', 'expense',   120000::BIGINT, NULL::BIGINT, 2, 'ent',       '[DUMMY_CSV_1M] Nonton Bioskop & Popcorn'),
        ('2026-10-04T13:30:00+07:00', 'expense',   215000::BIGINT, NULL::BIGINT, 1, 'food',      '[DUMMY_CSV_1M] Makan Bareng Keluarga'),
        ('2026-10-10T14:20:00+07:00', 'expense',   485000::BIGINT, NULL::BIGINT, 1, 'shopping',  '[DUMMY_CSV_1M] Beli Sepatu Lari Diskon'),
        ('2026-10-11T16:30:00+07:00', 'expense',    95000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Ngopi Akhir Pekan'),
        ('2026-10-17T15:10:00+07:00', 'expense',   165000::BIGINT, NULL::BIGINT, 1, 'shopping',  '[DUMMY_CSV_1M] Buku Teknis & Notebook'),
        ('2026-10-18T13:45:00+07:00', 'expense',   240000::BIGINT, NULL::BIGINT, 1, 'food',      '[DUMMY_CSV_1M] Makan Siang Grill Bersama Teman'),
        ('2026-10-24T20:00:00+07:00', 'expense',   145000::BIGINT, NULL::BIGINT, 2, 'ent',       '[DUMMY_CSV_1M] Tiket Konser Akustik Lokal'),
        ('2026-10-25T14:15:00+07:00', 'expense',   320000::BIGINT, NULL::BIGINT, 1, 'shopping',  '[DUMMY_CSV_1M] Kemeja Kerja Katun'),
        ('2026-10-31T15:40:00+07:00', 'expense',   175000::BIGINT, NULL::BIGINT, 1, 'shopping',  '[DUMMY_CSV_1M] Aksesoris Meja Kerja'),
        ('2026-10-31T20:15:00+07:00', 'expense',   280000::BIGINT, NULL::BIGINT, 1, 'food',      '[DUMMY_CSV_1M] Dinner Akhir Bulan'),

        -- === f) Talangan & Pelunasan (3 pasang = 6 transaksi) ===
        ('2026-10-05T13:15:00+07:00', 'talangan',  180000::BIGINT, NULL::BIGINT, 1, 'food',      '[DUMMY_CSV_1M] Talangan Makan Siang Kantor'),
        ('2026-10-07T16:30:00+07:00', 'pelunasan', 180000::BIGINT, NULL::BIGINT, 1, 'other',     '[DUMMY_CSV_1M] Pelunasan Makan Siang Kantor'),
        ('2026-10-14T19:30:00+07:00', 'talangan',  120000::BIGINT, NULL::BIGINT, 2, 'ent',       '[DUMMY_CSV_1M] Talangan Tiket Bioskop'),
        ('2026-10-17T12:15:00+07:00', 'pelunasan', 120000::BIGINT, NULL::BIGINT, 2, 'other',     '[DUMMY_CSV_1M] Pelunasan Tiket Bioskop'),
        ('2026-10-22T20:00:00+07:00', 'talangan',  210000::BIGINT, NULL::BIGINT, 1, 'food',      '[DUMMY_CSV_1M] Talangan Patungan Nongkrong'),
        ('2026-10-26T15:20:00+07:00', 'pelunasan', 210000::BIGINT, NULL::BIGINT, 1, 'other',     '[DUMMY_CSV_1M] Pelunasan Patungan Nongkrong'),

        -- === g) Penyesuaian Saldo / Adjustment (3 transaksi) ===
        ('2026-10-09T17:00:00+07:00', 'adjustment', 15000::BIGINT,  15000::BIGINT, 1, 'other',   '[DUMMY_CSV_1M] Penyesuaian Saldo Positif'),
        ('2026-10-19T19:15:00+07:00', 'adjustment',  8500::BIGINT,  -8500::BIGINT, 2, 'other',   '[DUMMY_CSV_1M] Penyesuaian Selisih Receh'),
        ('2026-10-30T18:30:00+07:00', 'adjustment',  5000::BIGINT,   5000::BIGINT, 3, 'other',   '[DUMMY_CSV_1M] Penyesuaian Pembulatan Kas'),

        -- === h) Edge Cases Pengujian CSV (6 transaksi aktif) ===
        ('2026-10-11T12:30:00+07:00', 'expense',    45000::BIGINT, NULL::BIGINT, 1, 'shopping',  '=SUM(A1:A10) [DUMMY_CSV_1M] Kabel Charger USB-C'),
        ('2026-10-15T12:45:00+07:00', 'expense',    65000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Makan siang, "Ayam Bakar Madu" & Es Teh'),
        ('2026-10-16T10:10:00+07:00', 'expense',    28000::BIGINT, NULL::BIGINT, 2, 'food',      '+PromoCashback [DUMMY_CSV_1M] Kopi Susu'),
        ('2026-10-21T16:45:00+07:00', 'expense',    58000::BIGINT, NULL::BIGINT, 3, 'shopping',  '-DiskonMember [DUMMY_CSV_1M] Belanja Minimarket'),
        ('2026-10-26T17:05:00+07:00', 'expense',    24000::BIGINT, NULL::BIGINT, 2, 'food',      '@merchant_test [DUMMY_CSV_1M] Jajan Sore'),
        ('2026-10-31T23:50:00+07:00', 'expense',    52000::BIGINT, NULL::BIGINT, 2, 'food',      '[DUMMY_CSV_1M] Camilan Malam Batas WIB Oktober')
    ) AS t(ts_iso, tx_type, amt, s_delta, w_slot, cat_slot, descr)
  LOOP
    INSERT INTO public.transactions (
      user_id,
      wallet_id,
      category_id,
      type,
      amount,
      signed_delta,
      description,
      source,
      transaction_date
    ) VALUES (
      v_user_id,
      CASE v_row.w_slot
        WHEN 1 THEN v_wallet_1
        WHEN 2 THEN v_w2
        ELSE v_w3
      END,
      CASE v_row.cat_slot
        WHEN 'income'    THEN v_cat_income
        WHEN 'food'      THEN v_cat_food
        WHEN 'transport' THEN v_cat_transport
        WHEN 'shopping'  THEN v_cat_shopping
        WHEN 'bills'     THEN v_cat_bills
        WHEN 'ent'       THEN v_cat_ent
        ELSE v_cat_other
      END,
      v_row.tx_type,
      v_row.amt,
      v_row.s_delta,
      v_row.descr,
      'web',
      v_row.ts_iso::TIMESTAMPTZ
    );
    v_active_inserted := v_active_inserted + 1;
  END LOOP;

  -- ===========================================================================
  -- 5B. TRANSFER ANTAR DOMPET + BIAYA ADMIN (6 transfer + 4 admin fee = 10)
  -- ===========================================================================
  IF v_wallet_2 IS NOT NULL THEN
    FOR v_row IN
      SELECT * FROM (
        VALUES
          ('2026-10-02T10:00:00+07:00', 1500000::BIGINT, 2, 2500::BIGINT, '[DUMMY_CSV_1M] Topup Dompet Kedua Awal Bulan'),
          ('2026-10-07T09:30:00+07:00',  500000::BIGINT, 3,    0::BIGINT, '[DUMMY_CSV_1M] Tarik Tunai Mingguan'),
          ('2026-10-13T15:00:00+07:00', 1000000::BIGINT, 2, 2500::BIGINT, '[DUMMY_CSV_1M] Topup E-Wallet Tengah Bulan'),
          ('2026-10-18T11:30:00+07:00',  400000::BIGINT, 3, 6500::BIGINT, '[DUMMY_CSV_1M] Siapkan Uang Tunai Akhir Pekan'),
          ('2026-10-23T14:00:00+07:00',  750000::BIGINT, 2,    0::BIGINT, '[DUMMY_CSV_1M] Tambah Saldo Dompet Kedua'),
          ('2026-10-28T10:20:00+07:00',  300000::BIGINT, 3, 2500::BIGINT, '[DUMMY_CSV_1M] Topup Kas Akhir Bulan')
      ) AS tr(ts_iso, amt, target_slot, fee_amt, descr)
    LOOP
      INSERT INTO public.transactions (
        user_id, wallet_id, target_wallet_id, to_wallet_id, category_id, type, amount, description, source, transaction_date
      ) VALUES (
        v_user_id,
        v_wallet_1,
        CASE WHEN v_row.target_slot = 3 THEN v_w3 ELSE v_w2 END,
        CASE WHEN v_row.target_slot = 3 THEN v_w3 ELSE v_w2 END,
        v_cat_other,
        'transfer',
        v_row.amt,
        v_row.descr,
        'web',
        v_row.ts_iso::TIMESTAMPTZ
      );
      v_active_inserted := v_active_inserted + 1;

      IF v_row.fee_amt > 0 THEN
        INSERT INTO public.transactions (
          user_id, wallet_id, category_id, type, amount, description, source, transaction_date
        ) VALUES (
          v_user_id,
          v_wallet_1,
          v_cat_bills,
          'expense',
          v_row.fee_amt,
          '[DUMMY_CSV_1M] Biaya Admin Transfer',
          'web',
          v_row.ts_iso::TIMESTAMPTZ
        );
        v_active_inserted := v_active_inserted + 1;
      END IF;
    END LOOP;
  ELSE
    RAISE NOTICE 'User hanya memiliki 1 dompet aktif; 6 transaksi transfer + biaya admin dilewati dengan aman.';
  END IF;

  -- ===========================================================================
  -- 5C. 3 TRANSAKSI SOFT-DELETED (Wajib tidak muncul di CSV & tidak ubah saldo)
  -- ===========================================================================
  INSERT INTO public.transactions (
    user_id, wallet_id, category_id, type, amount, description, source, transaction_date, deleted_at
  ) VALUES
    (v_user_id, v_wallet_1, v_cat_food,     'expense',  99000, '[DUMMY_CSV_1M] TRANSAKSI BATAL HARUS HILANG DI CSV', 'web', '2026-10-06T14:00:00+07:00'::TIMESTAMPTZ, now()),
    (v_user_id, v_w2,       v_cat_shopping, 'expense', 250000, '[DUMMY_CSV_1M] TRANSAKSI BATAL HARUS HILANG DI CSV', 'web', '2026-10-16T18:00:00+07:00'::TIMESTAMPTZ, now()),
    (v_user_id, v_wallet_1, v_cat_other,    'expense', 175000, '[DUMMY_CSV_1M] TRANSAKSI BATAL HARUS HILANG DI CSV', 'web', '2026-10-29T11:30:00+07:00'::TIMESTAMPTZ, now());
  v_deleted_inserted := 3;

  -- ===========================================================================
  -- 6. Sinkronisasi Saldo Dompet Aktif & Self-Audit Ledger Wajib (drift = 0)
  -- ===========================================================================
  FOR v_wallet_rec IN
    SELECT id, initial_balance
    FROM public.wallets
    WHERE user_id = v_user_id AND is_archived = false
    FOR UPDATE
  LOOP
    UPDATE public.wallets
    SET current_balance = v_wallet_rec.initial_balance + public.compute_wallet_ledger_net(v_user_id, v_wallet_rec.id)
    WHERE id = v_wallet_rec.id;
  END LOOP;

  SELECT COUNT(*)::INT INTO v_drift_count
  FROM public.check_ledger_integrity_for_user(v_user_id)
  WHERE drift <> 0 OR is_healthy = false;

  IF v_drift_count > 0 THEN
    RAISE EXCEPTION 'SEED_LEDGER_DRIFT_DETECTED: Ditemukan % dompet dengan drift != 0! Seluruh transaksi dibatalkan (ROLLBACK).',
      v_drift_count;
  END IF;

  RAISE NOTICE 'SUKSES: % transaksi aktif + % soft-deleted [DUMMY_CSV_1M] (rentang 2026-10-01 s.d. 2026-10-31 WIB) disisipkan untuk user % (w1=%, w2=%, w3=%). Self-audit ledger: drift = 0 (healthy).',
    v_active_inserted, v_deleted_inserted, v_user_id, v_wallet_1, COALESCE(v_wallet_2::TEXT, 'N/A'), COALESCE(v_wallet_3::TEXT, 'N/A');
END $$;

COMMIT;
