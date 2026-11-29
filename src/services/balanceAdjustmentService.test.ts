import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import { parseMessage } from '../parser/messageParser';
import type { CategoryRecord, UserRecord, WalletRecord } from '../types/domain';
import type { Env } from '../types/env';
import { signAuthToken } from './authService';
import {
  cancelBalanceAdjustment,
  confirmBalanceAdjustment,
  type PendingBalanceAdjustmentRecord,
} from './balanceAdjustmentService';
import { BotOrchestrator } from './botOrchestrator';
import * as chatHistoryModule from './chatHistoryService';
import { TransactionService } from './transactionService';

const WEB_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: 'test-balance-adj-secret-12345',
  APP_USER_ID: 'u-1',
  AI_API_KEY: 'test-ai-key',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const USER: UserRecord = {
  id: 'u-1',
  phone_number: '6285236020003',
  telegram_chat_id: 1743116200,
  full_name: 'Syamsu Huda',
  default_wallet_id: 'w-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const WALLETS: WalletRecord[] = [
  {
    id: 'w-bca',
    user_id: 'u-1',
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 2000000,
    current_balance: 2000000,
    is_archived: false,
  },
  {
    id: 'w-gopay',
    user_id: 'u-1',
    name: 'GoPay',
    slug: 'gopay',
    type: 'ewallet',
    initial_balance: 300000,
    current_balance: 300000,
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

function makeInMemoryAdjustmentSupabase(initialRows: PendingBalanceAdjustmentRecord[] = []) {
  const rows: PendingBalanceAdjustmentRecord[] = initialRows.map((r) => ({ ...r }));
  const rpcCalls: Array<{ fnName: string; args: Record<string, unknown> }> = [];

  const rpc = vi.fn(async (fnName: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fnName, args });
    if (fnName === 'reconcile_account_balance_atomic') {
      const accountId = String(args.p_account_id);
      const matchedWallet = WALLETS.find((w) => w.id === accountId);
      const recordedBalance = matchedWallet?.current_balance ?? 0;
      const actualBalance = Number(args.p_actual_balance ?? 0);
      return {
        data: {
          reconciliationId: `rec-${rpcCalls.length}`,
          accountId,
          accountName: matchedWallet?.name ?? 'Dompet',
          recordedBalance,
          actualBalance,
          delta: actualBalance - recordedBalance,
          resolutionType: String(args.p_resolution_type ?? 'adjustment'),
          transactionId: `tx-rec-${rpcCalls.length}`,
          reconciledAt: new Date().toISOString(),
          idempotentReplay: false,
        },
        error: null,
      };
    }
    return { data: null, error: { message: `Unexpected RPC ${fnName}` } };
  });

  const from = vi.fn((table: string) => {
    if (table === 'app_security_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    }
    if (table !== 'pending_balance_adjustments') {
      throw new Error(`Unexpected table ${table}`);
    }

    return {
      insert: (payload: Omit<PendingBalanceAdjustmentRecord, 'id' | 'created_at'>) => {
        const created: PendingBalanceAdjustmentRecord = {
          id: `adj-${rows.length + 1}`,
          user_id: payload.user_id,
          changes: payload.changes,
          reason: payload.reason ?? null,
          status: payload.status,
          expires_at: payload.expires_at,
          created_at: new Date().toISOString(),
        };
        rows.push(created);
        return {
          select: () => ({
            single: async () => ({ data: created, error: null }),
          }),
        };
      },
      update: (patch: Partial<PendingBalanceAdjustmentRecord>) => {
        const filters: Record<string, unknown> = {};
        const builder = {
          eq(col: string, val: unknown) {
            filters[col] = val;
            return builder;
          },
          select: () => ({
            maybeSingle: async () => {
              const matched = rows.find((r) =>
                Object.entries(filters).every(([k, v]) => r[k as keyof PendingBalanceAdjustmentRecord] === v)
              );
              if (!matched) return { data: null, error: null };
              Object.assign(matched, patch);
              return { data: { id: matched.id }, error: null };
            },
          }),
          then(resolve: (val: { error: null }) => void) {
            for (const r of rows) {
              const ok = Object.entries(filters).every(
                ([k, v]) => r[k as keyof PendingBalanceAdjustmentRecord] === v
              );
              if (ok) Object.assign(r, patch);
            }
            resolve({ error: null });
          },
        };
        return builder;
      },
      select: () => {
        const filters: Record<string, unknown> = {};
        let sortDesc = false;
        const builder = {
          eq(col: string, val: unknown) {
            filters[col] = val;
            return builder;
          },
          order(_col: string, opts?: { ascending?: boolean }) {
            sortDesc = opts?.ascending === false;
            return builder;
          },
          limit() {
            return builder;
          },
          maybeSingle: async () => {
            let matched = rows.filter((r) =>
              Object.entries(filters).every(([k, v]) => r[k as keyof PendingBalanceAdjustmentRecord] === v)
            );
            if (sortDesc) matched = [...matched].reverse();
            return { data: matched[0] ?? null, error: null };
          },
        };
        return builder;
      },
    };
  });

  return { client: { from, rpc } as never, rows, rpc, rpcCalls };
}

describe('Mandatory Balance Adjustment Confirmation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('intercepts /setsaldo and "saldo bca 1.5jt" into pending confirmation without changing DB balance', async () => {
    const priorPending: PendingBalanceAdjustmentRecord = {
      id: 'adj-old',
      user_id: USER.id,
      changes: [
        {
          walletId: 'w-bca',
          walletName: 'BCA',
          previousBalance: 2000000,
          targetBalance: 1800000,
          delta: -200000,
        },
      ],
      reason: null,
      status: 'pending',
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      created_at: new Date(Date.now() - 10_000).toISOString(),
    };

    const { client, rows } = makeInMemoryAdjustmentSupabase([priorPending]);
    const reconcileSpy = vi.fn();

    const mockTxService = {
      getClient: () => client,
      resolveWallet: vi.fn(async (_user, slug: string | null) => {
        const found = slug ? WALLETS.find((w) => w.slug === slug) ?? null : WALLETS[0];
        return { wallet: found, availableWallets: WALLETS };
      }),
      reconcileWalletBalance: reconcileSpy,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const res = await orchestrator.processMessage({
      user: USER,
      text: 'saldo bca 1.5jt',
      source: 'web',
      externalMessageId: 'web_msg_1',
    });

    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(priorPending.status).toBe('pending'); // verify old row in rows array was cancelled:
    expect(rows[0].status).toBe('cancelled');
    expect(rows).toHaveLength(2);
    expect(rows[1].status).toBe('pending');
    expect(rows[1].changes[0]).toEqual({
      walletId: 'w-bca',
      walletName: 'BCA',
      previousBalance: 2000000,
      targetBalance: 1500000,
      delta: -500000,
    });

    expect(res.kind).toBe('reply');
    if (res.kind !== 'reply') return;
    expect(res.text).toContain('Konfirmasi Perubahan Saldo');
    expect(res.text).toContain('Rp1.500.000');
    expect(res.webButtons).toEqual([
      {
        label: '✅ Ya, Ubah Saldo',
        action: 'confirm_balance_adjustment',
        payload: rows[1].id,
      },
      {
        label: '❌ Batal',
        action: 'cancel_balance_adjustment',
        payload: rows[1].id,
      },
    ]);
  });

  it('intercepts AI Agent reconcile_wallet tool (including reset all wallets) without modifying balance', async () => {
    const { client, rows } = makeInMemoryAdjustmentSupabase();
    const reconcileSpy = vi.fn();
    vi.spyOn(chatHistoryModule, 'getRecentHistory').mockResolvedValue([]);
    vi.spyOn(chatHistoryModule, 'appendConversationTurn').mockResolvedValue();

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'reconcile_wallet',
                      args: {
                        all_wallets: true,
                        target_balance: 0,
                        reason: 'Reset semua saldo ke 0',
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
    );
    vi.stubGlobal('fetch', fetchMock);

    const mockTxService = {
      getClient: () => client,
      getUserWallets: vi.fn().mockResolvedValue(WALLETS),
      getCategoriesByType: vi.fn().mockResolvedValue([CAT_MAKANAN]),
      listUnpaidReceivables: vi.fn().mockResolvedValue([]),
      getActiveReceiptDraft: vi.fn().mockResolvedValue(null),
      reconcileWalletBalance: reconcileSpy,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);
    const res = await orchestrator.processMessage({
      user: USER,
      text: 'tolong reset semua saldo dompet jadi 0',
      source: 'web',
      externalMessageId: 'web_msg_ai_1',
      env: WEB_ENV,
    });

    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('pending');
    expect(rows[0].changes).toHaveLength(2);

    expect(res.kind).toBe('reply');
    if (res.kind !== 'reply') return;
    expect(res.webButtons?.[0].action).toBe('confirm_balance_adjustment');
    expect(res.webButtons?.[1].action).toBe('cancel_balance_adjustment');
  });

  it('confirm_balance_adjustment applies balance once via reconcile_account_balance_atomic, enforces idempotency, and rejects expired sessions', async () => {
    const { client, rows, rpc, rpcCalls } = makeInMemoryAdjustmentSupabase([
      {
        id: 'adj-valid',
        user_id: USER.id,
        changes: [
          {
            walletId: 'w-bca',
            walletName: 'BCA',
            previousBalance: 2000000,
            targetBalance: 1500000,
            delta: -500000,
          },
        ],
        reason: 'Cek m-banking',
        status: 'pending',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        created_at: new Date().toISOString(),
      },
      {
        id: 'adj-expired',
        user_id: USER.id,
        changes: [
          {
            walletId: 'w-bca',
            walletName: 'BCA',
            previousBalance: 2000000,
            targetBalance: 1000000,
            delta: -1000000,
          },
        ],
        reason: null,
        status: 'pending',
        expires_at: new Date(Date.now() - 10_000).toISOString(),
        created_at: new Date().toISOString(),
      },
    ]);

    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(client);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(USER);
    vi.spyOn(chatHistoryModule, 'appendMessage').mockResolvedValue();
    vi.spyOn(TransactionService.prototype, 'getUserWallets').mockResolvedValue([
      { ...WALLETS[0], current_balance: 1500000 },
      WALLETS[1],
    ]);

    const app = createApp();
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, USER.id);

    // 1. First confirmation succeeds via reconcile_account_balance_atomic
    const confirmReq = new Request('http://localhost/api/v1/web/action', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        action: 'confirm_balance_adjustment',
        payload: 'adj-valid',
      }),
    });
    const confirmRes = await app.fetch(confirmReq, WEB_ENV);
    expect(confirmRes.status).toBe(200);
    const confirmBody = (await confirmRes.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(confirmBody.messages[0].text).toContain('Saldo Berhasil Diperbarui');
    expect(confirmBody.messages[0].text).toContain('Rp1.500.000');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpcCalls[0]).toEqual({
      fnName: 'reconcile_account_balance_atomic',
      args: {
        p_user_id: USER.id,
        p_account_id: 'w-bca',
        p_actual_balance: 1500000,
        p_resolution_type: 'adjustment',
        p_category_id: null,
        p_note: 'Cek m-banking',
        p_idempotency_key: 'chat-reconcile:adj-valid',
      },
    });
    expect(rows[0].status).toBe('confirmed');

    // 2. Duplicate click is idempotent and does NOT call reconcile_account_balance_atomic again
    const dupRes = await app.fetch(
      new Request('http://localhost/api/v1/web/action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'confirm_balance_adjustment',
          payload: 'adj-valid',
        }),
      }),
      WEB_ENV
    );
    expect(dupRes.status).toBe(200);
    const dupBody = (await dupRes.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(dupBody.messages[0].text).toContain('sudah diproses sebelumnya');
    expect(rpc).toHaveBeenCalledTimes(1);

    // 3. Expired adjustment is rejected cleanly and marked expired
    const expRes = await app.fetch(
      new Request('http://localhost/api/v1/web/action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'confirm_balance_adjustment',
          payload: 'adj-expired',
        }),
      }),
      WEB_ENV
    );
    expect(expRes.status).toBe(200);
    const expBody = (await expRes.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(expBody.messages[0].text).toContain('kedaluwarsa');
    expect(rows[1].status).toBe('expired');
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('cancel_balance_adjustment cancels session without touching wallet balance', async () => {
    const { client, rows } = makeInMemoryAdjustmentSupabase([
      {
        id: 'adj-cancel',
        user_id: USER.id,
        changes: [
          {
            walletId: 'w-bca',
            walletName: 'BCA',
            previousBalance: 2000000,
            targetBalance: 500000,
            delta: -1500000,
          },
        ],
        reason: null,
        status: 'pending',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        created_at: new Date().toISOString(),
      },
    ]);

    vi.spyOn(supabaseModule, 'createSupabaseAdmin').mockReturnValue(client);
    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(USER);
    vi.spyOn(chatHistoryModule, 'appendMessage').mockResolvedValue();
    const reconcileSpy = vi.spyOn(TransactionService.prototype, 'reconcileWalletBalance');

    const app = createApp();
    const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!, USER.id);

    const res = await app.fetch(
      new Request('http://localhost/api/v1/web/action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'cancel_balance_adjustment',
          payload: 'adj-cancel',
        }),
      }),
      WEB_ENV
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ text: string }> };
    expect(body.messages[0].text).toBe(
      'Siap, Bos. Perubahan saldo dibatalkan, saldo tetap seperti semula.'
    );
    expect(rows[0].status).toBe('cancelled');
    expect(reconcileSpy).not.toHaveBeenCalled();

    // Direct service helper confirm after cancel is blocked
    const txService = new TransactionService(client);
    const afterCancel = await confirmBalanceAdjustment({
      txService,
      userId: USER.id,
      adjustmentId: 'adj-cancel',
      externalMessageIdPrefix: 'web_bal_after_cancel',
    });
    expect(afterCancel.ok).toBe(false);
    expect(reconcileSpy).not.toHaveBeenCalled();
  });

  it('handles text confirmation ("ya") and cancellation ("batal"), while regular transactions run directly without confirmation', async () => {
    const { client, rows, rpc } = makeInMemoryAdjustmentSupabase([
      {
        id: 'adj-text-1',
        user_id: USER.id,
        changes: [
          {
            walletId: 'w-bca',
            walletName: 'BCA',
            previousBalance: 2000000,
            targetBalance: 2500000,
            delta: 500000,
          },
        ],
        reason: null,
        status: 'pending',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        created_at: new Date().toISOString(),
      },
    ]);

    const recordTxSpy = vi.fn().mockResolvedValue({
      duplicate: false,
      transaction_id: 'tx-regular-1',
      wallet_name: 'BCA',
      wallet_balance: 1975000,
      total_balance: 2275000,
    });

    const mockTxService = {
      getClient: () => client,
      getUserWallets: vi.fn().mockResolvedValue(WALLETS),
      resolveWallet: vi.fn().mockResolvedValue({
        wallet: WALLETS[0],
        availableWallets: WALLETS,
      }),
      resolveCategory: vi.fn().mockResolvedValue(CAT_MAKANAN),
      recordTransaction: recordTxSpy,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);

    // 1. Unrelated regular transaction passes straight through without executing pending adjustment
    const regularRes = await orchestrator.processMessage({
      user: USER,
      text: 'kopi 25k bca',
      source: 'web',
      externalMessageId: 'web_reg_1',
    });
    expect(recordTxSpy).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();
    expect(rows[0].status).toBe('pending');
    expect(regularRes.kind).toBe('reply');
    if (regularRes.kind === 'reply') {
      expect(regularRes.transactionRecorded).toBe(true);
    }

    // 2. Short text reply "ya" confirms the pending balance adjustment via reconcile_account_balance_atomic
    const confirmTextRes = await orchestrator.processMessage({
      user: USER,
      text: 'ya',
      source: 'web',
      externalMessageId: 'web_confirm_txt',
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rows[0].status).toBe('confirmed');
    expect(confirmTextRes.kind).toBe('reply');
    if (confirmTextRes.kind === 'reply') {
      expect(confirmTextRes.text).toContain('Saldo Berhasil Diperbarui');
    }

    // 3. New pending adjustment cancelled via text "batal"
    rows.push({
      id: 'adj-text-2',
      user_id: USER.id,
      changes: [
        {
          walletId: 'w-gopay',
          walletName: 'GoPay',
          previousBalance: 300000,
          targetBalance: 100000,
          delta: -200000,
        },
      ],
      reason: null,
      status: 'pending',
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      created_at: new Date().toISOString(),
    });

    const cancelTextRes = await orchestrator.processMessage({
      user: USER,
      text: 'batal',
      source: 'web',
      externalMessageId: 'web_cancel_txt',
    });
    expect(rows[1].status).toBe('cancelled');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(cancelTextRes.kind).toBe('reply');
    if (cancelTextRes.kind === 'reply') {
      expect(cancelTextRes.text).toBe(
        'Siap, Bos. Perubahan saldo dibatalkan, saldo tetap seperti semula.'
      );
    }

    // Direct helper coverage check
    const directAlreadyCancelled = await cancelBalanceAdjustment({
      supabase: client,
      userId: USER.id,
      adjustmentId: 'adj-text-2',
    });
    expect(directAlreadyCancelled.status).toBe('already_processed');
  });

  it('never classifies "tambahkan saldo ke tunai 5 juta" or "tambahkan saldo 5 juta ke bca" as fast-path expense', () => {
    const p1 = parseMessage('tambahkan saldo ke tunai 5 juta');
    expect(p1.kind).not.toBe('transaction');
    expect(p1.kind).toBe('reconcile');
    if (p1.kind === 'reconcile') {
      expect(p1.walletSlug).toBe('tunai');
      expect(p1.mode).toBe('relative_add');
      expect(p1.targetBalance).toBe(5_000_000);
    }

    const p2 = parseMessage('tambahkan saldo 5 juta ke bca');
    expect(p2.kind).not.toBe('transaction');
    expect(p2.kind).toBe('reconcile');
    if (p2.kind === 'reconcile') {
      expect(p2.walletSlug).toBe('bca');
      expect(p2.mode).toBe('relative_add');
      expect(p2.targetBalance).toBe(5_000_000);
    }

    // Complex non-expense instructions also bypass expense fast-path
    const p3 = parseMessage('tolong tambahkan saldo tunai sebesar 5 juta karena baru setor');
    expect(p3.kind).toBe('unknown');
  });

  it('computes relative_add on negative Tunai (-5.000.000 + 5.000.000 = 0) and absolute "ubah saldo tunai jadi 5 juta" (= 5.000.000)', async () => {
    const { client, rows } = makeInMemoryAdjustmentSupabase();
    const negTunai: WalletRecord = {
      id: 'w-tunai',
      user_id: USER.id,
      name: 'Tunai',
      slug: 'tunai',
      type: 'cash',
      initial_balance: 0,
      current_balance: -5_000_000,
      is_archived: false,
    };

    const recordTxSpy = vi.fn();
    const mockTxService = {
      getClient: () => client,
      resolveWallet: vi.fn().mockResolvedValue({
        wallet: negTunai,
        availableWallets: [negTunai],
      }),
      getUserWallets: vi.fn().mockResolvedValue([negTunai]),
      recordTransaction: recordTxSpy,
    } as unknown as TransactionService;

    const orchestrator = new BotOrchestrator(mockTxService);

    // 1. Relative add: -5.000.000 + 5.000.000 -> target 0, delta +5.000.000
    const relRes = await orchestrator.processMessage({
      user: USER,
      text: 'tambahkan saldo ke tunai 5 juta',
      source: 'web',
      externalMessageId: 'web_rel_1',
    });
    expect(recordTxSpy).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0].changes[0]).toMatchObject({
      walletId: 'w-tunai',
      previousBalance: -5_000_000,
      targetBalance: 0,
      delta: 5_000_000,
    });
    expect(relRes.kind).toBe('reply');
    if (relRes.kind === 'reply') {
      expect(relRes.text).toContain('-Rp5.000.000');
      expect(relRes.text).toContain('Rp0');
      expect(relRes.text).toContain('+Rp5.000.000');
    }

    // 2. Absolute set: ubah saldo tunai jadi 5 juta -> target 5.000.000, delta +10.000.000
    await orchestrator.processMessage({
      user: USER,
      text: 'ubah saldo tunai jadi 5 juta',
      source: 'web',
      externalMessageId: 'web_abs_1',
    });
    expect(recordTxSpy).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    expect(rows[1].changes[0]).toMatchObject({
      walletId: 'w-tunai',
      previousBalance: -5_000_000,
      targetBalance: 5_000_000,
      delta: 10_000_000,
    });
  });

  it('still fast-paths normal expense shorthands ("kopi 20k seabank", "sepatu 3 juta seabank")', () => {
    const e1 = parseMessage('kopi 20k seabank');
    expect(e1.kind).toBe('transaction');
    if (e1.kind === 'transaction') {
      expect(e1.type).toBe('expense');
      expect(e1.amount).toBe(20_000);
      expect(e1.walletSlug).toBe('seabank');
    }

    const e2 = parseMessage('sepatu 3 juta seabank');
    expect(e2.kind).toBe('transaction');
    if (e2.kind === 'transaction') {
      expect(e2.type).toBe('expense');
      expect(e2.amount).toBe(3_000_000);
      expect(e2.walletSlug).toBe('seabank');
    }
  });
});
