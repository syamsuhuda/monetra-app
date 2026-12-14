/**
 * Client-side Zero-Knowledge Backup Encryption / Decryption Engine.
 *
 * Uses native Web Crypto API only (zero third-party crypto dependencies):
 * - KDF: PBKDF2-HMAC-SHA256 (310,000 iterations, 16-byte random salt)
 * - Cipher: AES-256-GCM (12-byte random IV, AAD = "monetra-backup-v1")
 * - Optional Gzip compression via CompressionStream / DecompressionStream
 * - Plaintext integrity verification via SHA-256 hex digest
 *
 * The server NEVER receives passphrases, recovery keys, or encrypted files.
 */

export const BACKUP_FILE_FORMAT = "monetra-encrypted-backup" as const;
export const BACKUP_FILE_VERSION = 1 as const;
export const BACKUP_AAD = "monetra-backup-v1" as const;
export const DEFAULT_PBKDF2_ITERATIONS = 310_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 2_000_000;
export const MIN_PASSPHRASE_LENGTH = 8;
export const MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

export type BackupCryptoErrorCode =
  | "PASSPHRASE_TOO_SHORT"
  | "INVALID_BACKUP_FORMAT"
  | "INVALID_PASSPHRASE_OR_CORRUPTED"
  | "CHECKSUM_MISMATCH"
  | "CRYPTO_UNAVAILABLE";

export class BackupCryptoError extends Error {
  readonly code: BackupCryptoErrorCode;

  constructor(code: BackupCryptoErrorCode, message: string) {
    super(message);
    this.name = "BackupCryptoError";
    this.code = code;
  }
}

export interface BackupCounts {
  wallets: number;
  categories: number;
  paymentAccounts: number;
  savingsGoals: number;
  budgets: number;
  receivables: number;
  debts: number;
  transactions: number;
  debtPayments: number;
  walletReconciliations: number;
  recurringBills?: number;
  recurringBillPayments?: number;
}

export interface BackupSnapshot {
  schemaVersion: 1;
  exportedAt: string;
  userPreferences: {
    defaultWalletId: string | null;
    emergencyFundTargetMonths?: number;
  };
  systemCategoryRefs?: Array<{
    id: string;
    name: string;
    slug: string;
    type: string;
  }>;
  counts: BackupCounts;
  data: {
    wallets: Array<Record<string, unknown>>;
    categories: Array<Record<string, unknown>>;
    paymentAccounts: Array<Record<string, unknown>>;
    savingsGoals: Array<Record<string, unknown>>;
    budgets: Array<Record<string, unknown>>;
    receivables: Array<Record<string, unknown>>;
    debts: Array<Record<string, unknown>>;
    transactions: Array<Record<string, unknown>>;
    debtPayments: Array<Record<string, unknown>>;
    walletReconciliations: Array<Record<string, unknown>>;
    recurringBills?: Array<Record<string, unknown>>;
    recurringBillPayments?: Array<Record<string, unknown>>;
  };
}

export interface EncryptedBackupSummaryHint {
  schemaVersion: number;
  walletCount: number;
  transactionCount: number;
  debtCount: number;
}

export interface EncryptedBackupFile {
  format: typeof BACKUP_FILE_FORMAT;
  version: typeof BACKUP_FILE_VERSION;
  createdAt: string;
  app: "monetra";
  kdf: {
    name: "PBKDF2";
    hash: "SHA-256";
    iterations: number;
    salt: string;
  };
  cipher: {
    name: "AES-256-GCM";
    iv: string;
    aad: typeof BACKUP_AAD;
  };
  compression: "gzip" | "none";
  plaintextSha256: string;
  summaryHint: EncryptedBackupSummaryHint;
  ciphertext: string;
}

export interface PassphraseStrength {
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  valid: boolean;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new BackupCryptoError(
      "CRYPTO_UNAVAILABLE",
      "Browser ini tidak mendukung Web Crypto API untuk enkripsi lokal.",
    );
  }
  return subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof b64 !== "string" || b64.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Format enkripsi pada file backup tidak valid atau rusak.",
    );
  }
  try {
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(b64, "base64");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Data terenkripsi pada file backup tidak dapat dibaca.",
    );
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = getSubtleCrypto();
  const digest = await subtle.digest("SHA-256", toArrayBuffer(bytes));
  return bytesToHex(new Uint8Array(digest));
}

async function deriveAesKey(
  secret: string,
  salt: Uint8Array,
  iterations: number,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const keyMaterial = await subtle.importKey(
    "raw",
    toArrayBuffer(textEncoder.encode(secret)),
    { name: "PBKDF2" },
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: toArrayBuffer(salt),
      iterations,
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

async function compressGzip(input: Uint8Array): Promise<{
  bytes: Uint8Array;
  compression: "gzip" | "none";
}> {
  if (typeof CompressionStream === "undefined") {
    return { bytes: input, compression: "none" };
  }
  try {
    const stream = new Blob([toArrayBuffer(input)])
      .stream()
      .pipeThrough(new CompressionStream("gzip"));
    const buf = await new Response(stream).arrayBuffer();
    return { bytes: new Uint8Array(buf), compression: "gzip" };
  } catch {
    return { bytes: input, compression: "none" };
  }
}

async function decompressGzip(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Browser ini belum mendukung dekompresi gzip untuk file backup ini.",
    );
  }
  try {
    const stream = new Blob([toArrayBuffer(input)])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    throw new BackupCryptoError(
      "INVALID_PASSPHRASE_OR_CORRUPTED",
      "Isi file backup terkompresi tidak valid atau rusak.",
    );
  }
}

/**
 * Generates a cryptographically strong 256-bit recovery key (64 lowercase hex chars).
 */
export function generateRecoveryKey(): string {
  if (!globalThis.crypto?.getRandomValues) {
    throw new BackupCryptoError(
      "CRYPTO_UNAVAILABLE",
      "Generator acak kriptografi tidak tersedia di perangkat ini.",
    );
  }
  const randomBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(randomBytes);
  return bytesToHex(randomBytes);
}

/**
 * Evaluates user passphrase strength for UI feedback.
 */
export function evaluatePassphraseStrength(passphrase: string): PassphraseStrength {
  const len = passphrase.length;
  if (len === 0) {
    return { score: 0, label: "Belum diisi", valid: false };
  }
  if (!passphrase.trim()) {
    return { score: 1, label: "Tidak boleh hanya spasi", valid: false };
  }
  if (len < MIN_PASSPHRASE_LENGTH) {
    return { score: 1, label: "Terlalu pendek (min. 8 karakter)", valid: false };
  }

  let variety = 0;
  if (/[a-z]/.test(passphrase)) variety++;
  if (/[A-Z]/.test(passphrase)) variety++;
  if (/[0-9]/.test(passphrase)) variety++;
  if (/[^a-zA-Z0-9]/.test(passphrase)) variety++;

  if (len >= 16 && variety >= 3) {
    return { score: 4, label: "Sangat kuat", valid: true };
  }
  if (len >= 12 && variety >= 2) {
    return { score: 3, label: "Kuat", valid: true };
  }
  if (len >= 10 || variety >= 3) {
    return { score: 2, label: "Cukup", valid: true };
  }
  return { score: 2, label: "Cukup (sarankan 12+ karakter)", valid: true };
}

/**
 * Formats backup filename using Asia/Jakarta (WIB, UTC+7) timestamp.
 * Example: monetra-backup-20261124-1430-WIB.monetra-backup
 */
export function formatBackupFileName(date: Date = new Date()): string {
  const wibMs = date.getTime() + 7 * 60 * 60 * 1000;
  const wib = new Date(wibMs);
  const yyyy = String(wib.getUTCFullYear());
  const mm = String(wib.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(wib.getUTCDate()).padStart(2, "0");
  const hh = String(wib.getUTCHours()).padStart(2, "0");
  const min = String(wib.getUTCMinutes()).padStart(2, "0");
  return `monetra-backup-${yyyy}${mm}${dd}-${hh}${min}-WIB.monetra-backup`;
}

/**
 * Encrypts a Monetra backup snapshot completely locally in the browser using
 * PBKDF2-SHA256 + AES-256-GCM + AAD + SHA-256 plaintext integrity digest.
 */
export async function encryptBackupSnapshot(
  snapshot: BackupSnapshot,
  secret: string,
  options?: { iterations?: number; compress?: boolean },
): Promise<EncryptedBackupFile> {
  if (
    typeof secret !== "string" ||
    secret.length < MIN_PASSPHRASE_LENGTH ||
    !secret.trim()
  ) {
    throw new BackupCryptoError(
      "PASSPHRASE_TOO_SHORT",
      !secret?.trim() && typeof secret === "string" && secret.length >= MIN_PASSPHRASE_LENGTH
        ? "Kata sandi tidak boleh hanya terdiri dari spasi."
        : `Kata sandi atau kunci pemulihan minimal ${MIN_PASSPHRASE_LENGTH} karakter.`,
    );
  }

  const iterations = options?.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Parameter iterasi enkripsi tidak valid.",
    );
  }

  const subtle = getSubtleCrypto();
  const plaintextJson = JSON.stringify(snapshot);
  const plaintextBytes = textEncoder.encode(plaintextJson);
  const plaintextSha256 = await sha256Hex(plaintextBytes);

  const payload =
    options?.compress === false
      ? { bytes: plaintextBytes, compression: "none" as const }
      : await compressGzip(plaintextBytes);

  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);

  const aesKey = await deriveAesKey(secret, salt, iterations, "encrypt");
  const aadBytes = textEncoder.encode(BACKUP_AAD);

  const encryptedBuffer = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aadBytes),
    },
    aesKey,
    toArrayBuffer(payload.bytes),
  );

  const summaryHint: EncryptedBackupSummaryHint = {
    schemaVersion: snapshot.schemaVersion,
    walletCount: snapshot.counts?.wallets ?? snapshot.data?.wallets?.length ?? 0,
    transactionCount:
      snapshot.counts?.transactions ?? snapshot.data?.transactions?.length ?? 0,
    debtCount: snapshot.counts?.debts ?? snapshot.data?.debts?.length ?? 0,
  };

  return {
    format: BACKUP_FILE_FORMAT,
    version: BACKUP_FILE_VERSION,
    createdAt: new Date().toISOString(),
    app: "monetra",
    kdf: {
      name: "PBKDF2",
      hash: "SHA-256",
      iterations,
      salt: bytesToBase64(salt),
    },
    cipher: {
      name: "AES-256-GCM",
      iv: bytesToBase64(iv),
      aad: BACKUP_AAD,
    },
    compression: payload.compression,
    plaintextSha256,
    summaryHint,
    ciphertext: bytesToBase64(new Uint8Array(encryptedBuffer)),
  };
}

/**
 * Parses and strictly validates the unencrypted outer envelope of a `.monetra-backup` file
 * BEFORE prompting for decryption.
 */
export function parseEncryptedBackupEnvelope(rawText: string): EncryptedBackupFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "File bukan JSON backup Monetra yang valid.",
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Struktur file backup tidak dikenali.",
    );
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.format !== BACKUP_FILE_FORMAT || obj.version !== BACKUP_FILE_VERSION || obj.app !== "monetra") {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "File ini bukan file backup terenkripsi Monetra v1 yang valid.",
    );
  }

  const kdf = obj.kdf as Record<string, unknown> | undefined;
  const cipher = obj.cipher as Record<string, unknown> | undefined;
  const summaryHint = obj.summaryHint as Record<string, unknown> | undefined;

  if (
    !kdf ||
    kdf.name !== "PBKDF2" ||
    kdf.hash !== "SHA-256" ||
    typeof kdf.iterations !== "number" ||
    !Number.isInteger(kdf.iterations) ||
    kdf.iterations < MIN_PBKDF2_ITERATIONS ||
    kdf.iterations > MAX_PBKDF2_ITERATIONS ||
    typeof kdf.salt !== "string" ||
    kdf.salt.length === 0
  ) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Parameter KDF pada file backup tidak valid atau berada di luar batas aman.",
    );
  }

  if (
    !cipher ||
    cipher.name !== "AES-256-GCM" ||
    cipher.aad !== BACKUP_AAD ||
    typeof cipher.iv !== "string" ||
    cipher.iv.length === 0
  ) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Parameter enkripsi AES-256-GCM pada file backup tidak valid.",
    );
  }

  if (obj.compression !== "gzip" && obj.compression !== "none") {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Mode kompresi file backup tidak didukung.",
    );
  }

  if (
    typeof obj.plaintextSha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(obj.plaintextSha256) ||
    typeof obj.ciphertext !== "string" ||
    obj.ciphertext.length === 0 ||
    typeof obj.createdAt !== "string"
  ) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Metadata integritas atau ciphertext file backup tidak lengkap.",
    );
  }

  if (
    !summaryHint ||
    typeof summaryHint.schemaVersion !== "number" ||
    typeof summaryHint.walletCount !== "number" ||
    typeof summaryHint.transactionCount !== "number" ||
    typeof summaryHint.debtCount !== "number"
  ) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Ringkasan metadata file backup tidak valid.",
    );
  }

  // Validate salt & iv lengths before decryption
  const saltBytes = base64ToBytes(kdf.salt);
  const ivBytes = base64ToBytes(cipher.iv);
  if (saltBytes.byteLength < 16 || ivBytes.byteLength !== 12) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Panjang salt atau IV pada file backup tidak memenuhi standar keamanan.",
    );
  }

  return obj as unknown as EncryptedBackupFile;
}

/**
 * Decrypts and verifies a `.monetra-backup` envelope locally using the user's passphrase or recovery key.
 */
export async function decryptBackupFile(
  encryptedFile: EncryptedBackupFile,
  secret: string,
): Promise<BackupSnapshot> {
  if (typeof secret !== "string" || secret.length < MIN_PASSPHRASE_LENGTH) {
    throw new BackupCryptoError(
      "PASSPHRASE_TOO_SHORT",
      `Kata sandi atau kunci pemulihan minimal ${MIN_PASSPHRASE_LENGTH} karakter.`,
    );
  }

  // Re-validate envelope fields defensively in case caller constructed object directly
  const validated = parseEncryptedBackupEnvelope(JSON.stringify(encryptedFile));

  const subtle = getSubtleCrypto();
  const salt = base64ToBytes(validated.kdf.salt);
  const iv = base64ToBytes(validated.cipher.iv);
  const ciphertext = base64ToBytes(validated.ciphertext);
  const aadBytes = textEncoder.encode(validated.cipher.aad);

  const aesKey = await deriveAesKey(secret, salt, validated.kdf.iterations, "decrypt");

  let decryptedBuffer: ArrayBuffer;
  try {
    decryptedBuffer = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(aadBytes),
      },
      aesKey,
      toArrayBuffer(ciphertext),
    );
  } catch {
    throw new BackupCryptoError(
      "INVALID_PASSPHRASE_OR_CORRUPTED",
      "Kata sandi / kunci pemulihan salah, atau file backup rusak/dimodifikasi.",
    );
  }

  const decryptedBytes = new Uint8Array(decryptedBuffer);
  const plaintextBytes =
    validated.compression === "gzip"
      ? await decompressGzip(decryptedBytes)
      : decryptedBytes;

  const actualSha256 = await sha256Hex(plaintextBytes);
  if (actualSha256.toLowerCase() !== validated.plaintextSha256.toLowerCase()) {
    throw new BackupCryptoError(
      "CHECKSUM_MISMATCH",
      "Verifikasi integritas SHA-256 gagal. File backup tidak utuh atau telah berubah.",
    );
  }

  let parsedSnapshot: unknown;
  try {
    parsedSnapshot = JSON.parse(textDecoder.decode(plaintextBytes));
  } catch {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Isi snapshot backup setelah dekripsi bukan JSON yang valid.",
    );
  }

  if (
    !parsedSnapshot ||
    typeof parsedSnapshot !== "object" ||
    (parsedSnapshot as Record<string, unknown>).schemaVersion !== 1 ||
    !(parsedSnapshot as Record<string, unknown>).data
  ) {
    throw new BackupCryptoError(
      "INVALID_BACKUP_FORMAT",
      "Versi skema data di dalam file backup tidak didukung.",
    );
  }

  return parsedSnapshot as BackupSnapshot;
}
