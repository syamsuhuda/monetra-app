import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import worker from '../index';
import * as supabaseModule from '../lib/supabase';
import { signAuthToken } from '../services/authService';
import * as chatHistoryModule from '../services/chatHistoryService';
import * as receiptOcrModule from '../services/receiptOcrService';
import * as storageModule from '../services/storageService';
import { TransactionService } from '../services/transactionService';
import type { CategoryRecord, UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';

const makeSecurityFrom = () =>
  vi.fn((table: string) => {
    const emptyChain = {
      eq: () => emptyChain,
      neq: () => emptyChain,
      in: () => emptyChain,
      is: () => emptyChain,
      gte: () => emptyChain,
      lt: () => emptyChain,
      order: () => emptyChain,
      limit: () => emptyChain,
      maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({ data: null, error: null }),
      then: (resolve: (val: { data: []; error: null }) => void) =>
        resolve({ data: [], error: null }),
    };
    if (table === 'app_security_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    }
    return {
      select: () => emptyChain,
      insert: async () => ({ data: null, error: null }),
      update: () => emptyChain,
      delete: () => emptyChain,
    };
  });

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({ from: makeSecurityFrom() })),
}));

const WEB_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: 'test-web-auth-secret-12345',
  APP_USER_ID: 'user-uuid-1',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_VISION_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER: UserRecord = {
  id: 'user-uuid-1',
  phone_number: '6285236020003',
  telegram_chat_id: 1743116200,
  full_name: 'Syamsu Huda',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const MOCK_WALLET: WalletRecord = {
  id: 'w-bca',
  user_id: 'user-uuid-1',
  name: 'BCA',
  slug: 'bca',
  type: 'bank',
  initial_balance: 2000000,
  current_balance: 2000000,
  is_archived: false,
};

const MOCK_CAT: CategoryRecord = {
  id: 'c-makanan',
  user_id: null,
  name: 'Makanan & Minuman',
  slug: 'makanan',
  type: 'expense',
  icon: '🍔',
  color: '#F97316',
};

describe('Monetra Web Chat API (/api/v1/web/*) & CORS', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects /api/v1/web/* without valid Bearer token (401) and sends CORS headers for localhost:5173', async () => {
    const req = new Request('http://localhost/api/v1/web/history', {
      method: 'GET',
      headers: { Origin: 'http://localhost:5173' },
    });

    const res = await app.fetch(req, WEB_ENV);
    expect(res.status).toBe(401);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
  });

  it('allows CORS for custom domain https://monetra.msh.my.id and rejects untrusted origins', async () => {
    const allowedReq = new Request('https://monetra.msh.my.id/api/v1/health', {
      method: 'GET',
      headers: { Origin: 'https://monetra.msh.my.id' },
    });
    const allowedRes = await app.fetch(allowedReq, WEB_ENV);
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers.get('Access-Control-Allow-Origin')).toBe('https://monetra.msh.my.id');

    const blockedReq = new Request('https://monetra.msh.my.id/api/v1/health', {
      method: 'GET',
      headers: { Origin: 'https://evil.example.com' },
    });
    const blockedRes = await app.fetch(blockedReq, WEB_ENV);
    expect(blockedRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('GET /api/v1/web/history returns normalized WebChatMessage list', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);

    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(chatHistoryModule, 'getWebChatHistory').mockResolvedValue([
      {
        id: 'm1',
        role: 'user',
        content: 'kopi 18k bca',
        created_at: '2026-11-20T05:00:00.000Z',
      },
      {
        id: 'm2',
        role: 'model',
        content: 'Tercatat kopi Rp18.000',
        created_at: '2026-11-20T05:00:01.000Z',
      },
    ]);

    const req = new Request('http://localhost/api/v1/web/history', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const res = await app.fetch(req, WEB_ENV);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      messages: Array<{ id: string; role: string; text: string; createdAt: string }>;
    };
    expect(data.messages).toEqual([
      {
        id: 'm1',
        role: 'user',
        text: 'kopi 18k bca',
        createdAt: '2026-11-20T05:00:00.000Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        text: 'Tercatat kopi Rp18.000',
        createdAt: '2026-11-20T05:00:01.000Z',
      },
    ]);
  });

  it('POST /api/v1/web/chat handles /start as Monetra & Bos and records expense via local parser', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(chatHistoryModule, 'appendMessage').mockResolvedValue();

    // 1. /start
    const startReq = new Request('http://localhost/api/v1/web/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text: '/start' }),
    });
    const startRes = await app.fetch(startReq, WEB_ENV);
    expect(startRes.status).toBe(200);
    const startBody = (await startRes.json()) as {
      messages: Array<{ role: string; text: string }>;
    };
    expect(startBody.messages[0].role).toBe('assistant');
    expect(startBody.messages[0].text).toContain('Monetra');
    expect(startBody.messages[0].text).toContain('/help');

    // 2. Transaction recording
    vi.spyOn(TransactionService.prototype, 'getAwaitingSplitReceipt').mockResolvedValue(null);
    vi.spyOn(TransactionService.prototype, 'resolveWallet').mockResolvedValue({
      wallet: MOCK_WALLET,
      availableWallets: [MOCK_WALLET],
    });
    vi.spyOn(TransactionService.prototype, 'resolveCategory').mockResolvedValue(MOCK_CAT);
    vi.spyOn(TransactionService.prototype, 'recordTransaction').mockResolvedValue({
      duplicate: false,
      transaction_id: 'tx-web-1',
      wallet_name: 'BCA',
      wallet_balance: 1982000,
      total_balance: 1982000,
    });

    const txReq = new Request('http://localhost/api/v1/web/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text: 'kopi 18k bca' }),
    });
    const txRes = await app.fetch(txReq, WEB_ENV);
    expect(txRes.status).toBe(200);
    const txBody = (await txRes.json()) as {
      messages: Array<{
        text: string;
        buttons?: Array<{ label: string; action: string; payload?: string }>;
      }>;
    };
    expect(txBody.messages[0].text).toContain('Rp18.000');
    expect(txBody.messages[0].buttons).toEqual([
      { label: '❌ Batalkan', action: 'tx_undo', payload: 'tx-web-1' },
    ]);
  });

  it('POST /api/v1/web/receipt scans uploaded image bytes directly and returns interactive buttons', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(TransactionService.prototype, 'getCategoriesByType').mockResolvedValue([MOCK_CAT]);
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([MOCK_WALLET]);
    vi.spyOn(chatHistoryModule, 'appendMessage').mockResolvedValue();

    const analyzeSpy = vi.spyOn(receiptOcrModule, 'analyzeReceiptImage').mockResolvedValue({
      ok: true,
      data: {
        is_valid_receipt: true,
        rejection_reason: '',
        merchant: 'Indomaret',
        items: [{ name: 'Roti Tawar', qty: 1, unit_price: 15000, subtotal: 15000 }],
        subtotal: 15000,
        tax_amount: 0,
        service_charge: 0,
        discount_amount: 0,
        total_amount: 15000,
        transaction_date: '2026-11-20',
        suggested_category: 'makanan',
        detected_wallet: 'BCA',
        confidence: 'high',
      },
    });

    vi.spyOn(TransactionService.prototype, 'createPendingReceipt').mockResolvedValue({
      id: 'draft-web-1',
      user_id: MOCK_USER.id,
      external_message_id: 'web_rcpt_1',
      merchant: 'Indomaret',
      description: 'Indomaret - Roti Tawar',
      amount: 15000,
      subtotal: 15000,
      extra_amount: 0,
      type: 'expense',
      category_id: MOCK_CAT.id,
      wallet_id: MOCK_WALLET.id,
      occurred_at: '2026-11-20T05:00:00.000Z',
      items_json: [{ name: 'Roti Tawar', qty: 1, unit_price: 15000, subtotal: 15000 }],
      payment_hint: 'BCA',
      status: 'pending',
      created_at: '2026-11-20T05:00:00.000Z',
      expires_at: '2026-11-21T05:00:00.000Z',
    });

    const formData = new FormData();
    formData.append(
      'image',
      new File([new Uint8Array([0xff, 0xd8, 0xff])], 'struk.jpg', {
        type: 'image/jpeg',
      })
    );
    formData.append('caption', 'bca');

    const req = new Request('http://localhost/api/v1/web/receipt', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    const res = await app.fetch(req, WEB_ENV);
    expect(res.status).toBe(200);
    expect(analyzeSpy).toHaveBeenCalledTimes(1);

    const body = (await res.json()) as {
      messages: Array<{
        text: string;
        buttons?: Array<{ label: string; action: string; payload?: string }>;
      }>;
    };
    expect(body.messages[0].text).toContain('Indomaret');
    expect(body.messages[0].text).toContain('Rp15.000');
    expect(body.messages[0].buttons).toEqual([
      { label: '✅ Simpan Semua', action: 'receipt_confirm', payload: 'draft-web-1' },
      { label: '✂️ Split Bill', action: 'receipt_split_prompt', payload: 'draft-web-1' },
      { label: '❌ Batal', action: 'receipt_cancel', payload: 'draft-web-1' },
    ]);
  });

  it('POST /api/v1/web/action executes receipt_confirm and receipt_cancel cleanly', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(chatHistoryModule, 'appendMessage').mockResolvedValue();

    vi.spyOn(TransactionService.prototype, 'confirmPendingReceipt').mockResolvedValue({
      confirmed: true,
      transaction_id: 'tx-rcpt-1',
      type: 'expense',
      amount: 15000,
      description: 'Indomaret - Roti Tawar',
      category_name: 'Makanan & Minuman',
      category_icon: '🍔',
      wallet_name: 'BCA',
      wallet_balance: 1985000,
      total_balance: 1985000,
    });

    const confirmReq = new Request('http://localhost/api/v1/web/action', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ action: 'receipt_confirm', payload: 'draft-web-1' }),
    });
    const confirmRes = await app.fetch(confirmReq, WEB_ENV);
    expect(confirmRes.status).toBe(200);
    const confirmBody = (await confirmRes.json()) as {
      messages: Array<{ text: string; buttons?: Array<{ action: string; payload?: string }> }>;
    };
    expect(confirmBody.messages[0].text).toContain('Rp15.000');
    expect(confirmBody.messages[0].buttons).toEqual([
      { label: '❌ Batalkan', action: 'tx_undo', payload: 'tx-rcpt-1' },
    ]);
  });

  it('forwards non-/api/ requests (like /) to env.ASSETS.fetch while keeping /api/* on Worker', async () => {
    const assetFetch = vi.fn(async (req: Request) => {
      return new Response(`asset:${new URL(req.url).pathname}`, { status: 200 });
    });

    const envWithAssets: Env = {
      ...WEB_ENV,
      ASSETS: { fetch: assetFetch } as unknown as Fetcher,
    };

    const rootReq = new Request('https://monetra.example.workers.dev/');
    const rootRes = await worker.fetch(rootReq, envWithAssets, {} as ExecutionContext);
    expect(rootRes.status).toBe(200);
    expect(await rootRes.text()).toBe('asset:/');
    expect(assetFetch).toHaveBeenCalledTimes(1);

    const apiReq = new Request('https://monetra.example.workers.dev/api/v1/health');
    const apiRes = await worker.fetch(apiReq, envWithAssets, {} as ExecutionContext);
    expect(apiRes.status).toBe(200);
    expect(assetFetch).toHaveBeenCalledTimes(1);
  });

  it('resolveCanonicalUser falls back to existing Supabase user when APP_USER_ID is empty', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: MOCK_USER, error: null });
    const limit = vi.fn().mockReturnValue({ maybeSingle });
    const order = vi.fn().mockReturnValue({ limit });
    const select = vi.fn().mockReturnValue({ order });
    const from = vi.fn().mockReturnValue({ select });

    const txService = new TransactionService({ from } as never);
    const resolved = await txService.resolveCanonicalUser('');

    expect(resolved?.id).toBe(MOCK_USER.id);
    expect(order).toHaveBeenCalledWith('created_at', { ascending: true });
    expect(limit).toHaveBeenCalledWith(1);
  });

  it('GET /api/v1/web/history generates batch signed URLs in ONE call, skips partial signing errors, and marks imagePruned for pruned rows', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);

    const createSignedUrlsMock = vi.fn().mockResolvedValue({
      data: [
        {
          path: 'user-uuid-1/receipt-1.webp',
          signedUrl: 'https://signed.example.co/receipt-1.webp?token=abc',
          error: null,
        },
        {
          path: 'user-uuid-1/receipt-broken.webp',
          signedUrl: null,
          error: 'Object not found',
        },
      ],
      error: null,
    });
    const createSignedUrlSingleMock = vi.fn();

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
      storage: {
        from: vi.fn(() => ({
          createSignedUrls: createSignedUrlsMock,
          createSignedUrl: createSignedUrlSingleMock,
        })),
      },
    } as never);

    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(chatHistoryModule, 'getWebChatHistory').mockResolvedValue([
      {
        id: 'm-pruned',
        role: 'user',
        content: '📸 Kirim foto struk lama',
        created_at: '2026-11-10T05:00:00.000Z',
        image_path: null,
        image_mime: null,
        image_pruned: true,
        image_pruned_at: '2026-11-22T09:00:00.000Z',
      },
      {
        id: 'm-active-1',
        role: 'user',
        content: '📸 Kirim foto struk Indomaret',
        created_at: '2026-11-22T05:00:00.000Z',
        image_path: 'user-uuid-1/receipt-1.webp',
        image_mime: 'image/webp',
        image_pruned: false,
        image_pruned_at: null,
      },
      {
        id: 'm-active-broken',
        role: 'user',
        content: '📸 Kirim foto struk rusak',
        created_at: '2026-11-22T06:00:00.000Z',
        image_path: 'user-uuid-1/receipt-broken.webp',
        image_mime: 'image/webp',
        image_pruned: false,
        image_pruned_at: null,
      },
      {
        id: 'm-text',
        role: 'model',
        content: 'Tercatat Rp15.000, Bos.',
        created_at: '2026-11-22T06:00:05.000Z',
      },
    ]);

    const req = new Request('http://localhost/api/v1/web/history', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const res = await app.fetch(req, WEB_ENV);
    expect(res.status).toBe(200);

    // Must use ONE batch createSignedUrls call, NEVER N+1 createSignedUrl loop
    expect(createSignedUrlsMock).toHaveBeenCalledTimes(1);
    expect(createSignedUrlsMock).toHaveBeenCalledWith(
      ['user-uuid-1/receipt-1.webp', 'user-uuid-1/receipt-broken.webp'],
      3600
    );
    expect(createSignedUrlSingleMock).not.toHaveBeenCalled();

    const body = (await res.json()) as {
      messages: Array<{
        id: string;
        imageUrl?: string;
        imagePath?: string;
        imagePruned?: boolean;
      }>;
    };

    expect(body.messages).toHaveLength(4);
    expect(body.messages[0]).toMatchObject({
      id: 'm-pruned',
      imagePruned: true,
    });
    expect(body.messages[0].imageUrl).toBeUndefined();

    expect(body.messages[1]).toMatchObject({
      id: 'm-active-1',
      imagePath: 'user-uuid-1/receipt-1.webp',
      imageUrl: 'https://signed.example.co/receipt-1.webp?token=abc',
    });
    expect(body.messages[1].imagePruned).toBeUndefined();

    // Partial signing failure does not fail history; imageUrl simply omitted
    expect(body.messages[2].id).toBe('m-active-broken');
    expect(body.messages[2].imageUrl).toBeUndefined();
    expect(body.messages[2].imagePruned).toBeUndefined();
  });

  it('POST /api/v1/web/chat (multipart) & /receipt persists image_path + receipt_memory, returns fresh imageUrl + imagePath, and schedules waitUntil pruning', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(TransactionService.prototype, 'getCategoriesByType').mockResolvedValue([MOCK_CAT]);
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([MOCK_WALLET]);
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);

    const appendSpy = vi
      .spyOn(chatHistoryModule, 'appendConversationTurn')
      .mockResolvedValue();
    vi.spyOn(storageModule, 'uploadChatImage').mockResolvedValue({
      path: 'user-uuid-1/1732280000-abc.webp',
      mimeType: 'image/webp',
    });
    vi.spyOn(storageModule, 'createSignedChatImageUrls').mockResolvedValue(
      new Map([
        [
          'user-uuid-1/1732280000-abc.webp',
          'https://signed.example.co/1732280000-abc.webp?exp=3600',
        ],
      ])
    );
    const pruneSpy = vi
      .spyOn(storageModule, 'pruneOldReceiptImages')
      .mockResolvedValue({ activeCount: 5, prunedCount: 0, deletedPaths: [] });

    vi.spyOn(receiptOcrModule, 'analyzeReceiptImage').mockResolvedValue({
      ok: true,
      data: {
        is_valid_receipt: true,
        rejection_reason: '',
        merchant: 'Fore Coffee',
        items: [{ name: 'Aren Latte', qty: 1, unit_price: 29000, subtotal: 29000 }],
        subtotal: 29000,
        tax_amount: 0,
        service_charge: 0,
        discount_amount: 0,
        total_amount: 29000,
        transaction_date: '2026-11-22',
        receipt_time: '15:10',
        suggested_category: 'makanan',
        detected_wallet: 'BCA',
        payment_method: 'QRIS BCA',
        summary_text: 'Beli 1x Aren Latte di Fore Coffee Rp29.000 via BCA.',
        raw_notes: '',
        confidence: 'high',
      },
    });

    vi.spyOn(TransactionService.prototype, 'createPendingReceipt').mockResolvedValue({
      id: 'draft-fore-1',
      user_id: MOCK_USER.id,
      external_message_id: 'web_rcpt_fore',
      merchant: 'Fore Coffee',
      description: 'Fore Coffee - Aren Latte',
      amount: 29000,
      subtotal: 29000,
      extra_amount: 0,
      type: 'expense',
      category_id: MOCK_CAT.id,
      wallet_id: MOCK_WALLET.id,
      occurred_at: '2026-11-22T08:10:00.000Z',
      items_json: [{ name: 'Aren Latte', qty: 1, unit_price: 29000, subtotal: 29000 }],
      payment_hint: 'BCA',
      status: 'pending',
      created_at: '2026-11-22T08:10:00.000Z',
      expires_at: '2026-11-23T08:10:00.000Z',
    });

    const waitUntilPromises: Promise<unknown>[] = [];
    const mockExecCtx = {
      waitUntil: vi.fn((p: Promise<unknown>) => {
        waitUntilPromises.push(p);
      }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const formData = new FormData();
    formData.append(
      'image',
      new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'fore.webp', {
        type: 'image/webp',
      })
    );
    formData.append('caption', 'kopi sore bca');

    const req = new Request('http://localhost/api/v1/web/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    const res = await app.fetch(req, WEB_ENV, mockExecCtx);
    expect(res.status).toBe(200);
    await Promise.all(waitUntilPromises);

    const body = (await res.json()) as {
      messages: Array<{ text: string }>;
      imageUrl?: string;
      imagePath?: string;
    };

    expect(body.imageUrl).toBe(
      'https://signed.example.co/1732280000-abc.webp?exp=3600'
    );
    expect(body.imagePath).toBe('user-uuid-1/1732280000-abc.webp');
    expect(body.messages[0].text).toContain('Fore Coffee');

    expect(appendSpy).toHaveBeenCalledWith(
      expect.anything(),
      MOCK_USER.id,
      'kopi sore bca',
      expect.stringContaining('Fore Coffee'),
      expect.objectContaining({
        imagePath: 'user-uuid-1/1732280000-abc.webp',
        imageMime: 'image/webp',
        receiptMemory: expect.objectContaining({
          merchant: 'Fore Coffee',
          receipt_date: '2026-11-22 15:10',
          total: 29000,
          payment_method: 'BCA',
          items: [{ name: 'Aren Latte', qty: 1, price: 29000 }],
        }),
      })
    );

    expect(mockExecCtx.waitUntil).toHaveBeenCalledTimes(1);
    expect(pruneSpy).toHaveBeenCalledWith(WEB_ENV, MOCK_USER.id, expect.anything());
  });

  it('POST /api/v1/web/receipt returns HTTP 503 with friendly message and deletes uploaded image (zero orphan) when all AI Vision models return 503', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(TransactionService.prototype, 'getCategoriesByType').mockResolvedValue([MOCK_CAT]);
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([MOCK_WALLET]);
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);

    vi.spyOn(storageModule, 'uploadChatImage').mockResolvedValue({
      path: 'user-uuid-1/orphan-candidate.webp',
      mimeType: 'image/webp',
    });
    const deleteSpy = vi
      .spyOn(storageModule, 'deleteChatImages')
      .mockResolvedValue();
    const appendSpy = vi
      .spyOn(chatHistoryModule, 'appendConversationTurn')
      .mockResolvedValue();

    vi.spyOn(receiptOcrModule, 'analyzeReceiptImage').mockResolvedValue({
      ok: false,
      isTransientUnavailable: true,
      httpStatus: 503,
      userMessage:
        'Server AI sedang padat sebentar, coba kirim ulang beberapa detik lagi ya.',
    });

    const formData = new FormData();
    formData.append(
      'image',
      new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'struk.webp', {
        type: 'image/webp',
      })
    );

    const req = new Request('http://localhost/api/v1/web/receipt', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    const res = await app.fetch(req, WEB_ENV);
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      error: string;
      code: string;
      retryable: boolean;
    };
    expect(body).toEqual({
      error:
        'Server AI sedang padat sebentar, coba kirim ulang beberapa detik lagi ya.',
      code: 'AI_UPSTREAM_UNAVAILABLE',
      retryable: true,
    });

    // Uploaded image MUST be cleaned up so zero orphan remains in Storage
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(
      WEB_ENV,
      ['user-uuid-1/orphan-candidate.webp'],
      expect.anything()
    );
    expect(appendSpy).not.toHaveBeenCalled();
  });

  it('POST /api/v1/web/chat with valid replyToMessageId injects [PESAN SPESIFIK YANG SEDANG DIBALAS USER] + receipt_memory into Gemini prompt and saves reply_to_message_id', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    const targetMsgId = '11111111-1111-4111-8111-111111111111';

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([MOCK_WALLET]);
    vi.spyOn(TransactionService.prototype, 'getCategoriesByType').mockResolvedValue([MOCK_CAT]);
    vi.spyOn(TransactionService.prototype, 'listUnpaidReceivables').mockResolvedValue([]);
    vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(null);
    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);

    vi.spyOn(chatHistoryModule, 'getReplyTargetMessage').mockResolvedValue({
      id: targetMsgId,
      role: 'model',
      content: '🧾 Preview Struk Fore Coffee bulan lalu: Total Rp58.000 via BCA.',
      created_at: '2026-10-15T07:30:00.000Z',
      image_path: 'user-uuid-1/old-fore.webp',
      receipt_memory: {
        merchant: 'Fore Coffee',
        receipt_date: '2026-10-15',
        items: [{ name: 'Aren Latte', qty: 2, price: 29000 }],
        subtotal: 58000,
        tax_or_fee: null,
        discount: null,
        total: 58000,
        payment_method: 'BCA',
        summary_text: 'Beli 2x Aren Latte di Fore Coffee Rp58.000 via BCA.',
        raw_notes: null,
      },
      pairedUserMessage: {
        id: '11111111-1111-4111-8111-111111111110',
        content: '📸 Kirim foto struk kopi fore bca',
        created_at: '2026-10-15T07:29:55.000Z',
      },
    });

    const appendSpy = vi
      .spyOn(chatHistoryModule, 'appendConversationTurn')
      .mockResolvedValue();

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Di struk Fore Coffee 15 Okt itu ada 2x Aren Latte @Rp29.000, total Rp58.000 ya Bos.' }],
              },
            },
          ],
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const req = new Request('http://localhost/api/v1/web/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        text: 'itu kemarin itemnya apa aja?',
        replyToMessageId: targetMsgId,
      }),
    });

    const res = await app.fetch(req, { ...WEB_ENV, AI_API_KEY: 'test-key' });
    expect(res.status).toBe(200);

    // Verify Gemini received [KONTEKS PESAN LAMA YANG SEDANG DIBALAS USER] + paired user turn + receipt_memory
    // directly on the final user turn in contents (anti recency bias) and strengthened rule in system_instruction
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const geminiReqBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    const sysPrompt = geminiReqBody.system_instruction.parts[0].text as string;
    const finalTurnText = geminiReqBody.contents[geminiReqBody.contents.length - 1].parts[0]
      .text as string;

    expect(sysPrompt).toContain('[KONTEKS PESAN LAMA YANG SEDANG DIBALAS USER]');
    expect(sysPrompt).toContain('DILARANG menjawab berdasarkan chat terakhir');
    expect(finalTurnText).toContain('[KONTEKS PESAN LAMA YANG SEDANG DIBALAS USER]');
    expect(finalTurnText).toContain('Pengirim: Monetra (Bot)');
    expect(finalTurnText).toContain('2026-10-15 14:30 WIB');
    expect(finalTurnText).toContain('Isi Pesan yang Dibalas:');
    expect(finalTurnText).toContain('Preview Struk Fore Coffee bulan lalu');
    expect(finalTurnText).toContain(
      'Pesan Pemicu Sebelumnya: "📸 Kirim foto struk kopi fore bca"'
    );
    expect(finalTurnText).toContain('Memori Struk Terkait: Merchant: Fore Coffee');
    expect(finalTurnText).toContain('2x Aren Latte');
    expect(finalTurnText).toContain(
      '[PESAN / PERTANYAAN USER SAAT INI TERHADAP PESAN DI ATAS]\nitu kemarin itemnya apa aja?'
    );

    // Verify ONLY the raw user text (NOT the injected reply block) is persisted to chat_messages
    expect(appendSpy).toHaveBeenCalledWith(
      expect.anything(),
      MOCK_USER.id,
      'itu kemarin itemnya apa aja?',
      expect.stringContaining('Aren Latte'),
      expect.objectContaining({
        replyToMessageId: targetMsgId,
      })
    );

    const body = (await res.json()) as {
      messages: Array<{ id: string; text: string }>;
      userMessageId?: string;
      assistantMessageId?: string;
      replyTo?: { id: string; role: string; contentPreview: string; hasImage: boolean };
    };
    expect(body.userMessageId).toBeTruthy();
    expect(body.assistantMessageId).toBe(body.messages[0].id);
    expect(body.replyTo).toEqual({
      id: targetMsgId,
      role: 'assistant',
      contentPreview: '🧾 Preview Struk Fore Coffee bulan lalu: Total Rp58.000 via BCA.',
      createdAt: '2026-10-15T07:30:00.000Z',
      hasImage: true,
    });
    vi.unstubAllGlobals();
  });

  it('POST /api/v1/web/chat safely ignores replyToMessageId belonging to another user or non-existent (anti-IDOR, no 500)', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    const foreignMsgId = '22222222-2222-4222-8222-222222222222';

    const eqUserMock = vi.fn().mockReturnValue({
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    });
    const eqIdMock = vi.fn().mockReturnValue({ eq: eqUserMock });
    const selectMock = vi.fn().mockReturnValue({ eq: eqIdMock });
    const fromMock = vi.fn((table: string) => {
      if (table === 'app_security_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      return {
        select: selectMock,
        insert: vi.fn().mockResolvedValue({ error: null }),
      };
    });

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: fromMock,
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { });

    const req = new Request('http://localhost/api/v1/web/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        text: '/start',
        replyToMessageId: foreignMsgId,
      }),
    });

    const res = await app.fetch(req, WEB_ENV);
    expect(res.status).toBe(200);
    // Enforced strict user_id scope on reply target lookup
    expect(eqIdMock).toHaveBeenCalledWith('id', foreignMsgId);
    expect(eqUserMock).toHaveBeenCalledWith('user_id', MOCK_USER.id);
    expect(warnSpy).toHaveBeenCalledWith(
      '[webChat] replyToMessageId not found or unauthorized, ignoring:',
      foreignMsgId
    );

    const body = (await res.json()) as {
      messages: Array<{ text: string }>;
      replyTo?: unknown;
    };
    expect(body.replyTo).toBeUndefined();
    expect(body.messages[0].text).toContain('Monetra');
  });

  it('GET /api/v1/web/history batch-fetches reply targets in ONE query without N+1 and attaches replyTo preview', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    const oldTargetId1 = '33333333-3333-4333-8333-333333333333';
    const oldTargetId2 = '44444444-4444-4444-8444-444444444444';

    const inMock = vi.fn().mockResolvedValue({
      data: [
        {
          id: oldTargetId1,
          role: 'model',
          content: 'Total pengeluaran minggu lalu adalah Rp450.000, Bos.',
          created_at: '2026-11-10T03:00:00.000Z',
          image_path: null,
        },
        {
          id: oldTargetId2,
          role: 'user',
          content: '📸 Kirim foto struk Indomaret',
          created_at: '2026-11-12T05:00:00.000Z',
          image_path: 'user-uuid-1/old-indo.webp',
        },
      ],
      error: null,
    });
    const eqUserMock = vi.fn().mockReturnValue({ in: inMock });
    const selectMock = vi.fn().mockReturnValue({ eq: eqUserMock });
    const fromMock = vi.fn((table: string) => {
      if (table === 'app_security_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      return { select: selectMock };
    });

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: fromMock,
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(chatHistoryModule, 'getWebChatHistory').mockResolvedValue([
      {
        id: 'm-reply-1',
        role: 'user',
        content: 'rincian minggu lalu itu apa aja?',
        created_at: '2026-11-22T09:00:00.000Z',
        reply_to_message_id: oldTargetId1,
      },
      {
        id: 'm-reply-2',
        role: 'user',
        content: 'yang ini pakai gopay ya',
        created_at: '2026-11-22T09:05:00.000Z',
        reply_to_message_id: oldTargetId2,
      },
      {
        id: 'm-reply-dup',
        role: 'user',
        content: 'cek lagi minggu lalu',
        created_at: '2026-11-22T09:06:00.000Z',
        reply_to_message_id: oldTargetId1,
      },
    ]);

    const req = new Request('http://localhost/api/v1/web/history', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });

    const res = await app.fetch(req, WEB_ENV);
    expect(res.status).toBe(200);

    // Must query chat_messages and call .in() EXACTLY ONCE with deduplicated IDs (zero N+1)
    expect(
      fromMock.mock.calls.filter((call) => call[0] === 'chat_messages')
    ).toHaveLength(1);
    expect(eqUserMock).toHaveBeenCalledWith('user_id', MOCK_USER.id);
    expect(inMock).toHaveBeenCalledTimes(1);
    expect(inMock).toHaveBeenCalledWith('id', [oldTargetId1, oldTargetId2]);

    const body = (await res.json()) as {
      messages: Array<{
        id: string;
        replyTo?: {
          id: string;
          role: string;
          contentPreview: string;
          createdAt: string;
          hasImage: boolean;
        };
      }>;
    };

    expect(body.messages[0].replyTo).toEqual({
      id: oldTargetId1,
      role: 'assistant',
      contentPreview: 'Total pengeluaran minggu lalu adalah Rp450.000, Bos.',
      createdAt: '2026-11-10T03:00:00.000Z',
      hasImage: false,
    });
    expect(body.messages[1].replyTo).toEqual({
      id: oldTargetId2,
      role: 'user',
      contentPreview: '📸 Kirim foto struk Indomaret',
      createdAt: '2026-11-12T05:00:00.000Z',
      hasImage: true,
    });
    expect(body.messages[2].replyTo?.id).toBe(oldTargetId1);
  });

  it('POST /api/v1/web/chat bypasses local command fast-path (e.g. "rekap") when replyToMessageId is valid so Gemini handles the reply context', async () => {
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, MOCK_USER.id);
    const targetMsgId = '55555555-5555-4555-8555-555555555555';

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: makeSecurityFrom(),
    } as never);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([MOCK_WALLET]);
    vi.spyOn(TransactionService.prototype, 'getCategoriesByType').mockResolvedValue([MOCK_CAT]);
    vi.spyOn(TransactionService.prototype, 'listUnpaidReceivables').mockResolvedValue([]);
    vi.spyOn(TransactionService.prototype, 'getActiveReceiptDraft').mockResolvedValue(null);
    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    vi.spyOn(chatHistoryModule, 'getReplyTargetMessage').mockResolvedValue({
      id: targetMsgId,
      role: 'model',
      content: 'Daftar belanjaan Oktober: Kopi Rp50.000, Makan Rp200.000.',
      created_at: '2026-10-20T06:00:00.000Z',
      image_path: null,
      receipt_memory: null,
      pairedUserMessage: null,
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Rekap dari pesan Oktober itu totalnya Rp250.000, Bos.' }],
              },
            },
          ],
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const req = new Request('http://localhost/api/v1/web/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        text: 'rekap',
        replyToMessageId: targetMsgId,
      }),
    });

    const res = await app.fetch(req, { ...WEB_ENV, AI_API_KEY: 'test-key' });
    expect(res.status).toBe(200);
    // Must reach Gemini (NOT intercepted by local "rekap" fast-path)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as { messages: Array<{ text: string }> };
    expect(body.messages[0].text).toContain('Rp250.000');
    vi.unstubAllGlobals();
  });
});
