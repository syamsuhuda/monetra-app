# Monetra Web PWA Design System (Neo-Bank Bento)

Acuan visual tunggal untuk redesign Web PWA `monetra-app` di Tahap 1 (Fondasi, App Shell, Auth/PIN, Dashboard), Tahap 2 (Chat & Riwayat), dan Tahap 3 (Sheets & Modals).

## 1. Identitas & Arah Visual

- **Karakter:** Neo-Bank Bento mobile-first yang tenang, presisi, dan padat informasi tanpa terasa penuh.
- **Prinsip Permukaan:** Kanvas netral lembut membingkai kartu Bento berpermukaan solid dengan radius besar (`20px` sampai `24px`) dan garis tepi tipis (*hairline border*), menggantikan gaya blok Emerald lama.
- **Fokus Hierarki:** Satu kartu utama gelap (*Midnight Obsidian*) memusatkan perhatian pada total saldo dan kekayaan bersih. Seluruh kartu pendukung duduk datar di atas kanvas dengan pembeda permukaan dan tipografi, bukan bayangan tebal.
- **Dials:** `ENERGY 2` (tegas tapi tenang), `RHYTHM 3` (komposisi bervariasi: Hero gelap, strip dompet horizontal, bento 2-kolom, kartu penuh interaktif, grafik), `MOTION 2` (transisi singkat `150ms-200ms`, berhenti total pada `prefers-reduced-motion: reduce`).

## 2. Palet Warna (Terverifikasi WCAG AA)

Semua rasio kontras di bawah telah diverifikasi menggunakan rumus WCAG 2.x (`contrast-check.py`): normal text >= 4.5:1, large text >= 3.0:1.

### Light Mode
| Token | Hex | Peran | Rasio Kontras |
| :--- | :--- | :--- | :--- |
| `--monetra-canvas` | `#F2F4F7` | Latar kanvas utama | Dasar |
| `--monetra-surface` | `#FFFFFF` | Permukaan kartu Bento | Dasar kartu |
| `--monetra-surface-muted` | `#F6F8FB` | Sumur dalam (*inner well*) & kontrol pasif | Dasar sumur |
| `--monetra-border` | `#E4E7EC` | Hairline border kartu & pemisah | Halus |
| `--monetra-border-strong` | `#D0D5DD` | Border input & tombol sekunder | >= 3:1 kontrol |
| `--monetra-ink` | `#0F172A` | Teks utama & nominal Rupiah | 17.85:1 di `#FFFFFF` |
| `--monetra-ink-secondary` | `#475467` | Label & keterangan penting | 7.69:1 di `#FFFFFF` |
| `--monetra-ink-muted` | `#526071` | Metadata & sublabel di kanvas | 5.83:1 di `#F2F4F7` |
| `--monetra-accent` | `#2563EB` | Electric Cobalt (CTA primer, tab aktif, focus ring) | 5.17:1 teks putih |
| `--monetra-accent-strong` | `#1D4ED8` | Hover CTA & teks aksen di permukaan terang | 6.70:1 di `#FFFFFF` |
| `--monetra-accent-soft` | `#EFF6FF` | Latar pill aktif & tombol aksen sekunder | 6.16:1 dengan `#1D4ED8` |
| `--monetra-hero-bg` | `#0F172A` | Hero Bento Card (Midnight Obsidian) | 17.06:1 teks `#F8FAFC` |

### Dark Mode
| Token | Hex | Peran | Rasio Kontras |
| :--- | :--- | :--- | :--- |
| `--monetra-canvas` | `#0B0E14` | Latar kanvas gelap (OLED-friendly charcoal) | Dasar |
| `--monetra-surface` | `#141923` | Permukaan kartu Bento gelap | Dasar kartu |
| `--monetra-surface-muted` | `#1B2230` | Sumur dalam & kontrol pasif | Dasar sumur |
| `--monetra-border` | `#232B3B` | Hairline border kartu gelap | Halus |
| `--monetra-border-strong` | `#323D52` | Border input & kontrol sekunder | >= 3:1 kontrol |
| `--monetra-ink` | `#F8FAFC` | Teks utama & nominal Rupiah | 16.82:1 di `#141923` |
| `--monetra-ink-secondary` | `#A1AEC2` | Label & keterangan penting | 7.84:1 di `#141923` |
| `--monetra-ink-muted` | `#8B98AE` | Metadata & sublabel | 6.04:1 di `#141923` |
| `--monetra-accent` | `#3B82F6` | Electric Cobalt CTA gelap | Fokus & aksi utama |
| `--monetra-accent-text` | `#60A5FA` | Teks/ikon aksen di kartu gelap | 6.92:1 di `#141923` |
| `--monetra-accent-soft` | `#172554` / `rgba(59,130,246,0.16)` | Latar pill aktif gelap | 8.11:1 dengan `#93C5FD` |
| `--monetra-hero-bg` | `#161E2E` | Hero Bento Card gelap dengan border `#2A354D` | 15.2:1 teks `#F8FAFC` |

### Warna Semantik Finansial (Hemat & Bermakna)
Dipakai hanya untuk menandai kondisi finansial aktual, bukan dekorasi:
- **Positif / Pemasukan / Aman:** Light `#047857` pada `#ECFDF5` (5.21:1) | Dark `#34D399` pada `rgba(16,185,129,0.14)`
- **Peringatan / Mendekati Batas:** Light `#92400E` pada `#FFFBEB` (6.84:1) | Dark `#FBBF24` pada `rgba(245,158,11,0.14)`
- **Negatif / Pengeluaran / Terlambat:** Light `#BE123C` pada `#FFF1F2` (5.72:1) | Dark `#FB7185` pada `rgba(244,63,94,0.14)`

### Palet Grafik Recharts
- **Cashflow Bar Chart:** Pemasukan `#10B981` (emerald semantik), Pengeluaran `#F43F5E` (rose semantik), Grid `#94A3B8` opacity `0.20`, Axis text `#64748B` (light) / `#94A3B8` (dark).
- **Breakdown Donut Chart:** 1) `#2563EB` (Cobalt), 2) `#10B981` (Emerald), 3) `#F59E0B` (Amber), 4) `#6366F1` (Indigo), 5) `#F43F5E` (Rose), Lainnya `#64748B` (Slate).

## 3. Tipografi & Angka Finansial

- **Font:** `Plus Jakarta Sans` (sudah diizinkan CSP `fonts.googleapis.com` dan `fonts.gstatic.com`, tanpa CDN tambahan).
- **Angka Wajib `tabular-nums`:** Semua nilai Rupiah, persentase, countdown, dan angka keypad memakai `.tabular-nums` (`font-variant-numeric: tabular-nums`) agar kolom nominal sejajar stabil.
- **Skala Tipografi Mobile:**
  - Hero Saldo: `text-[30px]` / `leading-tight` / `font-extrabold` / `tracking-[-0.03em]`
  - Nilai Metrik Bento: `text-xl` sampai `text-2xl` / `font-extrabold` / `tracking-tight`
  - Judul Halaman: `text-lg` / `font-extrabold` / `tracking-tight`
  - Judul Kartu: `text-sm` / `font-bold`
  - Label Ringkas: `text-xs` (`12px`) / `font-semibold` (hindari teks body di bawah `11px` untuk keterbacaan mobile).

## 4. Radius, Elevation & Dose Caps

- **Radius Terukur:**
  - Kartu Bento utama & Sheet: `rounded-3xl` (`24px`)
  - Sub-kartu / inner well / tombol primer: `rounded-2xl` (`16px`)
  - Kontrol kompak / input inline: `rounded-xl` (`12px`)
  - Pill murni (Floating Bottom Dock, Period Pill, status tag): `rounded-full`
- **Glassmorphism Cap:** Maksimal 1 elemen aktif memakai `backdrop-blur-xl`, yaitu **Floating Pill Bottom Dock**. Semua kartu Bento tetap solid agar kontras angka maksimal.
- **Shadow Cap:** Kartu Bento memakai `border` halus tanpa bayangan berat. Bayangan elevation hanya dipakai pada elemen melayang: Floating Pill Dock, FAB Catat, Tooltip grafik, dan Modal/Sheet.
- **Tap Target & Safe Area:** Tombol interaktif utama minimal `44x44px`. Area konten scroll di Dashboard/Riwayat menyisakan `pb-32` agar kartu terbawah tidak tertutup Floating Pill Dock.

## 5. Keputusan Desain (Alasan 1-Baris)

1. **Electric Cobalt menggantikan Emerald:** Memisahkan identitas merek dari warna hijau semantik pemasukan/surplus sehingga warna hijau hanya muncul saat ada makna positif.
2. **Hero Bento Card gelap di atas kanvas terang:** Menciptakan jangkar visual instan ke saldo utama tanpa perlu blok warna mencolok atau gradient generik.
3. **Floating Pill Bottom Dock:** Menghemat ruang tepi layar, menandai tab aktif dengan pill Cobalt tegas, dan tetap patuh pada perilaku auto-hide saat keyboard Chat terbuka.
4. **Hairline border tanpa nested-shadow:** Menjaga kerapatan data finansial tetap tenang dan mudah dipindai di layar HP 360px sampai 480px.
5. **Copywriting natural Indonesia:** Singkat, langsung ke inti tindakan, tanpa istilah teknis internal (`ledger`, `RPC`, `hybrid_budget`, `baselineSource`), dan tanpa em dash.

## 6. Panduan Lanjutan Tahap 2 & Tahap 3

### Tahap 2 (Chat & Riwayat)
- **Chat (`ChatTab`, `ChatHeader`, `ChatComposer`):** Header solid bersih mengikuti `--monetra-surface` + border `--monetra-border`; gelembung pesan user memakai Cobalt (`#2563EB` light / `#1D4ED8` dark) dengan teks putih, gelembung bot memakai `--monetra-surface` + hairline border; komposer berbentuk pill di atas Floating Dock (saat keyboard tertutup) atau menempel rapi di atas keyboard (saat dock tersembunyi).
- **Riwayat (`HistoryTab`, `RecurringBillsSubTab`, `DebtsSubTab`):** Segmented control sub-tab (`Transaksi`, `Tagihan`, `Pinjaman`) memakai style pill tray yang sama dengan toggle grafik Dashboard (`bg-monetra-surfaceMuted` + pill aktif solid); daftar item dikelompokkan dalam kartu Bento `rounded-3xl` per tanggal/grup dengan `pb-32` agar aman dari Floating Dock.

### Tahap 3 (Sheets & Modals)
- **Bottom Sheets (`QuickAddSheet`, `SettingsSheet`, `WalletManagerSheet`, `AuditReconcileSheet`, `BackupRestoreSheet`, `ExportCsvSheet`, `SplitBillShareSheet`):** Container `rounded-t-3xl sm:rounded-3xl`, permukaan `--monetra-surface`, border `--monetra-border`, handle bar atas opsional, tombol tutup `44x44px`, Escape-to-close konsisten, dan CTA utama memakai Electric Cobalt (`bg-monetra-cobalt`).
- **Z-Index Contract:** Floating Dock `z-30`, FAB `z-20`, Sticky Banner dalam flow layout, Sheets/Dialogs `z-50`, `AppUpdateModal` tetap `z-[70]` (tidak boleh tertimpa elemen lain).
