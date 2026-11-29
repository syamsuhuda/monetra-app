-- supabase/reset_data.sql
-- Clean atomic reset for Monetra financial, conversation, receipt metadata, and transient data.
--
-- DIPERTAHANKAN (TIDAK DIHAPUS — akun, kredensial login, & master setup):
--   - public.users                  (akun user, default wallet, rekening payment_accounts split bill)
--   - public.app_security_settings  (hash PIN, token_version, recovery_email)
--   - public.webauthn_credentials   (Passkey / sidik jari / Face ID)
--   - public.wallets                (daftar dompet dipertahankan; saldo di-reset ke 0)
--   - public.categories             (master kategori pengeluaran & pemasukan)
--   - public.category_rules         (aturan auto-kategori)
--
-- DIHAPUS (data transaksi, utang, budget, log chat, metadata gambar struk, & cache sementara):
--   - Transaksi & penyesuaian saldo : pending_balance_adjustments, debt_payments, debts,
--                                     receivables, transactions
--   - Struk, chat & memori AI       : pending_receipts, chat_messages (termasuk log chat,
--                                     reply_to_message_id, receipt_memory, split_bill_payload,
--                                     tx_meta, image_path, image_sha256)
--   - Budget & target               : category_budgets, budgets, savings_goals
--   - Cache & token sementara       : idempotency_keys, webauthn_challenges, pin_otp_codes
--
-- CATATAN PENTING GAMBAR STRUK (Supabase Storage bucket `chat-images`):
--   Supabase memblokir `DELETE FROM storage.objects` langsung lewat SQL (trigger storage.protect_delete)
--   karena file fisik berada di object storage. Setelah menjalankan script SQL ini, kosongkan file
--   fisik foto struk melalui:
--     Supabase Dashboard -> Storage -> bucket "chat-images" -> Empty bucket

BEGIN;

-- 1. Financial & Split Bill transactional data (urutan aman terhadap FK)
DELETE FROM public.wallet_reconciliations;
DELETE FROM public.pending_balance_adjustments;
DELETE FROM public.debt_payments;
DELETE FROM public.debts;
DELETE FROM public.receivables;
DELETE FROM public.transactions;

-- 2. Receipt drafts & full chat history (beserta metadata gambar struk & memori struk)
DELETE FROM public.pending_receipts;
UPDATE public.chat_messages
SET reply_to_message_id = NULL
WHERE reply_to_message_id IS NOT NULL;
DELETE FROM public.chat_messages;

-- 3. Budgets & savings goals
DELETE FROM public.category_budgets;
DELETE FROM public.budgets;
DELETE FROM public.savings_goals;

-- 4. Transient security challenges, OTP codes, & idempotency cache
--    (TIDAK menghapus public.app_security_settings maupun public.webauthn_credentials)
DELETE FROM public.idempotency_keys;
DELETE FROM public.webauthn_challenges;
DELETE FROM public.pin_otp_codes;

-- 5. Reset seluruh saldo dompet kembali ke 0 (baris dompet tetap dipertahankan)
UPDATE public.wallets
SET initial_balance = 0,
    current_balance = 0,
    last_reconciled_at = NULL;

COMMIT;
