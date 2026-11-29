-- seed.sql
-- Seed default Indonesian categories, deterministic category_rules, and example user/wallets

-- 1. System Expense Categories
INSERT INTO categories (user_id, name, slug, type, icon, color) VALUES
    (NULL, 'Makanan & Minuman', 'makanan', 'expense', '🍔', '#F97316'),
    (NULL, 'Transportasi', 'transport', 'expense', '🛵', '#3B82F6'),
    (NULL, 'Belanja', 'belanja', 'expense', '🛒', '#EC4899'),
    (NULL, 'Tagihan & Kos', 'tagihan', 'expense', '⚡', '#EAB308'),
    (NULL, 'Hiburan', 'hiburan', 'expense', '🎬', '#8B5CF6'),
    (NULL, 'Kesehatan', 'kesehatan', 'expense', '💊', '#10B981'),
    (NULL, 'Pendidikan & Pengembangan', 'pendidikan', 'expense', '📚', '#0EA5E9'),
    (NULL, 'Sosial & Keluarga', 'sosial', 'expense', '🤝', '#F43F5E'),
    (NULL, 'Lainnya', 'lainnya', 'expense', '📌', '#64748B')
ON CONFLICT DO NOTHING;

-- 2. System Income Categories
INSERT INTO categories (user_id, name, slug, type, icon, color) VALUES
    (NULL, 'Gaji', 'gaji', 'income', '💼', '#22C55E'),
    (NULL, 'Bonus & Proyek', 'bonus', 'income', '🎁', '#06B6D4'),
    (NULL, 'Investasi', 'investasi', 'income', '📈', '#6366F1'),
    (NULL, 'Pemasukan Lain', 'lainnya-in', 'income', '💰', '#84CC16')
ON CONFLICT DO NOTHING;

-- 3. System Auto-Categorization Rules (ordered by priority DESC at runtime)
INSERT INTO category_rules (user_id, keyword, category_id, priority)
SELECT NULL, kw.keyword, c.id, kw.priority
FROM (VALUES
    -- Makanan & Minuman (food delivery diberi priority lebih tinggi dari 'grab'/'gojek')
    ('gofood', 'makanan', 'expense', 30),
    ('grabfood', 'makanan', 'expense', 30),
    ('shopeefood', 'makanan', 'expense', 30),
    ('kopi', 'makanan', 'expense', 20),
    ('coffee', 'makanan', 'expense', 20),
    ('cafe', 'makanan', 'expense', 15),
    ('kafe', 'makanan', 'expense', 15),
    ('starbucks', 'makanan', 'expense', 20),
    ('kenangan', 'makanan', 'expense', 20),
    ('janji jiwa', 'makanan', 'expense', 20),
    ('nasi', 'makanan', 'expense', 20),
    ('makan', 'makanan', 'expense', 15),
    ('sarapan', 'makanan', 'expense', 20),
    ('warteg', 'makanan', 'expense', 20),
    ('padang', 'makanan', 'expense', 20),
    ('mie', 'makanan', 'expense', 15),
    ('bakso', 'makanan', 'expense', 20),
    ('soto', 'makanan', 'expense', 20),
    ('sate', 'makanan', 'expense', 20),
    ('ayam', 'makanan', 'expense', 15),
    ('geprek', 'makanan', 'expense', 20),
    ('seblak', 'makanan', 'expense', 20),
    ('martabak', 'makanan', 'expense', 20),
    ('roti', 'makanan', 'expense', 15),
    ('jajan', 'makanan', 'expense', 15),
    ('snack', 'makanan', 'expense', 15),
    ('minum', 'makanan', 'expense', 15),
    ('boba', 'makanan', 'expense', 20),
    ('es teh', 'makanan', 'expense', 20),
    ('jus', 'makanan', 'expense', 15),
    ('galon', 'makanan', 'expense', 20),
    ('aqua', 'makanan', 'expense', 15),
    ('katering', 'makanan', 'expense', 20),

    -- Transportasi
    ('taksi', 'transport', 'expense', 25),
    ('taxi', 'transport', 'expense', 25),
    ('bluebird', 'transport', 'expense', 25),
    ('ojol', 'transport', 'expense', 25),
    ('ojek', 'transport', 'expense', 25),
    ('gojek', 'transport', 'expense', 20),
    ('goride', 'transport', 'expense', 25),
    ('gocar', 'transport', 'expense', 25),
    ('grab', 'transport', 'expense', 15),
    ('grabcar', 'transport', 'expense', 25),
    ('grabbike', 'transport', 'expense', 25),
    ('maxim', 'transport', 'expense', 25),
    ('indrive', 'transport', 'expense', 25),
    ('bensin', 'transport', 'expense', 25),
    ('bbm', 'transport', 'expense', 25),
    ('pertalite', 'transport', 'expense', 25),
    ('pertamax', 'transport', 'expense', 25),
    ('shell', 'transport', 'expense', 20),
    ('parkir', 'transport', 'expense', 25),
    ('e-toll', 'transport', 'expense', 25),
    ('tol', 'transport', 'expense', 20),
    ('kereta', 'transport', 'expense', 25),
    ('kai', 'transport', 'expense', 20),
    ('krl', 'transport', 'expense', 25),
    ('mrt', 'transport', 'expense', 25),
    ('lrt', 'transport', 'expense', 25),
    ('transjakarta', 'transport', 'expense', 25),
    ('bus', 'transport', 'expense', 20),
    ('bis', 'transport', 'expense', 20),
    ('angkot', 'transport', 'expense', 25),
    ('pesawat', 'transport', 'expense', 25),
    ('tiket', 'transport', 'expense', 20),
    ('servis', 'transport', 'expense', 20),
    ('service', 'transport', 'expense', 20),
    ('oli', 'transport', 'expense', 20),
    ('tambal ban', 'transport', 'expense', 25),
    ('cuci motor', 'transport', 'expense', 25),
    ('cuci mobil', 'transport', 'expense', 25),

    -- Belanja
    ('alfamart', 'belanja', 'expense', 25),
    ('indomaret', 'belanja', 'expense', 25),
    ('supermarket', 'belanja', 'expense', 25),
    ('minimarket', 'belanja', 'expense', 25),
    ('superindo', 'belanja', 'expense', 25),
    ('tokopedia', 'belanja', 'expense', 20),
    ('shopee', 'belanja', 'expense', 20),
    ('lazada', 'belanja', 'expense', 20),
    ('blibli', 'belanja', 'expense', 20),
    ('belanja', 'belanja', 'expense', 15),
    ('baju', 'belanja', 'expense', 15),
    ('celana', 'belanja', 'expense', 15),
    ('sepatu', 'belanja', 'expense', 15),
    ('skincare', 'belanja', 'expense', 20),
    ('sabun', 'belanja', 'expense', 20),
    ('shampoo', 'belanja', 'expense', 20),
    ('deterjen', 'belanja', 'expense', 20),
    ('sembako', 'belanja', 'expense', 20),
    ('beras', 'belanja', 'expense', 20),
    ('minyak goreng', 'belanja', 'expense', 25),

    -- Tagihan & Kos
    ('token listrik', 'tagihan', 'expense', 30),
    ('listrik', 'tagihan', 'expense', 25),
    ('pln', 'tagihan', 'expense', 25),
    ('wifi', 'tagihan', 'expense', 25),
    ('internet', 'tagihan', 'expense', 25),
    ('indihome', 'tagihan', 'expense', 25),
    ('biznet', 'tagihan', 'expense', 25),
    ('kos', 'tagihan', 'expense', 20),
    ('kost', 'tagihan', 'expense', 25),
    ('kontrakan', 'tagihan', 'expense', 25),
    ('sewa', 'tagihan', 'expense', 15),
    ('pdam', 'tagihan', 'expense', 25),
    ('air', 'tagihan', 'expense', 10),
    ('ipl', 'tagihan', 'expense', 25),
    ('pulsa', 'tagihan', 'expense', 25),
    ('paket data', 'tagihan', 'expense', 25),
    ('kuota', 'tagihan', 'expense', 25),
    ('bpjs', 'tagihan', 'expense', 25),
    ('pajak', 'tagihan', 'expense', 20),
    ('cicilan', 'tagihan', 'expense', 20),

    -- Kesehatan
    ('obat', 'kesehatan', 'expense', 25),
    ('apotek', 'kesehatan', 'expense', 25),
    ('dokter', 'kesehatan', 'expense', 25),
    ('klinik', 'kesehatan', 'expense', 25),
    ('rumah sakit', 'kesehatan', 'expense', 25),
    ('vitamin', 'kesehatan', 'expense', 25),
    ('suplemen', 'kesehatan', 'expense', 25),
    ('gigi', 'kesehatan', 'expense', 20),
    ('masker', 'kesehatan', 'expense', 20),

    -- Hiburan
    ('bioskop', 'hiburan', 'expense', 25),
    ('xxi', 'hiburan', 'expense', 25),
    ('cgv', 'hiburan', 'expense', 25),
    ('nonton', 'hiburan', 'expense', 20),
    ('netflix', 'hiburan', 'expense', 25),
    ('spotify', 'hiburan', 'expense', 25),
    ('youtube', 'hiburan', 'expense', 20),
    ('disney', 'hiburan', 'expense', 25),
    ('game', 'hiburan', 'expense', 20),
    ('steam', 'hiburan', 'expense', 25),
    ('konser', 'hiburan', 'expense', 25),
    ('karaoke', 'hiburan', 'expense', 25),
    ('wisata', 'hiburan', 'expense', 20),

    -- Pemasukan
    ('gaji', 'gaji', 'income', 25),
    ('salary', 'gaji', 'income', 25),
    ('thr', 'gaji', 'income', 25),
    ('bonus', 'bonus', 'income', 25),
    ('freelance', 'bonus', 'income', 25),
    ('proyek', 'bonus', 'income', 20),
    ('project', 'bonus', 'income', 20),
    ('komisi', 'bonus', 'income', 20),
    ('cashback', 'bonus', 'income', 20),
    ('dividen', 'investasi', 'income', 25),
    ('saham', 'investasi', 'income', 25),
    ('reksadana', 'investasi', 'income', 25),
    ('deposito', 'investasi', 'income', 25)
) AS kw(keyword, cat_slug, cat_type, priority)
JOIN categories c ON c.slug = kw.cat_slug AND c.type = kw.cat_type AND c.user_id IS NULL
ON CONFLICT DO NOTHING;

-- 4. Contoh INSERT user pertama dan dompet default (Tunai, BCA, GoPay)
-- Ganti nomor HP '6281234567890' dengan nomor WhatsApp Anda (format 628... tanpa '+'):
--
-- DO $$
-- DECLARE
--     v_user_id UUID;
--     v_tunai_id UUID;
-- BEGIN
--     INSERT INTO users (phone_number, full_name, currency, timezone)
--     VALUES ('6281234567890', 'Owner', 'IDR', 'Asia/Jakarta')
--     ON CONFLICT (phone_number) DO UPDATE SET full_name = EXCLUDED.full_name
--     RETURNING id INTO v_user_id;
--
--     INSERT INTO wallets (user_id, name, slug, type, initial_balance, current_balance)
--     VALUES (v_user_id, 'Tunai', 'tunai', 'cash', 500000, 500000)
--     ON CONFLICT (user_id, slug) DO NOTHING;
--
--     SELECT id INTO v_tunai_id FROM wallets WHERE user_id = v_user_id AND slug = 'tunai';
--     UPDATE users SET default_wallet_id = v_tunai_id WHERE id = v_user_id;
--
--     INSERT INTO wallets (user_id, name, slug, type, initial_balance, current_balance) VALUES
--         (v_user_id, 'BCA', 'bca', 'bank', 2000000, 2000000),
--         (v_user_id, 'GoPay', 'gopay', 'ewallet', 250000, 250000)
--     ON CONFLICT (user_id, slug) DO NOTHING;
-- END $$;
