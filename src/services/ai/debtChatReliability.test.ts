import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import * as supabaseModule from '../../lib/supabase';
import type { CategoryRecord, UserRecord, WalletRecord } from '../../types/domain';
import type { Env } from '../../types/env';
import { signAuthToken } from '../authService';
import * as chatHistoryModule from '../chatHistoryService';
import * as debtServiceModule from '../debtService';
import { TransactionService } from '../transactionService';
import {
  HALLUCINATED_MUTATION_FALLBACK_TEXT,
  detectHallucinatedMutationClaim,
  runAiAgent,
} from './agentOrchestrator';
import { convertGeminiToolsToOpenAi } from './openaiCompatibleAdapter';
import { AI_AGENT_TOOLS } from './toolDeclarations';
import { executeAgentTool } from './toolExecutors';

vi.mock('../../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => ({})),
}));

const AUTH_SECRET = 'debt-chat-reliability-secret-12345';
const USER_ID = 'u-debt-chat-1';
const W_BCA_ID = '11111111-1111-4111-8111-111111111111';
const W_GOPAY_ID = '22222222-2222-4222-8222-222222222222';

const USER: UserRecord = {
  id: USER_ID,
  phone_number: '6281234567890',
  full_name: 'Syamsu Huda',
  default_wallet_id: W_BCA_ID,
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const WALLETS: WalletRecord[] = [
  {
    id: W_BCA_ID,
    user_id: USER_ID,
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 10_000_000,
    current_balance: 10_000_000,
    is_archived: false,
  },
  {
    id: W_GOPAY_ID,
    user_id: USER_ID,
    name: 'GoPay',
    slug: 'gopay',
    type: 'ewallet',
    initial_balance: 500_000,
    current_balance: 500_000,
    is_archived: false,
  },
];

const EXP_CATS: CategoryRecord[] = [
  {
    id: 'c-lain',
    user_id: null,
    name: 'Lainnya',
    slug: 'lainnya',
    type: 'expense',
    icon: '📌',
    color: '#64748B',
  },
];

const TEST_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_AUTH_SECRET: AUTH_SECRET,
  APP_USER_ID: USER_ID,
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
  AI_API_KEY: 'test-gemini-key',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
};

interface MockDebtRow {
  id: string;
  user_id: string;
  direction: 'payable' | 'receivable';
  counterparty_name: string;
  total_amount: number;
  paid_amount: number;
  due_date: string | null;
  last_reminded_date: string | null;
  note: string | null;
  status: 'unpaid' | 'partial' | 'paid';
  source_wallet_id: string | null;
  affects_wallet: boolean;
  created_at: string;
  updated_at: string;
}

function makeStatefulDebtSupabase(
  initialDebts: MockDebtRow[] = [],
  nowIsoFn: () => string = () => new Date().toISOString()
) {
  const debts = initialDebts.map((d) => ({ ...d }));
  const walletBalances: Record<string, number> = {
    [W_BCA_ID]: 10_000_000,
    [W_GOPAY_ID]: 500_000,
  };
  const walletNames: Record<string, string> = {
    [W_BCA_ID]: 'BCA',
    [W_GOPAY_ID]: 'GoPay',
  };

  const rpc = vi.fn(async (fnName: string, args: Record<string, unknown>) => {
    if (fnName === 'create_debt_atomic') {
      const id = `dddddddd-dddd-4ddd-8ddd-${String(debts.length + 1).padStart(12, '0')}`;
      const affects = Boolean(args.p_affects_wallet);
      const walletId = affects ? String(args.p_source_wallet_id) : null;
      const total = Number(args.p_total_amount);
      const direction = args.p_direction as 'payable' | 'receivable';
      const nowIso = nowIsoFn();
      const row: MockDebtRow = {
        id,
        user_id: String(args.p_user_id),
        direction,
        counterparty_name: String(args.p_counterparty_name),
        total_amount: total,
        paid_amount: 0,
        due_date: (args.p_due_date as string | null) ?? null,
        last_reminded_date: null,
        note: (args.p_note as string | null) ?? null,
        status: 'unpaid',
        source_wallet_id: walletId,
        affects_wallet: affects,
        created_at: nowIso,
        updated_at: nowIso,
      };
      debts.push(row);
      let updatedWallet = null;
      if (affects && walletId) {
        walletBalances[walletId] += direction === 'receivable' ? -total : total;
        updatedWallet = {
          id: walletId,
          name: walletNames[walletId],
          balance: walletBalances[walletId],
        };
      }
      return { data: { debt: row, updatedWallet }, error: null };
    }

    if (fnName === 'update_debt_atomic') {
      const target = debts.find(
        (d) => d.id === String(args.p_debt_id) && d.user_id === String(args.p_user_id)
      );
      if (!target) return { data: null, error: { code: 'P0001', message: 'DEBT_NOT_FOUND' } };

      const nextAffects =
        args.p_affects_wallet !== undefined && args.p_affects_wallet !== null
          ? Boolean(args.p_affects_wallet)
          : target.affects_wallet;
      const nextWalletId = nextAffects
        ? (args.p_source_wallet_id as string | null) ?? target.source_wallet_id
        : null;
      const nextTotal =
        args.p_total_amount !== undefined && args.p_total_amount !== null
          ? Number(args.p_total_amount)
          : target.total_amount;

      if (target.affects_wallet && target.source_wallet_id) {
        walletBalances[target.source_wallet_id] +=
          target.direction === 'receivable' ? target.total_amount : -target.total_amount;
      }
      let updatedWallet = null;
      if (nextAffects && nextWalletId) {
        walletBalances[nextWalletId] +=
          target.direction === 'receivable' ? -nextTotal : nextTotal;
        updatedWallet = {
          id: nextWalletId,
          name: walletNames[nextWalletId],
          balance: walletBalances[nextWalletId],
        };
      }

      target.total_amount = nextTotal;
      target.affects_wallet = nextAffects;
      target.source_wallet_id = nextWalletId;
      if (args.p_update_note) target.note = (args.p_note as string | null) ?? null;
      target.updated_at = new Date().toISOString();
      return { data: { debt: target, updatedWallet }, error: null };
    }

    if (fnName === 'delete_debt_atomic') {
      const idx = debts.findIndex(
        (d) => d.id === String(args.p_debt_id) && d.user_id === String(args.p_user_id)
      );
      if (idx === -1) {
        return { data: { deleted: false, deletedId: null, updatedWallet: null }, error: null };
      }
      const target = debts[idx];
      if (target.paid_amount > 0) {
        return { data: null, error: { code: 'P0001', message: 'DEBT_HAS_PAYMENTS' } };
      }
      let updatedWallet = null;
      if (target.affects_wallet && target.source_wallet_id) {
        walletBalances[target.source_wallet_id] +=
          target.direction === 'receivable' ? target.total_amount : -target.total_amount;
        updatedWallet = {
          id: target.source_wallet_id,
          name: walletNames[target.source_wallet_id],
          balance: walletBalances[target.source_wallet_id],
        };
      }
      debts.splice(idx, 1);
      return {
        data: { deleted: true, deletedId: target.id, updatedWallet },
        error: null,
      };
    }

    throw new Error(`Unexpected RPC ${fnName}`);
  });

  const from = vi.fn((table: string) => {
    if (table === 'debts') {
      const chain: Record<string, unknown> = {
        eq: () => chain,
        in: () => chain,
        order: () => chain,
        then: (resolve: (v: { data: MockDebtRow[]; error: null }) => void) =>
          resolve({ data: debts.map((d) => ({ ...d })), error: null }),
      };
      return { select: () => chain };
    }
    if (table === 'debt_payments') {
      const chain: Record<string, unknown> = {
        eq: () => chain,
        order: () => chain,
        then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
          resolve({ data: [], error: null }),
      };
      return { select: () => chain };
    }
    if (table === 'wallets') {
      const chain: Record<string, unknown> = {
        eq: () => chain,
        then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
          resolve({
            data: [
              { id: W_BCA_ID, name: 'BCA' },
              { id: W_GOPAY_ID, name: 'GoPay' },
            ],
            error: null,
          }),
      };
      return { select: () => chain };
    }
    return {};
  });

  return {
    supabase: { from, rpc } as never,
    rpc,
    getDebts: () => debts,
    getBalance: (id: string) => walletBalances[id],
  };
}

describe('Debt Chat Reliability: Correction Guard, update_debt, delete_debt & Anti-Hallucination', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('converts update_debt and delete_debt into OpenAI/OpenRouter tool schemas alongside all existing tools', () => {
    const openAiTools = convertGeminiToolsToOpenAi(AI_AGENT_TOOLS);
    const toolNames = openAiTools.map((t) => t.function.name);
    expect(toolNames).toContain('record_debt');
    expect(toolNames).toContain('update_debt');
    expect(toolNames).toContain('delete_debt');
    expect(toolNames).toContain('pay_debt');
    expect(toolNames).toContain('prepare_wallet_reconciliation');

    const updateTool = openAiTools.find((t) => t.function.name === 'update_debt');
    const deleteTool = openAiTools.find((t) => t.function.name === 'delete_debt');
    expect(updateTool?.function.parameters.required).toEqual(['personName']);
    expect(deleteTool?.function.parameters.required).toEqual(['personName']);
  });

  it('reproduces bug #1: "wisnu hutang ke saya 6 juta" followed 1m later by "dia hutang, saya tf melalui bca" updates the single row to BCA instead of creating 2 rows and attaches Batalkan button', async () => {
    let fakeClockIso = '2026-11-24T06:00:00.000Z';
    const db = makeStatefulDebtSupabase([], () => fakeClockIso);
    const txService = {
      getSupabaseClient: () => db.supabase,
    } as unknown as TransactionService;

    const t0 = new Date(fakeClockIso);
    // Turn 1: non-wallet receivable for Wisnu Rp6,000,000
    const firstRes = await executeAgentTool({
      fnName: 'record_debt',
      fnArgs: {
        direction: 'receivable',
        counterparty_name: 'Wisnu',
        total_amount: 6_000_000,
        affects_wallet: false,
      },
      rawUserText: 'wisnu hutang ke saya 6 juta',
      user: USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'web_1',
      timeZone: 'Asia/Jakarta',
      txService,
      now: t0,
    });

    expect(firstRes.mutated).toBe(true);
    expect(db.getDebts()).toHaveLength(1);
    expect(db.getDebts()[0].affects_wallet).toBe(false);
    expect(db.getBalance(W_BCA_ID)).toBe(10_000_000);
    expect(firstRes.shortCircuit?.replyMarkup?.inline_keyboard[0][0]).toEqual({
      text: '❌ Batalkan',
      callback_data: `debt_del:${db.getDebts()[0].id}`,
    });

    // Turn 2 (1 minute later): user clarifies "dia hutang, saya tf melalui bca"
    // Even if LLM calls record_debt again, near-duplicate & correction guard upgrades the existing row!
    const t1 = new Date('2026-11-24T06:01:00.000Z');
    const secondRes = await executeAgentTool({
      fnName: 'record_debt',
      fnArgs: {
        direction: 'receivable',
        counterparty_name: 'Wisnu',
        total_amount: 6_000_000,
        affects_wallet: true,
        wallet_name: 'BCA',
      },
      rawUserText: 'dia hutang, saya tf melalui bca',
      user: USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'web_2',
      timeZone: 'Asia/Jakarta',
      txService,
      now: t1,
    });

    expect(secondRes.mutated).toBe(true);
    expect(db.getDebts()).toHaveLength(1);
    expect(db.getDebts()[0].affects_wallet).toBe(true);
    expect(db.getDebts()[0].source_wallet_id).toBe(W_BCA_ID);
    expect(db.getBalance(W_BCA_ID)).toBe(4_000_000);
    expect(secondRes.shortCircuit?.plainText).toContain('diperbarui memakai dompet BCA');
    expect(db.rpc).toHaveBeenCalledWith(
      'update_debt_atomic',
      expect.objectContaining({
        p_debt_id: db.getDebts()[0].id,
        p_affects_wallet: true,
        p_source_wallet_id: W_BCA_ID,
      })
    );
  });

  it('refuses blind deletion in delete_debt when >1 active debts share the same personName and returns a numbered clarification list', async () => {
    const db = makeStatefulDebtSupabase([
      {
        id: 'debt-w-1',
        user_id: USER_ID,
        direction: 'receivable',
        counterparty_name: 'Wisnu',
        total_amount: 6_000_000,
        paid_amount: 0,
        due_date: null,
        last_reminded_date: null,
        note: 'Non-kas',
        status: 'unpaid',
        source_wallet_id: null,
        affects_wallet: false,
        created_at: '2026-11-24T06:00:00.000Z',
        updated_at: '2026-11-24T06:00:00.000Z',
      },
      {
        id: 'debt-w-2',
        user_id: USER_ID,
        direction: 'receivable',
        counterparty_name: 'Wisnu',
        total_amount: 6_000_000,
        paid_amount: 0,
        due_date: null,
        last_reminded_date: null,
        note: '[Dompet: BCA]',
        status: 'unpaid',
        source_wallet_id: W_BCA_ID,
        affects_wallet: true,
        created_at: '2026-11-24T06:01:00.000Z',
        updated_at: '2026-11-24T06:01:00.000Z',
      },
    ]);

    const txService = {
      getSupabaseClient: () => db.supabase,
    } as unknown as TransactionService;

    const ambigRes = await executeAgentTool({
      fnName: 'delete_debt',
      fnArgs: { personName: 'Wisnu' },
      rawUserText: 'hapus utang wisnu yang double',
      user: USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'web_del_1',
      timeZone: 'Asia/Jakarta',
      txService,
    });

    expect(ambigRes.mutated).toBeUndefined();
    expect(db.getDebts()).toHaveLength(2);
    expect(ambigRes.responsePayload).toMatchObject({
      ok: false,
      needs_clarification: true,
      code: 'MULTIPLE_ACTIVE_DEBTS',
    });

    // Narrowing with debtId deletes ONLY the chosen row cleanly
    const exactRes = await executeAgentTool({
      fnName: 'delete_debt',
      fnArgs: { personName: 'Wisnu', debtId: 'debt-w-1' },
      rawUserText: 'hapus yang pertama',
      user: USER,
      wallets: WALLETS,
      activeDraft: null,
      externalMessageId: 'web_del_2',
      timeZone: 'Asia/Jakarta',
      txService,
    });

    expect(exactRes.mutated).toBe(true);
    expect(db.getDebts()).toHaveLength(1);
    expect(db.getDebts()[0].id).toBe('debt-w-2');
    expect(exactRes.shortCircuit?.plainText).toContain('berhasil dihapus');
  });

  it('runtime Anti-Action-Hallucination Guard intercepts fabricated mutation claims when zero mutating tools executed', async () => {
    expect(
      detectHallucinatedMutationClaim(
        'Utang Wisnu yang tercatat ganda sudah Monetra bersihkan ya, Bos.'
      )
    ).toBe(true);
    expect(
      detectHallucinatedMutationClaim(
        'Belum ada perubahan yang tersimpan, Bos. Data belum dihapus.'
      )
    ).toBe(false);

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

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: 'Siap Bos! Utang Wisnu yang tercatat ganda sudah Monetra bersihkan ya.',
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        )
      )
    );

    const mockTxService = {
      getClient: () => ({}),
      getSupabaseClient: () => ({}),
      getUserWallets: vi.fn().mockResolvedValue(WALLETS),
      getCategoriesByType: vi.fn().mockResolvedValue(EXP_CATS),
      listUnpaidReceivables: vi.fn().mockResolvedValue([]),
      getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
    } as unknown as TransactionService;

    const agentRes = await runAiAgent({
      env: TEST_ENV,
      user: USER,
      text: 'hapus utang wisnu yang double',
      externalMessageId: 'web_hal_1',
      txService: mockTxService,
    });

    expect(agentRes.status).toBe('ok');
    if (agentRes.status === 'ok') {
      expect(agentRes.plainText).toBe(HALLUCINATED_MUTATION_FALLBACK_TEXT);
      expect(agentRes.plainText).not.toContain('sudah Monetra bersihkan');
    }
    expect(warnSpy).toHaveBeenCalledWith(
      '[ai-agent] blocked hallucinated mutation claim',
      expect.any(Object)
    );
  });

  it('POST /api/v1/web/action supports action="debt_delete" to cancel a newly recorded debt and restore wallet balance', async () => {
    const app = createApp();
    const { token } = await signAuthToken(AUTH_SECRET, USER_ID);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(USER);
    vi.spyOn(chatHistoryModule, 'appendMessage').mockResolvedValue();
    vi.spyOn(debtServiceModule, 'deleteDebt').mockResolvedValue({
      deleted: true,
      deletedId: 'debt-wisnu-1',
      updatedWallet: { id: W_BCA_ID, name: 'BCA', balance: 10_000_000 },
    });

    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          };
        }
        return {};
      }),
    } as never);

    const res = await app.request(
      '/api/v1/web/action',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'debt_delete',
          payload: 'debt-wisnu-1',
        }),
      },
      TEST_ENV
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ text: string }> };
    expect(body.messages[0].text).toContain('Catatan pinjaman dibatalkan');
    expect(body.messages[0].text).toContain('BCA');
  });
});
