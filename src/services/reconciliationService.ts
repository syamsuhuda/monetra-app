import type { SupabaseClient } from '@supabase/supabase-js';
import {
  NegativeTargetBalanceError,
  WalletArchivedError,
  isNegativeTargetBalanceError,
  isWalletArchivedError,
  parseInsufficientBalanceError,
} from '../lib/insufficientBalance';
import { formatWibDateAndTime, getCurrentWibDate } from '../utils/wibDate';

export type ReconciliationResolutionType =
  | 'matched'
  | 'adjustment'
  | 'recorded_mutation';

export type WalletFreshnessStatus = 'never' | 'fresh' | 'aging' | 'stale';

export type AuditFlagSeverity = 'high' | 'medium';

export interface ReconciliationRecentTx {
  id: string;
  type: string;
  amount: number;
  signedDelta?: number;
  description: string;
  categoryName: string;
  transactionDate: string;
}

export interface ReconciliationOverviewWallet {
  accountId: string;
  accountName: string;
  walletType: string;
  balance: number;
  lastReconciledAt: string | null;
  freshnessStatus: WalletFreshnessStatus;
  daysSinceReconciled: number | null;
  transactionsSinceCheckpointCount: number;
  recentTransactionsSinceCheckpoint: ReconciliationRecentTx[];
}

export interface ReconciliationCategoryOption {
  id: string;
  name: string;
  slug: string;
  type: 'expense' | 'income';
}

export interface ReconciliationOverviewResponse {
  wallets: ReconciliationOverviewWallet[];
  categories: {
    expense: ReconciliationCategoryOption[];
    income: ReconciliationCategoryOption[];
  };
}

export interface ExecuteReconciliationInput {
  accountId: string;
  actualBalance: number;
  resolutionType: ReconciliationResolutionType;
  categoryId?: string | null;
  note?: string | null;
  idempotencyKey?: string | null;
  expectedRecordedBalance?: number | null;
}

export interface ExecuteReconciliationResult {
  reconciliationId: string;
  accountId: string;
  accountName: string;
  recordedBalance: number;
  actualBalance: number;
  delta: number;
  resolutionType: ReconciliationResolutionType | 'cache_repair';
  transactionId: string | null;
  reconciledAt: string;
  idempotentReplay: boolean;
}

export interface ReconciliationHistoryItem {
  id: string;
  accountId: string;
  accountName: string;
  recordedBalance: number;
  actualBalance: number;
  delta: number;
  resolutionType: ReconciliationResolutionType | 'cache_repair';
  adjustmentTransactionId: string | null;
  note: string | null;
  reconciledAt: string;
}

export interface LedgerAccountHealthItem {
  accountId: string;
  accountName: string;
  storedBalance: number;
  computedBalance: number;
  drift: number;
  isHealthy: boolean;
}

export interface FlaggedAuditTransaction {
  transactionId: string;
  accountId: string;
  accountName: string;
  type: string;
  amount: number;
  description: string;
  categoryName: string;
  transactionDate: string;
  flagCode:
    | 'POTENTIAL_DUPLICATE'
    | 'OCR_MATH_WARNING'
    | 'ANOMALY_HIGH_AMOUNT'
    | 'DEFAULT_WALLET_FALLBACK';
  flagReason: string;
  severity: AuditFlagSeverity;
}

export interface LedgerHealthResponse {
  isAllHealthy: boolean;
  totalDriftCount: number;
  accounts: LedgerAccountHealthItem[];
  flaggedTransactions: FlaggedAuditTransaction[];
}

export interface RepairBalanceCacheResult {
  reconciliationId: string | null;
  accountId: string;
  accountName: string;
  previousBalance: number;
  repairedBalance: number;
  driftResolved: number;
  repairedAt: string;
}

export interface AuditCandidateTransaction {
  id: string;
  walletId: string;
  walletName: string;
  type: string;
  amount: number;
  description: string;
  categoryName: string;
  transactionDate: string;
  hasOcrMathWarning?: boolean;
  usedDefaultWalletFallback?: boolean;
}

export const MAX_ABS_RECONCILE_BALANCE = 1_000_000_000_000; // Rp 1 Triliun sanity bound
const ANOMALY_MIN_AMOUNT_RP = 250_000;
const ANOMALY_MEDIAN_MULTIPLIER = 3;
const ANOMALY_MIN_HISTORY_COUNT = 4;
const DEFAULT_AUDIT_LOOKBACK_DAYS = 14;

export function validateActualBalance(
  raw: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { ok: false, error: 'Nominal saldo nyata harus berupa angka yang valid.' };
  }
  const rounded = Math.round(raw);
  if (rounded < 0) {
    return {
      ok: false,
      error: 'Nominal saldo nyata tidak boleh negatif (minimal Rp0).',
    };
  }
  if (rounded > MAX_ABS_RECONCILE_BALANCE) {
    return {
      ok: false,
      error: 'Nominal saldo nyata di luar batas wajar (maks Rp1 triliun).',
    };
  }
  return { ok: true, value: rounded };
}

export function isValidResolutionType(
  raw: unknown
): raw is ReconciliationResolutionType {
  return raw === 'matched' || raw === 'adjustment' || raw === 'recorded_mutation';
}

function parseYmdUtcMs(ymd: string): number | null {
  const parts = ymd.split('-');
  if (parts.length !== 3) return null;
  const y = Number.parseInt(parts[0], 10);
  const m = Number.parseInt(parts[1], 10) - 1;
  const d = Number.parseInt(parts[2], 10);
  if (Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d)) return null;
  return Date.UTC(y, m, d);
}

/**
 * Pure helper computing wallet freshness status strictly using WIB calendar days:
 * - null -> 'never'
 * - <= 3 days -> 'fresh'
 * - 4..7 days -> 'aging'
 * - > 7 days -> 'stale'
 */
export function computeFreshnessStatus(
  lastReconciledAt: string | null | undefined,
  now: Date = new Date()
): { status: WalletFreshnessStatus; daysSinceReconciled: number | null } {
  if (!lastReconciledAt) {
    return { status: 'never', daysSinceReconciled: null };
  }

  const { date: recYmd } = formatWibDateAndTime(lastReconciledAt);
  if (!recYmd) {
    return { status: 'never', daysSinceReconciled: null };
  }

  const todayYmd = getCurrentWibDate(now);
  const recMs = parseYmdUtcMs(recYmd);
  const todayMs = parseYmdUtcMs(todayYmd);
  if (recMs === null || todayMs === null) {
    return { status: 'never', daysSinceReconciled: null };
  }

  const diffDays = Math.max(0, Math.floor((todayMs - recMs) / (24 * 60 * 60 * 1000)));
  if (diffDays <= 3) {
    return { status: 'fresh', daysSinceReconciled: diffDays };
  }
  if (diffDays <= 7) {
    return { status: 'aging', daysSinceReconciled: diffDays };
  }
  return { status: 'stale', daysSinceReconciled: diffDays };
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Deterministic Fast Audit Queue ("Perlu Dicek") detector.
 * Inspects transactions since each wallet's `last_reconciled_at` (or last 14 WIB days if never reconciled):
 * 1) OCR math warning metadata/description marker (high)
 * 2) Same-day WIB identical wallet + type + amount duplicate suspect (high)
 * 3) High anomaly expense (>= 3x wallet expense median and >= Rp250.000) (medium)
 * 4) Default wallet fallback marker (medium)
 */
export function detectFlaggedAuditTransactions(params: {
  transactions: AuditCandidateTransaction[];
  walletCheckpoints: Map<string, string | null>;
  now?: Date;
}): FlaggedAuditTransaction[] {
  const { transactions, walletCheckpoints } = params;
  const now = params.now ?? new Date();
  const defaultCutoffMs =
    now.getTime() - DEFAULT_AUDIT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;

  // Compute historical expense amounts per wallet for median baseline
  const historicalExpensesByWallet = new Map<string, number[]>();
  for (const tx of transactions) {
    if (tx.type !== 'expense' || !Number.isFinite(tx.amount) || tx.amount <= 0) {
      continue;
    }
    const list = historicalExpensesByWallet.get(tx.walletId) ?? [];
    list.push(tx.amount);
    historicalExpensesByWallet.set(tx.walletId, list);
  }

  // Filter candidate transactions since checkpoint (or 14d lookback)
  const inScope: AuditCandidateTransaction[] = [];
  for (const tx of transactions) {
    if (tx.type !== 'income' && tx.type !== 'expense') continue;
    const txMs = Date.parse(tx.transactionDate);
    if (Number.isNaN(txMs)) continue;

    const checkpointIso = walletCheckpoints.get(tx.walletId) ?? null;
    const cutoffMs = checkpointIso ? Date.parse(checkpointIso) : defaultCutoffMs;
    if (!Number.isNaN(cutoffMs) && txMs >= cutoffMs) {
      inScope.push(tx);
    }
  }

  // Group same-day WIB + wallet + type + amount to detect potential duplicates
  const dupGroups = new Map<string, AuditCandidateTransaction[]>();
  for (const tx of inScope) {
    const { date: txYmd } = formatWibDateAndTime(tx.transactionDate);
    if (!txYmd) continue;
    const key = `${tx.walletId}|${tx.type}|${Math.round(tx.amount)}|${txYmd}`;
    const arr = dupGroups.get(key) ?? [];
    arr.push(tx);
    dupGroups.set(key, arr);
  }

  const flagged: FlaggedAuditTransaction[] = [];
  const seenKey = new Set<string>();

  const pushFlag = (
    tx: AuditCandidateTransaction,
    flagCode: FlaggedAuditTransaction['flagCode'],
    flagReason: string,
    severity: AuditFlagSeverity
  ) => {
    const dedupe = `${tx.id}:${flagCode}`;
    if (seenKey.has(dedupe)) return;
    seenKey.add(dedupe);
    flagged.push({
      transactionId: tx.id,
      accountId: tx.walletId,
      accountName: tx.walletName,
      type: tx.type,
      amount: tx.amount,
      description: tx.description,
      categoryName: tx.categoryName,
      transactionDate: tx.transactionDate,
      flagCode,
      flagReason,
      severity,
    });
  };

  for (const tx of inScope) {
    const descLower = tx.description.toLowerCase();

    // 1. OCR math warning
    if (
      tx.hasOcrMathWarning ||
      /\[ocr warning\]|selisih ocr|selisih hitung struk/i.test(descLower)
    ) {
      pushFlag(
        tx,
        'OCR_MATH_WARNING',
        'Selisih hitung pada hasil scan struk OCR',
        'high'
      );
    }

    // 2. Potential same-day duplicate
    const { date: txYmd } = formatWibDateAndTime(tx.transactionDate);
    if (txYmd) {
      const key = `${tx.walletId}|${tx.type}|${Math.round(tx.amount)}|${txYmd}`;
      const group = dupGroups.get(key);
      if (group && group.length >= 2) {
        pushFlag(
          tx,
          'POTENTIAL_DUPLICATE',
          `Nominal & dompet identik tercatat ${group.length}x di hari yang sama`,
          'high'
        );
      }
    }

    // 3. High anomaly expense
    if (tx.type === 'expense' && tx.amount >= ANOMALY_MIN_AMOUNT_RP) {
      const history = historicalExpensesByWallet.get(tx.walletId) ?? [];
      if (history.length >= ANOMALY_MIN_HISTORY_COUNT) {
        const median = computeMedian(history);
        if (median > 0 && tx.amount >= median * ANOMALY_MEDIAN_MULTIPLIER) {
          pushFlag(
            tx,
            'ANOMALY_HIGH_AMOUNT',
            `Nominal jauh di atas rata-rata biasa dompet ${tx.walletName}`,
            'medium'
          );
        }
      }
    }

    // 4. Default wallet fallback
    if (
      tx.usedDefaultWalletFallback ||
      /\(dompet default\)|default wallet/i.test(descLower)
    ) {
      pushFlag(
        tx,
        'DEFAULT_WALLET_FALLBACK',
        'Dicatat otomatis ke dompet default (pastikan dompet sesuai)',
        'medium'
      );
    }
  }

  // Sort high severity first, then newest transaction first
  return flagged.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'high' ? -1 : 1;
    }
    return Date.parse(b.transactionDate) - Date.parse(a.transactionDate);
  });
}

export function summarizeLedgerHealth(
  accounts: LedgerAccountHealthItem[],
  flaggedTransactions: FlaggedAuditTransaction[]
): LedgerHealthResponse {
  const driftCount = accounts.filter((a) => !a.isHealthy || a.drift !== 0).length;
  return {
    isAllHealthy: driftCount === 0,
    totalDriftCount: driftCount,
    accounts,
    flaggedTransactions,
  };
}

export async function getReconciliationOverview(
  supabase: SupabaseClient,
  userId: string,
  now: Date = new Date()
): Promise<ReconciliationOverviewResponse> {
  const [walletsRes, categoriesRes] = await Promise.all([
    supabase
      .from('wallets')
      .select('id, name, type, current_balance, last_reconciled_at')
      .eq('user_id', userId)
      .eq('is_archived', false)
      .order('created_at', { ascending: true }),
    supabase
      .from('categories')
      .select('id, name, slug, type')
      .or(`user_id.is.null,user_id.eq.${userId}`)
      .in('type', ['expense', 'income'])
      .order('name', { ascending: true }),
  ]);

  if (walletsRes.error) {
    throw new Error(`Gagal memuat daftar dompet: ${walletsRes.error.message}`);
  }

  const rawWallets = (walletsRes.data ?? []) as Array<{
    id: string;
    name: string;
    type: string;
    current_balance: number;
    last_reconciled_at?: string | null;
  }>;

  const walletIds = rawWallets.map((w) => String(w.id));
  const walletIdSet = new Set(walletIds);
  const checkpointMsByWallet = new Map<string, number | null>();
  const fallbackCutoffMs =
    now.getTime() - DEFAULT_AUDIT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  let earliestCutoffMs = fallbackCutoffMs;

  for (const w of rawWallets) {
    const wid = String(w.id);
    const recIso = w.last_reconciled_at ?? null;
    const recMs = recIso ? Date.parse(recIso) : Number.NaN;
    if (!Number.isNaN(recMs)) {
      checkpointMsByWallet.set(wid, recMs);
      if (recMs < earliestCutoffMs) {
        earliestCutoffMs = recMs;
      }
    } else {
      checkpointMsByWallet.set(wid, null);
    }
  }

  const countByWallet = new Map<string, number>();
  const recentByWallet = new Map<string, ReconciliationRecentTx[]>();

  if (walletIds.length > 0) {
    const earliestCutoffIso = new Date(earliestCutoffMs).toISOString();
    const { data: txRows, error: txErr } = await supabase
      .from('transactions')
      .select(
        'id, wallet_id, target_wallet_id, to_wallet_id, type, amount, signed_delta, description, transaction_date, categories(name)'
      )
      .eq('user_id', userId)
      .in('wallet_id', walletIds)
      .is('deleted_at', null)
      .gte('transaction_date', earliestCutoffIso)
      .order('transaction_date', { ascending: false })
      .limit(500);

    if (txErr) {
      console.error('[reconciliation] Failed to load recent transactions:', txErr);
      throw new Error(`Gagal memuat transaksi mutasi dompet: ${txErr.code ?? 'ERR'}`);
    }

    const recordForWallet = (
      targetWalletId: string,
      txMs: number,
      item: ReconciliationRecentTx
    ) => {
      const cutoffMs = checkpointMsByWallet.get(targetWalletId) ?? fallbackCutoffMs;
      if (!Number.isNaN(txMs) && txMs < cutoffMs) {
        return;
      }
      countByWallet.set(targetWalletId, (countByWallet.get(targetWalletId) ?? 0) + 1);
      const list = recentByWallet.get(targetWalletId) ?? [];
      if (list.length < 10) {
        list.push(item);
        recentByWallet.set(targetWalletId, list);
      }
    };

    for (const r of (txRows ?? []) as Array<{
      id: string;
      wallet_id: string;
      target_wallet_id?: string | null;
      to_wallet_id?: string | null;
      type: string;
      amount: number;
      signed_delta?: number | null;
      description: string;
      transaction_date: string;
      categories?: { name?: string } | Array<{ name?: string }> | null;
    }>) {
      const catObj = Array.isArray(r.categories) ? r.categories[0] : r.categories;
      const amt = Number(r.amount ?? 0);
      let sourceSignedDelta: number;
      if (r.type === 'income' || r.type === 'pelunasan') {
        sourceSignedDelta = amt;
      } else if (r.type === 'adjustment') {
        sourceSignedDelta =
          r.signed_delta !== null && r.signed_delta !== undefined
            ? Number(r.signed_delta)
            : String(r.description ?? '').includes('(+')
              ? amt
              : -amt;
      } else {
        // expense, talangan, or outgoing transfer
        sourceSignedDelta = -amt;
      }

      const baseItem: ReconciliationRecentTx = {
        id: String(r.id),
        type: String(r.type),
        amount: amt,
        signedDelta: sourceSignedDelta,
        description: String(r.description ?? ''),
        categoryName: String(catObj?.name ?? 'Lainnya'),
        transactionDate: String(r.transaction_date),
      };
      const txMs = Date.parse(baseItem.transactionDate);
      const sourceWalletId = String(r.wallet_id);

      if (walletIdSet.has(sourceWalletId)) {
        recordForWallet(sourceWalletId, txMs, baseItem);
      }

      if (r.type === 'transfer') {
        const destWalletId = r.target_wallet_id
          ? String(r.target_wallet_id)
          : r.to_wallet_id
            ? String(r.to_wallet_id)
            : null;
        if (
          destWalletId &&
          destWalletId !== sourceWalletId &&
          walletIdSet.has(destWalletId)
        ) {
          recordForWallet(destWalletId, txMs, {
            ...baseItem,
            signedDelta: amt,
          });
        }
      }
    }
  }

  const walletOverviewItems: ReconciliationOverviewWallet[] = rawWallets.map((w) => {
    const wid = String(w.id);
    const lastReconciledAt = w.last_reconciled_at ?? null;
    const { status, daysSinceReconciled } = computeFreshnessStatus(
      lastReconciledAt,
      now
    );
    return {
      accountId: wid,
      accountName: String(w.name),
      walletType: String(w.type ?? 'cash'),
      balance: Number(w.current_balance ?? 0),
      lastReconciledAt,
      freshnessStatus: status,
      daysSinceReconciled,
      transactionsSinceCheckpointCount: countByWallet.get(wid) ?? 0,
      recentTransactionsSinceCheckpoint: recentByWallet.get(wid) ?? [],
    };
  });

  const rawCategories = (categoriesRes.data ?? []) as Array<{
    id: string;
    name: string;
    slug: string;
    type: 'expense' | 'income';
  }>;

  // Deduplicate categories by (type, slug) preferring user's or first entry
  const dedupeCats = (targetType: 'expense' | 'income') => {
    const seen = new Set<string>();
    const result: ReconciliationCategoryOption[] = [];
    for (const c of rawCategories) {
      if (c.type !== targetType) continue;
      const key = `${c.type}:${c.slug.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        id: String(c.id),
        name: String(c.name),
        slug: String(c.slug),
        type: targetType,
      });
    }
    return result;
  };

  return {
    wallets: walletOverviewItems,
    categories: {
      expense: dedupeCats('expense'),
      income: dedupeCats('income'),
    },
  };
}

export async function executeAccountReconciliation(
  supabase: SupabaseClient,
  userId: string,
  input: ExecuteReconciliationInput
): Promise<ExecuteReconciliationResult> {
  const cleanAccountId = input.accountId?.trim();
  if (!cleanAccountId) {
    throw new Error('ACCOUNT_ID_REQUIRED');
  }

  const balanceCheck = validateActualBalance(input.actualBalance);
  if (!balanceCheck.ok) {
    throw new Error(balanceCheck.error);
  }

  if (!isValidResolutionType(input.resolutionType)) {
    throw new Error('INVALID_RESOLUTION_TYPE');
  }

  const idempotencyKey =
    input.idempotencyKey?.trim() || `reconcile_${crypto.randomUUID()}`;

  const rpcParams: Record<string, unknown> = {
    p_user_id: userId,
    p_account_id: cleanAccountId,
    p_actual_balance: balanceCheck.value,
    p_resolution_type: input.resolutionType,
    p_category_id: input.categoryId?.trim() || null,
    p_note: input.note?.trim() || null,
    p_idempotency_key: idempotencyKey,
  };
  if (
    input.expectedRecordedBalance !== undefined &&
    input.expectedRecordedBalance !== null &&
    Number.isFinite(input.expectedRecordedBalance)
  ) {
    rpcParams.p_expected_recorded_balance = Math.round(input.expectedRecordedBalance);
  }

  const { data, error } = await supabase.rpc('reconcile_account_balance_atomic', rpcParams);

  if (error) {
    if (isNegativeTargetBalanceError(error) || parseInsufficientBalanceError(error)) {
      throw new NegativeTargetBalanceError();
    }
    if (isWalletArchivedError(error)) {
      throw new WalletArchivedError();
    }
    if (/STALE_WALLET_BALANCE/i.test(error.message)) {
      throw new Error('STALE_WALLET_BALANCE');
    }
    if (/WALLET_NOT_FOUND/i.test(error.message)) {
      throw new Error('WALLET_NOT_FOUND');
    }
    throw new Error(`Rekonsiliasi gagal: ${error.message}`);
  }

  const row = (data ?? {}) as Record<string, unknown>;
  return {
    reconciliationId: String(row.reconciliationId ?? ''),
    accountId: String(row.accountId ?? cleanAccountId),
    accountName: String(row.accountName ?? ''),
    recordedBalance: Number(row.recordedBalance ?? 0),
    actualBalance: Number(row.actualBalance ?? balanceCheck.value),
    delta: Number(row.delta ?? 0),
    resolutionType: String(
      row.resolutionType ?? input.resolutionType
    ) as ExecuteReconciliationResult['resolutionType'],
    transactionId: row.transactionId ? String(row.transactionId) : null,
    reconciledAt: String(row.reconciledAt ?? new Date().toISOString()),
    idempotentReplay: Boolean(row.idempotentReplay),
  };
}

export async function getReconciliationHistory(
  supabase: SupabaseClient,
  userId: string,
  options?: { accountId?: string; limit?: number }
): Promise<ReconciliationHistoryItem[]> {
  const limit = Math.min(Math.max(1, options?.limit ?? 20), 50);

  let query = supabase
    .from('wallet_reconciliations')
    .select(
      'id, account_id, recorded_balance, actual_balance, delta, resolution_type, adjustment_transaction_id, note, reconciled_at, wallets(name)'
    )
    .eq('user_id', userId)
    .order('reconciled_at', { ascending: false })
    .limit(limit);

  if (options?.accountId?.trim()) {
    query = query.eq('account_id', options.accountId.trim());
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(`Gagal memuat riwayat rekonsiliasi: ${error.message}`);
  }

  return (
    (data ?? []) as Array<{
      id: string;
      account_id: string;
      recorded_balance: number;
      actual_balance: number;
      delta: number;
      resolution_type: string;
      adjustment_transaction_id: string | null;
      note: string | null;
      reconciled_at: string;
      wallets?: { name?: string } | Array<{ name?: string }> | null;
    }>
  ).map((r) => {
    const wObj = Array.isArray(r.wallets) ? r.wallets[0] : r.wallets;
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      accountName: String(wObj?.name ?? 'Dompet'),
      recordedBalance: Number(r.recorded_balance ?? 0),
      actualBalance: Number(r.actual_balance ?? 0),
      delta: Number(r.delta ?? 0),
      resolutionType: r.resolution_type as ReconciliationHistoryItem['resolutionType'],
      adjustmentTransactionId: r.adjustment_transaction_id
        ? String(r.adjustment_transaction_id)
        : null,
      note: r.note ?? null,
      reconciledAt: String(r.reconciled_at),
    };
  });
}

export async function getLedgerHealthAndAuditQueue(
  supabase: SupabaseClient,
  userId: string,
  now: Date = new Date()
): Promise<LedgerHealthResponse> {
  const lookbackStartIso = new Date(
    now.getTime() - 90 * 24 * 60 * 60 * 1000
  ).toISOString();

  const [healthRpc, walletsRes, txRes] = await Promise.all([
    supabase.rpc('check_ledger_integrity_for_user', {
      p_user_id: userId,
    }),
    supabase
      .from('wallets')
      .select('id, name, last_reconciled_at')
      .eq('user_id', userId)
      .eq('is_archived', false),
    supabase
      .from('transactions')
      .select('id, wallet_id, type, amount, description, transaction_date, categories(name)')
      .eq('user_id', userId)
      .in('type', ['income', 'expense'])
      .is('deleted_at', null)
      .gte('transaction_date', lookbackStartIso)
      .order('transaction_date', { ascending: false })
      .limit(500),
  ]);

  if (healthRpc.error) {
    throw new Error(`Ledger health check gagal: ${healthRpc.error.message}`);
  }
  if (walletsRes.error) {
    throw new Error(`Gagal memuat dompet untuk audit: ${walletsRes.error.code ?? 'ERR'}`);
  }
  if (txRes.error) {
    throw new Error(`Gagal memuat transaksi untuk audit: ${txRes.error.code ?? 'ERR'}`);
  }

  const accounts: LedgerAccountHealthItem[] = (
    (healthRpc.data ?? []) as Array<{
      account_id: string;
      account_name: string;
      stored_balance: number;
      computed_balance: number;
      drift: number;
      is_healthy: boolean;
    }>
  ).map((r) => ({
    accountId: String(r.account_id),
    accountName: String(r.account_name),
    storedBalance: Number(r.stored_balance ?? 0),
    computedBalance: Number(r.computed_balance ?? 0),
    drift: Number(r.drift ?? 0),
    isHealthy: Boolean(r.is_healthy),
  }));

  const walletNameMap = new Map<string, string>();
  const walletCheckpoints = new Map<string, string | null>();
  for (const w of (walletsRes.data ?? []) as Array<{
    id: string;
    name: string;
    last_reconciled_at?: string | null;
  }>) {
    walletNameMap.set(String(w.id), String(w.name));
    walletCheckpoints.set(String(w.id), w.last_reconciled_at ?? null);
  }

  const candidateTxs: AuditCandidateTransaction[] = (
    (txRes.data ?? []) as Array<{
      id: string;
      wallet_id: string;
      type: string;
      amount: number;
      description: string;
      transaction_date: string;
      categories?: { name?: string } | Array<{ name?: string }> | null;
    }>
  ).map((t) => {
    const catObj = Array.isArray(t.categories) ? t.categories[0] : t.categories;
    return {
      id: String(t.id),
      walletId: String(t.wallet_id),
      walletName: walletNameMap.get(String(t.wallet_id)) ?? 'Dompet',
      type: String(t.type),
      amount: Number(t.amount ?? 0),
      description: String(t.description ?? ''),
      categoryName: String(catObj?.name ?? 'Lainnya'),
      transactionDate: String(t.transaction_date),
    };
  });

  const flaggedTransactions = detectFlaggedAuditTransactions({
    transactions: candidateTxs,
    walletCheckpoints,
    now,
  });

  return summarizeLedgerHealth(accounts, flaggedTransactions);
}

export async function repairAccountBalanceCache(
  supabase: SupabaseClient,
  userId: string,
  accountId: string
): Promise<RepairBalanceCacheResult> {
  const cleanId = accountId?.trim();
  if (!cleanId) {
    throw new Error('ACCOUNT_ID_REQUIRED');
  }

  const { data, error } = await supabase.rpc('repair_account_balance_cache_atomic', {
    p_user_id: userId,
    p_account_id: cleanId,
  });

  if (error) {
    const insufficient = parseInsufficientBalanceError(error, 'reconcile');
    if (insufficient) throw insufficient;
    if (isNegativeTargetBalanceError(error)) {
      throw new NegativeTargetBalanceError();
    }
    if (isWalletArchivedError(error)) {
      throw new WalletArchivedError();
    }
    if (/WALLET_NOT_FOUND/i.test(error.message)) {
      throw new Error('WALLET_NOT_FOUND');
    }
    throw new Error(`Gagal menyinkronkan saldo cache: ${error.code ?? 'ERR'}`);
  }

  const row = (data ?? {}) as Record<string, unknown>;
  return {
    reconciliationId: row.reconciliationId ? String(row.reconciliationId) : null,
    accountId: String(row.accountId ?? cleanId),
    accountName: String(row.accountName ?? ''),
    previousBalance: Number(row.previousBalance ?? 0),
    repairedBalance: Number(row.repairedBalance ?? 0),
    driftResolved: Number(row.driftResolved ?? 0),
    repairedAt: String(row.repairedAt ?? new Date().toISOString()),
  };
}
