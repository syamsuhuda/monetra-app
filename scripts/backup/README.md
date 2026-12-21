# Backup Otomatis Terenkripsi VPS → Google Drive

Paket ini mencadangkan database PostgreSQL Supabase (`pg_dump` format custom) dan seluruh objek di bucket Storage `chat-images` (sinkronisasi inkremental hemat egress), mengenkripsi hasilnya secara asimetris dengan `age`, lalu mengunggah ke Google Drive melalui `rclone`.

## Batas Keamanan (Penting)

Ini adalah **encrypted server-side backup**, **bukan** *zero-knowledge backup*:
- VPS memegang kredensial baca database (`SUPABASE_DB_URL`) dan `SUPABASE_SERVICE_ROLE_KEY` agar cron otomatis bisa membaca data live.
- File cadangan yang tersimpan di Google Drive terenkripsi menggunakan **public key `age`** (`age1...`). VPS **tidak** menyimpan *private key*, sehingga kebocoran Google Drive saja tidak dapat membuka isi backup.
- *Private key* (`AGE-SECRET-KEY-...`) wajib disimpan **offline** (misalnya di password manager dan cadangan terpisah).

## 1. Instalasi Prasyarat di Linux VPS (Ubuntu/Debian)

```bash
sudo apt-get update
sudo apt-get install -y postgresql-client age rclone curl tar util-linux
```

Pastikan `node` (Node.js 20+) sudah tersedia di `PATH` cron (cek `command -v node`).

## 2. Buat Keypair `age` (Di Perangkat Lokal Aman)

Jalankan di komputer lokal Anda (bukan di VPS):

```bash
age-keygen -o monetra-backup.key
```

- Salin baris `public key: age1...` ke `AGE_PUBLIC_KEY` di `backup.env` pada VPS.
- Simpan isi file `monetra-backup.key` (*private key*) secara offline di password manager, lalu hapus salinan polos di disk yang tidak terenkripsi.

## 3. Konfigurasi `rclone` untuk Google Drive

```bash
rclone config
```

Buat remote bernama `gdrive` dengan tipe `drive` (disarankan scope `drive.file` bila hanya mengakses folder yang dibuat `rclone`). Uji dengan:

```bash
rclone lsd gdrive:
```

## 4. Siapkan `backup.env` di VPS

```bash
sudo mkdir -p /root/.config/monetra-backup /var/lib/monetra-backup/storage-mirror
sudo cp scripts/backup/backup.env.example /root/.config/monetra-backup/backup.env
sudo chmod 600 /root/.config/monetra-backup/backup.env
sudo chmod +x scripts/backup/monetra-backup.sh scripts/backup/monetra-restore-verify.sh
```

Isi seluruh nilai placeholder di `/root/.config/monetra-backup/backup.env`. Skrip akan menolak berjalan bila izin file bukan `600`/`400` atau bila `AGE_PUBLIC_KEY` tidak diawali `age1`.

## 5. Uji Manual & Jadwal `crontab`

Jalankan uji pertama secara manual:

```bash
sudo /path/ke/monetra-app/scripts/backup/monetra-backup.sh
```

Tambahkan ke `sudo crontab -e` (contoh harian pukul `02:30 WIB` / `19:30 UTC`):

```cron
30 19 * * * /path/ke/monetra-app/scripts/backup/monetra-backup.sh >> /var/log/monetra-backup.log 2>&1
```

Catatan retensi default:
- `daily/YYYY-MM-DD`: disimpan 14 hari.
- `weekly/YYYY-MM-DD` (salinan setiap hari Minggu WIB): disimpan 28 hari (4 minggu).
- Folder lama hanya dipangkas setelah unggahan baru terverifikasi ukuran byte-nya di remote.

## 6. SOP *Restore Drill* (Wajib di Proyek Supabase Terpisah)

Unduh salah satu folder tanggal dari Google Drive ke komputer lokal yang aman:

```bash
rclone copy gdrive:monetra-backups/daily/2026-12-22 ./restore-test
```

Uji checksum + dekripsi tanpa menyentuh database:

```bash
./scripts/backup/monetra-restore-verify.sh \
  --backup-dir ./restore-test \
  --identity ./monetra-backup.key \
  --confirm-target-is-non-production \
  --extract-only
```

Uji pemulihan penuh ke **proyek Supabase staging/terpisah** (skrip menolak bila URL sama dengan `SUPABASE_DB_URL` dan meminta ketik `RESTORE NON-PROD`):

```bash
./scripts/backup/monetra-restore-verify.sh \
  --backup-dir ./restore-test \
  --identity ./monetra-backup.key \
  --confirm-target-is-non-production \
  --target-db-url "postgresql://postgres.<STAGING_REF>:<PASS>@<STAGING_HOST>:5432/postgres?sslmode=require"
```

Setelah selesai, periksa jumlah baris tabel utama (`wallets`, `transactions`, `chat_messages`, `app_security_settings`) di proyek staging lalu hapus folder `./restore-test` lokal.
