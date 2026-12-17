# Monetra Web PWA Design System (Monochrome Neo-Bank)

Acuan arsitektur UI/UX tunggal untuk rombakan total Web PWA `monetra-app`:
- **Tahap 1:** Fondasi Monochrome Neo-Bank, App Shell Responsif (Desktop Sidebar + Kanvas Lebar vs Mobile Floating Pill Dock), Layar Auth/PIN, dan Struktur Open-Canvas Dashboard.
- **Tahap 2:** Editorial AI Stream untuk Chat & Compact Ledger Statement (tabel desktop + daftar ringkas mobile) untuk Riwayat.
- **Tahap 3:** Sheets & Modals operasional monokrom minimalis.

---

## 1. Identitas & Arah Visual

- **Karakter:** Monochrome Neo-Bank ala Revolut / Apple Wallet / Mercury — tenang, tajam, presisi tinggi, bebas dekorasi warna berlebih.
- **Anti Kotak-di-Dalam-Kotak:** Angka utama saldo berdiri langsung di atas kanvas terbuka (*Open Canvas Hero*), diikuti strip 3 metrik sejajar (`Bersih`, `Masuk`, `Keluar`) dan 3 aksi cepat proporsional (`Dompet`, `Cocokkan`, `Ekspor`). Seluruh aksi tambah manual dipusatkan ke **1 Floating Action Button (`+`) tunggal** di pojok kanan bawah pada semua tab kecuali `Chat`.
- **Arsitektur Adaptif Penuh (Bukan Kotak HP di Desktop):**
  - **Desktop (`lg` / `>= 1024px`):** Layout 2 kolom penuh layar (`100dvh`, `overflow-hidden`) berisi **Left Sidebar Minimalis (`w-64`)** di kiri (tanpa tombol `+ Catat`) dan **Main Workspace** lebar (`max-w-6xl` untuk Dashboard & Riwayat; `max-w-3xl` untuk Chat) di kanan, tanpa Floating Bottom Dock.
  - **Mobile (`< 1024px`):** Mobile-first penuh layar dengan **Floating Pill Bottom Dock** monokrom ramping untuk 3 tab (`Chat`, `Dashboard`, `Riwayat`) yang otomatis bersembunyi saat keyboard Chat terbuka, serta FAB (`+`) kanan bawah di atas dock pada tab non-`Chat`.
- **Dashboard Ringkas & Settings Drill-Down:** Dashboard memadukan dompet terurut saldo positif (`Lihat semua (N)`), 1 Hub Kesehatan Keuangan, banner Dana Darurat adaptif, dan 1 Kartu Analitik ber-tab (`Tren` | `Pengeluaran` | `Dompet` di mobile; berdampingan di desktop). `SettingsSheet` tampil 1 layar ringkas dengan 3 grup menu dan sub-halaman *drill-down* (`← Kembali`) untuk `Kelola Dompet` dan `Info Pembayaran WA`.
- **Dials:** `ENERGY 1-2` (monokrom tenang & tegas), `RHYTHM 3` (open-canvas hero, strip 4 aksi cepat, wallet deck/grid, 12-kolom Bento desktop, grafik berdampingan), `MOTION 2` (transisi `150ms-200ms`, berhenti penuh pada `prefers-reduced-motion: reduce`).

---

## 2. Palet Warna (Terverifikasi WCAG AA)

Semua pasangan warna telah diverifikasi melalui `contrast-check.py` (normal text `>= 4.5:1`, large text `>= 3.0:1`).

### Light Mode
| Token | Nilai | Peran | Rasio Kontras |
| :--- | :--- | :--- | :--- |
| `--monetra-canvas` | `#F5F5F7` | Kanvas utama (abu kertas bersih) | Dasar |
| `--monetra-surface` | `#FFFFFF` | Permukaan kartu & sidebar | Dasar kartu |
| `--monetra-surface-muted` | `#EFEFF2` | Kontrol pasif, pill tray, & inner well | Dasar kontrol |
| `--monetra-border` | `rgba(0, 0, 0, 0.08)` | Hairline border kartu & divider | Halus |
| `--monetra-border-strong` | `rgba(0, 0, 0, 0.16)` | Border input & tombol sekunder | >= 3:1 kontrol |
| `--monetra-ink` | `#0F0F12` | Teks utama & nominal Rupiah | `19.14:1` di `#FFFFFF` / `17.58:1` di `#F5F5F7` |
| `--monetra-ink-secondary` | `#52525B` | Label & keterangan penting | `7.73:1` di `#FFFFFF` / `7.10:1` di `#F5F5F7` |
| `--monetra-ink-muted` | `#63636E` | Metadata & sublabel di kanvas | `5.45:1` di `#F5F5F7` |
| `--monetra-accent` | `#0F0F12` | CTA primer & tab aktif (Obsidian) | `19.14:1` dengan `#FFFFFF` |
| `--monetra-on-accent` | `#FFFFFF` | Teks/ikon di atas CTA primer | `19.14:1` |

### Dark Mode
| Token | Nilai | Peran | Rasio Kontras |
| :--- | :--- | :--- | :--- |
| `--monetra-canvas` | `#09090B` | Kanvas utama (Obsidian bersih) | Dasar |
| `--monetra-surface` | `#131316` | Permukaan kartu & sidebar arang | Dasar kartu |
| `--monetra-surface-muted` | `#1B1B1F` | Kontrol pasif, hover surface, & inner well | Dasar kontrol |
| `--monetra-border` | `rgba(255, 255, 255, 0.08)` | Hairline border kartu & divider | Halus |
| `--monetra-border-strong` | `rgba(255, 255, 255, 0.16)` | Border input & kontrol sekunder | >= 3:1 kontrol |
| `--monetra-ink` | `#FAFAFA` | Teks utama & nominal Rupiah | `19.06:1` di `#09090B` / `17.77:1` di `#131316` |
| `--monetra-ink-secondary` | `#A1A1AA` | Label & keterangan penting | `7.24:1` di `#131316` |
| `--monetra-ink-muted` | `#8A8A94` | Metadata & sublabel | `5.43:1` di `#131316` |
| `--monetra-accent` | `#FAFAFA` | CTA primer & tab aktif (Putih solid) | `19.06:1` dengan `#09090B` |
| `--monetra-on-accent` | `#09090B` | Teks/ikon di atas CTA primer | `19.06:1` |

### Warna Semantik Finansial (Hemat & Bermakna)
Dipakai hanya untuk kondisi finansial nyata, tidak pernah sebagai dekorasi merek:
- **Pemasukan / Surplus / Aman:** Light `#047857` (`5.48:1` di `#FFFFFF`) | Dark `#34D399` (`9.65:1` di `#131316`)
- **Peringatan / Mendekati Batas / Jatuh Tempo:** Light `#92400E` di `#FFFBEB` (`6.84:1`) | Dark `#FBBF24` (`11.11:1` di `#131316`)
- **Pengeluaran / Defisit / Terlambat / Destruktif:** Light `#BE123C` (`6.29:1` di `#FFFFFF`) | Dark `#FB7185` (`6.89:1` di `#131316`)

### Palet Grafik Recharts
- **Cashflow Bar Chart:** Pemasukan `#10B981`, Pengeluaran `#F43F5E`, Grid `rgba(113,113,122,0.18)`, Axis `#71717A`.
- **Breakdown Donut Chart:** 1) `#71717A` (Graphite Zinc), 2) `#10B981` (Calm Emerald), 3) `#F59E0B` (Warm Amber), 4) `#F43F5E` (Muted Rose), 5) `#8B5CF6` (Soft Violet), Lainnya `#A1A1AA` (Mist Zinc).

---

## 3. Tipografi, Scrollbar & Aksesibilitas

- **Font:** `Plus Jakarta Sans` (patuh penuh pada CSP `web/public/_headers`).
- **Angka Wajib `tabular-nums`:** Seluruh nominal Rupiah, persentase, sisa hari, timer, dan tombol keypad memakai `.tabular-nums`.
- **Skala Tipografi:**
  - Open Canvas Hero Balance: `text-4xl sm:text-[42px]` / `font-extrabold` / `tracking-[-0.035em]` / `leading-none`
  - Nilai Metrik Bento: `text-xl` sampai `text-2xl` / `font-extrabold` / `tracking-tight`
  - Judul Halaman: `text-xl sm:text-2xl` / `font-extrabold` / `tracking-tight`
  - Judul Kartu: `text-sm` / `font-bold`
  - Label Ringkas: `text-xs` (`12px`) / `font-semibold`
- **Scrollbar Rapi:** Scrollbar vertikal memakai thumb `6px` semi-transparan halus (`scrollbar-width: thin` + `::-webkit-scrollbar`) menggantikan scrollbar tebal bawaan Windows; deretan kartu horizontal mobile memakai `.no-scrollbar`.
- **Tap Target & Glassmorphism Cap:** Tombol primer minimal `44x44px`. Maksimal 1 elemen memakai `backdrop-blur-xl` (Floating Pill Dock mobile).
- **Hierarki Z-Index:** Floating Pill Dock (mobile) & Global FAB (`+`) `z-30`, Primary Sheets/Dialogs `z-50`, Nested Overlays `z-[60]`, `AppUpdateModal` tetap `z-[70]`.
- **Copywriting UI:** Bahasa Indonesia sehari-hari yang lugas, tanpa em dash, dan tanpa jargon internal (`ledger`, `RPC`, `idempotency`, `hybrid_budget`, `baselineSource`).

---

## 4. Cetak Biru Tahap 2 & Tahap 3

### Tahap 2 — Chat (*Editorial AI Stream*) & Riwayat (*Compact Ledger Statement*)
1. **Chat (`ChatTab`, `ChatHeader`, `ChatComposer`, `SwipeableMessageRow`):**
   - **Editorial AI Stream (Tanpa Gelembung Kotak Berat):** Pesan balasan Monetra tampil bersih menyatu di kanvas (`max-w-3xl mx-auto` di desktop) dengan penanda avatar monokrom mungil dan tipografi lega; pesan pengguna tampil sebagai pill monokrom tegas rata kanan (`bg-[#0F0F12] text-white` light / `bg-[#FAFAFA] text-[#09090B]` dark).
   - **Composer:** Input bar ramping di bagian bawah kolom `max-w-3xl` dengan tombol kirim monokrom solid; di mobile tetap otomatis menyembunyikan Floating Pill Dock saat keyboard terbuka.
   - **Header Chat:** Di desktop minimal/terpadu dengan workspace (pengaturan sudah di Left Sidebar); di mobile tetap ringkas dengan tombol aksi sekunder.
2. **Riwayat (`HistoryTab`, `RecurringBillsSubTab`, `DebtsSubTab`, `QuickAddSheet`):**
   - **Header 1-Baris:** Judul, sub-tab pill monokrom (`Transaksi`, `Tagihan`, `Pinjaman`), pemilih periode, dan tombol `+ Catat` terintegrasi di header (menghapus FAB melayang).
   - **Desktop (`lg:`):** *Compact Ledger Statement* berbentuk tabel lebar (`max-w-6xl mx-auto`) dengan kolom sejajar (Tanggal, Deskripsi & Kategori, Dompet, Nominal `tabular-nums`, Aksi) dan pemisah *hairline*.
   - **Mobile (`< lg`):** Daftar transaksi padat per tanggal dengan baris bersih tanpa tumpukan border ganda.

### Tahap 3 — Sheets & Modals Operasional Monokrom
- **Komponen:** `SettingsSheet`, `BiometricSheet`, `ChangeEmailSheet`, `WalletManager`, `AuditReconcileSheet`, `BackupRestoreSheet`, `ExportCsvSheet`, `SplitBillShareSheet`, `AppUpdateModal`.
- **Aturan Visual:** Seluruh CTA primer dan tab aktif beralih dari Electric Cobalt ke monokrom solid (`bg-[#0F0F12] text-white` light / `bg-[#FAFAFA] text-[#09090B]` dark); permukaan memakai `--monetra-surface` & `--monetra-surface-muted` dengan *hairline border*; warna Emerald/Amber/Rose hanya untuk status semantik.
- **Z-Index & Guards:** Pertahankan 100% seluruh guard konkurensi, E2EE backup, Escape-to-close, dan `AppUpdateModal` di `z-[70]`.
