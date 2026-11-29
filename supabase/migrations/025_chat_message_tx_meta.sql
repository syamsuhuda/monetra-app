-- 025_chat_message_tx_meta.sql
-- Persists lightweight transaction confirmation metadata & guardrail warnings on chat_messages
-- for instant 1-tap verification, Edit, and Undo directly inside the chat bubble.

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS tx_meta JSONB NULL;
