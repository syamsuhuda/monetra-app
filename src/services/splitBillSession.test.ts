import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CategoryRecord,
  PendingReceiptItem,
  PendingReceiptRecord,
  UserRecord,
  WalletRecord,
} from '../types/domain';
import {
  HALLUCINATED_MUTATION_FALLBACK_TEXT,
  detectHallucinatedMutationClaim,
} from './ai/outputGroundingGuard';
import { runAiAgent } from './aiAgentService';
import * as chatHistoryModule from './chatHistoryService';
import * as debtServiceModule from './debtService';
import { BotOrchestrator } from './botOrchestrator';
import * as receiptOcrModule from './receiptOcrService';
import { isBareSplitIntent } from './receiptOcrService';
import { processWebReceiptUpload } from './receiptUploadService';
import * as storageModule from './storageService';
import {
  formatSplitOpeningText,
  parseAndApplySplitTurn,
  resolveInitialSplitFromCaption,
} from './splitBillSession';
import { formatSplitPromptHtml, formatSplitResultHtml } from './telegramService';
import type { TransactionService } from './transactionService';

const USER: UserRecord = {
  id: 'u-split-1',
  phone_number: '6281234567890',
  telegram_chat_id: 123456,
  full_name: 'Owner',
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
    initial_balance: 2_000_000,
    current_balance: 2_000_000,
    is_archived: false,
  },
];

const CATEGORIES: CategoryRecord[] = [
  {
    id: 'c-makanan',
    user_id: null,
    name: 'Makanan & Minuman',
    slug: 'makanan',
    type: 'expense',
    icon: '🍜',
    color: '#F97316',
  },
];

// Winglok Dimsum: Subtotal Rp273.000 + Pajak 10% Rp27.300 = Total Rp300.300
// Saya claims 4 items = Rp135.000 -> remaining 5 lines = Rp138.000
// Final: Saya = Rp135.000 + Rp13.500 = Rp148.500 | Budi = Rp138.000 + Rp13.800 = Rp151.800
const WINGLOK_ITEMS: PendingReceiptItem[] = [
  { name: 'KM Udang', qty: 2, unit_price: 26000, subtotal: 52000 },
  { name: 'Mineral Water', qty: 1, unit_price: 15000, subtotal: 15000 },
  { name: 'Bakpao Telur Asin', qty: 1, unit_price: 34000, subtotal: 34000 },
  { name: 'Steam Siao Mai Ayam', qty: 1, unit_price: 34000, subtotal: 34000 },
  { name: 'Hakau', qty: 1, unit_price: 32000, subtotal: 32000 },
  { name: 'Ceker Ayam', qty: 1, unit_price: 28000, subtotal: 28000 },
  { name: 'Lumpia Kulit Tahu', qty: 1, unit_price: 30000, subtotal: 30000 },
  { name: 'Kwetiau Goreng', qty: 1, unit_price: 32000, subtotal: 32000 },
  { name: 'Es Teh Tawar', qty: 1, unit_price: 16000, subtotal: 16000 },
];
const WINGLOK_SUBTOTAL = 273_000;
const WINGLOK_TAX = 27_300;
const WINGLOK_TOTAL = 300_300;

function makeInMemoryDraftTxService(initialDraft: PendingReceiptRecord) {
  let draftState: PendingReceiptRecord = { ...initialDraft };
  const updateSpy = vi.fn(
    async (
      _userId: string,
      _draftId: string,
      status: PendingReceiptRecord['status'],
      splitJson?: PendingReceiptRecord['split_json']
    ) => {
      draftState = {
        ...draftState,
        status,
        ...(splitJson !== undefined ? { split_json: splitJson } : {}),
      };
      return draftState;
    }
  );
  const service = {
    getClient: () => ({}),
    getUserWallets: vi.fn().mockResolvedValue(WALLETS),
    getCategoriesByType: vi.fn().mockResolvedValue(CATEGORIES),
    listUnpaidReceivables: vi.fn().mockResolvedValue([]),
    getAwaitingSplitReceipt: vi.fn(async () =>
      draftState.status === 'awaiting_split' ? draftState : null
    ),
    getActiveReceiptDraft: vi.fn(async () =>
      ['pending', 'awaiting_split', 'split_ready'].includes(draftState.status)
        ? draftState
        : null
    ),
    getPendingReceipt: vi.fn(async () => draftState),
    updatePendingReceiptStatus: updateSpy,
    createPendingReceipt: vi.fn(async (input) => {
      draftState = {
        ...initialDraft,
        merchant: input.merchant,
        amount: input.amount,
        subtotal: input.subtotal ?? null,
        extra_amount: input.extraAmount ?? 0,
        items_json: input.items,
        status: input.status ?? 'pending',
        split_json: input.splitJson ?? null,
      };
      return draftState;
    }),
  } as unknown as TransactionService;

  return {
    service,
    getDraft: () => draftState,
    updateSpy,
  };
}

describe('Split Bill Session — Opening, Multi-Turn Partial, Revisions & Guardrails', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens split bill cleanly for bare "split bill" caption without empty-people error or duplicate item list', async () => {
    expect(isBareSplitIntent('split bill')).toBe(true);
    expect(isBareSplitIntent('split', ['BCA'])).toBe(true);
    expect(isBareSplitIntent('patungan')).toBe(true);
    expect(isBareSplitIntent('split bill pakai bca', ['BCA'])).toBe(true);
    expect(isBareSplitIntent('bagi rata 3')).toBe(false);
    expect(isBareSplitIntent('split bca: saya 1 kopi, andi sisanya', ['BCA'])).toBe(false);

    const mapSpy = vi.fn();
    const resolution = await resolveInitialSplitFromCaption({
      env: { AI_API_KEY: 'test-key', AI_AGENT_MODEL: 'gemini-helium', AI_VISION_MODEL: 'gemini-helium' },
      merchant: 'Winglok',
      items: WINGLOK_ITEMS,
      grandTotal: WINGLOK_TOTAL,
      caption: 'split bill',
      walletNames: ['BCA'],
      mapFn: mapSpy,
    });

    expect(resolution.status).toBe('awaiting_split');
    expect(resolution.isBareSplit).toBe(true);
    expect(resolution.validationError).toBeNull();
    expect(mapSpy).not.toHaveBeenCalled();

    const openingText = formatSplitOpeningText({
      merchant: 'Winglok',
      items: WINGLOK_ITEMS,
      grandTotal: WINGLOK_TOTAL,
      subtotal: WINGLOK_SUBTOTAL,
      extraAmount: WINGLOK_TAX,
      walletName: 'BCA',
    });

    expect(openingText).not.toContain('Daftar pembagian orang tidak boleh kosong');
    expect(openingText).not.toContain('pie dibagi 2');
    expect(openingText).not.toContain('egg tart');
    expect(openingText).toContain('Subtotal: Rp273.000');
    expect(openingText).toContain('Pajak/Biaya: +Rp27.300');
    expect(openingText).toContain('**Total Bayar: Rp300.300**');
    for (const item of WINGLOK_ITEMS) {
      const occurrences = openingText.split(item.name).length - 1;
      expect(occurrences).toBe(1);
    }

    const openingHtml = formatSplitPromptHtml('Winglok', WINGLOK_ITEMS, WINGLOK_TOTAL, {
      subtotal: WINGLOK_SUBTOTAL,
      extraAmount: WINGLOK_TAX,
    });
    expect(openingHtml).not.toContain('pie dibagi 2');
    expect(openingHtml).not.toContain('egg tart');
  });

  it('processWebReceiptUpload with caption "split bill" returns clean opening prompt with Batal button and no error', async () => {
    vi.spyOn(receiptOcrModule, 'analyzeReceiptImage').mockResolvedValueOnce({
      ok: true,
      data: {
        is_valid_receipt: true,
        merchant: 'Winglok',
        receipt_date: '2026-12-21',
        subtotal: WINGLOK_SUBTOTAL,
        tax_or_fee: WINGLOK_TAX,
        discount: 0,
        total_amount: WINGLOK_TOTAL,
        payment_method: 'BCA',
        detected_wallet: 'BCA',
        suggested_category: 'makanan',
        confidence: 'high',
        items: WINGLOK_ITEMS.map((it) => ({
          name: it.name,
          qty: it.qty,
          unit_price: it.unit_price ?? Math.round(it.subtotal / it.qty),
          subtotal: it.subtotal,
        })),
      },
    } as never);
    const mapSpy = vi.spyOn(receiptOcrModule, 'mapSplitInstructions');
    vi.spyOn(storageModule, 'uploadChatImage').mockResolvedValueOnce(null);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValueOnce();
    vi.spyOn(chatHistoryModule, 'getRecentReceiptMemories').mockResolvedValueOnce([]);

    const { service, getDraft } = makeInMemoryDraftTxService({
      id: 'draft-winglok-web',
      user_id: USER.id,
      external_message_id: 'web_rcpt_1',
      merchant: 'Winglok',
      description: 'Winglok',
      amount: WINGLOK_TOTAL,
      subtotal: WINGLOK_SUBTOTAL,
      extra_amount: WINGLOK_TAX,
      type: 'expense',
      category_id: 'c-makanan',
      wallet_id: 'w-bca',
      occurred_at: '2026-12-21T05:00:00.000Z',
      items_json: WINGLOK_ITEMS,
      payment_hint: null,
      status: 'pending',
      created_at: '2026-12-21T05:00:00.000Z',
      expires_at: '2026-12-22T05:00:00.000Z',
    });

    const res = await processWebReceiptUpload({
      env: {
        AI_API_KEY: 'test-key',
        AI_AGENT_MODEL: 'gemini-helium',
        AI_VISION_MODEL: 'gemini-helium',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      } as never,
      supabase: {} as never,
      txService: service,
      user: USER,
      imageBuffer: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
      imageMime: 'image/jpeg',
      caption: 'split bill',
      scheduleBackground: async () => {},
    });

    expect(res.status).toBe(200);
    if (res.status !== 200) return;
    expect(getDraft().status).toBe('awaiting_split');
    expect(mapSpy).not.toHaveBeenCalled();
    const reply = res.body.messages[0].text;
    expect(reply).not.toContain('Daftar pembagian orang tidak boleh kosong');
    expect(reply).toContain('Split Bill — Winglok');
    expect(reply).toContain('Subtotal: Rp273.000');
    expect(reply).toContain('Pajak/Biaya: +Rp27.300');
    expect(reply).toContain('**Total Bayar: Rp300.300**');
    expect(res.body.messages[0].buttons).toEqual([
      { label: '❌ Batal', action: 'receipt_cancel', payload: 'draft-winglok-web' },
    ]);
  });

  it('completes multi-turn Winglok flow (Turn 1 Saya Rp135.000 -> 5 remaining Rp138.000 -> Turn 2 Budi Rp151.800 / Saya Rp148.500 -> Turn 3 rename)', async () => {
    const { service, getDraft } = makeInMemoryDraftTxService({
      id: 'draft-winglok-1',
      user_id: USER.id,
      external_message_id: 'wa_1',
      merchant: 'Winglok',
      description: 'Winglok',
      amount: WINGLOK_TOTAL,
      subtotal: WINGLOK_SUBTOTAL,
      extra_amount: WINGLOK_TAX,
      type: 'expense',
      category_id: 'c-makanan',
      wallet_id: 'w-bca',
      occurred_at: '2026-12-21T05:00:00.000Z',
      items_json: WINGLOK_ITEMS,
      payment_hint: null,
      status: 'awaiting_split',
      created_at: '2026-12-21T05:00:00.000Z',
      expires_at: '2026-12-22T05:00:00.000Z',
    });

    const orchestrator = new BotOrchestrator(service);
    const agentSpy = vi.spyOn(
      await import('./aiAgentService'),
      'runAiAgent'
    );

    // Turn 1: Partial claim by Saya
    const turn1 = await orchestrator.processMessage({
      user: USER,
      text: 'saya 2 km udang, 1 mineral water, 1 bakpao telur asin, dan 1 steam siao mai ayam',
      source: 'whatsapp',
      externalMessageId: 'wa_msg_1',
      env: { AI_API_KEY: 'test-key' },
    });

    expect(turn1.kind).toBe('reply');
    if (turn1.kind !== 'reply') return;
    expect(agentSpy).not.toHaveBeenCalled();
    expect(getDraft().status).toBe('awaiting_split');
    expect(turn1.text).toContain('Sudah tercatat:');
    expect(turn1.text).toContain('Rp135.000');
    expect(turn1.text).toContain('Sisa item belum terbagi (Rp138.000)');
    expect(turn1.text).not.toContain('Belum ada perubahan yang tersimpan');
    const remSection = turn1.text.split('Sisa item belum terbagi (Rp138.000):')[1].split('\n\n')[0];
    const remLines = remSection.trim().split('\n').filter((line) => line.startsWith('• '));
    expect(remLines).toHaveLength(5);
    expect(turn1.text).toContain('Sisanya punya siapa?');

    // Turn 2: Assign remainder to Budi
    const turn2 = await orchestrator.processMessage({
      user: USER,
      text: 'sisanya punya Budi',
      source: 'whatsapp',
      externalMessageId: 'wa_msg_2',
      env: { AI_API_KEY: 'test-key' },
    });

    expect(turn2.kind).toBe('reply');
    if (turn2.kind !== 'reply') return;
    expect(turn2.event.type).toBe('split_ready');
    expect(getDraft().status).toBe('split_ready');
    expect(turn2.text).toContain('Saya');
    expect(turn2.text).toContain('Rp148.500');
    expect(turn2.text).toContain('Budi');
    expect(turn2.text).toContain('Rp151.800');
    expect(turn2.text).toContain('Rp300.300');
    expect(turn2.text).toContain('Pengeluaran pribadi: **Rp148.500**');
    expect(turn2.text).toContain('Piutang Budi: **Rp151.800**');
    expect(turn2.text).toContain('simpan');
    expect(turn2.splitBillPayload?.grandTotal).toBe(300_300);

    if (turn2.event.type === 'split_ready') {
      const html = formatSplitResultHtml({
        merchant: 'Winglok',
        occurredAt: '2026-12-21T05:00:00.000Z',
        walletName: 'BCA',
        categoryIcon: '🍜',
        categoryName: 'Makanan & Minuman',
        split: turn2.event.split,
        timeZone: 'Asia/Jakarta',
      });
      expect(html).not.toContain('Teks Siap Kirim');
      expect(html).not.toContain('<pre>');
      expect(html).toContain('Rp148.500');
      expect(html).toContain('Rp151.800');
    }

    // Turn 3: Rename participant after split_ready
    const turn3 = await orchestrator.processMessage({
      user: USER,
      text: 'ganti Budi jadi Andi',
      source: 'whatsapp',
      externalMessageId: 'wa_msg_3',
      env: { AI_API_KEY: 'test-key' },
    });

    expect(turn3.kind).toBe('reply');
    if (turn3.kind !== 'reply') return;
    expect(turn3.event.type).toBe('split_ready');
    expect(turn3.text).toContain('Andi');
    expect(turn3.text).not.toContain('Piutang Budi');
    expect(turn3.text).toContain('Rp151.800');
    expect(turn3.text).toContain('Rp148.500');
  });

  it('supports shared item (bagi 2), partial qty (1 dari 2), remainder split equally, mid-session correction, and overassignment guard', () => {
    const sampleItems: PendingReceiptItem[] = [
      { name: 'Bakpao Telur Asin', qty: 1, unit_price: 30000, subtotal: 30000 },
      { name: 'Siao Mai Ayam', qty: 2, unit_price: 20000, subtotal: 40000 },
      { name: 'Mineral Water', qty: 1, unit_price: 10000, subtotal: 10000 },
    ];

    const s1 = parseAndApplySplitTurn({
      merchant: 'Dimsum',
      items: sampleItems,
      grandTotal: 80001,
      existingPeople: [],
      instruction: '1 bakpao bagi 2 sama Budi',
    });
    expect(s1.kind).toBe('partial');
    if (s1.kind !== 'partial') return;
    expect(s1.progress.remainingSubtotal).toBe(50000);
    expect(s1.text).toContain('1/2x Bakpao Telur Asin');

    const s2 = parseAndApplySplitTurn({
      merchant: 'Dimsum',
      items: sampleItems,
      grandTotal: 80001,
      existingPeople: s1.draftState.people,
      instruction: 'saya 1 dari 2 siao mai',
    });
    expect(s2.kind).toBe('partial');
    if (s2.kind !== 'partial') return;
    expect(s2.progress.remainingSubtotal).toBe(30000);

    const overErr = parseAndApplySplitTurn({
      merchant: 'Dimsum',
      items: sampleItems,
      grandTotal: 80001,
      existingPeople: s2.draftState.people,
      instruction: 'eh mineral water saya 2',
    });
    expect(overErr.kind).toBe('error');
    if (overErr.kind === 'error') {
      expect(overErr.message).toContain('melebihi isi struk');
      expect(overErr.message).toContain('Mineral Water');
    }

    const corrected = parseAndApplySplitTurn({
      merchant: 'Dimsum',
      items: sampleItems,
      grandTotal: 80001,
      existingPeople: s2.draftState.people,
      instruction: 'eh siao mai saya 2',
    });
    expect(corrected.kind).toBe('partial');
    if (corrected.kind !== 'partial') return;
    expect(corrected.progress.remaining).toHaveLength(1);
    expect(corrected.progress.remaining[0].name).toBe('Mineral Water');

    const done = parseAndApplySplitTurn({
      merchant: 'Dimsum',
      items: sampleItems,
      grandTotal: 80001,
      existingPeople: corrected.draftState.people,
      instruction: 'sisanya bagi rata Andi, Citra',
    });
    expect(done.kind).toBe('complete');
    if (done.kind !== 'complete') return;
    const sumFinal = done.split.people.reduce((s, p) => s + p.final_amount, 0);
    expect(sumFinal).toBe(80001);
    expect(done.split.my_total + done.split.others_total).toBe(80001);

    const eq = parseAndApplySplitTurn({
      merchant: 'Kopi',
      items: [],
      grandTotal: 100_000,
      existingPeople: [],
      instruction: 'bagi rata 3 orang',
    });
    expect(eq.kind).toBe('complete');
    if (eq.kind !== 'complete') return;
    expect(eq.split.people.map((p) => p.final_amount)).toEqual([33334, 33333, 33333]);
    expect(eq.split.people.reduce((s, p) => s + p.final_amount, 0)).toBe(100_000);
  });

  it('keeps mutation guardrail strict outside split drafts while allowing grounded draft-only progress during awaiting_split', async () => {
    const partialDraftMsg =
      'Sudah tercatat:\n• Saya: Rp135.000\n\nSisa item belum terbagi (Rp138.000).\nSisanya punya siapa?';

    expect(detectHallucinatedMutationClaim(partialDraftMsg)).toBe(true);
    expect(
      detectHallucinatedMutationClaim(partialDraftMsg, {
        allowSplitDraftProgress: true,
      })
    ).toBe(false);

    expect(
      detectHallucinatedMutationClaim(
        'Bagian Saya sudah tercatat (Rp135.000), saldo BCA sudah dipotong Rp148.500.',
        { allowSplitDraftProgress: true }
      )
    ).toBe(true);
    expect(
      detectHallucinatedMutationClaim('Sudah dicatat. Utang Budi sudah dihapus.', {
        allowSplitDraftProgress: true,
      })
    ).toBe(true);
    expect(
      detectHallucinatedMutationClaim(
        'Transaksi sudah disimpan ke catatan keuangan.',
        { allowSplitDraftProgress: true }
      )
    ).toBe(true);

    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();
    vi.spyOn(debtServiceModule, 'listDebts').mockResolvedValue({
      debts: [],
      summary: {
        totalPayableRemaining: 0,
        totalReceivableRemaining: 0,
        activePayableCount: 0,
        activeReceivableCount: 0,
      },
    });

    const draftId = '550e8400-e29b-41d4-a716-446655440099';
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          name: 'apply_split_bill',
                          args: {
                            draft_id: draftId,
                            mode: 'by_item',
                            assignments: [
                              {
                                person_name: 'Saya',
                                is_self: true,
                                items: [
                                  { item_index: 1, qty: 2 },
                                  { item_index: 2, qty: 1 },
                                  { item_index: 3, qty: 1 },
                                  { item_index: 4, qty: 1 },
                                ],
                              },
                            ],
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: partialDraftMsg }],
                  },
                },
              ],
            }),
            { status: 200 }
          )
        )
    );

    const { service, getDraft } = makeInMemoryDraftTxService({
      id: draftId,
      user_id: USER.id,
      external_message_id: 'wa_ai_1',
      merchant: 'Winglok',
      description: 'Winglok',
      amount: WINGLOK_TOTAL,
      subtotal: WINGLOK_SUBTOTAL,
      extra_amount: WINGLOK_TAX,
      type: 'expense',
      category_id: 'c-makanan',
      wallet_id: 'w-bca',
      occurred_at: '2026-12-21T05:00:00.000Z',
      items_json: WINGLOK_ITEMS,
      payment_hint: null,
      status: 'awaiting_split',
      created_at: '2026-12-21T05:00:00.000Z',
      expires_at: '2026-12-22T05:00:00.000Z',
    });

    const aiRes = await runAiAgent({
      env: {
        AI_API_KEY: 'test-key',
        AI_PROVIDER: 'google',
        AI_AGENT_MODEL: 'gemini-helium',
        DEFAULT_TIMEZONE: 'Asia/Jakarta',
      },
      user: USER,
      text: 'bagian saya dulu ya',
      externalMessageId: 'wa_ai_1',
      txService: service,
      historyOverride: [],
    });

    expect(aiRes.status).toBe('ok');
    expect(getDraft().status).toBe('awaiting_split');
    expect(getDraft().split_json).toMatchObject({ draft_state: 'partial' });
    if (aiRes.status === 'ok') {
      expect(aiRes.plainText).toContain('Sudah tercatat:');
      expect(aiRes.plainText).not.toBe(HALLUCINATED_MUTATION_FALLBACK_TEXT);
    }
  });
});
