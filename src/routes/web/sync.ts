import { Hono } from 'hono';
import { computeSyncState } from '../../services/syncStateService';
import type { Env } from '../../types/env';
import { resolveWebContext } from './helpers';

export const webSyncRoutes = new Hono<{ Bindings: Env }>();

/**
 * GET /api/v1/web/sync-state
 * Returns opaque per-domain sync fingerprints (`financeVersion`, `chatVersion`, `settingsVersion`).
 * Automatically protected by `requireWebAuth` mounted on `/web/*`.
 */
webSyncRoutes.get('/sync-state', async (c) => {
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
  c.header('Pragma', 'no-cache');

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  try {
    const syncState = await computeSyncState(supabase, user.id);
    return c.json(syncState, 200);
  } catch (err) {
    console.error(
      '[sync-state] Failed to compute sync state:',
      err instanceof Error ? err.message : 'ERR'
    );
    return c.json({ error: 'Gagal memeriksa status sinkronisasi.' }, 503);
  }
});
