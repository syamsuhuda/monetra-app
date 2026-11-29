/**
 * Generates a collision-resistant Idempotency-Key (UUID v4) using Web Crypto,
 * with a safe timestamp+random fallback for non-secure contexts.
 */
export function generateIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  const ts = Date.now().toString(36);
  const randA = Math.random().toString(36).slice(2, 10);
  const randB = Math.random().toString(36).slice(2, 10);
  return `idem_${ts}_${randA}${randB}`;
}
