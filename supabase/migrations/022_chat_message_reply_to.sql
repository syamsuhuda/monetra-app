-- 022_chat_message_reply_to.sql
-- Adds idempotent `reply_to_message_id` (UUID) column and partial index on `public.chat_messages`
-- to support swipe-to-reply message quoting and historical reply context for Gemini.

ALTER TABLE public.chat_messages
    ADD COLUMN IF NOT EXISTS reply_to_message_id UUID NULL
        REFERENCES public.chat_messages(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_to
    ON public.chat_messages (reply_to_message_id)
    WHERE reply_to_message_id IS NOT NULL;
