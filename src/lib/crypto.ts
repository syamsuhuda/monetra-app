const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Constant-time string comparison using UTF-8 byte arrays.
 */
export function timingSafeEqualStrings(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  return timingSafeEqual(encoder.encode(a), encoder.encode(b));
}

async function computeHmacSha256(
  secret: string,
  payload: ArrayBuffer | string
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const payloadBytes =
    typeof payload === 'string' ? encoder.encode(payload) : payload;
  const expectedBuffer = await crypto.subtle.sign('HMAC', key, payloadBytes);
  return new Uint8Array(expectedBuffer);
}

/**
 * Verifies Meta's `X-Hub-Signature-256` header (`sha256=<hex>`) against the raw request body
 * using Web Crypto API (`crypto.subtle`) and constant-time comparison.
 */
export async function verifyMetaSignature(
  rawBody: ArrayBuffer | string,
  signatureHeader: string | null | undefined,
  appSecret: string | undefined
): Promise<boolean> {
  if (!signatureHeader || !appSecret) return false;

  const prefix = 'sha256=';
  if (!signatureHeader.startsWith(prefix)) return false;

  const providedHex = signatureHeader.slice(prefix.length).trim();
  const providedBytes = hexToBytes(providedHex);
  if (!providedBytes) return false;

  const expectedBytes = await computeHmacSha256(appSecret, rawBody);
  return timingSafeEqual(providedBytes, expectedBytes);
}

/**
 * Verifies self-hosted WA gateway HMAC-SHA256 signature (`X-WA-Gateway-Signature`).
 * Expects lowercase hex digest of `"${timestamp}.${rawBody}"` compared in constant time.
 */
export async function verifyWaGatewaySignature(
  timestamp: string | null | undefined,
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string | undefined
): Promise<boolean> {
  if (!timestamp || !signatureHeader || !secret) return false;

  const trimmedSig = signatureHeader.trim();
  if (!/^[0-9a-f]{64}$/.test(trimmedSig)) return false;

  const providedBytes = hexToBytes(trimmedSig);
  if (!providedBytes) return false;

  const expectedBytes = await computeHmacSha256(
    secret,
    `${timestamp}.${rawBody}`
  );
  return timingSafeEqual(providedBytes, expectedBytes);
}
