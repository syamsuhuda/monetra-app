import { describe, expect, it, vi } from 'vitest';
import * as aiAgentModule from './aiAgentService';
import { BotOrchestrator } from './botOrchestrator';
import { formatTelegramEventReply } from './telegramService';
import type { TransactionService } from './transactionService';
import type { CategoryRecord, UserRecord, WalletRecord } from '../types/domain';

const USER: UserRecord = {
  id: 'u-1',
  phone_number: '6285236020003',
  telegram_chat_id: 1743116200,
  full_name: 'Owner',
  default_wallet_id: 'w-tunai',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const WALLETS: WalletRecord[] = [
  {
    id: 'w-tunai',
    user_id: 'u-1',
    name: 'Tunai',
    slug: 'tunai',
    type: 'cash',
    initial_balance: 500000,
    current_balance: 500000,
    is_archived: false,
  },
  {
    id: 'w-bca',
    user_id: 'u-1',
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 2000000,
    current_balance: 1950000,
    is_archived: false,
  },
  {
    id: 'w-gopay',
    user_id: 'u-1',
    name: 'GoPay',
    slug: 'gopay',
    type: 'ewallet',
    initial_balance: 200000,
    current_balance: 185000,
    is_archived: false,
  },
];

const CAT_MAKANAN: CategoryRecord = {
  id: 'c-makanan',
  user_id: null,
  name: 'Makanan & Minuman',
  slug: 'makanan',
  type: 'expense',
  icon: '🍔',
  color: '#F97316',
};

describe('BotOrchestrator - Batch Input & Reconciliation', () => {
  it('processes multi-line batch input with partial failure and unique externalMessageId per line', async () => {
    const recordSpy = vi.fn().mockResolvedValue({
      duplicate: false,
      transaction_id: 'tx-1',
      wallet_name: 'BCA',
      wallet_balance: 1950000,
      total_balance: 2635000,
    });

    const mockTxService = {
      resolveWallet: vi.fn(async (_user, slug: string | null) => {
        const found = slug ? WALLETS.find((w) => w.slug === slug) ?? null : WALLETS[0];
        return { wallet: found, availableWallets: WALLETS };
      }),
      resolveCategory: vi.fn().mockResolvedValue(CAT_MAKANAN),
      recordTransaction: recordSpy,
      getUserWallets: vi.fn().mockResolvedValue(WALLETS),
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const result = await orchestrator.processMessage({
      user: USER,
      text: 'kopi 15k gopay\nbaris tidak valid\nbensin 50k bca',
      source: 'telegram',
      externalMessageId: 'tg_1743116200_99',
    });

    expect(result.kind).toBe('reply');
    if (result.kind !== 'reply') return;

    expect(result.batchPrefix).toBe('tg_1743116200_99_');
    expect(result.event.type).toBe('batch_recorded');
    if (result.event.type !== 'batch_recorded') return;

    expect(result.event.items).toHaveLength(2);
    expect(result.event.errors).toHaveLength(1);
    expect(result.event.errors[0].lineNumber).toBe(2);

    expect(recordSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        externalMessageId: 'tg_1743116200_99_1',
        amount: 15000,
      })
    );
    expect(recordSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        externalMessageId: 'tg_1743116200_99_3',
        amount: 50000,
      })
    );
  });

  it('handles /setsaldo wallet not found gracefully', async () => {
    const mockTxService = {
      resolveWallet: vi.fn().mockResolvedValue({
        wallet: null,
        availableWallets: WALLETS,
      }),
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const result = await orchestrator.processMessage({
      user: USER,
      text: '/setsaldo mandiri 500k',
      source: 'telegram',
      externalMessageId: 'tg_1743116200_100',
    });

    expect(result.kind).toBe('reply');
    if (result.kind !== 'reply') return;
    expect(result.event.type).toBe('wallet_not_found');
  });

  it('returns specific UNASSIGNED_ITEMS error and keeps awaiting_split status', async () => {
    vi.spyOn(aiAgentModule, 'runAiAgent').mockResolvedValueOnce({
      status: 'fallback',
      reason: 'test_local_split',
    });
    const updateStatusSpy = vi.fn();
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      mode: 'by_item',
                      equal_count: 2,
                      people: [
                        {
                          name: 'Saya',
                          is_self: true,
                          items: [
                            { item_index: 2, qty: 2, share_ratio: 1 },
                            { item_index: 1, qty: 1, share_ratio: 0.5 },
                          ],
                        },
                        {
                          name: 'Hakim',
                          is_self: false,
                          items: [{ item_index: 1, qty: 1, share_ratio: 0.5 }],
                        },
                      ],
                      unparsed_warning: '',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const mockTxService = {
      getAwaitingSplitReceipt: vi.fn().mockResolvedValue({
        id: 'draft-1',
        user_id: USER.id,
        external_message_id: 'tg_101',
        merchant: 'Hot Slice Pizza',
        description: 'Hot Slice Pizza',
        amount: 392000,
        type: 'expense',
        category_id: 'c-makanan',
        wallet_id: 'w-bca',
        occurred_at: '2026-11-20T05:00:00.000Z',
        items_json: [
          { name: 'Pie Smoked Beef', qty: 1, unit_price: 260000, subtotal: 260000 },
          { name: 'Slice White Creamy', qty: 2, unit_price: 30000, subtotal: 60000 },
          { name: 'Soda 1 - Coke BESAR', qty: 2, unit_price: 18182, subtotal: 36364 },
        ],
        payment_hint: null,
        status: 'awaiting_split',
        created_at: '2026-11-20T05:00:00.000Z',
        expires_at: '2026-11-21T05:00:00.000Z',
      }),
      updatePendingReceiptStatus: updateStatusSpy,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const result = await orchestrator.processMessage({
      user: USER,
      text: 'saya 2 slice, pie dibagi 2 dengan hakim',
      source: 'telegram',
      externalMessageId: 'tg_1743116200_102',
      env: { AI_API_KEY: 'test-key', AI_VISION_MODEL: 'gemini-flash-lite-latest' },
    });

    expect(result.kind).toBe('reply');
    if (result.kind !== 'reply') return;
    expect(result.event.type).toBe('split_error');
    expect(result.text).toContain('Masih ada item yang belum dibagi');
    expect(result.text).toContain('Soda 1 - Coke BESAR');
    expect(updateStatusSpy).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it('handles /help and help locally with 0 AI quota, greeting Bos and listing all 5 sections', async () => {
    const agentSpy = vi.spyOn(aiAgentModule, 'runAiAgent');
    const mockTxService = {} as unknown as TransactionService;
    const orchestrator = new BotOrchestrator(mockTxService);

    for (const cmd of ['/help', 'HELP', 'bantuan']) {
      const res = await orchestrator.processMessage({
        user: USER,
        text: cmd,
        source: 'telegram',
        externalMessageId: 'tg_help_1',
        env: { AI_API_KEY: 'test-key' },
      });

      expect(res.kind).toBe('reply');
      if (res.kind !== 'reply') continue;
      expect(res.event.type).toBe('help');

      const tgHtml = formatTelegramEventReply(res.event, 'Asia/Jakarta');
      expect(tgHtml).toContain('Panduan Singkat Monetra');
      expect(tgHtml).toContain('Catat Pemasukan');
      expect(tgHtml).toContain('Foto Struk');
      expect(tgHtml).toContain('Utang, Piutang');
      expect(tgHtml).toContain('Saldo, Ringkasan');
      expect(tgHtml).toContain('/reset');
      expect(tgHtml.toLowerCase()).not.toContain('gemini');
    }

    expect(agentSpy).not.toHaveBeenCalled();
  });
});
