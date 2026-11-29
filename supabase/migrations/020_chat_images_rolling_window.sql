-- 020_chat_images_rolling_window.sql
-- Adds chat image storage columns, pruned flag, partial index, and private Storage bucket
-- for the 3-image Rolling Window FIFO policy.

-- 1. Idempotent columns on public.chat_messages
ALTER TABLE public.chat_messages
    ADD COLUMN IF NOT EXISTS image_path TEXT,
    ADD COLUMN IF NOT EXISTS image_mime TEXT,
    ADD COLUMN IF NOT EXISTS image_context TEXT,
    ADD COLUMN IF NOT EXISTS image_pruned BOOLEAN NOT NULL DEFAULT false;

-- 2. Partial index for fast active-image lookup & pruning
CREATE INDEX IF NOT EXISTS idx_chat_messages_user_images
    ON public.chat_messages (user_id, created_at DESC)
    WHERE image_path IS NOT NULL;

-- 3. Private Storage bucket for chat receipt/photo uploads
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'chat-images',
    'chat-images',
    false,
    8388608,
    ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO NOTHING;
