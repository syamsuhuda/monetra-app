import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import type { UserRecord, WalletRecord } from '../types/domain';
import { executeAgentTool } from './ai/toolExecutors';
import {
  type AuditCandidateTransaction,
  computeFreshnessStatus,
  detectFlaggedAuditTransactions,
  executeAccountReconciliation,
  getReconciliationOverview,
  summarizeLedgerHealth,
} from './reconciliationService';
import type { TransactionService } from './transactionService';

function createStatefulReconcileSupabaseMock() {
  let walletBalance = 2_000_000;
  let lastReconciledAt: string | null = null;
  const transactions: Array<{
    id: string;
    type: string;
    amount: number;
    signed_delta?: number;
    category_id?: string | null;
    description: string;
  }> = [];
  const reconciliations = new Map<string, Record<string, unknown>>();

  const rpc = vi.fn(async (fnName: string, args: Record<string, unknown>) => {
    if (fnName !== 'reconcile_account_balance_atomic') {
      return { data: null, error: { message: `Unexpected RPC ${fnName}` } };
    }

    const key = (args.p_idempotency_key as string | null) ?? null;
    if (key && reconciliations.has(key)) {
      return {
        data: { ...reconciliations.get(key), idempotentReplay: true },
        error: null,
      };
    }

    const actualBalance = Number(args.p_actual_balance);
    const recordedBalance = walletBalance;
    const delta = actualBalance - recordedBalance;
    const requestedType = String(args.p_resolution_type);
    const nowIso = '2026-11-24T04:00:00.000Z';

    let txId: string | null = null;
    let effectiveResolution = requestedType;

    if (delta === 0) {
      effectiveResolution = 'matched';
      lastReconciledAt = nowIso;
    } else {
      effectiveResolution =
        requestedType === 'matched' ? 'adjustment' : requestedType;
      txId = `tx-${transactions.length + 1}`;
      if (effectiveResolution === 'adjustment') {
        transactions.push({
          id: txId,
          type: 'adjustment',
          amount: Math.abs(delta),
          signed_delta: delta,
          description: String(args.p_note || 'Penyesuaian saldo (rekonsiliasi)'),
        });
      } else {
        transactions.push({
          id: txId,
          type: delta > 0 ? 'income' : 'expense',
          amount: Math.abs(delta),
          category_id: (args.p_category_id as string | null) ?? null,
          description: String(args.p_note || 'Mutasi rekonsiliasi'),
        });
      }
      walletBalance = actualBalance;
      lastReconciledAt = nowIso;
    }

    const result = {
      reconciliationId: `rec-${reconciliations.size + 1}`,
      accountId: String(args.p_account_id),
      accountName: 'BCA',
      recordedBalance,
      actualBalance,
      delta,
      resolutionType: effectiveResolution,
      transactionId: txId,
      reconciledAt: nowIso,
      idempotentReplay: false,
    };

    if (key) reconciliations.set(key, result);
    return { data: result, error: null };
  });

  return {
    supabase: { rpc } as unknown as SupabaseClient,
    getState: () => ({ walletBalance, lastReconciledAt, transactions }),
  };
}

describe('reconciliationService (Lapis 1 & 2)', () => {
  it('handles delta=0 as matched with zero transactions created and updates lastReconciledAt', async () => {
    const mock = createStatefulReconcileSupabaseMock();

    const res = await executeAccountReconciliation(mock.supabase, 'u-1', {
      accountId: 'w-bca',
      actualBalance: 2_000_000,
      resolutionType: 'matched',
      idempotencyKey: 'idem-match-1',
    });

    expect(res.resolutionType).toBe('matched');
    expect(res.delta).toBe(0);
    expect(res.transactionId).toBeNull();
    expect(res.idempotentReplay).toBe(false);
    expect(mock.getState().transactions).toHaveLength(0);
    expect(mock.getState().lastReconciledAt).toBe('2026-11-24T04:00:00.000Z');
  });

  it('handles delta!=0 in adjustment mode atomically and replays idempotently without double mutation', async () => {
    const mock = createStatefulReconcileSupabaseMock();

    const first = await executeAccountReconciliation(mock.supabase, 'u-1', {
      accountId: 'w-bca',
      actualBalance: 2_450_000,
      resolutionType: 'adjustment',
      note: 'Selisih bunga bank',
      idempotencyKey: 'idem-adj-1',
    });

    expect(first.resolutionType).toBe('adjustment');
    expect(first.delta).toBe(450_000);
    expect(first.transactionId).toBe('tx-1');
    expect(first.idempotentReplay).toBe(false);
    expect(mock.getState().walletBalance).toBe(2_450_000);
    expect(mock.getState().transactions).toEqual([
      expect.objectContaining({
        type: 'adjustment',
        amount: 450_000,
        signed_delta: 450_000,
      }),
    ]);

    // Replay with same idempotencyKey MUST NOT mutate balance or create second transaction
    const replay = await executeAccountReconciliation(mock.supabase, 'u-1', {
      accountId: 'w-bca',
      actualBalance: 2_450_000,
      resolutionType: 'adjustment',
      idempotencyKey: 'idem-adj-1',
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.reconciliationId).toBe(first.reconciliationId);
    expect(mock.getState().transactions).toHaveLength(1);
    expect(mock.getState().walletBalance).toBe(2_450_000);
  });

  it('handles recorded_mutation mode by creating income (delta>0) or expense (delta<0)', async () => {
    const mock = createStatefulReconcileSupabaseMock();

    const expRes = await executeAccountReconciliation(mock.supabase, 'u-1', {
      accountId: 'w-bca',
      actualBalance: 1_850_000,
      resolutionType: 'recorded_mutation',
      categoryId: 'cat-makan',
      note: 'Jajan lupa catat',
      idempotencyKey: 'idem-mut-exp',
    });
    expect(expRes.resolutionType).toBe('recorded_mutation');
    expect(expRes.delta).toBe(-150_000);
    expect(mock.getState().transactions[0]).toMatchObject({
      type: 'expense',
      amount: 150_000,
      category_id: 'cat-makan',
    });

    const incRes = await executeAccountReconciliation(mock.supabase, 'u-1', {
      accountId: 'w-bca',
      actualBalance: 2_100_000,
      resolutionType: 'recorded_mutation',
      categoryId: 'cat-bonus',
      note: 'Cashback masuk',
      idempotencyKey: 'idem-mut-inc',
    });
    expect(incRes.delta).toBe(250_000);
    expect(mock.getState().transactions[1]).toMatchObject({
      type: 'income',
      amount: 250_000,
      category_id: 'cat-bonus',
    });
  });

  it('computes WIB wallet freshness statuses accurately (never, fresh <=3d, aging 4-7d, stale >7d)', () => {
    // Now: 2026-11-24 00:30 WIB (2026-11-23T17:30:00Z)
    const now = new Date('2026-11-23T17:30:00.000Z');

    expect(computeFreshnessStatus(null, now)).toEqual({
      status: 'never',
      daysSinceReconciled: null,
    });
    expect(computeFreshnessStatus('2026-11-23T17:10:00.000Z', now)).toEqual({
      status: 'fresh',
      daysSinceReconciled: 0,
    });
    expect(computeFreshnessStatus('2026-11-21T05:00:00.000Z', now)).toEqual({
      status: 'fresh',
      daysSinceReconciled: 3,
    });
    expect(computeFreshnessStatus('2026-11-19T05:00:00.000Z', now)).toEqual({
      status: 'aging',
      daysSinceReconciled: 5,
    });
    expect(computeFreshnessStatus('2026-11-15T05:00:00.000Z', now)).toEqual({
      status: 'stale',
      daysSinceReconciled: 9,
    });
  });

  it('detects flagged audit queue items: potential duplicates, OCR math warning, high anomaly, and default wallet fallback', () => {
    const now = new Date('2026-11-24T05:00:00.000Z');
    const walletCheckpoints = new Map<string, string | null>([
      ['w-bca', '2026-11-20T00:00:00.000Z'],
    ]);

    const txs: AuditCandidateTransaction[] = [
      // Historical baseline expenses (median ~ 40,000)
      { id: 'h1', walletId: 'w-bca', walletName: 'BCA', type: 'expense', amount: 30_000, description: 'Kopi', categoryName: 'Makanan', transactionDate: '2026-11-05T05:00:00.000Z' },
      { id: 'h2', walletId: 'w-bca', walletName: 'BCA', type: 'expense', amount: 40_000, description: 'Makan', categoryName: 'Makanan', transactionDate: '2026-11-06T05:00:00.000Z' },
      { id: 'h3', walletId: 'w-bca', walletName: 'BCA', type: 'expense', amount: 45_000, description: 'Bensin', categoryName: 'Transport', transactionDate: '2026-11-07T05:00:00.000Z' },
      // Same-day duplicate pair after checkpoint
      { id: 'd1', walletId: 'w-bca', walletName: 'BCA', type: 'expense', amount: 55_000, description: 'Kopi Kenangan', categoryName: 'Makanan', transactionDate: '2026-11-23T04:00:00.000Z' },
      { id: 'd2', walletId: 'w-bca', walletName: 'BCA', type: 'expense', amount: 55_000, description: 'Kopi Kenangan', categoryName: 'Makanan', transactionDate: '2026-11-23T06:00:00.000Z' },
      // OCR math warning
      { id: 'ocr1', walletId: 'w-bca', walletName: 'BCA', type: 'expense', amount: 120_000, description: 'Indomaret', categoryName: 'Belanja', transactionDate: '2026-11-22T05:00:00.000Z', hasOcrMathWarning: true },
      // High anomaly expense (>= 3x median and >= 250,000)
      { id: 'anom1', walletId: 'w-bca', walletName: 'BCA', type: 'expense', amount: 950_000, description: 'Service AC', categoryName: 'Tagihan', transactionDate: '2026-11-24T03:00:00.000Z' },
      // Default wallet fallback
      { id: 'def1', walletId: 'w-bca', walletName: 'BCA', type: 'expense', amount: 25_000, description: 'Parkir', categoryName: 'Transport', transactionDate: '2026-11-24T02:00:00.000Z', usedDefaultWalletFallback: true },
    ];

    const flagged = detectFlaggedAuditTransactions({
      transactions: txs,
      walletCheckpoints,
      now,
    });

    const codes = flagged.map((f) => `${f.transactionId}:${f.flagCode}`);
    expect(codes).toContain('d1:POTENTIAL_DUPLICATE');
    expect(codes).toContain('d2:POTENTIAL_DUPLICATE');
    expect(codes).toContain('ocr1:OCR_MATH_WARNING');
    expect(codes).toContain('anom1:ANOMALY_HIGH_AMOUNT');
    expect(codes).toContain('def1:DEFAULT_WALLET_FALLBACK');
  });

  it('summarizes healthy vs drifted ledger accounts accurately', () => {
    const healthy = summarizeLedgerHealth(
      [
        { accountId: 'w1', accountName: 'BCA', storedBalance: 1_000_000, computedBalance: 1_000_000, drift: 0, isHealthy: true },
      ],
      []
    );
    expect(healthy.isAllHealthy).toBe(true);
    expect(healthy.totalDriftCount).toBe(0);

    const drifted = summarizeLedgerHealth(
      [
        { accountId: 'w1', accountName: 'BCA', storedBalance: 1_000_000, computedBalance: 1_000_000, drift: 0, isHealthy: true },
        { accountId: 'w2', accountName: 'Tunai', storedBalance: 300_000, computedBalance: 250_000, drift: 50_000, isHealthy: false },
      ],
      []
    );
    expect(drifted.isAllHealthy).toBe(false);
    expect(drifted.totalDriftCount).toBe(1);
  });

  it('AI tool prepare_wallet_reconciliation is strictly read-only, enforces guardrails (unknown wallet & 10x amount mismatch), and returns reconciliationPreview when valid', async () => {
    const user: UserRecord = {
      id: 'u-1',
      phone_number: '628123456789',
      full_name: 'Syamsu Huda',
      currency: 'IDR',
      timezone: 'Asia/Jakarta',
      default_wallet_id: 'w-bca',
    };
    const wallets: WalletRecord[] = [
      {
        id: 'w-bca',
        user_id: 'u-1',
        name: 'BCA',
        slug: 'bca',
        type: 'bank',
        initial_balance: 0,
        current_balance: 2_300_000,
        is_archived: false,
      },
    ];
    const recordTransaction = vi.fn();
    const reconcileBalance = vi.fn();
    const txService = {
      recordTransaction,
      reconcileBalance,
      getClient: () => ({}),
    } as unknown as TransactionService;

    // 1. Unknown wallet -> rejected by guardrail
    const unknownRes = await executeAgentTool({
      fnName: 'prepare_wallet_reconciliation',
      fnArgs: { walletName: 'Bank Mandiri', actualBalance: 2_450_000 },
      rawUserText: 'Saldo Bank Mandiri aslinya 2.450.000',
      user,
      wallets,
      activeDraft: null,
      externalMessageId: 'ext-1',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(unknownRes.shortCircuit).toBeUndefined();
    expect(unknownRes.responsePayload).toMatchObject({
      ok: false,
      code: 'UNKNOWN_WALLET',
    });

    // 2. 10x amount hallucination -> rejected by guardrail
    const mismatchRes = await executeAgentTool({
      fnName: 'prepare_wallet_reconciliation',
      fnArgs: { walletName: 'BCA', actualBalance: 24_500_000 },
      rawUserText: 'Saldo BCA aslinya 2.450.000',
      user,
      wallets,
      activeDraft: null,
      externalMessageId: 'ext-2',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(mismatchRes.shortCircuit).toBeUndefined();
    expect(mismatchRes.responsePayload).toMatchObject({
      ok: false,
      code: 'AMOUNT_MISMATCH',
    });

    // 3. Valid input -> returns read-only reconciliationPreview without mutating DB
    const validRes = await executeAgentTool({
      fnName: 'prepare_wallet_reconciliation',
      fnArgs: { walletName: 'BCA', actualBalance: 2_450_000 },
      rawUserText: 'Saldo BCA aslinya 2.450.000',
      user,
      wallets,
      activeDraft: null,
      externalMessageId: 'ext-3',
      timeZone: 'Asia/Jakarta',
      txService,
    });
    expect(recordTransaction).not.toHaveBeenCalled();
    expect(reconcileBalance).not.toHaveBeenCalled();
    expect(validRes.shortCircuit?.reconciliationPreview).toEqual({
      accountId: 'w-bca',
      accountName: 'BCA',
      recordedBalance: 2_300_000,
      actualBalance: 2_450_000,
      delta: 150_000,
      lastReconciledAt: null,
      note: null,
      recentTransactions: [],
    });
  });

  it('getReconciliationOverview eliminates N+1 queries (single combined transactions query) and includes incoming transfers', async () => {
    const now = new Date('2026-11-24T05:00:00.000Z');
    const fromCalls: string[] = [];
    let inWalletIdsArg: string[] | null = null;

    const walletsData = [
      {
        id: 'w-bca',
        name: 'BCA',
        type: 'bank',
        current_balance: 2_500_000,
        last_reconciled_at: '2026-11-22T00:00:00.000Z',
      },
      {
        id: 'w-gopay',
        name: 'GoPay',
        type: 'ewallet',
        current_balance: 700_000,
        last_reconciled_at: '2026-11-20T00:00:00.000Z',
      },
      {
        id: 'w-cash',
        name: 'Tunai',
        type: 'cash',
        current_balance: 150_000,
        last_reconciled_at: null,
      },
    ];

    const txData = [
      {
        id: 'tx-transfer',
        wallet_id: 'w-bca',
        target_wallet_id: 'w-gopay',
        to_wallet_id: 'w-gopay',
        type: 'transfer',
        amount: 500_000,
        description: 'Transfer BCA -> GoPay',
        transaction_date: '2026-11-23T08:00:00.000Z',
        categories: { name: 'Lainnya' },
      },
      {
        id: 'tx-bca-old',
        wallet_id: 'w-bca',
        target_wallet_id: null,
        to_wallet_id: null,
        type: 'expense',
        amount: 40_000,
        description: 'Kopi sebelum checkpoint BCA',
        transaction_date: '2026-11-21T08:00:00.000Z',
        categories: { name: 'Makanan' },
      },
      {
        id: 'tx-cash-1',
        wallet_id: 'w-cash',
        target_wallet_id: null,
        to_wallet_id: null,
        type: 'expense',
        amount: 15_000,
        description: 'Parkir',
        transaction_date: '2026-11-23T09:00:00.000Z',
        categories: { name: 'Transport' },
      },
    ];

    const supabaseMock = {
      from: vi.fn((table: string) => {
        fromCalls.push(table);
        if (table === 'wallets') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: async () => ({ data: walletsData, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === 'categories') {
          return {
            select: () => ({
              or: () => ({
                in: () => ({
                  order: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          };
        }
        if (table === 'transactions') {
          return {
            select: () => ({
              eq: () => ({
                in: (_col: string, ids: string[]) => {
                  inWalletIdsArg = ids;
                  return {
                    is: () => ({
                      gte: () => ({
                        order: () => ({
                          limit: async () => ({ data: txData, error: null }),
                        }),
                      }),
                    }),
                  };
                },
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;

    const overview = await getReconciliationOverview(supabaseMock, 'u-1', now);

    // Exactly ONE combined query against transactions for 3 active wallets (no N+1)
    expect(fromCalls.filter((t) => t === 'transactions')).toHaveLength(1);
    expect(inWalletIdsArg).toEqual(['w-bca', 'w-gopay', 'w-cash']);

    const bca = overview.wallets.find((w) => w.accountId === 'w-bca')!;
    const gopay = overview.wallets.find((w) => w.accountId === 'w-gopay')!;
    const cash = overview.wallets.find((w) => w.accountId === 'w-cash')!;

    // tx-bca-old (Nov 21) is before BCA checkpoint (Nov 22), so BCA sees only tx-transfer
    expect(bca.transactionsSinceCheckpointCount).toBe(1);
    expect(bca.recentTransactionsSinceCheckpoint.map((t) => t.id)).toEqual(['tx-transfer']);

    // GoPay receives incoming transfer via target_wallet_id
    expect(gopay.transactionsSinceCheckpointCount).toBe(1);
    expect(gopay.recentTransactionsSinceCheckpoint.map((t) => t.id)).toEqual(['tx-transfer']);

    // Cash (never reconciled) uses 14-day fallback window and sees tx-cash-1
    expect(cash.freshnessStatus).toBe('never');
    expect(cash.transactionsSinceCheckpointCount).toBe(1);
    expect(cash.recentTransactionsSinceCheckpoint.map((t) => t.id)).toEqual(['tx-cash-1']);
  });
});
