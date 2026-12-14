import type { Env } from '../../types/env';
import { isTransientException, isTransientUpstreamFailure } from './aiResilience';
import type { AiMessagePart } from './promptBuilder';
import { AI_AGENT_TOOLS } from './toolDeclarations';
import type { executeAgentTool } from './toolExecutors';

type ToolExecutionOutcome = Awaited<ReturnType<typeof executeAgentTool>>;

export const OPENAI_FALLBACK_CHAT_TIMEOUT_MS = 15_000;
export const OPENAI_FALLBACK_VISION_TIMEOUT_MS = 18_000;
export const OPENAI_FALLBACK_VISION_MAX_TOKENS = 4096;
export const OPENAI_FALLBACK_MAX_TOOL_ITERATIONS = 3;

export const OPENAI_FALLBACK_VISION_STRICT_SYSTEM_PREFIX =
  'You are a strict receipt OCR JSON extractor. Output ONLY one valid raw JSON object matching the requested schema. No analysis, no explanation, no markdown prose.';

export type FallbackAiEnv = Partial<
  Pick<
    Env,
    | 'FALLBACK_AI_BASE_URL'
    | 'FALLBACK_AI_API_KEY'
    | 'FALLBACK_AI_TEXT_MODEL'
    | 'FALLBACK_AI_VISION_MODEL'
    | 'FALLBACK_AI_PROVIDER_NAME'
  >
>;

export interface ResolvedFallbackAiConfig {
  baseUrl: string;
  endpoint: string;
  apiKey: string;
  model: string;
  providerName: string;
  isOpenRouter: boolean;
}

export interface OpenAiFunctionTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type OpenAiChatMessage =
  | { role: 'system'; content: string }
  | {
      role: 'user';
      content:
        | string
        | Array<
            | { type: 'text'; text: string }
            | { type: 'image_url'; image_url: { url: string } }
          >;
    }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAiToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/**
 * Validates and normalizes FALLBACK_AI_BASE_URL:
 * - Must start with https://
 * - Strips trailing slashes
 */
export function normalizeFallbackBaseUrl(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function resolveFallbackProviderName(
  baseUrl: string,
  explicitName?: string
): string {
  const cleanExplicit = explicitName?.trim();
  if (cleanExplicit) return cleanExplicit;
  try {
    return new URL(baseUrl).hostname || 'openai-compatible';
  } catch {
    return 'openai-compatible';
  }
}

/**
 * Parses a comma-separated list of fallback models (preserving order, deduplicated).
 */
export function parseFallbackModelList(raw?: string): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of raw.split(',')) {
    const clean = part.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      models.push(clean);
    }
  }
  return models;
}

function resolveFallbackConfigs(
  env: FallbackAiEnv | undefined,
  modelsRaw: string | undefined
): ResolvedFallbackAiConfig[] {
  if (!env) return [];
  const baseUrl = normalizeFallbackBaseUrl(env.FALLBACK_AI_BASE_URL);
  const apiKey = env.FALLBACK_AI_API_KEY?.trim() || '';
  const models = parseFallbackModelList(modelsRaw);
  if (!baseUrl || !apiKey || models.length === 0) return [];

  let isOpenRouter = false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    isOpenRouter = host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
  } catch {
    isOpenRouter = false;
  }

  const providerName = resolveFallbackProviderName(
    baseUrl,
    env.FALLBACK_AI_PROVIDER_NAME
  );
  const endpoint = `${baseUrl}/chat/completions`;

  return models.map((model) => ({
    baseUrl,
    endpoint,
    apiKey,
    model,
    providerName,
    isOpenRouter,
  }));
}

export function resolveTextFallbackConfigs(
  env?: FallbackAiEnv
): ResolvedFallbackAiConfig[] {
  return resolveFallbackConfigs(env, env?.FALLBACK_AI_TEXT_MODEL);
}

export function resolveVisionFallbackConfigs(
  env?: FallbackAiEnv
): ResolvedFallbackAiConfig[] {
  return resolveFallbackConfigs(env, env?.FALLBACK_AI_VISION_MODEL);
}

export function resolveTextFallbackConfig(
  env?: FallbackAiEnv
): ResolvedFallbackAiConfig | null {
  return resolveTextFallbackConfigs(env)[0] ?? null;
}

export function resolveVisionFallbackConfig(
  env?: FallbackAiEnv
): ResolvedFallbackAiConfig | null {
  return resolveVisionFallbackConfigs(env)[0] ?? null;
}

function buildOpenAiHeaders(config: ResolvedFallbackAiConfig): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (config.isOpenRouter) {
    headers['HTTP-Referer'] = 'https://monetra.app';
    headers['X-Title'] = 'Monetra';
  }
  return headers;
}

const GEMINI_SCHEMA_TYPE_MAP: Record<string, string> = {
  OBJECT: 'object',
  STRING: 'string',
  NUMBER: 'number',
  INTEGER: 'integer',
  BOOLEAN: 'boolean',
  ARRAY: 'array',
};

function convertGeminiSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => convertGeminiSchemaNode(item));
  }
  if (!node || typeof node !== 'object') {
    return node;
  }

  const input = node as Record<string, unknown>;
  const output: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if (key === 'type' && typeof value === 'string') {
      output[key] = GEMINI_SCHEMA_TYPE_MAP[value.toUpperCase()] ?? value.toLowerCase();
    } else if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const convertedProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        convertedProps[propName] = convertGeminiSchemaNode(propSchema);
      }
      output[key] = convertedProps;
    } else if (key === 'items') {
      output[key] = convertGeminiSchemaNode(value);
    } else if (Array.isArray(value)) {
      output[key] = [...value];
    } else if (value && typeof value === 'object') {
      output[key] = convertGeminiSchemaNode(value);
    } else {
      output[key] = value;
    }
  }

  return output;
}

/**
 * Deterministically converts Gemini functionDeclarations (single source of truth in toolDeclarations.ts)
 * into OpenAI-compatible tool definitions with lowercase JSON Schema types.
 */
export function convertGeminiToolsToOpenAi(
  geminiTools: ReadonlyArray<{
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
  }> = AI_AGENT_TOOLS
): OpenAiFunctionTool[] {
  return geminiTools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: (convertGeminiSchemaNode(
        tool.parameters ?? { type: 'OBJECT', properties: {} }
      ) ?? { type: 'object', properties: {} }) as Record<string, unknown>,
    },
  }));
}

/**
 * Strips Qwen/reasoning <think>...</think> blocks cleanly from assistant responses.
 */
export function sanitizeFallbackAssistantText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts a clean JSON object string from vision/model output, resilient to
 * <think>...</think> tags, markdown code fences, and surrounding commentary.
 */
export function extractJsonObject(raw: string): string {
  const withoutThink = sanitizeFallbackAssistantText(raw);
  if (!withoutThink) return '';

  const fencedMatch = withoutThink.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fencedMatch ? fencedMatch[1] : withoutThink).trim();

  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // Fall through to balanced-brace scanner
    }
  }

  const startIdx = candidate.indexOf('{');
  if (startIdx === -1) return candidate;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return candidate.slice(startIdx, i + 1).trim();
      }
    }
  }

  return candidate.slice(startIdx).trim();
}

function tryParseJsonObjectCandidate(raw: string): string | null {
  const extracted = extractJsonObject(raw);
  if (!extracted || !extracted.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(extracted);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return extracted;
    }
    return null;
  } catch {
    return null;
  }
}

function extractMessageTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          'text' in part &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function sanitizeFallbackLogBody(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/([?&](?:key|token|apikey|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(0, 300);
}

function convertGeminiContentsToOpenAiMessages(
  systemInstructionText: string,
  contents: Array<{ role: string; parts: AiMessagePart[] }>
): OpenAiChatMessage[] {
  const messages: OpenAiChatMessage[] = [
    { role: 'system', content: systemInstructionText },
  ];

  let syntheticCallCounter = 0;
  const pendingCallIdsByName = new Map<string, string[]>();

  for (const turn of contents) {
    const fcParts = turn.parts.filter(
      (p): p is { functionCall: { name: string; args?: Record<string, unknown> } } =>
        Boolean(p && typeof p === 'object' && 'functionCall' in p)
    );
    const frParts = turn.parts.filter(
      (p): p is { functionResponse: { name: string; response?: { result?: unknown } } } =>
        Boolean(p && typeof p === 'object' && 'functionResponse' in p)
    );
    const text = turn.parts
      .map((p) =>
        p &&
        typeof p === 'object' &&
        'text' in p &&
        !(p as { thought?: boolean }).thought &&
        typeof (p as { text?: unknown }).text === 'string'
          ? (p as { text: string }).text
          : ''
      )
      .filter(Boolean)
      .join('\n')
      .trim();

    if (fcParts.length > 0) {
      const openAiCalls: OpenAiToolCall[] = fcParts.map((fc) => {
        syntheticCallCounter += 1;
        const callId = `gemini_fc_${syntheticCallCounter}_${fc.functionCall.name}`;
        const queue = pendingCallIdsByName.get(fc.functionCall.name) ?? [];
        queue.push(callId);
        pendingCallIdsByName.set(fc.functionCall.name, queue);
        return {
          id: callId,
          type: 'function',
          function: {
            name: fc.functionCall.name,
            arguments: JSON.stringify(fc.functionCall.args ?? {}),
          },
        };
      });
      messages.push({
        role: 'assistant',
        content: text || null,
        tool_calls: openAiCalls,
      });
      continue;
    }

    if (frParts.length > 0) {
      for (const fr of frParts) {
        const queue = pendingCallIdsByName.get(fr.functionResponse.name);
        const callId =
          queue && queue.length > 0
            ? queue.shift()!
            : `gemini_fr_${++syntheticCallCounter}_${fr.functionResponse.name}`;
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: JSON.stringify(
            fr.functionResponse.response?.result ?? fr.functionResponse.response ?? {}
          ),
        });
      }
      continue;
    }

    if (!text) continue;
    messages.push({
      role: turn.role === 'model' ? 'assistant' : 'user',
      content: text,
    });
  }

  return messages;
}

async function fetchWithAbortTimeout(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export type OpenAiCompatibleChatResult =
  | {
      ok: true;
      replyText?: string;
      shortCircuit?: NonNullable<ToolExecutionOutcome['shortCircuit']>;
      toolCalls: string[];
      mutatingToolCalls?: string[];
      toolPayloads?: unknown[];
      providerName: string;
      model: string;
    }
  | {
      ok: false;
      httpStatus?: number;
      reason: string;
      isTransient: boolean;
      isTimeout?: boolean;
      toolCalls?: string[];
      mutatingToolCalls?: string[];
    };

function isFailedFallbackToolPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const obj = payload as Record<string, unknown>;
  return obj.ok === false || Boolean(obj.error);
}

function escapeHtmlLite(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function extractFallbackSecondaryNote(
  fnName: string,
  payload: unknown
): { plain: string; html: string } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const obj = payload as Record<string, unknown>;
  const rawMsg =
    typeof obj.message === 'string' && obj.message.trim()
      ? obj.message.trim()
      : typeof obj.error === 'string' && obj.error.trim()
        ? obj.error.trim()
        : null;
  if (obj.ok === false || obj.error || obj.needs_clarification) {
    const label = rawMsg ?? `Tindakan tambahan (${fnName}) belum dapat diselesaikan.`;
    return {
      plain: `⚠️ **Catatan Tambahan:**\n${label}`,
      html: `⚠️ <b>Catatan Tambahan:</b>\n${escapeHtmlLite(label)}`,
    };
  }
  return null;
}

export async function runOpenAiCompatibleChat(params: {
  config: ResolvedFallbackAiConfig;
  systemInstructionText: string;
  contents: Array<{ role: string; parts: AiMessagePart[] }>;
  executeTool: (
    fnName: string,
    fnArgs: Record<string, unknown>,
    isLastIteration?: boolean,
    callIndex?: number
  ) => Promise<ToolExecutionOutcome>;
  didMutateTool?: (fnName: string, outcome: ToolExecutionOutcome) => boolean;
  onMutation?: () => Promise<string | void>;
  tools?: OpenAiFunctionTool[];
  maxIterations?: number;
  timeoutMs?: number;
}): Promise<OpenAiCompatibleChatResult> {
  const {
    config,
    systemInstructionText,
    contents,
    executeTool,
    didMutateTool,
    onMutation,
    tools = convertGeminiToolsToOpenAi(AI_AGENT_TOOLS),
    maxIterations = OPENAI_FALLBACK_MAX_TOOL_ITERATIONS,
    timeoutMs = OPENAI_FALLBACK_CHAT_TIMEOUT_MS,
  } = params;

  const startMs = Date.now();
  console.log('[ai-fallback] start', {
    stage: 'chat',
    provider: config.providerName,
    model: config.model,
  });

  const messages = convertGeminiContentsToOpenAiMessages(
    systemInstructionText,
    contents
  );
  const executedTools: string[] = [];
  const mutatingTools: string[] = [];
  const toolPayloads: unknown[] = [];
  let useOpenRouterReasoningParam = config.isOpenRouter;

  for (let iter = 0; iter < maxIterations; iter++) {
    const iterRemainingMs = timeoutMs - (Date.now() - startMs);
    if (iter > 0 && iterRemainingMs <= 1_000) {
      return {
        ok: false,
        httpStatus: 504,
        reason: 'TimeoutError',
        isTransient: true,
        isTimeout: true,
      };
    }
    const callTimeoutMs = Math.max(1_000, iterRemainingMs);
    let response: Response | null = null;
    let lastErrorBody = '';
    const reasoningVariants = useOpenRouterReasoningParam
      ? [{ reasoning: { effort: 'low', exclude: true } }, {}]
      : [{}];

    for (let rIdx = 0; rIdx < reasoningVariants.length; rIdx++) {
      try {
        response = await fetchWithAbortTimeout(
          config.endpoint,
          {
            method: 'POST',
            headers: buildOpenAiHeaders(config),
            body: JSON.stringify({
              model: config.model,
              messages,
              tools,
              tool_choice: 'auto',
              temperature: 0.1,
              max_tokens: 2048,
              ...reasoningVariants[rIdx],
            }),
          },
          callTimeoutMs
        );
      } catch (err) {
        const errorName = err instanceof Error ? err.name : 'UnknownError';
        const errorMessage = err instanceof Error ? err.message : String(err);
        const isTimeout = errorName === 'AbortError' || errorName === 'TimeoutError';
        console.error('[ai-fallback] exception', {
          stage: 'chat',
          provider: config.providerName,
          model: config.model,
          errorName,
          errorMessage: errorMessage.slice(0, 300),
          elapsedMs: Date.now() - startMs,
        });
        return {
          ok: false,
          httpStatus: isTimeout ? 504 : 503,
          reason: errorName,
          isTransient: isTransientException(err),
          isTimeout,
        };
      }

      if (response.ok) break;
      lastErrorBody = await response.text().catch(() => '');
      const isReasoningRejected =
        response.status === 400 &&
        /reasoning/i.test(lastErrorBody) &&
        rIdx < reasoningVariants.length - 1;
      if (isReasoningRejected) {
        useOpenRouterReasoningParam = false;
        console.warn('[ai-fallback] retrying chat without reasoning parameter', {
          provider: config.providerName,
          model: config.model,
          status: response.status,
        });
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      const status = response?.status ?? 500;
      console.error('[ai-fallback] non-200 response', {
        stage: 'chat',
        provider: config.providerName,
        model: config.model,
        status,
        elapsedMs: Date.now() - startMs,
        bodySnippet: sanitizeFallbackLogBody(lastErrorBody),
      });
      return {
        ok: false,
        httpStatus: status,
        reason: `http_${status}`,
        isTransient: isTransientUpstreamFailure(status, lastErrorBody),
        ...(executedTools.length > 0 ? { toolCalls: executedTools } : {}),
        ...(mutatingTools.length > 0 ? { mutatingToolCalls: mutatingTools } : {}),
      };
    }

    let payload: {
      choices?: Array<{
        message?: {
          role?: string;
          content?: unknown;
          tool_calls?: OpenAiToolCall[];
        };
      }>;
    };
    try {
      payload = (await response.json()) as typeof payload;
    } catch (err) {
      console.error('[ai-fallback] exception', {
        stage: 'chat',
        provider: config.providerName,
        model: config.model,
        errorName: err instanceof Error ? err.name : 'InvalidJsonResponse',
        errorMessage: err instanceof Error ? err.message.slice(0, 300) : 'invalid_json_response',
        elapsedMs: Date.now() - startMs,
      });
      return {
        ok: false,
        httpStatus: 502,
        reason: 'invalid_json_response',
        isTransient: true,
      };
    }

    const assistantMsg = payload.choices?.[0]?.message;
    if (!assistantMsg) {
      console.error('[ai-fallback] non-200 response', {
        stage: 'chat',
        provider: config.providerName,
        model: config.model,
        status: 502,
        elapsedMs: Date.now() - startMs,
        bodySnippet: 'empty_choices',
      });
      return {
        ok: false,
        httpStatus: 502,
        reason: 'empty_choices',
        isTransient: true,
      };
    }

    const toolCalls = Array.isArray(assistantMsg.tool_calls)
      ? assistantMsg.tool_calls.filter((tc) => tc?.function?.name)
      : [];

    if (toolCalls.length > 0) {
      const assistantText = extractMessageTextContent(assistantMsg.content);
      messages.push({
        role: 'assistant',
        content: assistantText || null,
        tool_calls: toolCalls,
      });

      let pendingShortCircuit:
        | NonNullable<ToolExecutionOutcome['shortCircuit']>
        | undefined;
      const secondaryNotes: Array<{ plain: string; html: string }> = [];
      const isLastIter = iter === maxIterations - 1;

      for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
        const tc = toolCalls[tcIdx];
        const fnName = tc.function.name;
        const rawArgs = tc.function.arguments ?? '{}';
        let parsedArgs: Record<string, unknown>;

        try {
          const parsed = rawArgs.trim() ? JSON.parse(rawArgs) : {};
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Tool arguments must be a JSON object');
          }
          parsedArgs = parsed as Record<string, unknown>;
        } catch (parseErr) {
          console.warn('[ai-fallback] malformed tool arguments JSON', {
            provider: config.providerName,
            model: config.model,
            tool: fnName,
            error: parseErr instanceof Error ? parseErr.message : 'parse_error',
          });
          messages.push({
            role: 'tool',
            tool_call_id: tc.id || `call_${iter}_${fnName}`,
            content: JSON.stringify({
              error: 'INVALID_TOOL_ARGUMENTS_JSON',
              message:
                'Argumen tool bukan JSON objek yang valid. Perbaiki format JSON argumen lalu panggil ulang atau jawab dengan teks biasa.',
            }),
          });
          continue;
        }

        executedTools.push(fnName);
        const toolOutcome = await executeTool(fnName, parsedArgs, isLastIter, tcIdx);
        if (
          toolOutcome.responsePayload !== undefined &&
          !isFailedFallbackToolPayload(toolOutcome.responsePayload)
        ) {
          toolPayloads.push(toolOutcome.responsePayload);
        }
        const mutated = didMutateTool
          ? didMutateTool(fnName, toolOutcome)
          : Boolean(toolOutcome.mutated);
        if (mutated) {
          mutatingTools.push(fnName);
          if (onMutation) {
            const refreshedSystemPrompt = await onMutation();
            if (typeof refreshedSystemPrompt === 'string' && messages[0]?.role === 'system') {
              messages[0] = { role: 'system', content: refreshedSystemPrompt };
            }
          }
        }

        if (toolOutcome.shortCircuit) {
          if (!pendingShortCircuit) {
            pendingShortCircuit = toolOutcome.shortCircuit;
          } else {
            pendingShortCircuit = {
              ...pendingShortCircuit,
              plainText: `${pendingShortCircuit.plainText}\n\n${toolOutcome.shortCircuit.plainText}`,
              htmlText: `${pendingShortCircuit.htmlText}\n\n${toolOutcome.shortCircuit.htmlText}`,
              replyMarkup: toolOutcome.shortCircuit.replyMarkup ?? pendingShortCircuit.replyMarkup,
              splitBillPayload:
                toolOutcome.shortCircuit.splitBillPayload ?? pendingShortCircuit.splitBillPayload,
              txMeta: mutated
                ? (toolOutcome.shortCircuit.txMeta ?? pendingShortCircuit.txMeta)
                : (pendingShortCircuit.txMeta ?? toolOutcome.shortCircuit.txMeta),
              reconciliationPreview:
                toolOutcome.shortCircuit.reconciliationPreview ??
                pendingShortCircuit.reconciliationPreview,
            };
          }
        } else {
          const note = extractFallbackSecondaryNote(fnName, toolOutcome.responsePayload);
          if (note) secondaryNotes.push(note);
        }

        messages.push({
          role: 'tool',
          tool_call_id: tc.id || `call_${iter}_${fnName}`,
          content: JSON.stringify(toolOutcome.responsePayload ?? {}),
        });
      }

      if (pendingShortCircuit) {
        const mergedShortCircuit =
          secondaryNotes.length > 0
            ? {
                ...pendingShortCircuit,
                plainText: [
                  pendingShortCircuit.plainText,
                  ...secondaryNotes.map((n) => n.plain),
                ].join('\n\n'),
                htmlText: [
                  pendingShortCircuit.htmlText,
                  ...secondaryNotes.map((n) => n.html),
                ].join('\n\n'),
              }
            : pendingShortCircuit;
        console.log('[ai-fallback] succeeded', {
          stage: 'chat',
          provider: config.providerName,
          model: config.model,
          elapsedMs: Date.now() - startMs,
        });
        return {
          ok: true,
          shortCircuit: mergedShortCircuit,
          toolCalls: executedTools,
          mutatingToolCalls: mutatingTools,
          toolPayloads,
          providerName: config.providerName,
          model: config.model,
        };
      }

      continue;
    }

    const rawText = extractMessageTextContent(assistantMsg.content);
    const cleanedText =
      sanitizeFallbackAssistantText(rawText) ||
      'Siap, ada lagi yang bisa saya bantu?';

    console.log('[ai-fallback] succeeded', {
      stage: 'chat',
      provider: config.providerName,
      model: config.model,
      elapsedMs: Date.now() - startMs,
    });

    return {
      ok: true,
      replyText: cleanedText,
      toolCalls: executedTools,
      mutatingToolCalls: mutatingTools,
      toolPayloads,
      providerName: config.providerName,
      model: config.model,
    };
  }

  return {
    ok: false,
    httpStatus: 502,
    reason: 'max_iterations',
    isTransient: false,
    ...(executedTools.length > 0 ? { toolCalls: executedTools } : {}),
    ...(mutatingTools.length > 0 ? { mutatingToolCalls: mutatingTools } : {}),
  };
}

export type OpenAiCompatibleVisionResult =
  | {
      ok: true;
      rawJsonText: string;
      providerName: string;
      model: string;
      elapsedMs: number;
    }
  | {
      ok: false;
      httpStatus?: number;
      reason: string;
      isTransient: boolean;
      isTimeout?: boolean;
      elapsedMs: number;
    };

export async function runOpenAiCompatibleVisionOcr(params: {
  config: ResolvedFallbackAiConfig;
  systemPrompt: string;
  userPrompt: string;
  imageBase64: string;
  mimeType: string;
  timeoutMs?: number;
}): Promise<OpenAiCompatibleVisionResult> {
  const {
    config,
    systemPrompt,
    userPrompt,
    imageBase64,
    mimeType,
    timeoutMs = OPENAI_FALLBACK_VISION_TIMEOUT_MS,
  } = params;

  const startMs = Date.now();
  console.log('[ai-fallback] start', {
    stage: 'vision',
    provider: config.providerName,
    model: config.model,
  });

  const dataUrl = `data:${mimeType || 'image/jpeg'};base64,${imageBase64}`;
  const strictSystemContent = systemPrompt.trim()
    ? `${OPENAI_FALLBACK_VISION_STRICT_SYSTEM_PREFIX}\n\n${systemPrompt.trim()}`
    : OPENAI_FALLBACK_VISION_STRICT_SYSTEM_PREFIX;

  const messages: OpenAiChatMessage[] = [
    { role: 'system', content: strictSystemContent },
    {
      role: 'user',
      content: [
        { type: 'text', text: userPrompt },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    },
  ];

  // Omit response_format on multimodal Vision requests for maximum OpenRouter / Qwen-VL compatibility.
  // On OpenRouter, suppress verbose reasoning so free VL reasoning models do not truncate before JSON output.
  const reasoningVariants: Array<Record<string, unknown>> = config.isOpenRouter
    ? [{ reasoning: { effort: 'none', exclude: true } }, {}]
    : [{}];

  let response: Response | null = null;
  let errorBody = '';

  for (let rIdx = 0; rIdx < reasoningVariants.length; rIdx++) {
    try {
      response = await fetchWithAbortTimeout(
        config.endpoint,
        {
          method: 'POST',
          headers: buildOpenAiHeaders(config),
          body: JSON.stringify({
            model: config.model,
            messages,
            temperature: 0.1,
            max_tokens: OPENAI_FALLBACK_VISION_MAX_TOKENS,
            ...reasoningVariants[rIdx],
          }),
        },
        timeoutMs
      );
    } catch (err) {
      const elapsedMs = Date.now() - startMs;
      const errorName = err instanceof Error ? err.name : 'UnknownError';
      const errorMessage = err instanceof Error ? err.message : String(err);
      const isTimeout = errorName === 'AbortError' || errorName === 'TimeoutError';
      console.error('[ai-fallback] exception', {
        stage: 'vision',
        provider: config.providerName,
        model: config.model,
        errorName,
        errorMessage: errorMessage.slice(0, 300),
        elapsedMs,
      });
      return {
        ok: false,
        httpStatus: isTimeout ? 504 : 503,
        reason: errorName,
        isTransient: isTransientException(err),
        isTimeout,
        elapsedMs,
      };
    }

    if (response.ok) break;
    errorBody = await response.text().catch(() => '');

    const isReasoningRejected =
      response.status === 400 &&
      /reasoning/i.test(errorBody) &&
      rIdx < reasoningVariants.length - 1;
    if (isReasoningRejected) {
      console.warn('[ai-fallback] retrying vision without reasoning parameter', {
        provider: config.providerName,
        model: config.model,
        status: response.status,
      });
      continue;
    }
    break;
  }

  if (!response || !response.ok) {
    const elapsedMs = Date.now() - startMs;
    const status = response?.status ?? 500;
    console.error('[ai-fallback] non-200 response', {
      stage: 'vision',
      provider: config.providerName,
      model: config.model,
      status,
      elapsedMs,
      bodySnippet: sanitizeFallbackLogBody(errorBody),
    });
    return {
      ok: false,
      httpStatus: status,
      reason: `http_${status}`,
      isTransient: isTransientUpstreamFailure(status, errorBody),
      elapsedMs,
    };
  }

  let payload: {
    choices?: Array<{
      finish_reason?: string | null;
      message?: {
        content?: unknown;
        reasoning?: unknown;
        reasoning_content?: unknown;
      };
    }>;
  };
  try {
    payload = (await response.json()) as typeof payload;
  } catch (err) {
    const elapsedMs = Date.now() - startMs;
    console.error('[ai-fallback] exception', {
      stage: 'vision',
      provider: config.providerName,
      model: config.model,
      errorName: err instanceof Error ? err.name : 'InvalidJsonResponse',
      errorMessage: err instanceof Error ? err.message.slice(0, 300) : 'invalid_vision_json_response',
      elapsedMs,
    });
    return {
      ok: false,
      httpStatus: 502,
      reason: 'invalid_vision_json_response',
      isTransient: true,
      elapsedMs,
    };
  }

  const elapsedMs = Date.now() - startMs;
  const choice = payload.choices?.[0];
  const msg = choice?.message;
  const rawContent = extractMessageTextContent(msg?.content);
  const rawReasoning =
    extractMessageTextContent(msg?.reasoning) ||
    extractMessageTextContent(msg?.reasoning_content);

  // Strictly prioritize message.content first; only fall back to reasoning/reasoning_content
  // if message.content is empty or does not contain a valid JSON object.
  const validJson =
    (rawContent ? tryParseJsonObjectCandidate(rawContent) : null) ??
    (rawReasoning ? tryParseJsonObjectCandidate(rawReasoning) : null);

  if (!validJson) {
    const previewSource = rawContent || rawReasoning || '(empty message)';
    console.error('[ai-fallback] invalid vision json', {
      provider: config.providerName,
      model: config.model,
      elapsedMs,
      finishReason: choice?.finish_reason ?? null,
      contentLength: rawContent.length,
      reasoningLength: rawReasoning.length,
      contentPreview: rawContent.slice(0, 200),
      reasoningPreview:
        rawReasoning.length > 200 ? rawReasoning.slice(-200) : rawReasoning,
      rawPreview: previewSource.slice(0, 300),
    });
    return {
      ok: false,
      httpStatus: 502,
      reason: 'invalid_vision_json',
      isTransient: true,
      elapsedMs,
    };
  }

  return {
    ok: true,
    rawJsonText: validJson,
    providerName: config.providerName,
    model: config.model,
    elapsedMs,
  };
}
