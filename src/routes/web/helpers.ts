import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { createSupabaseAdmin } from '../../lib/supabase';
import type { IdempotentExecutionResponse } from '../../services/idempotencyService';
import { TransactionService } from '../../services/transactionService';
import type { UserRecord, WebChatButton, WebChatMessage } from '../../types/domain';
import type { Env } from '../../types/env';

export const UuidSchema = z.string().uuid('ID transaksi tidak valid.');

export interface ResolvedWebContext {
  supabase: ReturnType<typeof createSupabaseAdmin>;
  txService: TransactionService;
  user: UserRecord;
}

/**
 * Initializes Supabase admin client + TransactionService and resolves the canonical user
 * consistently across all /api/v1/web/* handlers.
 */
export async function resolveWebContext(
  c: Context<{ Bindings: Env }>
): Promise<
  | { ok: true; ctx: ResolvedWebContext }
  | { ok: false; response: Response }
> {
  const supabase = createSupabaseAdmin(c.env);
  const txService = new TransactionService(supabase);
  const user = await txService.resolveCanonicalUser(c.env.APP_USER_ID);
  if (!user) {
    return {
      ok: false,
      response: c.json({ error: 'Canonical user not found in public.users' }, 404),
    };
  }

  return {
    ok: true,
    ctx: { supabase, txService, user },
  };
}

/**
 * Parses request JSON body against a Zod schema, returning HTTP 400 with the first
 * issue message (or fallback) when invalid.
 */
export async function parseJsonBody<T extends z.ZodTypeAny>(
  c: Context<{ Bindings: Env }>,
  schema: T,
  fallbackMessage: string
): Promise<
  | { ok: true; data: z.infer<T> }
  | { ok: false; response: Response }
> {
  const body = await c.req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? fallbackMessage;
    return { ok: false, response: c.json({ error: firstIssue }, 400) };
  }
  return { ok: true, data: parsed.data };
}

export function isValidUuid(value: string): boolean {
  return UuidSchema.safeParse(value).success;
}

export function makeWebMessage(
  role: 'user' | 'assistant',
  text: string,
  buttons?: WebChatButton[],
  idOverride?: string
): WebChatMessage {
  return {
    id: idOverride || crypto.randomUUID(),
    role,
    text,
    ...(buttons && buttons.length > 0 ? { buttons } : {}),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Schedules a non-blocking background task via Cloudflare ExecutionContext.waitUntil,
 * falling back to safe await in unit tests where executionCtx is unavailable.
 */
export async function scheduleBackgroundTask(
  c: Context<{ Bindings: Env }>,
  task: Promise<unknown>
): Promise<void> {
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    await task;
  }
}

export function sendIdempotentResponse(
  c: Context<{ Bindings: Env }>,
  res: IdempotentExecutionResponse
): Response {
  if (res.replayed) {
    c.header('X-Idempotency-Replayed', 'true');
  }
  if (res.retryAfterSeconds !== undefined) {
    c.header('Retry-After', String(res.retryAfterSeconds));
  }
  return c.json(res.body, res.status as ContentfulStatusCode);
}
