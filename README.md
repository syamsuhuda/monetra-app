# monetra-app

Aplikasi pencatat keuangan pribadi berbasis Cloudflare Workers, Supabase PostgreSQL, dan React PWA. Mendukung pencatatan lewat chat AI natural, OCR struk belanja, analitik arus kas, manajemen utang/piutang, serta akuntansi ledger dengan pengecekan drift saldo.

## Fitur Saat Ini

### Pencatatan & AI Agent
- **Chat Natural & Multi-Item:** Parsing pesan bahasa Indonesia untuk mencatat pemasukan, pengeluaran, maupun transfer antar-dompet dalam satu pesan, termasuk format angka lokal (`1.5jt`, `25rb`, `18k`, desimal koma/titik).
- **OCR Struk Belanja:** Ekstraksi item, total, dan merchant dari foto struk (`receiptOcrService.ts`) dengan draft konfirmasi sebelum masuk ke ledger.
- **Live Balance & Guardrails:** Prompt AI diinjeksi saldo dompet *real-time* langsung dari database dan dijaga oleh `semanticGuardrails.ts` untuk mencegah halusinasi nominal atau mutasi palsu.
- **Failover Model AI:** Jika model utama Gemini mengalami timeout atau gangguan sementara (`429`/`5xx`/`404`), sistem melakukan retry singkat lalu berpindah ke rantai model cadangan Gemini dan fallback OpenAI-compatible (Groq, DashScope Qwen, atau OpenRouter).
- **Quick Add & Anti-Duplikat:** Input manual lewat `QuickAddSheet` dan perlindungan mutasi ganda menggunakan header `Idempotency-Key`.

### Akuntansi & Analitik
- **Dompet & Transfer:** Kelola dompet aktif/arsip, saldo awal, transfer antar-dompet, serta set dompet utama.
- **Dashboard Analitik (`DashboardTab`):** Ringkasan Net Worth, Cashflow Purity, tren bulanan (Recharts), *burn rate*, proyeksi akhir bulan, dan anggaran kategori.
- **Utang, Piutang & Split Bill:** Pencatatan pinjaman beserta riwayat cicilan (`DebtsSubTab`), split bill talangan (`SplitBillShareSheet`), akun pembayaran (`paymentAccounts`), dan pengingat jatuh tempo berbasis zona waktu WIB (`Asia/Jakarta`).
- **Ledger Health Check & Rekonsiliasi:** Penyesuaian saldo teraudit (`AuditReconcileSheet`, `ChatReconciliationCard`) dan pengecekan konsistensi ledger agar `drift = 0`.

### Keamanan & Autentikasi
- **PIN & Escalating Lockout:** Autentikasi PIN berbasis token HMAC-SHA256 dengan batas percobaan bertingkat (level 5, 10, 15 gagal memicu jeda 5, 15, 60 menit; 20 gagal memicu *hard lockout* sampai dipulihkan via OTP Email).
- **Alert Intrusi Real-Time:** Notifikasi otomatis ke Telegram dan Email (via Resend) saat terjadi kegagalan PIN beruntun atau pemulihan *hard lockout*.
- **Passkey / WebAuthn:** Login biometrik perangkat (`@simplewebauthn/server` & `@simplewebauthn/browser`) dengan resolusi `rpID` dan `expectedOrigin` dinamis.
- **Reset PIN & Ganti Email Pemulihan:** Verifikasi OTP 6 digit via Email untuk membuka *hard lockout*, reset PIN, atau mengganti alamat email pemulihan.
- **Hardening Database:** Fungsi RPC PostgreSQL menggunakan `SECURITY DEFINER`, pembatasan hak eksekusi `anon`/`authenticated`, serta validasi kepemilikan data (anti-IDOR) di setiap endpoint `/api/v1/web/*`.

### Backup, Restore & Ekspor Data
- **Backup Terenkripsi Zero-Knowledge:** Ekspor snapshot penuh ke file `.monetra-backup` yang dienkripsi lokal di browser dengan AES-256-GCM (AAD `monetra-backup-v1`) melalui `web/src/lib/backupCrypto.ts`.
- **Atomic Restore:** Wizard pemulihan 3 langkah di `BackupRestoreSheet` dengan verifikasi Step-Up PIN dan pemulihan atomik di sisi database (migrasi `033` dan `034`).
- **Ekspor Laporan:** Ekspor workbook Excel `.xlsx` multi-sheet via `exceljs` (`web/src/lib/excelReportBuilder.ts`) dan ekspor CSV transaksi (`ExportCsvSheet`).

### Multi-Channel
- **Web PWA (Utama):** Antarmuka mobile-first dengan 3 tab utama (Chat, Dashboard, Riwayat beserta sub-tab Pinjaman) plus sheet Pengaturan dan Audit.
- **Telegram Bot:** Webhook aktif di `POST /api/v1/telegram/webhook` untuk catat transaksi, scan struk, split bill, dan rekonsiliasi langsung dari Telegram.
- **WhatsApp Cloud API (Opsional):** Route `GET/POST /api/v1/webhook/whatsapp` tetap tersedia di backend dan otomatis nonaktif/opsional jika secret Meta (`META_WHATSAPP_TOKEN` dkk.) tidak diisi.
- **WA Gateway 2 Arah (`tanda-wa-gateway`):** Webhook sinkron di `POST /api/v1/webhooks/wa-gateway` dengan autentikasi HMAC-SHA256 + anti-replay, dukungan teks natural/quoted reply, OCR struk, dan konfirmasi berbasis teks (`ya`/`batal`).

## Tech Stack & Struktur Direktori

- **Runtime & Backend:** Cloudflare Workers (`wrangler` v4), Hono, Zod, TypeScript
- **Database:** Supabase PostgreSQL (ACID RPC functions, RLS, 35 file migrasi)
- **Frontend:** React 18, TypeScript, Tailwind CSS, Vite, `vite-plugin-pwa`, Recharts, ExcelJS, SimpleWebAuthn
- **Testing:** Vitest (backend) dan Vitest + React Testing Library + jsdom (frontend)

```text
monetra-app/
├── src/
│   ├── constants/       # Daftar kategori sistem
│   ├── lib/             # Kripto HMAC, formatter Rupiah/reply, klien Supabase
│   ├── parser/          # Parser pesan lokal & pencocokan kategori keyword
│   ├── routes/          # Health, auth, webhook Telegram/WA, dan sub-router web/*
│   ├── services/        # Layanan domain, ai/, transactions/, backup, auth, OCR, debt
│   ├── types/           # Tipe domain, Env bindings, payload Telegram & WhatsApp
│   └── utils/           # Helper tanggal WIB, split bill math, ekspor CSV
├── web/
│   ├── public/          # Ikon & aset statis PWA
│   └── src/
│       ├── components/  # UI tab, audit/, chat/, dashboard/, sheets/, common/
│       ├── context/     # FinancialDataContext (sinkronisasi state lintas tab)
│       ├── hooks/       # useChatSession, countdown, visual viewport keyboard
│       ├── lib/         # api/ client, backupCrypto, excelReportBuilder, markdownLite
│       └── utils/       # Kompresi gambar, idempotency key, formatter split bill
├── supabase/
│   ├── migrations/      # 001_initial_schema.sql s.d. 037_wa_gateway_health_state.sql
│   ├── scripts/         # Skrip seed & cleanup data dummy
│   ├── tests/           # Skrip verifikasi SQL non-destruktif (028, 030 s.d. 035)
│   ├── seed.sql         # Seed kategori & aturan awal
│   └── reset_data.sql   # Reset data transaksi untuk pengujian
├── wrangler.toml        # Konfigurasi Worker (name = "app"), assets PWA, cron, vars publik
├── package.json         # Script root backend, test, build, dan deploy
└── .dev.vars.example    # Template environment variable untuk wrangler dev lokal
```

## Setup & Menjalankan Secara Lokal

### Prasyarat
- Node.js >= 20 dan npm
- Proyek [Supabase](https://supabase.com)
- Akun [Cloudflare Workers](https://workers.cloudflare.com) (untuk deploy)

### 1. Instalasi Dependensi

```bash
npm install
npm --prefix web install
```

### 2. Konfigurasi Environment Lokal

Salin `.dev.vars.example` menjadi `.dev.vars` di root repositori, lalu isi credential Supabase, AI provider, auth PWA, dan channel yang dipakai:

```bash
cp .dev.vars.example .dev.vars
```

### 3. Migrasi Database Supabase

Jalankan seluruh file di `supabase/migrations/` secara berurutan di **Supabase Dashboard -> SQL Editor** (atau lewat Supabase CLI), mulai dari `001_initial_schema.sql` hingga `037_wa_gateway_health_state.sql`. Setelah migrasi selesai, jalankan `supabase/seed.sql` untuk mengisi kategori default dan aturan kategorisasi awal.

### 4. Jalankan Server Lokal

- Menjalankan backend Worker + serving aset `web/dist` (port `8787`):
  ```bash
  npm run build:web
  npm run dev
  ```
- Jika mengerjakan UI frontend dengan HMR Vite secara terpisah, jalankan `npm --prefix web run dev` (port `5173`) bersamaan dengan `npm run dev` di terminal lain.
- Cek health endpoint: `GET http://localhost:8787/api/v1/health`

## Konfigurasi Environment & Cloudflare Secrets

Variabel publik berada di `[vars]` pada `wrangler.toml`, sedangkan credential sensitif disimpan di `.dev.vars` (lokal) atau melalui `npx wrangler secret put <NAMA>` (produksi).

| Nama Variabel / Secret | Status | Fungsi |
| :--- | :--- | :--- |
| `SUPABASE_URL` | Wajib | URL proyek Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | Wajib | Service role key Supabase untuk akses RPC & backend |
| `APP_ACCESS_PIN` | Wajib | PIN akses default untuk login Web PWA |
| `APP_AUTH_SECRET` | Wajib | Secret panjang acak untuk signing token sesi HMAC-SHA256 |
| `APP_USER_ID` | Opsional | UUID user eksplisit dari `public.users` (kosongkan untuk single-user default) |
| `AI_API_KEY` | Wajib (fitur AI) | API key Google Gemini untuk chat agent & OCR struk |
| `AI_PROVIDER` | Publik (`wrangler.toml`) | Provider AI utama (default `"google"`) |
| `AI_AGENT_MODEL` | Publik (`wrangler.toml`) | Model chat agent utama (`"gemini-flash-lite-latest"`) |
| `AI_VISION_MODEL` | Publik (`wrangler.toml`) | Model OCR struk (`"gemini-flash-lite-latest"`) |
| `AI_FALLBACK_MODEL` | Publik (`wrangler.toml`) | Model fallback Gemini (`"gemini-flash-latest"`) |
| `GEMINI_FALLBACK_MODELS` | Opsional | Daftar model cadangan Gemini dipisah koma |
| `FALLBACK_AI_BASE_URL` | Opsional | Base URL endpoint OpenAI-compatible (Groq / DashScope / OpenRouter) |
| `FALLBACK_AI_API_KEY` | Opsional | API key untuk provider fallback OpenAI-compatible |
| `FALLBACK_AI_TEXT_MODEL` | Opsional | Nama model teks fallback OpenAI-compatible |
| `FALLBACK_AI_VISION_MODEL` | Opsional | Nama model vision fallback OpenAI-compatible |
| `FALLBACK_AI_PROVIDER_NAME` | Opsional | Label nama provider fallback untuk logging |
| `TELEGRAM_BOT_TOKEN` | Opsional | Token bot Telegram dari `@BotFather` |
| `TELEGRAM_WEBHOOK_SECRET` | Opsional | Secret header verifikasi webhook Telegram |
| `ALLOWED_TELEGRAM_IDS` | Opsional | Whitelist ID Telegram (pisahkan dengan koma) |
| `META_WHATSAPP_TOKEN` | Opsional | Access token Meta WhatsApp Business Cloud API |
| `META_PHONE_NUMBER_ID` | Opsional | Phone Number ID WhatsApp Cloud API |
| `META_VERIFY_TOKEN` | Opsional | Verify token untuk handshake webhook Meta |
| `META_APP_SECRET` | Opsional | App secret Meta untuk verifikasi `X-Hub-Signature-256` |
| `ALLOWED_WA_NUMBERS` | Opsional | Whitelist nomor WhatsApp pengirim (pisahkan dengan koma) |
| `WA_GATEWAY_WEBHOOK_SECRET` | Opsional | Secret HMAC-SHA256 (>= 32 karakter) untuk webhook `tanda-wa-gateway` |
| `ALLOWED_WA_PHONES` | Opsional | Whitelist nomor WA pengirim untuk gateway (`628...`, pisahkan dengan koma) |
| `WA_GATEWAY_HEALTH_URL` | Opsional | URL publik `GET /health` `tanda-wa-gateway` untuk mengaktifkan Health Watchdog (opt-in) |
| `WA_WATCHDOG_FAIL_THRESHOLD` | Opsional | Jumlah gagal beruntun sebelum alert outage transient (default `"2"`, rentang `1–5`) |
| `WA_WATCHDOG_ALERT_COOLDOWN_MINUTES` | Opsional | Jeda minimal pengingat saat masih down dalam menit (default `"180"`, rentang `15–1440`) |
| `WA_WATCHDOG_TIMEOUT_MS` | Opsional | Timeout fetch `/health` dalam milidetik (default `"10000"`, rentang `3000–20000`) |
| `RESEND_API_KEY` | Opsional | API key Resend untuk kirim OTP reset PIN & alert email |
| `RECOVERY_EMAIL` | Opsional | Alamat email pemulihan default (sebelum diatur via UI) |
| `EMAIL_FROM` | Opsional | Alamat pengirim email Resend |
| `BOT_NAME` | Publik (`wrangler.toml`) | Nama tampilan bot (default `"Monetra"`) |
| `USER_FULL_NAME` | Publik (`wrangler.toml`) | Nama lengkap pemilik di konteks prompt AI |
| `USER_NICKNAME` | Publik (`wrangler.toml`) | Panggilan pemilik di balasan bot |
| `DEFAULT_TIMEZONE` | Publik (`wrangler.toml`) | Zona waktu aplikasi (default `"Asia/Jakarta"`) |
| `META_GRAPH_API_VERSION` | Publik (`wrangler.toml`) | Versi Meta Graph API (default `"v21.0"`) |

## Perintah Harian & Deploy

Daftar script dari `package.json`:

```bash
# Development server Worker lokal
npm run dev

# Typecheck TypeScript (root & frontend web)
npm run typecheck
npm --prefix web run typecheck

# Jalankan seluruh unit test (backend + frontend)
npm test

# Jalankan test backend atau frontend secara terpisah
npm run test:backend
npm run test:web

# Build produksi frontend PWA ke web/dist
npm run build:web

# Build web lalu deploy ke Cloudflare Workers
npm run deploy
```

Operasional Cloudflare Workers via Wrangler:

```bash
# Pantau log Worker produksi secara real-time
npx wrangler tail

# Rollback ke versi deployment sebelumnya jika terjadi masalah
npx wrangler rollback
```

## Catatan Teknis & Batasan

- **Mode Online-Only:** Konfigurasi PWA di `web/vite.config.ts` mengecualikan `/api/` dari *navigation fallback* Service Worker (`navigateFallbackDenylist: [/^\/api\//]`). Aplikasi membutuhkan koneksi internet agar saldo dompet dan mutasi antar-channel tetap konsisten tanpa konflik *offline cache*.
- **Worker Production Name:** Field `name` di `wrangler.toml` sengaja dipertahankan (`"app"`) agar tetap terhubung ke Worker produksi aktif beserta secrets dan URL-nya.
- **Backup Sebelum Update Besar:** Gunakan fitur unduh backup terenkripsi `.monetra-backup` dari menu Pengaturan sebelum menjalankan migrasi SQL baru atau pemulihan data di database produksi.
- **Skrip Verifikasi SQL:** File di `supabase/tests/` (`028_verify_ledger_integrity.sql` dan `030` s.d. `035`) seluruhnya dibungkus blok `BEGIN; ... ROLLBACK;` sehingga aman dijalankan langsung di Supabase SQL Editor atau `psql` untuk memverifikasi integritas RPC dan constraint tanpa meninggalkan data uji.
- **Health Watchdog Eksternal (`tanda-wa-gateway`):** Cron trigger `*/15 * * * *` di [wrangler.toml](wrangler.toml) memeriksa endpoint `WA_GATEWAY_HEALTH_URL` dengan state persisten di tabel `public.service_health_state` (anti-alert-fatigue cooldown, threshold gagal sementara, deteksi instan sesi logout/waiting_pair, serta notifikasi pemulihan ke Telegram & Email). Aktif secara opt-in saat `WA_GATEWAY_HEALTH_URL` diisi, sementara cron keep-alive Supabase `0 3 */3 * *` tetap berjalan terpisah.
