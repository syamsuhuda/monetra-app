import { Hono } from 'hono';
import { timingSafeEqualStrings, verifyMetaSignature } from '../lib/crypto';
import { createSupabaseAdmin } from '../lib/supabase';
import { formatReplyForWhatsApp } from '../lib/whatsappFormatter';
import { BotOrchestrator } from '../services/botOrchestrator';
import {
  computeSha256Hex,
  executeIdempotent,
} from '../services/idempotencyService';
import { TransactionService } from '../services/transactionService';
import {
  WhatsAppService,
  formatUnsupportedMessageReply,
} from '../services/whatsappService';
import type { Env } from '../types/env';
import {
  type ExtractedWhatsAppMessage,
  WhatsAppWebhookPayloadSchema,
  extractInboundMessages,
} from '../types/whatsapp';

export const webhookRoutes = new Hono<{ Bindings: Env }>();

const MAX_META_WEBHOOK_BODY_BYTES = 1 * 1024 * 1024; // 1 MB

async function readBoundedArrayBuffer(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; buffer: ArrayBuffer } | { ok: false }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false };
    }
  }

  if (!request.body) {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > maxBytes) return { ok: false };
    return { ok: true, buffer: buf };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, buffer: merged.buffer };
}

function parseAllowedNumbers(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((n) => n.trim().replace(/^\+/, ''))
      .filter(Boolean)
  );
}

/**
 * Meta Cloud API Webhook Verification (GET /api/v1/webhook/whatsapp)
 */
webhookRoutes.get('/webhook/whatsapp', (c) => {
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');

  if (
    mode === 'subscribe' &&
    token &&
    c.env.META_VERIFY_TOKEN &&
    timingSafeEqualStrings(token, c.env.META_VERIFY_TOKEN) &&
    challenge
  ) {
    return c.text(challenge, 200);
  }

  return c.json({ error: 'Forbidden: Invalid verify token' }, 403);
});

/**
 * Meta Cloud API Inbound Messages (POST /api/v1/webhook/whatsapp)
 */
webhookRoutes.post('/webhook/whatsapp', async (c) => {
  const bounded = await readBoundedArrayBuffer(
    c.req.raw,
    MAX_META_WEBHOOK_BODY_BYTES
  );
  if (!bounded.ok) {
    return c.json({ error: 'Payload Too Large' }, 413);
  }
  const rawBody = bounded.buffer;
  const signature = c.req.header('X-Hub-Signature-256');

  const isValidSignature = await verifyMetaSignature(
    rawBody,
    signature,
    c.env.META_APP_SECRET
  );

  if (!isValidSignature) {
    return c.json({ error: 'Unauthorized: Invalid webhook signature' }, 401);
  }

  let jsonPayload: unknown;
  try {
    const bodyText = new TextDecoder().decode(rawBody);
    jsonPayload = JSON.parse(bodyText);
  } catch {
    return c.json({ error: 'Bad Request: Invalid JSON' }, 400);
  }

  const parsedPayload = WhatsAppWebhookPayloadSchema.safeParse(jsonPayload);
  if (!parsedPayload.success) {
    return c.json(
      {
        error: 'Bad Request: Invalid WhatsApp webhook payload',
      },
      400
    );
  }

  const inboundMessages = extractInboundMessages(parsedPayload.data);
  if (inboundMessages.length === 0) {
    return c.json({ status: 'ignored' }, 200);
  }

  const allowedNumbers = parseAllowedNumbers(c.env.ALLOWED_WA_NUMBERS);
  const processPromise = handleInboundMessages(
    inboundMessages,
    allowedNumbers,
    c.env
  );

  try {
    c.executionCtx.waitUntil(processPromise);
  } catch {
    await processPromise;
  }

  return c.json({ status: 'accepted' }, 200);
});

async function handleInboundMessages(
  messages: ExtractedWhatsAppMessage[],
  allowedNumbers: Set<string>,
  env: Env
): Promise<void> {
  const supabase = createSupabaseAdmin(env);
  const txService = new TransactionService(supabase);
  const orchestrator = new BotOrchestrator(txService);
  const waService = new WhatsAppService(env);
  const timeZone = env.DEFAULT_TIMEZONE || 'Asia/Jakarta';

  await Promise.all(
    messages.map(async (msg) => {
      try {
        // Strict Whitelisting + Silent Drop
        if (!allowedNumbers.has(msg.from)) {
          return;
        }

        const user = await txService.findWhitelistedUser(msg.from);
        if (!user) {
          return;
        }

        const idemKey = `wa_meta:${msg.waMessageId}`.slice(0, 128);
        const requestHash = await computeSha256Hex(
          JSON.stringify({ waMessageId: msg.waMessageId, from: msg.from, kind: msg.kind })
        );
        await executeIdempotent({
          supabase,
          userId: user.id,
          key: idemKey,
          endpoint: 'POST /api/v1/webhook/whatsapp',
          requestHash,
          staleSeconds: 120,
          execute: async () => {
            if (msg.kind === 'unsupported') {
              await waService.sendTextMessage(
                msg.from,
                formatUnsupportedMessageReply()
              );
              return { status: 200, body: { ok: true, kind: 'unsupported' } };
            }

            const result = await orchestrator.processMessage({
              user,
              text: msg.text,
              source: 'whatsapp',
              externalMessageId: msg.waMessageId,
              timeZone,
            });

            if (result.kind === 'duplicate') {
              return { status: 200, body: { ok: true, kind: 'duplicate' } };
            }

            const waText = formatReplyForWhatsApp(result.text);
            await waService.sendTextMessage(msg.from, waText);

            if (result.aiUnavailable) {
              return { status: 503, body: { ok: false, retryable: true } };
            }
            return { status: 200, body: { ok: true } };
          },
        });
      } catch (err) {
        const errCode = err instanceof Error ? err.message : 'Unknown error';
        console.error('[webhook] Processing failed:', errCode);
      }
    })
  );
}
