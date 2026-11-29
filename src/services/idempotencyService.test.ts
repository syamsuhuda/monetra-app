import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';
import { executeAgentTool } from './ai/toolExecutors';
import {
  computeSha256Hex,
  executeIdempotent,
  validateIdempotencyKeyHeader,
} from './idempotencyService';
import * as receiptOcrModule from './receiptOcrService';
import { processWebReceiptUpload } from './receiptUploadService';
import * as storageModule from './storageService';
import type { TransactionService } from './transactionService';
import { findRecentDuplicateTransaction } from './transactions/duplicateGuard';

interface StoredKeyRow {
  user_id: string;
  idempotency_key: string;
  endpoint: string;
  request_hash: string;
  status: 'processing' | 'completed' | 'failed';
  response_status: number | null;
  response_body: unknown;
  updated_at: string;
  expires_at: string;
}

function createInMemoryIdempotencySupabase(nowMs: () => number = () => Date.now()) {
  const store = new Map<string, StoredKeyRow>();
  const keyOf = (userId: string, key: string) => `${userId}::${key}`;

  const supabase = {
    rpc: vi.fn(async (fnName: string, args: Record<string, unknown>) => {
      if (fnName !== 'claim_idempotency_key') {
        return { data: 0, error: null };
      }
      const userId = String(args.p_user_id);
      const key = String(args.p_key);
      const endpoint = String(args.p_endpoint);
      const requestHash = String(args.p_request_hash);
      const staleSeconds = Number(args.p_stale_seconds ?? 60);
      const ttlHours = Number(args.p_ttl_hours ?? 24);
      const now = nowMs();
      const nowIso = new Date(now).toISOString();
      const expiresIso = new Date(now + ttlHours * 3600_000).toISOString();

      const k = keyOf(userId, key);
      const existing = store.get(k);
      if (!existing) {
        store.set(k, {
          user_id: userId,
          idempotency_key: key,
          endpoint,
          request_hash: requestHash,
          status: 'processing',
          response_status: null,
          response_body: null,
          updated_at: nowIso,
          expires_at: expiresIso,
        });
        return { data: [{ outcome: 'claimed', response_status: null, response_body: null }], error: null };
      }

      if (Date.parse(existing.expires_at) <= now) {
        existing.endpoint = endpoint;
        existing.request_hash = requestHash;
        existing.status = 'processing';
        existing.response_status = null;
        existing.response_body = null;
        existing.updated_at = nowIso;
        existing.expires_at = expiresIso;
        return { data: [{ outcome: 'claimed', response_status: null, response_body: null }], error: null };
      }

      if (existing.request_hash !== requestHash) {
        return { data: [{ outcome: 'conflict', response_status: null, response_body: null }], error: null };
      }

      if (existing.status === 'completed') {
        return {
          data: [
            {
              outcome: 'replayed',
              response_status: existing.response_status,
              response_body: existing.response_body,
            },
          ],
          error: null,
        };
      }

      const isStale =
        existing.status === 'processing' &&
        Date.parse(existing.updated_at) <= now - staleSeconds * 1000;
      if (existing.status === 'failed' || isStale) {
        existing.status = 'processing';
        existing.response_status = null;
        existing.response_body = null;
        existing.updated_at = nowIso;
        existing.expires_at = expiresIso;
        return { data: [{ outcome: 'claimed', response_status: null, response_body: null }], error: null };
      }

      return { data: [{ outcome: 'in_progress', response_status: null, response_body: null }], error: null };
    }),
    from: vi.fn((table: string) => {
      if (table === 'idempotency_keys') {
        return {
          update: (patch: Partial<StoredKeyRow>) => ({
            eq: (_c1: string, userId: string) => ({
              eq: async (_c2: string, key: string) => {
                const row = store.get(keyOf(userId, key));
                if (row) {
                  Object.assign(row, patch);
                }
                return { error: null };
              },
            }),
          }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    }),
  };

  return { supabase, store };
}

describe('Layer 1: Persistent Atomic Idempotency Engine (idempotencyService)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates Idempotency-Key header format strictly while remaining backward-compatible when omitted', () => {
    expect(validateIdempotencyKeyHeader(undefined)).toEqual({ valid: true, key: null });
    expect(validateIdempotencyKeyHeader('')).toEqual({ valid: true, key: null });
    expect(validateIdempotencyKeyHeader('abc')).toMatchObject({ valid: false });
    expect(validateIdempotencyKeyHeader('invalid space key!')).toMatchObject({ valid: false });
    expect(validateIdempotencyKeyHeader('req-12345678_ok:1')).toEqual({
      valid: true,
      key: 'req-12345678_ok:1',
    });
  });

  it('replays completed 2xx response on duplicate Idempotency-Key without re-executing handler', async () => {
    const { supabase } = createInMemoryIdempotencySupabase();
    const executeSpy = vi.fn().mockResolvedValue({
      status: 200,
      body: { ok: true, txId: 'tx-1' },
    });
    const hash = await computeSha256Hex('{"text":"kopi 25rb"}');

    const first = await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'idem-key-0001',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hash,
      execute: executeSpy,
    });
    const second = await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'idem-key-0001',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hash,
      execute: executeSpy,
    });

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ status: 200, body: { ok: true, txId: 'tx-1' }, replayed: false });
    expect(second).toEqual({ status: 200, body: { ok: true, txId: 'tx-1' }, replayed: true });
  });

  it('returns 409 IDEMPOTENCY_KEY_CONFLICT when same key is reused with different payload hash', async () => {
    const { supabase } = createInMemoryIdempotencySupabase();
    const hashA = await computeSha256Hex('{"text":"kopi 25rb"}');
    const hashB = await computeSha256Hex('{"text":"makan 50rb"}');

    await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'idem-key-conflict',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hashA,
      execute: async () => ({ status: 200, body: { ok: true } }),
    });

    const conflict = await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'idem-key-conflict',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hashB,
      execute: async () => ({ status: 200, body: { ok: true } }),
    });

    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
  });

  it('returns 409 REQUEST_IN_PROGRESS with Retry-After when a concurrent request arrives mid-flight', async () => {
    const { supabase } = createInMemoryIdempotencySupabase();
    const hash = await computeSha256Hex('{"text":"kopi 25rb"}');

    let releaseFirst!: () => void;
    const firstPromise = executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'idem-key-parallel',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hash,
      execute: () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve({ status: 200, body: { done: true } });
        }),
    });

    // Wait a microtask for claim to settle
    await Promise.resolve();
    const secondExecute = vi.fn();
    const secondRes = await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'idem-key-parallel',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hash,
      execute: secondExecute,
    });

    expect(secondRes.status).toBe(409);
    expect(secondRes.retryAfterSeconds).toBe(2);
    expect(secondRes.body).toMatchObject({ code: 'REQUEST_IN_PROGRESS' });
    expect(secondExecute).not.toHaveBeenCalled();

    releaseFirst();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
  });

  it('releases key on transient 503 failure so retry with identical Idempotency-Key succeeds', async () => {
    const { supabase } = createInMemoryIdempotencySupabase();
    const hash = await computeSha256Hex('{"text":"kopi 25rb"}');

    const first = await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'idem-key-retry503',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hash,
      execute: async () => ({
        status: 503,
        body: { error: 'AI busy', code: 'AI_UPSTREAM_UNAVAILABLE' },
      }),
    });
    expect(first.status).toBe(503);

    const retry = await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'idem-key-retry503',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hash,
      execute: async () => ({ status: 200, body: { saved: true } }),
    });
    expect(retry).toEqual({ status: 200, body: { saved: true }, replayed: false });
  });

  it('isolates idempotency keys strictly per user_id (anti-IDOR)', async () => {
    const { supabase } = createInMemoryIdempotencySupabase();
    const hash = await computeSha256Hex('{"text":"saldo"}');

    const resA = await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-a',
      key: 'shared-key-12345',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hash,
      execute: async () => ({ status: 200, body: { owner: 'A' } }),
    });
    const resB = await executeIdempotent({
      supabase: supabase as never,
      userId: 'user-b',
      key: 'shared-key-12345',
      endpoint: 'POST /api/v1/web/chat',
      requestHash: hash,
      execute: async () => ({ status: 200, body: { owner: 'B' } }),
    });

    expect(resA.body).toEqual({ owner: 'A' });
    expect(resB.body).toEqual({ owner: 'B' });
    expect(resB.replayed).toBe(false);
  });
});

describe('Layer 2: Duplicate Receipt SHA-256 Detection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects identical receipt image within 24h with 409 DUPLICATE_RECEIPT_IMAGE without calling Vision or Storage, and allows when forceDuplicate=true', async () => {
    const analyzeSpy = vi
      .spyOn(receiptOcrModule, 'analyzeReceiptImage')
      .mockResolvedValue({
        ok: false,
        userMessage: 'mock-stop',
      });
    const uploadSpy = vi
      .spyOn(storageModule, 'uploadChatImage')
      .mockResolvedValue(null);

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'chat_messages') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  gte: () => ({
                    order: () => ({
                      limit: () => ({
                        maybeSingle: async () => ({
                          data: {
                            id: 'msg-old-receipt',
                            content: 'Struk Kopi Kenangan',
                            created_at: new Date().toISOString(),
                            receipt_memory: {
                              merchant: 'Kopi Kenangan',
                              total: 35000,
                              items: [],
                            },
                          },
                          error: null,
                        }),
                      }),
                    }),
                  }),
                }),
              }),
              not: () => ({
                order: () => ({
                  order: () => ({
                    limit: async () => ({ data: [], error: null }),
                  }),
                }),
              }),
            }),
            insert: async () => ({ error: null }),
          };
        }
        return {};
      }),
    };

    const mockTxService = {
      getCategoriesByType: vi.fn().mockResolvedValue([]),
      getUserWallets: vi.fn().mockResolvedValue([]),
    } as unknown as TransactionService;

    const user: UserRecord = {
      id: 'u-1',
      phone_number: '62811111',
      full_name: 'Bos',
      default_wallet_id: null,
      currency: 'IDR',
      timezone: 'Asia/Jakarta',
    };
    const env = {
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'key',
      DEFAULT_TIMEZONE: 'Asia/Jakarta',
      META_GRAPH_API_VERSION: 'v21.0',
    } as Env;

    const bytes = new Uint8Array([1, 2, 3, 4, 5]).buffer;

    // 1. Duplicate upload without forceDuplicate -> 409, ZERO calls to Gemini Vision & Storage
    const dupRes = await processWebReceiptUpload({
      env,
      supabase: mockSupabase as never,
      txService: mockTxService,
      user,
      imageBuffer: bytes,
      imageMime: 'image/jpeg',
      forceDuplicate: false,
      scheduleBackground: async () => {},
    });

    expect(dupRes.status).toBe(409);
    if (dupRes.status === 409) {
      expect(dupRes.body.code).toBe('DUPLICATE_RECEIPT_IMAGE');
      expect(dupRes.body.duplicateOf.messageId).toBe('msg-old-receipt');
      expect(dupRes.body.duplicateOf.summary).toContain('Kopi Kenangan');
    }
    expect(analyzeSpy).not.toHaveBeenCalled();
    expect(uploadSpy).not.toHaveBeenCalled();

    // 2. With forceDuplicate: true -> proceeds to OCR & Storage
    const forcedRes = await processWebReceiptUpload({
      env,
      supabase: mockSupabase as never,
      txService: mockTxService,
      user,
      imageBuffer: bytes,
      imageMime: 'image/jpeg',
      forceDuplicate: true,
      scheduleBackground: async () => {},
    });
    expect(forcedRes.status).toBe(200);
    expect(analyzeSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Layer 3: Soft Near-Duplicate Ledger Guard (120s window)', () => {
  const USER: UserRecord = {
    id: 'u-dup-1',
    phone_number: '628111111111',
    full_name: 'Bos',
    default_wallet_id: 'w-bca',
    currency: 'IDR',
    timezone: 'Asia/Jakarta',
  };
  const WALLETS: WalletRecord[] = [
    {
      id: 'w-bca',
      user_id: USER.id,
      name: 'BCA',
      slug: 'bca',
      type: 'bank',
      initial_balance: 1_000_000,
      current_balance: 1_000_000,
      is_archived: false,
    },
  ];

  it('detects near-duplicate within 120s, allows confirm_duplicate: true, and does NOT block 2 identical items in 1 batch request', async () => {
    const existingRows = [
      {
        id: 'tx-prev-1',
        amount: 25_000,
        description: 'Kopi Susu',
        category_id: 'cat-food',
        created_at: '2026-11-24T05:00:00.000Z',
        wallets: { name: 'BCA' },
      },
    ];

    const makeMockSupabase = (rows: typeof existingRows) => ({
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  is: () => ({
                    gte: (_c: string, gteIso: string) => ({
                      lt: (_c2: string, ltIso: string) => ({
                        order: () => ({
                          limit: async () => ({
                            data: rows.filter(
                              (r) => r.created_at >= gteIso && r.created_at < ltIso
                            ),
                            error: null,
                          }),
                        }),
                      }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        }),
      })),
    });

    // 1. Direct helper finds duplicate 30 seconds later
    const found = await findRecentDuplicateTransaction({
      supabase: makeMockSupabase(existingRows) as never,
      userId: USER.id,
      type: 'expense',
      amount: 25_000,
      walletId: 'w-bca',
      description: '  kopi   susu ',
      categoryId: 'cat-food',
      requestStartedAtIso: '2026-11-24T05:00:30.000Z',
    });
    expect(found).not.toBeNull();
    expect(found?.id).toBe('tx-prev-1');

    // 2. executeAgentTool blocks duplicate when confirm_duplicate is false
    const recordSpy = vi.fn().mockResolvedValue({
      duplicate: false,
      transaction_id: 'tx-new-1',
      wallet_name: 'BCA',
      wallet_balance: 975_000,
      total_balance: 975_000,
    });
    const mockTxService = {
      getSupabaseClient: () => makeMockSupabase(existingRows),
      resolveCategory: vi.fn().mockResolvedValue({
        id: 'cat-food',
        name: 'Makanan & Minuman',
        slug: 'makanan-minuman',
        type: 'expense',
        icon: '🍔',
        color: '#10b981',
      }),
      recordTransaction: recordSpy,
    } as unknown as TransactionService;

    const blocked = await executeAgentTool({
      fnName: 'record_transactions',
      fnArgs: {
        transactions: [
          {
            type: 'expense',
            description: 'Kopi Susu',
            amount: 25_000,
            wallet_name: 'BCA',
            category: 'Makanan & Minuman',
          },
        ],
      },
      rawUserText: 'kopi susu 25rb bca',
      user: USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'web_dup_1',
      timeZone: 'Asia/Jakarta',
      txService: mockTxService,
      now: new Date('2026-11-24T05:00:45.000Z'),
    });
    expect(recordSpy).not.toHaveBeenCalled();
    expect(blocked.responsePayload).toMatchObject({
      ok: false,
      code: 'DUPLICATE_TRANSACTION_DETECTED',
    });

    // 3. confirm_duplicate: true bypasses guard and writes cleanly
    const confirmed = await executeAgentTool({
      fnName: 'record_transactions',
      fnArgs: {
        confirm_duplicate: true,
        transactions: [
          {
            type: 'expense',
            description: 'Kopi Susu',
            amount: 25_000,
            wallet_name: 'BCA',
            category: 'Makanan & Minuman',
          },
        ],
      },
      rawUserText: 'ya catat lagi kopi susu 25rb bca',
      user: USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'web_dup_2',
      timeZone: 'Asia/Jakarta',
      txService: mockTxService,
      now: new Date('2026-11-24T05:00:50.000Z'),
    });
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(confirmed.shortCircuit).toBeDefined();

    // 4. Two identical items inside ONE batch request do NOT block each other (DB only has prior rows < requestStartedAtIso)
    const batchRows: typeof existingRows = [];
    const batchRecordSpy = vi.fn().mockImplementation(async (input) => {
      batchRows.push({
        id: `tx-batch-${batchRows.length + 1}`,
        amount: input.amount,
        description: input.description,
        category_id: input.categoryId,
        created_at: '2026-11-24T06:00:05.000Z', // >= requestStartedAtIso
        wallets: { name: 'BCA' },
      });
      return { duplicate: false, transaction_id: `tx-batch-${batchRows.length}` };
    });
    const batchTxService = {
      getSupabaseClient: () => makeMockSupabase(batchRows),
      resolveCategory: vi.fn().mockResolvedValue({
        id: 'cat-food',
        name: 'Makanan & Minuman',
        slug: 'makanan-minuman',
        type: 'expense',
        icon: '🍔',
        color: '#10b981',
      }),
      recordTransaction: batchRecordSpy,
    } as unknown as TransactionService;

    const batchRes = await executeAgentTool({
      fnName: 'record_transactions',
      fnArgs: {
        transactions: [
          {
            type: 'expense',
            description: 'Kopi',
            amount: 25_000,
            wallet_name: 'BCA',
            category: 'Makanan & Minuman',
          },
          {
            type: 'expense',
            description: 'Kopi',
            amount: 25_000,
            wallet_name: 'BCA',
            category: 'Makanan & Minuman',
          },
        ],
      },
      rawUserText: 'kopi 25rb bca, kopi 25rb bca',
      user: USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'web_batch_same',
      timeZone: 'Asia/Jakarta',
      txService: batchTxService,
      now: new Date('2026-11-24T06:00:00.000Z'),
    });
    expect(batchRecordSpy).toHaveBeenCalledTimes(2);
    expect(batchRes.shortCircuit).toBeDefined();
  });
});
