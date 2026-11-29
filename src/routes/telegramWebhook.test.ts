import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as debtService from '../services/debtService';
import { pickOptimalPhoto } from './telegramWebhook';
import {
  buildBatchUndoKeyboard,
  buildCategoryPickerKeyboard,
  buildReceiptCategoryPickerKeyboard,
  buildReceiptPreviewKeyboard,
  buildReceiptWalletPickerKeyboard,
  buildReceivableWalletKeyboard,
  buildReceivablesKeyboard,
  buildReconcileUndoKeyboard,
  buildSplitPromptKeyboard,
  buildSplitResultKeyboard,
  buildTransactionQuickEditKeyboard,
  buildWalletPickerKeyboard,
  escapeHtml,
  parseTelegramCallbackData,
} from '../services/telegramService';
import { TransactionService } from '../services/transactionService';
import type { Env } from '../types/env';

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const BASE_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  TELEGRAM_BOT_TOKEN: '123456:test-bot-token',
  TELEGRAM_WEBHOOK_SECRET: 'super-secret-tg',
  ALLOWED_TELEGRAM_IDS: '123456789',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER = {
  id: 'user-uuid-1',
  phone_number: '6281234567890',
  telegram_chat_id: 123456789,
  full_name: 'Owner',
  default_wallet_id: 'wallet-uuid-1',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const MOCK_WALLET = {
  id: 'wallet-uuid-1',
  user_id: 'user-uuid-1',
  name: 'Tunai',
  slug: 'tunai',
  type: 'cash' as const,
  initial_balance: 500000,
  current_balance: 500000,
  is_archived: false,
};

const MOCK_CATEGORY = {
  id: 'cat-uuid-1',
  user_id: null,
  name: 'Makanan & Minuman',
  slug: 'makanan',
  type: 'expense' as const,
  icon: '🍔',
  color: '#F97316',
};

describe('escapeHtml', () => {
  it('escapes HTML special characters safely', () => {
    expect(escapeHtml('Kopi <A&B> "Rp18.000" -test\'')).toBe(
      'Kopi &lt;A&amp;B&gt; &quot;Rp18.000&quot; -test&#39;'
    );
  });
});

describe('POST /api/v1/webhook/telegram', () => {
  const app = createApp();
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns 401 when X-Telegram-Bot-Api-Secret-Token is missing or wrong', async () => {
    const req = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret',
      },
      body: JSON.stringify({ update_id: 1 }),
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(401);
  });

  it('silently drops (200 OK) when sender is not in ALLOWED_TELEGRAM_IDS', async () => {
    const findUserSpy = vi.spyOn(
      TransactionService.prototype,
      'findUserByTelegramChatId'
    );

    const req = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 100,
        message: {
          message_id: 1,
          date: 1700000000,
          from: { id: 999999999, first_name: 'Stranger' },
          chat: { id: 999999999, type: 'private' },
          text: 'Kopi 18k',
        },
      }),
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(200);
    expect(findUserSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('replies with chat.id instructions when whitelisted user is not linked in DB', async () => {
    vi.spyOn(
      TransactionService.prototype,
      'findUserByTelegramChatId'
    ).mockResolvedValue(null);

    const req = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 101,
        message: {
          message_id: 2,
          date: 1700000000,
          from: { id: 123456789, first_name: 'Owner' },
          chat: { id: 123456789, type: 'private' },
          text: 'saldo',
        },
      }),
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/sendMessage');
    const payload = JSON.parse(init.body as string);
    expect(payload.chat_id).toBe(123456789);
    expect(payload.parse_mode).toBe('HTML');
    expect(payload.text).toContain('123456789');
  });

  it('records transaction with tg_ externalMessageId and attaches inline Undo button', async () => {
    vi.spyOn(
      TransactionService.prototype,
      'findUserByTelegramChatId'
    ).mockResolvedValue(MOCK_USER);
    vi.spyOn(
      TransactionService.prototype,
      'getAwaitingSplitReceipt'
    ).mockResolvedValue(null);
    vi.spyOn(TransactionService.prototype, 'resolveWallet').mockResolvedValue({
      wallet: MOCK_WALLET,
      availableWallets: [MOCK_WALLET],
    });
    vi.spyOn(
      TransactionService.prototype,
      'resolveCategory'
    ).mockResolvedValue(MOCK_CATEGORY);
    const recordSpy = vi
      .spyOn(TransactionService.prototype, 'recordTransaction')
      .mockResolvedValue({
        duplicate: false,
        transaction_id: 'tx-uuid-1',
        wallet_name: 'Tunai',
        wallet_balance: 482000,
        total_balance: 482000,
      });

    const req = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 102,
        message: {
          message_id: 42,
          date: 1700000000,
          from: { id: 123456789, first_name: 'Owner' },
          chat: { id: 123456789, type: 'private' },
          text: 'Kopi <susu> 18k',
        },
      }),
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(200);

    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: MOCK_USER.id,
        source: 'telegram',
        externalMessageId: 'tg_123456789_42',
        amount: 18000,
        description: 'Kopi <susu>',
      })
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/sendMessage');
    const payload = JSON.parse(init.body as string);
    expect(payload.parse_mode).toBe('HTML');
    expect(payload.text).toContain('Kopi &lt;susu&gt;');
    expect(payload.text).toContain('Rp18.000');
    expect(payload.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: '🏷️ Kategori', callback_data: 'ec:tx-uuid-1' },
          { text: '💳 Dompet', callback_data: 'ew:tx-uuid-1' },
        ],
        [{ text: '❌ Batalkan', callback_data: 'undo:tx-uuid-1' }],
      ],
    });
  });

  it('handles callback_query undo_last and answers callback query', async () => {
    vi.spyOn(
      TransactionService.prototype,
      'findUserByTelegramChatId'
    ).mockResolvedValue(MOCK_USER);
    vi.spyOn(
      TransactionService.prototype,
      'getAwaitingSplitReceipt'
    ).mockResolvedValue(null);
    const undoSpy = vi
      .spyOn(TransactionService.prototype, 'undoLastTransaction')
      .mockResolvedValue({
        undone: true,
        transaction_id: 'tx-uuid-1',
        type: 'expense',
        amount: 18000,
        description: 'Kopi susu',
        wallet_name: 'Tunai',
        wallet_balance: 500000,
        total_balance: 500000,
      });

    const req = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 103,
        callback_query: {
          id: 'cbq-123',
          from: { id: 123456789, first_name: 'Owner' },
          message: {
            message_id: 43,
            date: 1700000001,
            chat: { id: 123456789, type: 'private' },
          },
          data: 'undo_last',
        },
      }),
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(200);
    expect(undoSpy).toHaveBeenCalledWith(MOCK_USER.id);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstCallUrl = fetchMock.mock.calls[0][0] as string;
    const secondCallUrl = fetchMock.mock.calls[1][0] as string;
    expect(firstCallUrl).toContain('/sendMessage');
    expect(secondCallUrl).toContain('/answerCallbackQuery');
  });

  it('returns 200 OK for non-text messages and replies politely', async () => {
    vi.spyOn(
      TransactionService.prototype,
      'findUserByTelegramChatId'
    ).mockResolvedValue(MOCK_USER);
    vi.spyOn(
      TransactionService.prototype,
      'getAwaitingSplitReceipt'
    ).mockResolvedValue(null);

    const req = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 104,
        message: {
          message_id: 44,
          date: 1700000002,
          from: { id: 123456789, first_name: 'Owner' },
          chat: { id: 123456789, type: 'private' },
        },
      }),
    });

    const res = await app.fetch(req, BASE_ENV);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(payload.text).toContain('hanya mendukung pencatatan via teks atau foto struk, Bos');
  });
});

describe('Telegram Quick Edit Callback Data (<= 64 bytes) & Parsing', () => {
  const app = createApp();
  const txUuid = '550e8400-e29b-41d4-a716-446655440000';
  const catUuid = '11111111-2222-3333-4444-555555555555';
  const walletUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  it('keeps all generated callback_data strings <= 64 bytes', () => {
    const quickEdit = buildTransactionQuickEditKeyboard(txUuid);
    const catPicker = buildCategoryPickerKeyboard(txUuid, [
      {
        id: catUuid,
        user_id: null,
        name: 'Makanan',
        slug: 'makanan',
        type: 'expense',
        icon: '🍔',
        color: '#F97316',
      },
    ]);
    const walletPicker = buildWalletPickerKeyboard(txUuid, [
      {
        id: walletUuid,
        user_id: 'u1',
        name: 'ShopeePay',
        slug: 'shopeepay',
        type: 'ewallet',
        initial_balance: 0,
        current_balance: 100000,
        is_archived: false,
      },
    ]);
    const batchUndo = buildBatchUndoKeyboard(9876543210);

    const allButtons = [
      ...quickEdit.inline_keyboard.flat(),
      ...catPicker.inline_keyboard.flat(),
      ...walletPicker.inline_keyboard.flat(),
      ...batchUndo.inline_keyboard.flat(),
    ];

    for (const btn of allButtons) {
      expect(new TextEncoder().encode(btn.callback_data).length).toBeLessThanOrEqual(64);
    }
  });

  it('parses ec, ew, sc, sw, eb, ub callback actions accurately', () => {
    expect(parseTelegramCallbackData(`ec:${txUuid}`)).toEqual({
      action: 'edit_category',
      txId: txUuid,
    });
    expect(parseTelegramCallbackData(`ew:${txUuid}`)).toEqual({
      action: 'edit_wallet',
      txId: txUuid,
    });
    expect(parseTelegramCallbackData(`eb:${txUuid}`)).toEqual({
      action: 'edit_back',
      txId: txUuid,
    });
    expect(parseTelegramCallbackData(`sc:550e8400:${catUuid}`)).toEqual({
      action: 'set_category',
      txPrefix8: '550e8400',
      categoryId: catUuid,
    });
    expect(parseTelegramCallbackData(`sw:550e8400:${walletUuid}`)).toEqual({
      action: 'set_wallet',
      txPrefix8: '550e8400',
      walletId: walletUuid,
    });
    expect(parseTelegramCallbackData('ub:123456')).toEqual({
      action: 'undo_batch',
      tgMessageId: '123456',
    });
  });

  it('keeps all Option B receipt callback_data strings <= 64 bytes and parses them', () => {
    const previewKb = buildReceiptPreviewKeyboard(txUuid);
    const catKb = buildReceiptCategoryPickerKeyboard(txUuid, [
      {
        id: catUuid,
        user_id: null,
        name: 'Belanja',
        slug: 'belanja',
        type: 'expense',
        icon: '🛒',
        color: '#EC4899',
      },
    ]);
    const walletKb = buildReceiptWalletPickerKeyboard(txUuid, [
      {
        id: walletUuid,
        user_id: 'u1',
        name: 'BCA',
        slug: 'bca',
        type: 'bank',
        initial_balance: 0,
        current_balance: 100000,
        is_archived: false,
      },
    ]);

    const allBtns = [
      ...previewKb.inline_keyboard.flat(),
      ...catKb.inline_keyboard.flat(),
      ...walletKb.inline_keyboard.flat(),
    ];

    for (const btn of allBtns) {
      expect(new TextEncoder().encode(btn.callback_data).length).toBeLessThanOrEqual(64);
    }

    expect(parseTelegramCallbackData(`rc:${txUuid}`)).toEqual({
      action: 'receipt_confirm',
      draftId: txUuid,
    });
    expect(parseTelegramCallbackData(`rx:${txUuid}`)).toEqual({
      action: 'receipt_cancel',
      draftId: txUuid,
    });
    expect(parseTelegramCallbackData(`rec:${txUuid}`)).toEqual({
      action: 'receipt_edit_category',
      draftId: txUuid,
    });
    expect(parseTelegramCallbackData(`rew:${txUuid}`)).toEqual({
      action: 'receipt_edit_wallet',
      draftId: txUuid,
    });
    expect(parseTelegramCallbackData(`reb:${txUuid}`)).toEqual({
      action: 'receipt_edit_back',
      draftId: txUuid,
    });
    expect(parseTelegramCallbackData(`rsc:550e8400:${catUuid}`)).toEqual({
      action: 'receipt_set_category',
      draftPrefix8: '550e8400',
      categoryId: catUuid,
    });
    expect(parseTelegramCallbackData(`rsw:550e8400:${walletUuid}`)).toEqual({
      action: 'receipt_set_wallet',
      draftPrefix8: '550e8400',
      walletId: walletUuid,
    });
  });

  it('simulates confirm_pending_receipt (rc) and cancel draft (rx) callbacks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { message_id: 90 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    vi.spyOn(
      TransactionService.prototype,
      'findUserByTelegramChatId'
    ).mockResolvedValue(MOCK_USER);
    vi.spyOn(
      TransactionService.prototype,
      'getAwaitingSplitReceipt'
    ).mockResolvedValue(null);

    const confirmSpy = vi
      .spyOn(TransactionService.prototype, 'confirmPendingReceipt')
      .mockResolvedValue({
        confirmed: true,
        transaction_id: txUuid,
        type: 'expense',
        amount: 39000,
        description: 'Indomaret - Roti, Susu',
        transaction_date: '2026-11-20T05:00:00.000Z',
        category_name: 'Belanja',
        category_icon: '🛒',
        wallet_name: 'BCA',
        wallet_balance: 1961000,
        total_balance: 2461000,
      });

    const cancelSpy = vi
      .spyOn(TransactionService.prototype, 'cancelPendingReceipt')
      .mockResolvedValue(true);

    const confirmReq = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 201,
        callback_query: {
          id: 'cbq-rc',
          from: { id: 123456789, first_name: 'Owner' },
          message: {
            message_id: 90,
            date: 1700000000,
            chat: { id: 123456789, type: 'private' },
          },
          data: `rc:${txUuid}`,
        },
      }),
    });

    const confirmRes = await app.fetch(confirmReq, BASE_ENV);
    expect(confirmRes.status).toBe(200);
    expect(confirmSpy).toHaveBeenCalledWith(MOCK_USER.id, txUuid);
    expect(fetchMock).toHaveBeenCalledTimes(2); // editMessageText + answerCallbackQuery

    const cancelReq = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 202,
        callback_query: {
          id: 'cbq-rx',
          from: { id: 123456789, first_name: 'Owner' },
          message: {
            message_id: 91,
            date: 1700000001,
            chat: { id: 123456789, type: 'private' },
          },
          data: `rx:${txUuid}`,
        },
      }),
    });

    const cancelRes = await app.fetch(cancelReq, BASE_ENV);
    expect(cancelRes.status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledWith(MOCK_USER.id, txUuid);

    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('picks optimal photo resolution (800-1280px) instead of oversized max resolution', () => {
    const photos = [
      { file_id: 'thumb', file_unique_id: 'u1', width: 90, height: 120, file_size: 4000 },
      { file_id: 'small', file_unique_id: 'u2', width: 240, height: 320, file_size: 18000 },
      { file_id: 'medium', file_unique_id: 'u3', width: 600, height: 800, file_size: 95000 },
      { file_id: 'ideal', file_unique_id: 'u4', width: 960, height: 1280, file_size: 185000 },
      { file_id: 'huge', file_unique_id: 'u5', width: 3000, height: 4000, file_size: 2500000 },
    ];

    const selected = pickOptimalPhoto(photos);
    expect(selected?.file_id).toBe('ideal');
  });

  it('awaits receipt photo processing directly without waitUntil and respects early idempotency', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    vi.spyOn(
      TransactionService.prototype,
      'findUserByTelegramChatId'
    ).mockResolvedValue(MOCK_USER);
    vi.spyOn(
      TransactionService.prototype,
      'getAwaitingSplitReceipt'
    ).mockResolvedValue(null);

    const findDraftSpy = vi
      .spyOn(TransactionService.prototype, 'findPendingReceiptByExternalId')
      .mockResolvedValue({
        id: txUuid,
        user_id: MOCK_USER.id,
        external_message_id: 'tg_777',
        merchant: 'Indomaret',
        description: 'Indomaret',
        amount: 25000,
        type: 'expense',
        category_id: catUuid,
        wallet_id: walletUuid,
        occurred_at: '2026-11-20T05:00:00.000Z',
        items_json: [],
        payment_hint: null,
        status: 'pending',
        created_at: '2026-11-20T05:00:00.000Z',
        expires_at: '2026-11-21T05:00:00.000Z',
      });

    const waitUntilSpy = vi.fn();
    const mockCtx = {
      waitUntil: waitUntilSpy,
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const req = new Request('http://localhost/api/v1/webhook/telegram', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 300,
        message: {
          message_id: 777,
          date: 1700000000,
          from: { id: 123456789, first_name: 'Owner' },
          chat: { id: 123456789, type: 'private' },
          photo: [
            { file_id: 'f1', file_unique_id: 'u1', width: 960, height: 1280, file_size: 150000 },
          ],
        },
      }),
    });

    const res = await app.fetch(req, BASE_ENV, mockCtx);
    expect(res.status).toBe(200);
    expect(waitUntilSpy).not.toHaveBeenCalled();
    expect(findDraftSpy).toHaveBeenCalledWith(MOCK_USER.id, 'tg_777');
    expect(fetchMock).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps all Split Bill & Receivables callback_data strings <= 64 bytes and parses them', () => {
    const splitResultKb = buildSplitResultKeyboard(txUuid);
    const splitPromptKb = buildSplitPromptKeyboard(txUuid);
    const rcvbKb = buildReceivablesKeyboard([
      {
        id: txUuid,
        user_id: 'u1',
        debtor_name: 'Andi',
        debtor_name_normalized: 'andi',
        merchant: 'Ah Pek',
        items_summary: '3x Egg Tart',
        total_amount: 45000,
        paid_amount: 0,
        status: 'unpaid',
        wallet_id: walletUuid,
        receipt_draft_id: null,
        occurred_at: '2026-11-20T05:00:00.000Z',
        settled_at: null,
        created_at: '2026-11-20T05:00:00.000Z',
      },
    ]);
    const rcvbWalletKb = buildReceivableWalletKeyboard(txUuid, [
      {
        id: walletUuid,
        user_id: 'u1',
        name: 'BCA',
        slug: 'bca',
        type: 'bank',
        initial_balance: 0,
        current_balance: 100000,
        is_archived: false,
      },
    ]);

    const allBtns = [
      ...splitResultKb.inline_keyboard.flat(),
      ...splitPromptKb.inline_keyboard.flat(),
      ...rcvbKb.inline_keyboard.flat(),
      ...rcvbWalletKb.inline_keyboard.flat(),
    ];

    for (const btn of allBtns) {
      expect(new TextEncoder().encode(btn.callback_data).length).toBeLessThanOrEqual(64);
    }

    expect(parseTelegramCallbackData(`rsp:${txUuid}`)).toEqual({
      action: 'receipt_split_prompt',
      draftId: txUuid,
    });
    expect(parseTelegramCallbackData(`rss:${txUuid}`)).toEqual({
      action: 'receipt_split_self',
      draftId: txUuid,
    });
    expect(parseTelegramCallbackData(`rst:${txUuid}`)).toEqual({
      action: 'receipt_split_talangan',
      draftId: txUuid,
    });
    expect(parseTelegramCallbackData(`pl:${txUuid}`)).toEqual({
      action: 'receivable_pick_wallet',
      rcvbId: txUuid,
    });
    expect(parseTelegramCallbackData(`plw:550e8400:${walletUuid}`)).toEqual({
      action: 'receivable_settle_wallet',
      rcvbPrefix8: '550e8400',
      walletId: walletUuid,
    });
  });

  it('parses valid debt_del:<uuid> callbacks and rejects invalid/empty IDs', () => {
    expect(parseTelegramCallbackData(`debt_del:${txUuid}`)).toEqual({
      action: 'debt_delete',
      debtId: txUuid,
    });
    expect(parseTelegramCallbackData('debt_del:')).toEqual({ action: 'unknown' });
    expect(parseTelegramCallbackData('debt_del:not-a-uuid')).toEqual({
      action: 'unknown',
    });
    expect(parseTelegramCallbackData(`debt_del:${txUuid}:extra`)).toEqual({
      action: 'unknown',
    });
    expect(
      new TextEncoder().encode(`debt_del:${txUuid}`).length
    ).toBeLessThanOrEqual(64);
  });

  it('handles Telegram debt_del callback: deletes debt, removes inline keyboard, handles DEBT_HAS_PAYMENTS and idempotent already-deleted', async () => {
    const app = createApp();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(
      TransactionService.prototype,
      'findUserByTelegramChatId'
    ).mockResolvedValue(MOCK_USER);

    const makeCallbackReq = (cbId: string) =>
      new Request('http://localhost/api/v1/webhook/telegram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': BASE_ENV.TELEGRAM_WEBHOOK_SECRET!,
        },
        body: JSON.stringify({
          update_id: 9901,
          callback_query: {
            id: cbId,
            from: { id: 123456789, first_name: 'Owner' },
            message: {
              message_id: 42,
              date: 1700000000,
              chat: { id: 123456789, type: 'private' },
            },
            data: `debt_del:${txUuid}`,
          },
        }),
      });

    // 1. Success delete with wallet balance restored
    const deleteSpy = vi.spyOn(debtService, 'deleteDebt').mockResolvedValueOnce({
      deleted: true,
      deletedId: txUuid,
      updatedWallet: { id: walletUuid, name: 'BCA', balance: 6_000_000 },
    });

    const resOk = await app.fetch(makeCallbackReq('cb-ok'), BASE_ENV);
    expect(resOk.status).toBe(200);
    expect(deleteSpy).toHaveBeenCalledWith(expect.anything(), MOCK_USER.id, txUuid);
    const editCallOk = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/editMessageText')
    );
    expect(editCallOk).toBeTruthy();
    const editBodyOk = JSON.parse(String(editCallOk?.[1]?.body ?? '{}')) as {
      text?: string;
      reply_markup?: unknown;
    };
    expect(editBodyOk.text).toContain('Catatan pinjaman dibatalkan');
    expect(editBodyOk.text).toContain('BCA');
    expect(editBodyOk.reply_markup).toBeUndefined();

    // 2. Error DEBT_HAS_PAYMENTS -> friendly Indonesian explanation
    fetchMock.mockClear();
    deleteSpy.mockRejectedValueOnce(new Error('DEBT_HAS_PAYMENTS'));
    const resHasPay = await app.fetch(makeCallbackReq('cb-haspay'), BASE_ENV);
    expect(resHasPay.status).toBe(200);
    const answerHasPay = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/answerCallbackQuery')
    );
    expect(String(answerHasPay?.[1]?.body ?? '')).toContain('cicilan');

    // 3. Already deleted / not found -> idempotent response
    fetchMock.mockClear();
    deleteSpy.mockResolvedValueOnce({
      deleted: false,
      deletedId: null,
      updatedWallet: null,
    });
    const resNotFound = await app.fetch(makeCallbackReq('cb-nf'), BASE_ENV);
    expect(resNotFound.status).toBe(200);
    const editCallNf = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/editMessageText')
    );
    expect(String(editCallNf?.[1]?.body ?? '')).toContain(
      'sudah dibatalkan atau tidak ditemukan'
    );

    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
});
