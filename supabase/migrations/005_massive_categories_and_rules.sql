-- 005_massive_categories_and_rules.sql
-- Add Pendidikan & Sosial categories and expand system category_rules

-- 1. Add new system expense categories (Pendidikan & Sosial)
INSERT INTO categories (user_id, name, slug, type, icon, color) VALUES
    (NULL, 'Pendidikan & Pengembangan', 'pendidikan', 'expense', '📚', '#0EA5E9'),
    (NULL, 'Sosial & Keluarga', 'sosial', 'expense', '🤝', '#F43F5E')
ON CONFLICT DO NOTHING;

-- 2. Enrich system category_rules with comprehensive Indonesian & international keywords
INSERT INTO category_rules (user_id, keyword, category_id, priority)
SELECT NULL, kw.keyword, c.id, kw.priority
FROM (VALUES
    -- Makanan & Minuman (viral, lokal, internasional, minuman)
    ('mie gacoan', 'makanan', 'expense', 30),
    ('cokelat dubai', 'makanan', 'expense', 30),
    ('coklat dubai', 'makanan', 'expense', 30),
    ('dubai chocolate', 'makanan', 'expense', 30),
    ('es teh', 'makanan', 'expense', 25),
    ('esteh', 'makanan', 'expense', 25),
    ('teh', 'makanan', 'expense', 20),
    ('kopi susu', 'makanan', 'expense', 25),
    ('kopsus', 'makanan', 'expense', 25),
    ('nasi goreng', 'makanan', 'expense', 25),
    ('nasgor', 'makanan', 'expense', 25),
    ('cromboloni', 'makanan', 'expense', 25),
    ('mixue', 'makanan', 'expense', 25),
    ('kue rebus', 'makanan', 'expense', 25),
    ('matcha', 'makanan', 'expense', 25),
    ('boba', 'makanan', 'expense', 25),
    ('dimsum', 'makanan', 'expense', 25),
    ('seblak', 'makanan', 'expense', 25),
    ('martabak', 'makanan', 'expense', 25),
    ('terang bulan', 'makanan', 'expense', 25),
    ('sushi', 'makanan', 'expense', 25),
    ('ramen', 'makanan', 'expense', 25),
    ('pizza', 'makanan', 'expense', 25),
    ('burger', 'makanan', 'expense', 25),
    ('kfc', 'makanan', 'expense', 25),
    ('mcd', 'makanan', 'expense', 25),
    ('hokben', 'makanan', 'expense', 25),
    ('solaria', 'makanan', 'expense', 25),

    -- Transportasi
    ('cuci mobil', 'transport', 'expense', 30),
    ('cuci motor', 'transport', 'expense', 30),
    ('tambal ban', 'transport', 'expense', 30),
    ('ganti oli', 'transport', 'expense', 30),
    ('tiket pesawat', 'transport', 'expense', 30),
    ('tiket kereta', 'transport', 'expense', 30),
    ('tiket bus', 'transport', 'expense', 30),
    ('etoll', 'transport', 'expense', 25),
    ('whoosh', 'transport', 'expense', 25),
    ('jaklingko', 'transport', 'expense', 25),
    ('damri', 'transport', 'expense', 25),
    ('garuda', 'transport', 'expense', 25),
    ('citilink', 'transport', 'expense', 25),
    ('airasia', 'transport', 'expense', 25),
    ('traveloka', 'transport', 'expense', 20),

    -- Belanja
    ('botol minum', 'belanja', 'expense', 30),
    ('alfamidi', 'belanja', 'expense', 25),
    ('mr diy', 'belanja', 'expense', 25),
    ('ikea', 'belanja', 'expense', 25),
    ('uniqlo', 'belanja', 'expense', 25),
    ('sociolla', 'belanja', 'expense', 25),
    ('gas', 'belanja', 'expense', 20),
    ('elpiji', 'belanja', 'expense', 25),
    ('lpg', 'belanja', 'expense', 25),
    ('tumbler', 'belanja', 'expense', 25),

    -- Tagihan & Kos
    ('bayar kos', 'tagihan', 'expense', 30),
    ('kartu kredit', 'tagihan', 'expense', 30),
    ('cc', 'tagihan', 'expense', 20),
    ('spaylater', 'tagihan', 'expense', 25),
    ('kredivo', 'tagihan', 'expense', 25),
    ('laundry', 'tagihan', 'expense', 25),
    ('londri', 'tagihan', 'expense', 25),
    ('barbershop', 'tagihan', 'expense', 25),
    ('ongkir', 'tagihan', 'expense', 25),
    ('gosend', 'tagihan', 'expense', 25),

    -- Hiburan
    ('chatgpt', 'hiburan', 'expense', 25),
    ('icloud', 'hiburan', 'expense', 25),
    ('gym', 'hiburan', 'expense', 25),
    ('fitness', 'hiburan', 'expense', 25),
    ('futsal', 'hiburan', 'expense', 25),
    ('badminton', 'hiburan', 'expense', 25),
    ('padel', 'hiburan', 'expense', 25),
    ('staycation', 'hiburan', 'expense', 25),
    ('hotel', 'hiburan', 'expense', 25),

    -- Kesehatan
    ('obat batuk', 'kesehatan', 'expense', 30),
    ('rs', 'kesehatan', 'expense', 20),
    ('halodoc', 'kesehatan', 'expense', 25),
    ('alodokter', 'kesehatan', 'expense', 25),
    ('tolak angin', 'kesehatan', 'expense', 25),
    ('paracetamol', 'kesehatan', 'expense', 25),

    -- Pendidikan & Pengembangan
    ('buku', 'pendidikan', 'expense', 25),
    ('kursus', 'pendidikan', 'expense', 25),
    ('bimbel', 'pendidikan', 'expense', 25),
    ('bootcamp', 'pendidikan', 'expense', 25),
    ('spp', 'pendidikan', 'expense', 25),
    ('ukt', 'pendidikan', 'expense', 25),
    ('kuliah', 'pendidikan', 'expense', 25),
    ('udemy', 'pendidikan', 'expense', 25),
    ('dicoding', 'pendidikan', 'expense', 25),
    ('domain', 'pendidikan', 'expense', 20),
    ('hosting', 'pendidikan', 'expense', 20),

    -- Sosial & Keluarga
    ('sedekah', 'sosial', 'expense', 25),
    ('infaq', 'sosial', 'expense', 25),
    ('zakat', 'sosial', 'expense', 25),
    ('donasi', 'sosial', 'expense', 25),
    ('kondangan', 'sosial', 'expense', 25),
    ('kado', 'sosial', 'expense', 25),
    ('oleh-oleh', 'sosial', 'expense', 25),
    ('patungan', 'sosial', 'expense', 25),
    ('split bill', 'sosial', 'expense', 25),
    ('tip', 'sosial', 'expense', 20),

    -- Pemasukan tambahan
    ('gajian', 'gaji', 'income', 25),
    ('tunjangan', 'gaji', 'income', 25),
    ('lembur', 'gaji', 'income', 25),
    ('reimburse', 'bonus', 'income', 25),
    ('reimbursement', 'bonus', 'income', 25),
    ('refund', 'bonus', 'income', 25),
    ('omset', 'bonus', 'income', 25),
    ('omzet', 'bonus', 'income', 25),
    ('transfer masuk', 'lainnya-in', 'income', 25),
    ('angpao', 'lainnya-in', 'income', 25)
) AS kw(keyword, cat_slug, cat_type, priority)
JOIN categories c ON c.slug = kw.cat_slug AND c.type = kw.cat_type AND c.user_id IS NULL
ON CONFLICT DO NOTHING;
