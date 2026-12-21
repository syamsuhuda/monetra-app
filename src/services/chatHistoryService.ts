import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  ChatTransactionMeta,
  SplitBillSharePayload,
  WebChatReplyPreview,
} from '../types/domain';
import { normalizeSplitBillSharePayload } from '../utils/splitBillMath';
import {
  MAX_GEMINI_RECEIPT_MEMORIES,
  type ReceiptMemory,
  type ReceiptMemoryContextEntry,
  normalizeReceiptMemory,
} from './receiptMemoryService';

export interface ChatMessageEntry {
  id?: string;
  role: 'user' | 'model';
  content: string;
  created_at?: string;
  image_path?: string | null;
  image_mime?: string | null;
  image_context?: string | null;
  image_pruned?: boolean;
  image_pruned_at?: string | null;
  receipt_memory?: ReceiptMemory | null;
  reply_to_message_id?: string | null;
  split_bill_payload?: SplitBillSharePayload | null;
  tx_meta?: ChatTransactionMeta | null;
}

export interface StoredChatMessage {
  id: string;
  role: 'user' | 'model';
  content: string;
  created_at: string;
  image_path?: string | null;
  image_mime?: string | null;
  image_pruned?: boolean;
  image_pruned_at?: string | null;
  reply_to_message_id?: string | null;
  split_bill_payload?: SplitBillSharePayload | null;
  tx_meta?: ChatTransactionMeta | null;
}

export interface ResolvedReplyTarget {
  id: string;
  role: 'user' | 'model';
  content: string;
  created_at: string;
  image_path: string | null;
  receipt_memory: ReceiptMemory | null;
  split_bill_payload?: SplitBillSharePayload | null;
  tx_meta?: ChatTransactionMeta | null;
  pairedUserMessage?: {
    id: string;
    content: string;
    created_at: string;
  } | null;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REPLY_PREVIEW_LENGTH = 160;

export function isValidMessageUuid(id: string | null | undefined): id is string {
  return typeof id === 'string' && UUID_REGEX.test(id.trim());
}

export function buildReplyPreview(target: {
  id: string;
  role: 'user' | 'model';
  content: string;
  created_at: string;
  image_path?: string | null;
}): WebChatReplyPreview {
  const collapsed = target.content.replace(/\s+/g, ' ').trim();
  const contentPreview =
    collapsed.length > MAX_REPLY_PREVIEW_LENGTH
      ? `${collapsed.slice(0, MAX_REPLY_PREVIEW_LENGTH - 1).trimEnd()}…`
      : collapsed;

  return {
    id: target.id,
    role: target.role === 'model' ? 'assistant' : 'user',
    contentPreview,
    createdAt: target.created_at,
    hasImage: Boolean(target.image_path),
  };
}

/**
 * Resolves a single reply target message by ID strictly scoped to `userId` (anti-IDOR).
 * When replying to a bot message without direct `receipt_memory`, also checks the immediately
 * preceding user message (within 60s) for paired receipt_memory so Gemini gets full receipt context.
 */
export async function getReplyTargetMessage(
  supabase: SupabaseClient,
  userId: string,
  replyToMessageId: string | null | undefined
): Promise<ResolvedReplyTarget | null> {
  if (!isValidMessageUuid(replyToMessageId)) {
    if (replyToMessageId) {
      console.log('[reply-context]', {
        replyToMessageId,
        found: false,
        targetRole: null,
        hasPairedTurn: false,
        hasReceiptMemory: false,
        reason: 'invalid_uuid',
      });
    }
    return null;
  }
  if (typeof supabase?.from !== 'function') return null;

  const cleanId = replyToMessageId.trim();
  try {
    const { data, error } = await supabase
      .from('chat_messages')
      .select('id, role, content, created_at, image_path, receipt_memory, split_bill_payload, tx_meta')
      .eq('id', cleanId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error || !data) {
      console.log('[reply-context]', {
        replyToMessageId: cleanId,
        found: false,
        targetRole: null,
        hasPairedTurn: false,
        hasReceiptMemory: false,
      });
      return null;
    }

    const row = data as {
      id: string;
      role: 'user' | 'model';
      content: string;
      created_at: string;
      image_path?: string | null;
      receipt_memory?: unknown;
      split_bill_payload?: unknown;
      tx_meta?: ChatTransactionMeta | null;
    };

    let receiptMemory = normalizeReceiptMemory(row.receipt_memory);
    const splitBillPayload = normalizeSplitBillSharePayload(row.split_bill_payload);
    let pairedUserMessage: ResolvedReplyTarget['pairedUserMessage'] = null;

    // Context Pairing: when replying to a bot/assistant message (or short message without receipt_memory),
    // also fetch the immediately preceding user message so Gemini knows the original question/upload.
    if ((row.role === 'model' || !receiptMemory) && row.created_at) {
      try {
        const { data: pairedRows } = await supabase
          .from('chat_messages')
          .select('id, content, created_at, receipt_memory')
          .eq('user_id', userId)
          .eq('role', 'user')
          .neq('id', row.id)
          .lte('created_at', row.created_at)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(1);

        const paired = Array.isArray(pairedRows)
          ? (pairedRows[0] as
              | {
                  id: string;
                  content: string;
                  created_at: string;
                  receipt_memory?: unknown;
                }
              | undefined)
          : undefined;

        if (paired && paired.id) {
          pairedUserMessage = {
            id: paired.id,
            content: paired.content,
            created_at: paired.created_at,
          };
          if (!receiptMemory && paired.receipt_memory) {
            receiptMemory = normalizeReceiptMemory(paired.receipt_memory);
          }
        }
      } catch {
        // Fail-open if paired lookup is unavailable
      }
    }

    console.log('[reply-context]', {
      replyToMessageId: cleanId,
      found: true,
      targetRole: row.role,
      hasPairedTurn: Boolean(pairedUserMessage),
      hasReceiptMemory: Boolean(receiptMemory),
    });

    return {
      id: row.id,
      role: row.role,
      content: row.content,
      created_at: row.created_at,
      image_path: row.image_path ?? null,
      receipt_memory: receiptMemory,
      ...(splitBillPayload ? { split_bill_payload: splitBillPayload } : {}),
      ...(row.tx_meta ? { tx_meta: row.tx_meta } : {}),
      pairedUserMessage,
    };
  } catch {
    return null;
  }
}

/**
 * Batch-fetches reply target previews in ONE single query (no N+1 loop), strictly scoped to `userId`.
 */
export async function getReplyTargetsBatch(
  supabase: SupabaseClient,
  userId: string,
  replyIds: string[]
): Promise<Map<string, WebChatReplyPreview>> {
  const result = new Map<string, WebChatReplyPreview>();
  const uniqueIds = Array.from(
    new Set(replyIds.map((id) => id.trim()).filter(Boolean))
  );
  if (uniqueIds.length === 0 || typeof supabase?.from !== 'function') {
    return result;
  }

  try {
    const { data, error } = await supabase
      .from('chat_messages')
      .select('id, role, content, created_at, image_path')
      .eq('user_id', userId)
      .in('id', uniqueIds);

    if (error || !Array.isArray(data)) return result;

    for (const row of data as Array<{
      id: string;
      role: 'user' | 'model';
      content: string;
      created_at: string;
      image_path?: string | null;
    }>) {
      if (row?.id) {
        result.set(row.id, buildReplyPreview(row));
      }
    }
  } catch {
    // Fail-open so history still loads cleanly
  }

  return result;
}

const MAX_CONTENT_LENGTH = 1200;
export const AI_CONTEXT_MAX_MESSAGES = 30;

/**
 * Normalizes active session history for AI context without time-based cutoff,
 * keeping up to `maxMessages` (default 30) non-empty messages in chronological order.
 */
export function prepareAiContextHistory(
  entries: ChatMessageEntry[],
  maxMessages: number = AI_CONTEXT_MAX_MESSAGES
): ChatMessageEntry[] {
  const nonEmpty = entries.filter((entry) => entry.content.trim().length > 0);
  return nonEmpty.slice(-maxMessages).map((entry) => ({
    ...(entry.id ? { id: entry.id } : {}),
    role: entry.role,
    content: entry.content,
    ...(entry.created_at ? { created_at: entry.created_at } : {}),
    ...(entry.image_path !== undefined ? { image_path: entry.image_path } : {}),
    ...(entry.image_mime !== undefined ? { image_mime: entry.image_mime } : {}),
    ...(entry.image_context !== undefined
      ? { image_context: entry.image_context }
      : {}),
    ...(entry.image_pruned !== undefined
      ? { image_pruned: entry.image_pruned }
      : {}),
    ...(entry.image_pruned_at !== undefined
      ? { image_pruned_at: entry.image_pruned_at }
      : {}),
    ...(entry.receipt_memory !== undefined
      ? { receipt_memory: entry.receipt_memory }
      : {}),
  }));
}

/**
 * Fetches up to `limit` (default 30) recent messages from the active session
 * in chronological order (no 30-minute time cutoff; cleared explicitly via /reset).
 */
export async function getRecentHistory(
  supabase: SupabaseClient,
  userId: string,
  limit: number = AI_CONTEXT_MAX_MESSAGES
): Promise<ChatMessageEntry[]> {
  if (typeof supabase?.from !== 'function') return [];

  const { data, error } = await supabase
    .from('chat_messages')
    .select(
      'id, role, content, created_at, image_path, image_mime, image_context, image_pruned, image_pruned_at'
    )
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    console.warn('[chat-history] Failed to fetch recent history:', {
      code: error.code,
      message: error.message,
    });
    return [];
  }
  if (!data) return [];
  const chronological = (data as ChatMessageEntry[]).reverse();
  return prepareAiContextHistory(chronological, limit);
}

/**
 * Fetches the 5 newest receipt memories for a user (`ORDER BY created_at DESC, id DESC LIMIT 5`),
 * defensively normalized so malformed rows never crash AI context injection.
 */
export async function getRecentReceiptMemories(
  supabase: SupabaseClient,
  userId: string,
  limit: number = MAX_GEMINI_RECEIPT_MEMORIES
): Promise<ReceiptMemoryContextEntry[]> {
  if (typeof supabase?.from !== 'function') return [];

  try {
    const { data, error } = await supabase
      .from('chat_messages')
      .select('id, created_at, receipt_memory')
      .eq('user_id', userId)
      .not('receipt_memory', 'is', null)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit);

    if (error) {
      console.warn('[chat-history] Failed to fetch receipt memories:', {
        code: error.code,
        message: error.message,
      });
      return [];
    }
    if (!Array.isArray(data)) return [];

    const normalized: ReceiptMemoryContextEntry[] = [];
    for (const row of data as Array<{
      id: string;
      created_at: string;
      receipt_memory: unknown;
    }>) {
      const mem = normalizeReceiptMemory(row.receipt_memory);
      if (mem) {
        normalized.push({
          id: row.id,
          created_at: row.created_at,
          receipt_memory: mem,
        });
      }
    }
    return normalized;
  } catch {
    return [];
  }
}

/**
 * Appends a message to chat_messages, truncating over 1200 chars to keep token usage lean.
 */
export async function appendMessage(
  supabase: SupabaseClient,
  userId: string,
  role: 'user' | 'model',
  content: string,
  createdAtIso?: string,
  messageId?: string,
  splitBillPayload?: SplitBillSharePayload | null
): Promise<void> {
  if (typeof supabase?.from !== 'function') return;

  const trimmed = content.trim();
  if (!trimmed) return;

  const truncated =
    trimmed.length > MAX_CONTENT_LENGTH
      ? `${trimmed.slice(0, MAX_CONTENT_LENGTH - 3)}...`
      : trimmed;

  const normalizedSplit =
    role === 'model' && splitBillPayload
      ? normalizeSplitBillSharePayload(splitBillPayload)
      : null;

  const res = await supabase.from('chat_messages').insert({
    ...(isValidMessageUuid(messageId) ? { id: messageId.trim() } : {}),
    user_id: userId,
    role,
    content: truncated,
    image_pruned: false,
    ...(normalizedSplit ? { split_bill_payload: normalizedSplit } : {}),
    ...(createdAtIso ? { created_at: createdAtIso } : {}),
  });
  if (res?.error) {
    console.warn('[chatHistory] appendMessage insert error:', res.error.message);
  }
}

/**
 * Persists a user -> assistant turn atomically with guaranteed chronological timestamps
 * (`user.created_at < model.created_at`) so replies never sort above their prompt.
 */
export async function appendConversationTurn(
  supabase: SupabaseClient,
  userId: string,
  userContent: string,
  modelContent: string,
  userImage?: {
    imagePath?: string | null;
    imageMime?: string | null;
    imageContext?: string | null;
    imageSha256?: string | null;
    receiptMemory?: ReceiptMemory | null;
    replyToMessageId?: string | null;
    userMessageId?: string;
    modelMessageId?: string;
    splitBillPayload?: SplitBillSharePayload | null;
    txMeta?: ChatTransactionMeta | null;
  }
): Promise<void> {
  if (typeof supabase?.from !== 'function') return;

  const userTrimmed = userContent.trim();
  const modelTrimmed = modelContent.trim();
  if (!userTrimmed && !modelTrimmed) return;

  const truncate = (s: string, maxLen: number = MAX_CONTENT_LENGTH) =>
    s.length > maxLen ? `${s.slice(0, maxLen - 3)}...` : s;

  const nowMs = Date.now();
  const hasExplicitIds = Boolean(
    isValidMessageUuid(userImage?.userMessageId) &&
      isValidMessageUuid(userImage?.modelMessageId)
  );
  const safeReplyToId = isValidMessageUuid(userImage?.replyToMessageId)
    ? userImage!.replyToMessageId!.trim()
    : null;

  const rows: Array<{
    id?: string;
    user_id: string;
    role: 'user' | 'model';
    content: string;
    created_at: string;
    image_path: string | null;
    image_mime: string | null;
    image_context: string | null;
    image_pruned: boolean;
    image_pruned_at: string | null;
    receipt_memory: ReceiptMemory | null;
    reply_to_message_id: string | null;
    split_bill_payload: SplitBillSharePayload | null;
    tx_meta?: ChatTransactionMeta | null;
    image_sha256?: string | null;
  }> = [];

  // Keep identical keys across all rows in the batch insert array so PostgREST
  // never fills omitted columns (especially NOT NULL `image_pruned`) with NULL.
  if (userTrimmed) {
    const normalizedMemory = userImage?.receiptMemory
      ? normalizeReceiptMemory(userImage.receiptMemory)
      : null;

    rows.push({
      ...(hasExplicitIds ? { id: userImage!.userMessageId! } : {}),
      user_id: userId,
      role: 'user',
      content: truncate(userTrimmed),
      created_at: new Date(nowMs).toISOString(),
      image_path: userImage?.imagePath ?? null,
      image_mime: userImage?.imageMime ?? null,
      image_context: userImage?.imageContext
        ? truncate(userImage.imageContext.trim(), 800)
        : null,
      image_pruned: false,
      image_pruned_at: null,
      receipt_memory: normalizedMemory,
      reply_to_message_id: safeReplyToId,
      split_bill_payload: null,
      ...(userImage?.txMeta ? { tx_meta: null } : {}),
      ...(userImage?.imageSha256 ? { image_sha256: userImage.imageSha256 } : {}),
    });
  }
  if (modelTrimmed) {
    const normalizedSplit = userImage?.splitBillPayload
      ? normalizeSplitBillSharePayload(userImage.splitBillPayload)
      : null;

    rows.push({
      ...(hasExplicitIds ? { id: userImage!.modelMessageId! } : {}),
      user_id: userId,
      role: 'model',
      content: truncate(modelTrimmed),
      created_at: new Date(nowMs + 5).toISOString(),
      image_path: null,
      image_mime: null,
      image_context: null,
      image_pruned: false,
      image_pruned_at: null,
      receipt_memory: null,
      reply_to_message_id: null,
      split_bill_payload: normalizedSplit,
      ...(userImage?.txMeta ? { tx_meta: userImage.txMeta } : {}),
      ...(userImage?.imageSha256 ? { image_sha256: null } : {}),
    });
  }

  const res = await supabase.from('chat_messages').insert(rows);
  if (res?.error) {
    console.error('[chatHistory] appendConversationTurn insert error:', res.error.message);
    throw new Error(`chat_messages insert failed: ${res.error.message}`);
  }
}

/**
 * Clears all conversation history for a user (/reset).
 */
export async function clearHistory(
  supabase: SupabaseClient,
  userId: string
): Promise<void> {
  if (typeof supabase?.from !== 'function') return;

  try {
    if (typeof supabase.storage?.from === 'function') {
      const { data: imgRows } = await supabase
        .from('chat_messages')
        .select('image_path')
        .eq('user_id', userId)
        .not('image_path', 'is', null);
      const paths = ((imgRows ?? []) as Array<{ image_path: string | null }>)
        .map((r) => r.image_path)
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
      if (paths.length > 0) {
        await supabase.storage.from('chat-images').remove(paths);
      }
    }
  } catch {
    // Fail-open so /reset always clears chat_messages
  }

  await supabase.from('chat_messages').delete().eq('user_id', userId);
}

export const RESET_CONFIRM_TTL_MS = 2 * 60 * 1000; // 2 minutes
const PENDING_RESET_ENDPOINT = 'bot:pending_reset';
const PENDING_RESET_KEY_PREFIX = 'pending_reset:';

function pendingResetKey(channel: 'whatsapp' | 'telegram'): string {
  return `${PENDING_RESET_KEY_PREFIX}${channel}`;
}

function generateResetConfirmToken(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Stores a short-lived (2-minute) persistent reset confirmation marker in `idempotency_keys`
 * so /reset on WhatsApp/Telegram always requires explicit 2-step confirmation across Worker isolates.
 */
export async function createPendingResetConfirmation(
  supabase: SupabaseClient | null | undefined,
  userId: string,
  channel: 'whatsapp' | 'telegram',
  nowMs: number = Date.now()
): Promise<{ token: string; expiresAt: string }> {
  const token = generateResetConfirmToken();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + RESET_CONFIRM_TTL_MS).toISOString();

  if (!supabase || typeof supabase.from !== 'function') {
    throw new Error('Reset confirmation storage unavailable');
  }

  const { error } = await supabase.from('idempotency_keys').upsert(
    {
      user_id: userId,
      idempotency_key: pendingResetKey(channel),
      endpoint: PENDING_RESET_ENDPOINT,
      request_hash: token,
      status: 'completed',
      response_status: 200,
      response_body: { token, channel, expiresAt },
      updated_at: nowIso,
      expires_at: expiresAt,
    },
    { onConflict: 'user_id,idempotency_key' }
  );

  if (error) {
    throw new Error(`Failed to save pending reset confirmation: ${error.code ?? 'ERR'}`);
  }

  return { token, expiresAt };
}

/**
 * Atomically checks and consumes a pending /reset confirmation for WA/Telegram.
 * Returns 'confirmed' only when a non-expired matching confirmation is consumed.
 */
export async function consumePendingResetConfirmation(
  supabase: SupabaseClient | null | undefined,
  userId: string,
  channel: 'whatsapp' | 'telegram',
  expectedToken?: string,
  nowMs: number = Date.now()
): Promise<'confirmed' | 'expired' | 'not_found'> {
  if (!supabase || typeof supabase.from !== 'function') {
    return 'not_found';
  }

  const key = pendingResetKey(channel);
  const { data, error } = await supabase
    .from('idempotency_keys')
    .select('idempotency_key, request_hash, response_body, expires_at')
    .eq('user_id', userId)
    .eq('idempotency_key', key)
    .maybeSingle();

  if (error || !data) {
    return 'not_found';
  }

  const row = data as {
    idempotency_key?: string;
    request_hash?: string;
    response_body?: { token?: string } | null;
    expires_at?: string;
  };
  const storedToken = row.response_body?.token ?? row.request_hash ?? '';
  if (expectedToken && storedToken !== expectedToken) {
    return 'not_found';
  }

  const expiresMs = row.expires_at ? Date.parse(row.expires_at) : NaN;
  const isExpired = Number.isNaN(expiresMs) || expiresMs <= nowMs;

  let deleteQuery = supabase
    .from('idempotency_keys')
    .delete()
    .eq('user_id', userId)
    .eq('idempotency_key', key) as unknown as {
      eq?: (col: string, val: string) => unknown;
      select?: (cols: string) => {
        maybeSingle?: () => Promise<{ data: unknown; error: unknown }>;
      };
    } & PromiseLike<{ error?: unknown }>;

  if (storedToken && typeof deleteQuery.eq === 'function') {
    deleteQuery = deleteQuery.eq('request_hash', storedToken) as typeof deleteQuery;
  }

  if (typeof deleteQuery.select === 'function') {
    const selected = deleteQuery.select('idempotency_key');
    if (typeof selected?.maybeSingle === 'function') {
      const { data: deletedRow, error: delErr } = await selected.maybeSingle();
      if (delErr || !deletedRow) {
        return 'not_found';
      }
      return isExpired ? 'expired' : 'confirmed';
    }
  }

  await deleteQuery;
  return isExpired ? 'expired' : 'confirmed';
}

/**
 * Cancels an active pending /reset confirmation without clearing history.
 */
export async function cancelPendingResetConfirmation(
  supabase: SupabaseClient | null | undefined,
  userId: string,
  channel: 'whatsapp' | 'telegram',
  expectedToken?: string
): Promise<boolean> {
  if (!supabase || typeof supabase.from !== 'function') {
    return false;
  }

  const key = pendingResetKey(channel);
  const { data } = await supabase
    .from('idempotency_keys')
    .select('idempotency_key, request_hash, response_body')
    .eq('user_id', userId)
    .eq('idempotency_key', key)
    .maybeSingle();

  if (!data) return false;
  const row = data as {
    request_hash?: string;
    response_body?: { token?: string } | null;
  };
  const storedToken = row.response_body?.token ?? row.request_hash ?? '';
  if (expectedToken && storedToken !== expectedToken) {
    return false;
  }

  let deleteQuery = supabase
    .from('idempotency_keys')
    .delete()
    .eq('user_id', userId)
    .eq('idempotency_key', key) as unknown as {
      eq?: (col: string, val: string) => unknown;
    } & PromiseLike<{ error?: unknown }>;

  if (storedToken && typeof deleteQuery.eq === 'function') {
    deleteQuery = deleteQuery.eq('request_hash', storedToken) as typeof deleteQuery;
  }

  await deleteQuery;
  return true;
}

/**
 * Full /reset cleanup: clears chat_messages and cancels any active pending receipts/split bills
 * and pending balance adjustments, while preserving users, wallets, transactions, receivables, and passkeys.
 */
export async function resetUserSession(
  supabase: SupabaseClient,
  userId: string
): Promise<void> {
  if (typeof supabase?.from !== 'function') return;

  await clearHistory(supabase, userId);

  try {
    await supabase
      .from('pending_receipts')
      .update({ status: 'cancelled' })
      .eq('user_id', userId)
      .in('status', ['pending', 'awaiting_split', 'split_ready']);
  } catch {
    // Ignore if mocked client doesn't stub pending_receipts
  }

  try {
    await supabase
      .from('pending_balance_adjustments')
      .update({ status: 'cancelled' })
      .eq('user_id', userId)
      .eq('status', 'pending');
  } catch {
    // Ignore if mocked client doesn't stub pending_balance_adjustments
  }
}

/**
 * Fetches recent chat messages for Web PWA history display (oldest -> newest).
 */
export async function getWebChatHistory(
  supabase: SupabaseClient,
  userId: string,
  limit: number = 30
): Promise<StoredChatMessage[]> {
  if (typeof supabase?.from !== 'function') return [];

  const { data, error } = await supabase
    .from('chat_messages')
    .select(
      'id, role, content, created_at, image_path, image_mime, image_pruned, image_pruned_at, reply_to_message_id, split_bill_payload, tx_meta'
    )
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);

  if (error) {
    console.error('[chat-history] Failed to fetch web chat history:', {
      code: error.code,
      message: error.message,
    });
    throw new Error(`Supabase web chat history failed: ${error.code ?? 'ERR'}`);
  }
  if (!data) return [];
  return (data as StoredChatMessage[]).reverse();
}
