import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAdmin } from '../lib/supabase';
import type { Env } from '../types/env';

export const CHAT_IMAGES_BUCKET = 'chat-images';

/**
 * Watermark auto-pruning policy for per-user receipt image storage:
 * Once a user has >= RECEIPT_STORAGE_MAX (30) active images in `chat_messages`,
 * delete the oldest RECEIPT_STORAGE_PRUNE_COUNT (10) physical files (FIFO by created_at ASC, id ASC)
 * leaving the 20 newest images intact, while preserving chat text & receipt_memory.
 */
export const RECEIPT_STORAGE_MAX = 30;
export const RECEIPT_STORAGE_PRUNE_COUNT = 10;

export type StorageEnv = Partial<Pick<Env, 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY'>>;

interface PruneCandidateRow {
  id: string;
  image_path: string | null;
  created_at: string;
}

function getAdminClient(
  env: StorageEnv,
  supabaseOverride?: SupabaseClient
): SupabaseClient | null {
  if (supabaseOverride) return supabaseOverride;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  return createSupabaseAdmin(env as Env);
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  return 'jpg';
}

export async function uploadChatImage(
  env: StorageEnv,
  params: {
    userId: string;
    imageBuffer: ArrayBuffer;
    mimeType: string;
  },
  supabaseOverride?: SupabaseClient
): Promise<{ path: string; mimeType: string } | null> {
  const supabase = getAdminClient(env, supabaseOverride);
  if (!supabase || typeof supabase.storage?.from !== 'function') {
    return null;
  }

  const mimeType = params.mimeType || 'image/jpeg';
  const ext = extensionForMime(mimeType);
  const path = `${params.userId}/${Date.now()}-${crypto.randomUUID()}.${ext}`;

  try {
    const { error } = await supabase.storage
      .from(CHAT_IMAGES_BUCKET)
      .upload(path, params.imageBuffer, {
        contentType: mimeType,
        upsert: false,
      });

    if (error) {
      console.warn('[storage] uploadChatImage failed:', error.message);
      return null;
    }

    return { path, mimeType };
  } catch (err) {
    console.warn('[storage] uploadChatImage error:', err);
    return null;
  }
}

export async function deleteChatImages(
  env: StorageEnv,
  paths: string[],
  supabaseOverride?: SupabaseClient
): Promise<void> {
  const validPaths = paths.map((p) => p.trim()).filter(Boolean);
  if (validPaths.length === 0) return;

  const supabase = getAdminClient(env, supabaseOverride);
  if (!supabase || typeof supabase.storage?.from !== 'function') return;

  try {
    const { error } = await supabase.storage
      .from(CHAT_IMAGES_BUCKET)
      .remove(validPaths);
    if (error) {
      console.warn('[storage] deleteChatImages failed:', error.message);
    }
  } catch (err) {
    console.warn('[storage] deleteChatImages error:', err);
  }
}

/**
 * Generates fresh signed URLs for all provided object keys in a SINGLE batch call
 * (`createSignedUrls`), avoiding N+1 signing loops while keeping `chat-images` private.
 * Partial per-item signing failures are safely skipped without failing the whole batch.
 */
export async function createSignedChatImageUrls(
  env: StorageEnv,
  paths: string[],
  expiresInSeconds: number = 3600,
  supabaseOverride?: SupabaseClient
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const uniquePaths = Array.from(
    new Set(paths.map((p) => p.trim()).filter(Boolean))
  );
  if (uniquePaths.length === 0) return result;

  const supabase = getAdminClient(env, supabaseOverride);
  if (!supabase || typeof supabase.storage?.from !== 'function') return result;

  try {
    const bucket = supabase.storage.from(CHAT_IMAGES_BUCKET);
    if (typeof bucket.createSignedUrls !== 'function') {
      console.warn('[storage] createSignedUrls is unavailable on storage client');
      return result;
    }

    const { data, error } = await bucket.createSignedUrls(
      uniquePaths,
      expiresInSeconds
    );

    if (error) {
      console.warn('[storage] batch createSignedUrls error:', error.message);
    }

    if (Array.isArray(data)) {
      for (const entry of data) {
        if (entry?.path && entry?.signedUrl && !entry.error) {
          result.set(entry.path, entry.signedUrl);
        }
      }
    }
  } catch (err) {
    console.warn('[storage] createSignedChatImageUrls error:', err);
  }

  return result;
}

/**
 * Watermark Auto-Pruning (Max 30 -> Prune 10 Oldest FIFO):
 * 1. Counts rows in `chat_messages` for `userId` where `image_path IS NOT NULL`.
 * 2. Only when count >= RECEIPT_STORAGE_MAX (30):
 *    - Selects the oldest RECEIPT_STORAGE_PRUNE_COUNT (10) rows ordered by
 *      `created_at ASC, id ASC LIMIT 10`.
 *    - Deletes their physical files from private bucket `chat-images` via `deleteChatImages`.
 *    - Updates those rows: `image_path = NULL, image_mime = NULL, image_pruned = true, image_pruned_at = NOW()`.
 *    - NEVER deletes chat_messages rows, NEVER clears `receipt_memory`, NEVER deletes transactions.
 * 3. Idempotent and wrapped in try/catch so pruning errors never break chat responses.
 */
export async function pruneOldReceiptImages(
  env: StorageEnv,
  userId: string,
  supabaseOverride?: SupabaseClient
): Promise<{ activeCount: number; prunedCount: number; deletedPaths: string[] }> {
  try {
    const supabase = getAdminClient(env, supabaseOverride);
    if (!supabase || typeof supabase.from !== 'function') {
      return { activeCount: 0, prunedCount: 0, deletedPaths: [] };
    }

    const { count, error: countErr } = await supabase
      .from('chat_messages')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .not('image_path', 'is', null);

    if (countErr || typeof count !== 'number') {
      if (countErr) {
        console.warn('[storage] prune count query failed:', countErr.message);
      }
      return { activeCount: 0, prunedCount: 0, deletedPaths: [] };
    }

    if (count < RECEIPT_STORAGE_MAX) {
      return { activeCount: count, prunedCount: 0, deletedPaths: [] };
    }

    const { data: oldestData, error: oldestErr } = await supabase
      .from('chat_messages')
      .select('id, image_path, created_at')
      .eq('user_id', userId)
      .not('image_path', 'is', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(RECEIPT_STORAGE_PRUNE_COUNT);

    if (oldestErr || !Array.isArray(oldestData) || oldestData.length === 0) {
      if (oldestErr) {
        console.warn('[storage] prune oldest query failed:', oldestErr.message);
      }
      return { activeCount: count, prunedCount: 0, deletedPaths: [] };
    }

    const targets = oldestData as PruneCandidateRow[];
    const targetIds = targets.map((r) => r.id).filter(Boolean);
    const deletedPaths = targets
      .map((r) => r.image_path)
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

    if (deletedPaths.length > 0) {
      try {
        await deleteChatImages(env, deletedPaths, supabase);
      } catch (err) {
        console.warn('[storage] prune deleteChatImages fail-open:', err);
      }
    }

    if (targetIds.length > 0) {
      const prunedAtIso = new Date().toISOString();
      const { error: updateErr } = await supabase
        .from('chat_messages')
        .update({
          image_path: null,
          image_mime: null,
          image_pruned: true,
          image_pruned_at: prunedAtIso,
        })
        .eq('user_id', userId)
        .in('id', targetIds)
        .not('image_path', 'is', null);

      if (updateErr) {
        console.warn('[storage] prune update chat_messages failed:', updateErr.message);
        return { activeCount: count, prunedCount: 0, deletedPaths };
      }
    }

    return {
      activeCount: count,
      prunedCount: targetIds.length,
      deletedPaths,
    };
  } catch (err) {
    console.warn('[storage] pruneOldReceiptImages unexpected error:', err);
    return { activeCount: 0, prunedCount: 0, deletedPaths: [] };
  }
}
