-- 021_receipt_memory_and_watermark_pruning.sql
-- Idempotent migration for:
-- 1) Persistent receipt image path + watermark pruning timestamp (`image_pruned_at`)
-- 2) Structured 5-receipt Gemini memory (`receipt_memory` JSONB)
-- 3) Partial indexes for O(log N) watermark pruning (30 -> prune 10 oldest) & recent receipt memory lookup
-- 4) Private Supabase Storage bucket `chat-images`

-- 1. Columns on public.chat_messages (idempotent)
ALTER TABLE public.chat_messages
    ADD COLUMN IF NOT EXISTS image_path TEXT NULL,
    ADD COLUMN IF NOT EXISTS image_mime TEXT NULL,
    ADD COLUMN IF NOT EXISTS image_context TEXT NULL,
    ADD COLUMN IF NOT EXISTS image_pruned BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS image_pruned_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS receipt_memory JSONB NULL;

-- Backfill image_pruned_at for any legacy rows previously pruned under migration 020
UPDATE public.chat_messages
SET image_pruned_at = COALESCE(created_at, now())
WHERE image_pruned = true
  AND image_pruned_at IS NULL;

-- 2. Partial indexes for fast FIFO watermark pruning and 5-receipt Gemini memory retrieval
CREATE INDEX IF NOT EXISTS idx_chat_messages_user_active_images
    ON public.chat_messages (user_id, created_at ASC, id ASC)
    WHERE image_path IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_messages_user_receipt_memory
    ON public.chat_messages (user_id, created_at DESC, id DESC)
    WHERE receipt_memory IS NOT NULL;

-- 3. Ensure private Storage bucket `chat-images` exists (never public)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'chat-images',
    'chat-images',
    false,
    8388608,
    ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO NOTHING;
