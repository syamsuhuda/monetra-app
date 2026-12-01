# monetra-app

Aplikasi pencatatan keuangan pribadi yang berjalan di Cloudflare Workers dengan database Supabase (PostgreSQL) dan antarmuka Web PWA (React + Vite). Selain lewat web, transaksi dan cek saldo bisa dilakukan langsung dari WhatsApp (`tanda-wa-gateway` atau Meta Cloud API) maupun Telegram.

```
[Web PWA (React + Vite)] ──┐
[WhatsApp (WA Gateway)]   ──┼──> [Cloudflare Workers (Hono API)] ──> [Supabase PostgreSQL + RPC]
[Telegram Bot]            ──┘                 │
                                              ├──> [Gemini / OpenAI-compatible AI & OCR]
                                              └──> [Resend Email (OTP & Alert Watchdog)]
```

---

## Fitur yang Berjalan

### Pencatatan Multi-Channel (Web, WhatsApp, Telegram)

Kamu bisa mencatat transaksi pakai bahasa sehari-hari ("kopi 18k bca", "beli token listrik 100rb", atau input banyak item sekaligus), lalu bot akan mengklasifikasikan kategori, dompet, serta nominalnya. Jika pesan tidak menyebut dompet, bot akan menahan transaksi sebagai pending dan menanyakan dompet sumber terlebih dahulu. Koreksi seperti "salah maksud saya tunai" akan memperbarui transaksi terakhir secara atomik tanpa membuat catatan ganda.

Untuk struk belanja, foto yang dikirim lewat Web Chat, WhatsApp, atau Telegram dibaca oleh pipeline OCR, ditampilkan sebagai preview, lalu dipecah per item atau dibagi rata saat split bill sebelum masuk ke ledger.

### AI Agent dengan Grounding Guardrail

Agen AI memakai function calling (Gemini sebagai default, dengan fallback ke endpoint OpenAI-compatible). Setiap respons teks yang mengklaim saldo, total pengeluaran, atau hasil mutasi diverifikasi ulang terhadap output tool yang benar-benar dieksekusi (`verifyNumericGrounding` dan `detectHallucinatedMutationClaim`) agar model tidak mengarang angka atau mengaku sudah mencatat transaksi padahal belum memanggil tool.

### Integritas Ledger & Akuntansi

Seluruh perubahan saldo berjalan di PostgreSQL lewat fungsi RPC atomik dan dilindungi oleh beberapa aturan inti:

- Saldo dompet dijaga tidak boleh minus (`balance >= 0`) di level trigger database, RPC, maupun layer aplikasi. Pengeluaran, transfer, atau pembayaran talangan yang melebihi saldo dompet akan ditolak dengan informasi sisa saldo aktual.
- Transfer antar-dompet serta pelunasan utang/piutang dipisahkan dari metrik pemasukan dan pengeluaran murni supaya laporan cashflow bulanan tidak terdistorsi.
- Perhitungan kekayaan bersih (net worth) menggabungkan total saldo dompet aktif ditambah piutang berjalan dan dikurangi utang yang belum lunas.
- Penghapusan catatan utang/talangan dicegah oleh `delete_debt_atomic` jika masih memiliki jejak mutasi dompet terkait yang belum dibereskan.
- Seluruh cutoff hari, minggu, dan bulan memakai zona waktu `Asia/Jakarta` (WIB) secara konsisten di backend maupun frontend.

### Laporan, Anggaran, dan Ekspor

Dashboard Web PWA menampilkan ringkasan cashflow, grafik per kategori, progres anggaran bulanan, status utang/piutang, serta riwayat rekonsiliasi saldo. Data transaksi dapat diekspor ke format Excel (`.xlsx` via `exceljs`) maupun CSV langsung dari browser.

### Backup Terenkripsi & Restore Atomik

Fitur backup menghasilkan file `.monetra-backup` yang dienkripsi langsung di browser memakai Web Crypto API (PBKDF2-HMAC-SHA256 sebanyak 310.000 iterasi dengan salt acak 16 byte, cipher AES-256-GCM dengan IV acak 12 byte dan AAD `monetra-backup-v1`, opsional kompresi Gzip, serta checksum SHA-256, batas ukuran 5 MB). Server tidak pernah menerima passphrase ataupun isi plaintext sebelum dienkripsi. Proses restore berjalan atomik di database dengan validasi ulang saldo dan jumlah record.

### Keamanan, Autentikasi, dan Watchdog

Akses Web PWA dilindungi PIN dengan mekanisme escalating lockout, session cookie bertanda tangan HMAC, dukungan Passkey/WebAuthn (`@simplewebauthn`), serta reset PIN atau ganti email lewat OTP yang dikirim via Resend. Endpoint webhook WhatsApp dan Telegram memverifikasi secret token, header HMAC (untuk Meta), whitelist pengirim, serta idempotency key agar request duplikat tidak tercatat dua kali.

Untuk keandalan bot WhatsApp eksternal, Cloudflare Cron Trigger menjalankan health watchdog setiap 15 menit (`*/15 * * * *`) untuk mengecek status `tanda-wa-gateway`. Jika gateway putus, sesi logout, atau gagal merespons melewati ambang batas, sistem mengirim alert ke Telegram dan Email (dengan cooldown anti-spam), lalu mengirim kabar pemulihan saat gateway kembali online. Cron terpisah (`0 3 */3 * *`) menjaga Supabase tetap aktif dan membersihkan idempotency key yang sudah kedaluwarsa.

---

## Ringkasan Endpoint API

Semua route backend di-mount di bawah prefix `/api/v1` oleh Hono (`src/app.ts`).

| Prefix / Route | Auth | Fungsi |
| :--- | :--- | :--- |
| `GET /api/v1/health` | Publik | Cek status worker, timezone, dan timestamp |
| `/api/v1/auth/*` | Publik / Cookie | Status auth, login PIN, Passkey WebAuthn, OTP reset PIN & ganti email |
| `/api/v1/web/*` | Session Cookie (`requireWebAuth`) | Endpoint PWA: wallets, transactions, debts, budgets, reconciliations, payment accounts, chat, dashboard, export, backup |
| `POST /api/v1/webhooks/wa-gateway` | `WA_GATEWAY_WEBHOOK_SECRET` + whitelist nomor | Webhook 2-arah untuk `tanda-wa-gateway` |
| `POST /api/v1/webhook/telegram` | `TELEGRAM_WEBHOOK_SECRET` + whitelist ID | Webhook bot Telegram |
| `GET/POST /api/v1/webhook/whatsapp` | Verify token + `X-Hub-Signature-256` | Webhook Meta WhatsApp Cloud API (opsional) |

---

## Tech Stack

- **Backend / API**: Cloudflare Workers, Hono `^4.7.4`, TypeScript `^5.8.2`, Zod `^3.24.2`, `@simplewebauthn/server` `^14.1.0`
- **Database**: Supabase (`@supabase/supabase-js` `^2.119.2`, PostgreSQL dengan 39 file migrasi & RPC atomik)
- **Frontend Web PWA**: React `^18.3.1`, Vite `^6.0.11`, `vite-plugin-pwa` `^0.21.1`, Tailwind CSS `^3.4.17`, Recharts `^3.11.1`, Lucide React `^0.468.0`, ExcelJS `^4.4.0`, `@simplewebauthn/browser` `^14.0.0`
- **Testing**: Vitest `^3.0.7` (backend) dan Vitest `^3.2.7` + `@testing-library/react` + `jsdom` (frontend)

---

## Struktur Direktori

```
monetra-app/
├── src/
│   ├── index.ts                 # Entrypoint Cloudflare Workers (fetch & scheduled cron)
│   ├── app.ts                   # Konfigurasi Hono, security headers, CORS, dan routing
│   ├── routes/                  # Handler auth, health, webhooks, dan /api/v1/web/*
│   ├── services/                # AI agent, OCR, akuntansi, backup, watchdog, alert
│   ├── middleware/              # Auth cookie verification (requireWebAuth)
│   ├── types/                   # Definisi Env bindings & tipe domain
│   └── utils/                   # Helper tanggal WIB, format Rupiah, validasi
├── web/
│   ├── src/
│   │   ├── lib/                 # API client, backupCrypto (Web Crypto E2EE), export
│   │   ├── pages/               # Halaman Dashboard, Transaksi, Dompet, Utang, Chat, Settings
│   │   └── components/          # Komponen UI & grafik
│   └── vite.config.ts           # Konfigurasi Vite, PWA, dan dev proxy /api -> :8787
├── supabase/
│   ├── migrations/              # 001_initial_schema.sql s.d. 039_final_signoff_audit_hardening.sql
│   ├── tests/                   # 7 skrip verifikasi SQL non-destruktif (028, 030 s.d. 035)
│   └── seed.sql                 # Data awal kategori & contoh dompet
├── wrangler.toml                # Konfigurasi Cloudflare Workers, [assets], [triggers], dan [vars]
├── .dev.vars.example            # Template secret lokal untuk wrangler dev
└── package.json                 # Script root (dev, test, typecheck, build:web, deploy)
```

---

## Environment Variables & Secrets

Variabel non-rahasia sudah didefinisikan di `[vars]` pada `wrangler.toml`. Untuk nilai sensitif, simpan di `.dev.vars` saat pengembangan lokal atau unggah lewat `npx wrangler secret put <NAMA>` untuk produksi.

| Variabel | Sifat | Sumber / Context | Keterangan |
| :--- | :--- | :--- | :--- |
| `SUPABASE_URL` | Wajib | Secret | URL proyek Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | Wajib | Secret | Service role key Supabase (hanya dipakai di Worker) |
| `APP_ACCESS_PIN` | Wajib | Secret | PIN akses Web PWA |
| `APP_AUTH_SECRET` | Wajib | Secret | Secret HMAC untuk signing session cookie Web PWA |
| `APP_USER_ID` | Wajib | `wrangler.toml` / Secret | UUID user pemilik data di database |
| `AI_API_KEY` | Wajib | Secret | API key penyedia AI utama (Gemini) |
| `AI_PROVIDER` | Wajib | `wrangler.toml` | Nama provider AI utama (default `gemini`) |
| `AI_AGENT_MODEL` | Wajib | `wrangler.toml` | Model utama untuk chat dan tool calling |
| `AI_VISION_MODEL` | Wajib | `wrangler.toml` | Model untuk OCR struk dan gambar |
| `AI_FALLBACK_MODEL` | Opsional | `wrangler.toml` | Model cadangan pada provider utama |
| `GEMINI_FALLBACK_MODELS` | Opsional | Secret / Vars | Daftar model fallback Gemini tambahan (dipisah koma) |
| `FALLBACK_AI_BASE_URL` | Opsional | Secret / Vars | Base URL endpoint OpenAI-compatible cadangan |
| `FALLBACK_AI_API_KEY` | Opsional | Secret | API key untuk endpoint cadangan |
| `FALLBACK_AI_TEXT_MODEL` | Opsional | Secret / Vars | Nama model teks pada endpoint cadangan |
| `FALLBACK_AI_VISION_MODEL` | Opsional | Secret / Vars | Nama model vision pada endpoint cadangan |
| `FALLBACK_AI_PROVIDER_NAME` | Opsional | Secret / Vars | Label provider cadangan di log |
| `WA_GATEWAY_WEBHOOK_SECRET` | Opsional | Secret | Secret header webhook `tanda-wa-gateway` |
| `ALLOWED_WA_PHONES` | Opsional | Secret / Vars | Whitelist nomor WhatsApp yang diizinkan |
| `WA_GATEWAY_HEALTH_URL` | Opsional | Secret / Vars | URL health endpoint `tanda-wa-gateway` untuk cron watchdog |
| `WA_WATCHDOG_FAIL_THRESHOLD` | Opsional | Vars | Jumlah kegagalan beruntun sebelum kirim alert |
| `WA_WATCHDOG_ALERT_COOLDOWN_MINUTES` | Opsional | Vars | Jeda minimal antar-alert gangguan |
| `WA_WATCHDOG_TIMEOUT_MS` | Opsional | Vars | Timeout HTTP check watchdog dalam milidetik |
| `TELEGRAM_BOT_TOKEN` | Opsional | Secret | Token bot Telegram dari BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | Opsional | Secret | Secret token header webhook Telegram |
| `ALLOWED_TELEGRAM_IDS` | Opsional | Secret / Vars | Whitelist user ID Telegram yang diizinkan |
| `META_WHATSAPP_TOKEN` | Opsional | Secret | Access token Meta WhatsApp Cloud API |
| `META_PHONE_NUMBER_ID` | Opsional | Secret / Vars | Phone Number ID dari Meta Developer |
| `META_VERIFY_TOKEN` | Opsional | Secret | Token verifikasi GET webhook Meta |
| `META_APP_SECRET` | Opsional | Secret | App secret Meta untuk validasi `X-Hub-Signature-256` |
| `ALLOWED_WA_NUMBERS` | Opsional | Secret / Vars | Whitelist nomor untuk jalur Meta Cloud API |
| `META_GRAPH_API_VERSION` | Opsional | `wrangler.toml` | Versi Graph API Meta (mis. `v22.0`) |
| `RESEND_API_KEY` | Opsional | Secret | API key Resend untuk OTP & notifikasi email watchdog |
| `RECOVERY_EMAIL` | Opsional | Secret | Alamat email tujuan OTP pemulihan PIN & alert |
| `EMAIL_FROM` | Opsional | Secret / Vars | Alamat pengirim email Resend |
| `BOT_NAME` | Opsional | `wrangler.toml` | Nama panggilan bot di balasan chat |
| `USER_FULL_NAME` | Opsional | `wrangler.toml` | Nama lengkap pengguna untuk konteks bot |
| `USER_NICKNAME` | Opsional | `wrangler.toml` | Sapaan pengguna oleh bot |
| `DEFAULT_TIMEZONE` | Opsional | `wrangler.toml` | Zona waktu default (`Asia/Jakarta`) |

---

## Menjalankan di Lokal & Deploy

### 1. Prasyarat

- Node.js versi 20 atau lebih baru
- Akun & proyek Supabase (PostgreSQL)
- Akun Cloudflare Workers (jika ingin deploy lewat Wrangler)

### 2. Instalasi Dependensi

Instal dependensi root (backend Worker) dan frontend (`web/`):

```bash
npm install
npm --prefix web install
```

### 3. Siapkan Database Supabase

Jalankan seluruh file di `supabase/migrations/` secara berurutan di SQL Editor Supabase, mulai dari `001_initial_schema.sql` sampai `039_final_signoff_audit_hardening.sql`. Setelah semua migrasi selesai, jalankan `supabase/seed.sql` untuk mengisi kategori dasar.

### 4. Konfigurasi Lokal

Salin `.dev.vars.example` menjadi `.dev.vars` di root proyek, lalu isi secret yang dibutuhkan:

```bash
cp .dev.vars.example .dev.vars
```

### 5. Menjalankan Dev Server

Jalankan Worker API di satu terminal, dan Vite dev server di terminal lain (`web/vite.config.ts` otomatis meneruskan request `/api/*` ke `http://127.0.0.1:8787`):

```bash
# Terminal 1: Cloudflare Worker API
npm run dev

# Terminal 2: Frontend Web PWA
npm --prefix web run dev
```

### 6. Verifikasi & Deploy

```bash
# Typecheck TypeScript backend dan frontend
npm run typecheck
npm --prefix web run typecheck

# Jalankan unit test & regression test (backend + web)
npm test

# Build aset web (web/dist) lalu deploy ke Cloudflare Workers
npm run deploy
```

---

## Catatan Operasional

- **Mode Online-Only**: Service Worker PWA (`web/vite.config.ts`) sengaja mengecualikan `/api/` dari fallback navigasi. Aplikasi membutuhkan koneksi internet agar mutasi saldo selalu sinkron dengan PostgreSQL.
- **Nama Worker di Wrangler**: `wrangler.toml` memakai `name = "app"`. Pastikan secret produksi diunggah ke nama worker yang sama (`npx wrangler secret put ...`).
- **Backup Zero-Knowledge**: File `.monetra-backup` dienkripsi sepenuhnya di sisi klien. Jika passphrase hilang, data di dalam file backup tidak bisa dipulihkan oleh backend maupun database.
- **Skrip Tes SQL (`supabase/tests/`)**: Ketujuh file verifikasi (`028`, `030` s.d. `035`) membungkus pengujian dalam transaksi `BEGIN; ... ROLLBACK;` sehingga aman dijalankan di SQL Editor untuk mengecek integritas RPC tanpa mengotori data produksi.
