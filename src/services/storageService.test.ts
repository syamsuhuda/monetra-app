import { describe, expect, it, vi } from 'vitest';
import {
  buildAgentSystemInstruction,
  buildContentsWithVisualMemory,
} from './aiAgentService';
import {
  type ChatMessageEntry,
  appendConversationTurn,
  appendMessage,
  getRecentReceiptMemories,
} from './chatHistoryService';
import {
  MAX_GEMINI_RECEIPT_MEMORIES,
  type ReceiptMemory,
  formatRecentReceiptMemoriesForPrompt,
  normalizeReceiptMemory,
} from './receiptMemoryService';
import {
  CHAT_IMAGES_BUCKET,
  RECEIPT_STORAGE_MAX,
  RECEIPT_STORAGE_PRUNE_COUNT,
  createSignedChatImageUrls,
  pruneOldReceiptImages,
} from './storageService';

interface MockChatRow {
  id: string;
  user_id: string;
  role: 'user' | 'model';
  content: string;
  created_at: string;
  image_path: string | null;
  image_mime: string | null;
  image_context: string | null;
  image_pruned: boolean;
  image_pruned_at: string | null;
  receipt_memory: ReceiptMemory | null;
}

function makeReceiptMemory(n: number): ReceiptMemory {
  return {
    merchant: `Toko #${n}`,
    receipt_date: `2026-11-${String((n % 28) + 1).padStart(2, '0')}`,
    items: [
      { name: `Kopi Susu #${n}`, qty: 1, price: 20_000 + n * 1000 },
      { name: `Roti #${n}`, qty: 2, price: 10_000 },
    ],
    subtotal: 40_000 + n * 1000,
    tax_or_fee: 4_000,
    discount: null,
    total: 44_000 + n * 1000,
    payment_method: n % 2 === 0 ? 'GoPay' : 'BCA',
    summary_text: `Belanja di Toko #${n} total Rp${(44_000 + n * 1000).toLocaleString('id-ID')}.`,
    raw_notes: null,
  };
}

function createInMemoryWatermarkSupabase(
  initialRows: MockChatRow[],
  options?: {
    failRemove?: boolean;
    signedUrlBehavior?: (
      paths: string[],
      expiresIn: number
    ) => Promise<{
      data: Array<{ path: string; signedUrl: string | null; error?: string | null }> | null;
      error: { message: string } | null;
    }>;
  }
) {
  const rows = initialRows.map((r) => ({ ...r }));
  const removedPaths: string[] = [];
  const createSignedUrlsMock = vi.fn(
    options?.signedUrlBehavior ??
      (async (paths: string[], expiresIn: number) => ({
        data: paths.map((p) => ({
          path: p,
          signedUrl: `https://signed.example.co/${encodeURIComponent(p)}?exp=${expiresIn}`,
          error: null,
        })),
        error: null,
      }))
  );
  const createSignedUrlSingleMock = vi.fn();

  const supabase = {
    storage: {
      from: vi.fn((bucket: string) => {
        expect(bucket).toBe(CHAT_IMAGES_BUCKET);
        return {
          remove: vi.fn(async (paths: string[]) => {
            if (options?.failRemove) {
              throw new Error('Storage temporary error');
            }
            removedPaths.push(...paths);
            return { data: [], error: null };
          }),
          createSignedUrls: createSignedUrlsMock,
          createSignedUrl: createSignedUrlSingleMock,
        };
      }),
    },
    from: vi.fn((table: string) => {
      expect(table).toBe('chat_messages');
      return {
        select: (
          _cols: string,
          selectOpts?: { count?: 'exact'; head?: boolean }
        ) => ({
          eq: (_col: string, userId: string) => ({
            not: (notCol: string, _op: string, _val: unknown) => {
              if (selectOpts?.head && selectOpts?.count === 'exact') {
                const activeCount = rows.filter(
                  (r) => r.user_id === userId && r[notCol as keyof MockChatRow] !== null
                ).length;
                return Promise.resolve({
                  count: activeCount,
                  data: null,
                  error: null,
                });
              }

              return {
                order: (col1: string, opt1: { ascending: boolean }) => ({
                  order: (col2: string, opt2: { ascending: boolean }) => ({
                    limit: async (limitCount: number) => {
                      const matched = rows
                        .filter(
                          (r) =>
                            r.user_id === userId &&
                            r[notCol as keyof MockChatRow] !== null
                        )
                        .sort((a, b) => {
                          const v1a = String(a[col1 as keyof MockChatRow] ?? '');
                          const v1b = String(b[col1 as keyof MockChatRow] ?? '');
                          const cmp1 = opt1.ascending
                            ? v1a.localeCompare(v1b)
                            : v1b.localeCompare(v1a);
                          if (cmp1 !== 0) return cmp1;
                          const v2a = String(a[col2 as keyof MockChatRow] ?? '');
                          const v2b = String(b[col2 as keyof MockChatRow] ?? '');
                          return opt2.ascending
                            ? v2a.localeCompare(v2b)
                            : v2b.localeCompare(v2a);
                        })
                        .slice(0, limitCount);
                      return { data: matched, error: null };
                    },
                  }),
                }),
              };
            },
          }),
        }),
        update: (patch: Partial<MockChatRow>) => ({
          eq: (_col: string, userId: string) => ({
            in: (_inCol: string, ids: string[]) => ({
              not: async (_notCol: string, _op: string, _val: unknown) => {
                for (const row of rows) {
                  if (
                    row.user_id === userId &&
                    ids.includes(row.id) &&
                    row.image_path !== null
                  ) {
                    Object.assign(row, patch);
                  }
                }
                return { error: null };
              },
            }),
          }),
        }),
      };
    }),
  };

  return {
    supabase,
    rows,
    removedPaths,
    createSignedUrlsMock,
    createSignedUrlSingleMock,
  };
}

describe('Watermark Auto-Pruning (30 -> prune 10 oldest FIFO)', () => {
  const userId = 'u-1';
  const env = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  };

  it('uses centralized constants RECEIPT_STORAGE_MAX=30 and RECEIPT_STORAGE_PRUNE_COUNT=10', () => {
    expect(RECEIPT_STORAGE_MAX).toBe(30);
    expect(RECEIPT_STORAGE_PRUNE_COUNT).toBe(10);
  });

  it('when active image count = 29, does NOT delete anything', async () => {
    const initial: MockChatRow[] = Array.from({ length: 29 }, (_, idx) => {
      const n = idx + 1;
      const padded = String(n).padStart(2, '0');
      return {
        id: `msg-${padded}`,
        user_id: userId,
        role: 'user',
        content: `Kirim struk ${n}`,
        created_at: `2026-11-20T10:${padded}:00.000Z`,
        image_path: `${userId}/img-${padded}.webp`,
        image_mime: 'image/webp',
        image_context: `Struk #${n}`,
        image_pruned: false,
        image_pruned_at: null,
        receipt_memory: makeReceiptMemory(n),
      };
    });

    const { supabase, rows, removedPaths } = createInMemoryWatermarkSupabase(initial);
    const res = await pruneOldReceiptImages(env, userId, supabase as never);

    expect(res).toEqual({ activeCount: 29, prunedCount: 0, deletedPaths: [] });
    expect(removedPaths).toEqual([]);
    expect(rows.filter((r) => r.image_path !== null)).toHaveLength(29);
    expect(rows.every((r) => r.image_pruned_at === null)).toBe(true);
  });

  it('when active image count = 30, prunes exact 10 oldest (created_at ASC, id ASC), leaves 20 newest, and preserves content & receipt_memory', async () => {
    const initial: MockChatRow[] = Array.from({ length: 30 }, (_, idx) => {
      const n = idx + 1;
      const padded = String(n).padStart(2, '0');
      // Include identical timestamp on msg-09 and msg-10 to verify deterministic `id ASC` tie-breaker
      const createdAt =
        n === 9 || n === 10
          ? '2026-11-20T10:09:00.000Z'
          : `2026-11-20T10:${padded}:00.000Z`;
      return {
        id: `msg-${padded}`,
        user_id: userId,
        role: 'user',
        content: `Kirim struk ${n}`,
        created_at: createdAt,
        image_path: `${userId}/img-${padded}.webp`,
        image_mime: 'image/webp',
        image_context: `Struk #${n}`,
        image_pruned: false,
        image_pruned_at: null,
        receipt_memory: makeReceiptMemory(n),
      };
    });

    const { supabase, rows, removedPaths } = createInMemoryWatermarkSupabase(initial);
    const res = await pruneOldReceiptImages(env, userId, supabase as never);

    expect(res.activeCount).toBe(30);
    expect(res.prunedCount).toBe(10);
    expect(res.deletedPaths).toHaveLength(10);
    expect(removedPaths).toEqual(
      Array.from({ length: 10 }, (_, idx) => `${userId}/img-${String(idx + 1).padStart(2, '0')}.webp`)
    );

    // Total chat_messages rows are preserved (never deleted)
    expect(rows).toHaveLength(30);

    // Oldest 10 rows have image_path = null, image_pruned = true, image_pruned_at != null,
    // while keeping text content and receipt_memory completely intact!
    for (let i = 0; i < 10; i++) {
      const row = rows[i];
      expect(row.image_path).toBeNull();
      expect(row.image_mime).toBeNull();
      expect(row.image_pruned).toBe(true);
      expect(typeof row.image_pruned_at).toBe('string');
      expect(row.image_pruned_at).not.toBeNull();
      expect(row.content).toBe(`Kirim struk ${i + 1}`);
      expect(row.receipt_memory?.merchant).toBe(`Toko #${i + 1}`);
    }

    // Newest 20 rows remain untouched and active
    for (let i = 10; i < 30; i++) {
      const padded = String(i + 1).padStart(2, '0');
      const row = rows[i];
      expect(row.image_path).toBe(`${userId}/img-${padded}.webp`);
      expect(row.image_pruned).toBe(false);
      expect(row.image_pruned_at).toBeNull();
      expect(row.receipt_memory?.merchant).toBe(`Toko #${i + 1}`);
    }

    // Idempotent second run (now 20 active images < 30) deletes 0 additional files
    const secondRun = await pruneOldReceiptImages(env, userId, supabase as never);
    expect(secondRun).toEqual({ activeCount: 20, prunedCount: 0, deletedPaths: [] });
    expect(removedPaths).toHaveLength(10);
  });

  it('batch createSignedChatImageUrls calls createSignedUrls ONCE (no N+1 loop) and tolerates partial item failures', async () => {
    const { supabase, createSignedUrlsMock, createSignedUrlSingleMock } =
      createInMemoryWatermarkSupabase([], {
        signedUrlBehavior: async (paths) => ({
          data: [
            { path: paths[0], signedUrl: 'https://signed.example.co/a', error: null },
            { path: paths[1], signedUrl: null, error: 'Object not found' },
          ],
          error: null,
        }),
      });

    const signed = await createSignedChatImageUrls(
      env,
      ['u-1/a.webp', 'u-1/missing.webp', 'u-1/a.webp'],
      3600,
      supabase as never
    );

    expect(createSignedUrlsMock).toHaveBeenCalledTimes(1);
    expect(createSignedUrlsMock).toHaveBeenCalledWith(
      ['u-1/a.webp', 'u-1/missing.webp'],
      3600
    );
    expect(createSignedUrlSingleMock).not.toHaveBeenCalled();
    expect(signed.get('u-1/a.webp')).toBe('https://signed.example.co/a');
    expect(signed.has('u-1/missing.webp')).toBe(false);
  });
});

describe('5-Receipt Hybrid Memory for Gemini & Defensive Normalization', () => {
  const userId = 'u-1';

  it('injects ONLY the 5 newest receipts out of 7 stored in order #1 [Terbaru]..#5 [Terlama] with WIB timestamps & items', async () => {
    const sevenRows: MockChatRow[] = Array.from({ length: 7 }, (_, idx) => {
      const n = idx + 1;
      return {
        id: `rcpt-${n}`,
        user_id: userId,
        role: 'user',
        content: `📸 Kirim foto struk #${n}`,
        // 03:00Z + n hours = 10:00 WIB + n hours
        created_at: `2026-11-22T0${n + 2}:15:00.000Z`,
        image_path: `${userId}/rcpt-${n}.webp`,
        image_mime: 'image/webp',
        image_context: null,
        image_pruned: false,
        image_pruned_at: null,
        receipt_memory: makeReceiptMemory(n),
      };
    });

    const { supabase } = createInMemoryWatermarkSupabase(sevenRows);
    const recent5 = await getRecentReceiptMemories(
      supabase as never,
      userId,
      MAX_GEMINI_RECEIPT_MEMORIES
    );

    expect(recent5).toHaveLength(5);
    expect(recent5.map((r) => r.receipt_memory.merchant)).toEqual([
      'Toko #7',
      'Toko #6',
      'Toko #5',
      'Toko #4',
      'Toko #3',
    ]);

    const promptBlock = formatRecentReceiptMemoriesForPrompt(recent5);
    expect(promptBlock).toContain('[MEMORI 5 STRUK TERAKHIR]');
    expect(promptBlock).toContain('#1 [Terbaru]');
    expect(promptBlock).toContain('#5 [Terlama]');
    expect(promptBlock).toContain('2026-11-22 16:15 WIB'); // 09:15Z -> 16:15 WIB for #7
    expect(promptBlock).toContain('Toko #7');
    expect(promptBlock).toContain('Kopi Susu #7');
    expect(promptBlock).toContain('Rp51.000');
    expect(promptBlock).toContain('Toko #3');
    // Receipts #1 and #2 (6th and 7th oldest) must NOT be included
    expect(promptBlock).not.toContain('Toko #2');
    expect(promptBlock).not.toContain('Toko #1');

    // Verify exact ordering #1 .. #5 in rendered prompt
    const idx1 = promptBlock.indexOf('#1 [Terbaru]');
    const idx2 = promptBlock.indexOf('#2 |');
    const idx3 = promptBlock.indexOf('#3 |');
    const idx4 = promptBlock.indexOf('#4 |');
    const idx5 = promptBlock.indexOf('#5 [Terlama]');
    expect(idx1).toBeGreaterThan(-1);
    expect(idx2).toBeGreaterThan(idx1);
    expect(idx3).toBeGreaterThan(idx2);
    expect(idx4).toBeGreaterThan(idx3);
    expect(idx5).toBeGreaterThan(idx4);

    // Verify buildAgentSystemInstruction injects the block and anti-hallucination 5-receipt rule
    const sysInstruction = buildAgentSystemInstruction({
      now: new Date('2026-11-22T12:00:00.000Z'),
      timeZone: 'Asia/Jakarta',
      wallets: [],
      expenseCategories: [],
      incomeCategories: [],
      receivables: [],
      activeDraft: null,
      recentReceiptMemories: recent5,
    });
    expect(sysInstruction).toContain('[MEMORI 5 STRUK TERAKHIR]');
    expect(sysInstruction).toContain('MEMORI 5 STRUK TERAKHIR');
    expect(sysInstruction).toContain('struk ke-6 atau lebih lama');
  });

  it('buildContentsWithVisualMemory keeps text chat turns lean without attaching binary inlineData', async () => {
    const history: ChatMessageEntry[] = [
      {
        id: 'msg-1',
        role: 'user',
        content: '📸 Kirim foto struk',
        image_path: 'u-1/img-1.webp',
        image_mime: 'image/webp',
        image_pruned: false,
      },
      {
        id: 'msg-2',
        role: 'model',
        content: '🧾 Preview Struk Indomaret Rp39.000',
      },
    ];

    const contents = await buildContentsWithVisualMemory({
      safeHistory: history,
      latestUserText: 'Di struk Indomaret tadi ada item apa aja?',
    });

    expect(contents).toHaveLength(3);
    for (const turn of contents) {
      expect(turn.parts).toHaveLength(1);
      expect('inlineData' in turn.parts[0]).toBe(false);
    }
  });

  it('normalizeReceiptMemory safely normalizes partial/malformed LLM outputs and rejects empty payloads', () => {
    // 1. Empty / invalid inputs return null without throwing
    expect(normalizeReceiptMemory(null)).toBeNull();
    expect(normalizeReceiptMemory(undefined)).toBeNull();
    expect(normalizeReceiptMemory({})).toBeNull();
    expect(normalizeReceiptMemory('not-json')).toBeNull();
    expect(normalizeReceiptMemory([])).toBeNull();

    // 2. Partial Indonesian-formatted LLM output is safely normalized with generated summary_text
    const partial = normalizeReceiptMemory({
      merchant: '  Kopi Kenangan  ',
      items: [
        { name: 'Kopi Kenangan Mantan', qty: '2', subtotal: 'Rp 36.000' },
        { name: '', qty: 1, price: 5000 }, // empty name filtered out
      ],
      tax_amount: '3.600',
      service_charge: '1.400',
      total_amount: '41.000,00',
      detected_wallet: 'GoPay',
    });

    expect(partial).toEqual({
      merchant: 'Kopi Kenangan',
      receipt_date: null,
      items: [{ name: 'Kopi Kenangan Mantan', qty: 2, price: 18000 }],
      subtotal: null,
      tax_or_fee: 5000,
      discount: null,
      total: 41000,
      payment_method: 'GoPay',
      summary_text: 'Struk Kopi Kenangan total Rp41.000 (1 item) via GoPay.',
      raw_notes: null,
    });

    // 3. Stringified JSON is parsed cleanly
    const fromStr = normalizeReceiptMemory(
      JSON.stringify({
        merchant: 'Alfamart',
        receipt_date: '2026-11-22 14:20',
        items: [{ name: 'Aqua 600ml', qty: 1, price: 5000 }],
        subtotal: 5000,
        tax_or_fee: 0,
        discount: 500,
        total: 4500,
        payment_method: 'QRIS',
        summary_text: 'Beli Aqua di Alfamart Rp4.500.',
        raw_notes: 'Promo member',
      })
    );
    expect(fromStr?.merchant).toBe('Alfamart');
    expect(fromStr?.discount).toBe(500);
    expect(fromStr?.total).toBe(4500);
    expect(fromStr?.raw_notes).toBe('Promo member');
  });
});

describe('chat_messages insert payload safety (image_pruned NOT NULL)', () => {
  it('appendConversationTurn sets image_pruned: false on ALL rows for plain text turns', async () => {
    let insertedRows: Array<Record<string, unknown>> = [];
    const mockSupabase = {
      from: vi.fn((table: string) => {
        expect(table).toBe('chat_messages');
        return {
          insert: vi.fn(async (rows: Array<Record<string, unknown>>) => {
            insertedRows = rows;
            return { error: null };
          }),
        };
      }),
    };

    await appendConversationTurn(
      mockSupabase as never,
      'u-1',
      'kopi 25k bca',
      '💸 Uang Keluar Tercatat Rp25.000'
    );

    expect(insertedRows).toHaveLength(2);
    for (const row of insertedRows) {
      expect(row.image_pruned).toBe(false);
      expect(row.image_pruned).not.toBeNull();
      expect(row.image_pruned).not.toBeUndefined();
      expect(row.image_path).toBeNull();
      expect(row.image_pruned_at).toBeNull();
    }
    expect(Object.keys(insertedRows[0]).sort()).toEqual(
      Object.keys(insertedRows[1]).sort()
    );
  });

  it('appendConversationTurn sets uniform keys and image_pruned: false on BOTH user and model rows for receipt uploads', async () => {
    let insertedRows: Array<Record<string, unknown>> = [];
    const mockSupabase = {
      from: vi.fn((table: string) => {
        expect(table).toBe('chat_messages');
        return {
          insert: vi.fn(async (rows: Array<Record<string, unknown>>) => {
            insertedRows = rows;
            return { error: null };
          }),
        };
      }),
    };

    await appendConversationTurn(
      mockSupabase as never,
      'u-1',
      '📸 Kirim foto struk',
      '🧾 Preview Struk Indomaret Rp39.000',
      {
        imagePath: 'u-1/1732280000-struk.webp',
        imageMime: 'image/webp',
        imageContext: 'Struk Indomaret Rp39.000',
        receiptMemory: makeReceiptMemory(1),
      }
    );

    expect(insertedRows).toHaveLength(2);
    // Crucial for PostgREST batch insert: both rows MUST have identical keys and boolean image_pruned: false
    expect(Object.keys(insertedRows[0]).sort()).toEqual(
      Object.keys(insertedRows[1]).sort()
    );
    expect(insertedRows[0]).toMatchObject({
      role: 'user',
      image_path: 'u-1/1732280000-struk.webp',
      image_mime: 'image/webp',
      image_pruned: false,
      image_pruned_at: null,
    });
    expect(insertedRows[0].receipt_memory).not.toBeNull();

    expect(insertedRows[1]).toMatchObject({
      role: 'model',
      image_path: null,
      image_mime: null,
      image_context: null,
      image_pruned: false,
      image_pruned_at: null,
      receipt_memory: null,
    });
  });

  it('appendMessage always sets image_pruned: false', async () => {
    let insertedRow: Record<string, unknown> | null = null;
    const mockSupabase = {
      from: vi.fn(() => ({
        insert: vi.fn(async (row: Record<string, unknown>) => {
          insertedRow = row;
          return { error: null };
        }),
      })),
    };

    await appendMessage(mockSupabase as never, 'u-1', 'model', 'Struk disimpan, Bos.');

    expect(insertedRow).not.toBeNull();
    expect(insertedRow!.image_pruned).toBe(false);
  });
});
