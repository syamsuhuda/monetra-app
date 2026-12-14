/**
 * Shared resilience policy for Gemini AI Vision & AI Agent upstream calls:
 * - Classifies transient (429/500/502/503/504, UNAVAILABLE/high demand, network/timeout)
 *   vs non-transient client errors (400/401/403/404).
 * - Computes short jittered backoff (600-900 ms) for 1x fast primary-model retry.
 * - Builds deduplicated multimodal fallback model chains.
 */

export const AI_UPSTREAM_BUSY_MESSAGE =
  'Server AI sedang padat sebentar, coba kirim ulang beberapa detik lagi ya.';

export const AI_RETRY_MIN_DELAY_MS = 600;
export const AI_RETRY_MAX_DELAY_MS = 900;
export const AI_FAST_RETRY_MIN_DELAY_MS = 200;
export const AI_FAST_RETRY_MAX_DELAY_MS = 400;
export const MAX_GEMINI_MODEL_CHAIN_LENGTH = 3;

export const DEFAULT_GEMINI_FALLBACK_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
] as const;

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const SAME_MODEL_RETRY_HTTP_STATUSES = new Set([500, 502, 503, 504]);

export interface ModelAttemptFailure {
  model: string;
  status?: number;
  reason?: string;
  isTransient: boolean;
  isTimeout?: boolean;
}

export interface PrioritizedChainFailure {
  httpStatus: number;
  reason: string;
  isTransientUnavailable: boolean;
  isTimeout: boolean;
}

export function normalizeGeminiModelName(raw: string | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/^models\//i, '');
}

export function parseGeminiFallbackModels(raw: string | undefined): string[] {
  if (!raw) return [];
  const parsed: string[] = [];
  for (const part of raw.split(',')) {
    const clean = normalizeGeminiModelName(part);
    if (clean && !parsed.includes(clean)) {
      parsed.push(clean);
    }
  }
  return parsed;
}

export function isTransientHttpStatus(status: number): boolean {
  return TRANSIENT_HTTP_STATUSES.has(status);
}

export function isModelNotFoundStatus(status: number): boolean {
  return status === 404;
}

export function shouldRetrySameModelOnStatus(status: number): boolean {
  return SAME_MODEL_RETRY_HTTP_STATUSES.has(status);
}

export function isTransientErrorBody(body: string): boolean {
  if (!body) return false;
  return /\b(UNAVAILABLE|RESOURCE_EXHAUSTED|OVERLOADED|INTERNAL|DEADLINE_EXCEEDED)\b|high demand|temporarily unavailable|try again later/i.test(
    body
  );
}

export function isTransientUpstreamFailure(
  status: number,
  errorBody: string = ''
): boolean {
  if (isTransientHttpStatus(status)) return true;
  // Never treat explicit client errors (400/401/403/404) as transient
  if (status >= 400 && status < 500) return false;
  return isTransientErrorBody(errorBody);
}

/**
 * Determines whether the caller should proceed to the next fallback model in the chain.
 * - Transient failures (429/500/502/503/504) -> fallback to next model.
 * - HTTP 404 (deprecated or unknown model) -> never retry same model, but DO try next fallback model.
 * - Other 4xx client errors (400/401/403) -> stop immediately.
 */
export function shouldTryNextFallbackModel(
  status: number,
  errorBody: string = ''
): boolean {
  return isModelNotFoundStatus(status) || isTransientUpstreamFailure(status, errorBody);
}

export function logDeprecatedOrUnknownModel(model: string): void {
  console.error('[ai-resilience] deprecated or unknown model (404)', { model });
}

/**
 * Anti-error-masking resolver when every model in the fallback chain fails.
 * If ANY earlier model failed due to a transient error (503/429/500/502/504/timeout),
 * prioritize that transient error over a trailing 404 NOT_FOUND so the UI shows the
 * friendly busy message and idempotency keys remain retryable.
 */
export function prioritizeFallbackChainFailure(
  failures: ModelAttemptFailure[]
): PrioritizedChainFailure {
  const overloadFailure = failures.find(
    (f) => f.status === 503 || f.status === 429
  );
  if (overloadFailure && overloadFailure.status !== undefined) {
    return {
      httpStatus: overloadFailure.status,
      reason: overloadFailure.reason ?? `http_${overloadFailure.status}`,
      isTransientUnavailable: true,
      isTimeout: Boolean(overloadFailure.isTimeout),
    };
  }

  const transientFailure = failures.find((f) => f.isTransient);
  if (transientFailure) {
    const status = transientFailure.status ?? 503;
    return {
      httpStatus: status,
      reason: transientFailure.reason ?? `http_${status}`,
      isTransientUnavailable: true,
      isTimeout: Boolean(transientFailure.isTimeout),
    };
  }

  const last = failures[failures.length - 1];
  const status = last?.status ?? 500;
  return {
    httpStatus: status,
    reason: last?.reason ?? `http_${status}`,
    isTransientUnavailable: false,
    isTimeout: false,
  };
}

export function isTransientException(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  const name = err.name.toLowerCase();
  const msg = err.message.toLowerCase();
  return (
    name === 'timeouterror' ||
    name === 'aborterror' ||
    name === 'typeerror' ||
    /timeout|timed out|network|fetch failed|econnreset|socket|unavailable/i.test(msg)
  );
}

/**
 * Returns a short random backoff in [600, 900] ms with jitter so transient
 * upstream spikes (500/502/503/504) recover quickly without risking CF Worker timeout.
 */
export function computeTransientRetryDelayMs(
  randomFn: () => number = Math.random
): number {
  const r = Math.min(1, Math.max(0, randomFn()));
  const span = AI_RETRY_MAX_DELAY_MS - AI_RETRY_MIN_DELAY_MS;
  return AI_RETRY_MIN_DELAY_MS + Math.floor(r * (span + 1));
}

/**
 * Short jittered backoff in [200, 400] ms used when an external fallback chain
 * is configured so primary-model retries do not eat into failover latency budgets.
 */
export function computeFastTransientRetryDelayMs(
  randomFn: () => number = Math.random
): number {
  const r = Math.min(1, Math.max(0, randomFn()));
  const span = AI_FAST_RETRY_MAX_DELAY_MS - AI_FAST_RETRY_MIN_DELAY_MS;
  return AI_FAST_RETRY_MIN_DELAY_MS + Math.floor(r * (span + 1));
}

export function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Builds a deduplicated Gemini model chain (capped at maxModels, default 3):
 * 1) primary model
 * 2) If GEMINI_FALLBACK_MODELS CSV override is provided, use its models in order;
 *    otherwise use configured AI_FALLBACK_MODEL + default verified fallbacks
 *    (gemini-3.8-flash, gemini-3.5-flash-lite).
 */
export function buildGeminiModelChain(params: {
  primaryModel: string;
  configuredFallbackModel?: string;
  configuredFallbackModelsCsv?: string;
  includeBuiltInFallbacks?: boolean;
  maxModels?: number;
}): string[] {
  const {
    primaryModel,
    configuredFallbackModel,
    configuredFallbackModelsCsv,
    includeBuiltInFallbacks = true,
    maxModels = MAX_GEMINI_MODEL_CHAIN_LENGTH,
  } = params;

  const limit = Math.max(1, maxModels);
  const candidates: string[] = [];
  const add = (raw: string | undefined) => {
    if (candidates.length >= limit) return;
    const clean = normalizeGeminiModelName(raw);
    if (!clean) return;
    if (!candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  add(primaryModel);

  const envOverrideFallbacks = parseGeminiFallbackModels(
    configuredFallbackModelsCsv
  );
  if (envOverrideFallbacks.length > 0) {
    for (const fallback of envOverrideFallbacks) {
      add(fallback);
    }
    return candidates;
  }

  add(configuredFallbackModel);

  if (includeBuiltInFallbacks) {
    for (const fallback of DEFAULT_GEMINI_FALLBACK_MODELS) {
      add(fallback);
    }
  }

  return candidates;
}
