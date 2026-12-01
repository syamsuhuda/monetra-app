import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeExpenseCategory } from '../constants/categories';
import {
  formatWibDateAndTime,
  getCurrentWibDate,
  getWibDayRange,
  getWibMonthRange,
} from '../utils/wibDate';

export type ExportReportScope = 'month' | 'custom' | 'all';

export type ExportReportPeriodInput =
  | { scope: 'month'; month: string }
  | { scope: 'custom'; from: string; to: string }
  | { scope: 'all' };

export interface ExportReportMetadata {
  generatedAtWib: string;
  periodLabel: string;
  periodStartWib: string;
  periodEndWib: string;
  scope: ExportReportScope;
  currency: 'IDR';
  ledgerHealthy: boolean;
  totalDrift: number;
}

export interface ExportReportExpenseCategoryItem {
  categoryName: string;
  transactionCount: number;
  amount: number;
  percent: number;
}

export interface ExportReportSummary {
  totalLiquidBalance: number;
  totalReceivable: number;
  totalPayable: number;
  netWorth: number;
  periodIncome: number;
  periodExpense: number;
  netCashflow: number;
  savingsRatePercent: number | null;
  transactionCount: number;
  expenseByCategory: ExportReportExpenseCategoryItem[];
}

export interface ExportReportWalletItem {
  id: string;
  name: string;
  type: string;
  isDefault: boolean;
  isArchived: boolean;
  initialBalance: number;
  periodNetMutation: number;
  currentBalance: number;
  ledgerDrift: number;
  updatedAtWib: string;
}

export interface ExportReportTransactionItem {
  id: string;
  dateWib: string;
  timeWib: string;
  type: string;
  typeLabel: string;
  categoryName: string;
  description: string;
  walletName: string;
  targetWalletName: string | null;
  amount: number;
  signedDelta: number;
  cashflowImpact: 'Masuk' | 'Keluar' | 'Netral';
  source: string;
}

export interface ExportReportDebtItem {
  id: string;
  jenis: 'Utang' | 'Piutang';
  direction: 'payable' | 'receivable';
  partyName: string;
  status: string;
  statusLabel: string;
  affectsWallet: boolean;
  principalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  dueDateWib: string | null;
  createdAtWib: string;
  note: string | null;
}

export interface ExportReportDebtPaymentItem {
  id: string;
  paidAtWib: string;
  jenis: 'Utang' | 'Piutang';
  partyName: string;
  walletName: string;
  amount: number;
  note: string | null;
}

export interface ExportReportBudgetItem {
  id: string;
  category: string;
  limit: number;
  spent: number;
  remaining: number;
  usagePercent: number;
  status: 'Aman' | 'Waspada' | 'Melebihi';
}

export interface ExportReportReconciliationItem {
  id: string;
  reconciledAtWib: string;
  walletName: string;
  recordedBalance: number;
  actualBalance: number;
  delta: number;
  resolutionType: string;
  resolutionLabel: string;
  note: string | null;
}

export interface FinancialReportSnapshot {
  metadata: ExportReportMetadata;
  summary: ExportReportSummary;
  wallets: ExportReportWalletItem[];
  transactions: ExportReportTransactionItem[];
  debts: ExportReportDebtItem[];
  debtPayments: ExportReportDebtPaymentItem[];
  budgets: ExportReportBudgetItem[];
  reconciliations: ExportReportReconciliationItem[];
}

const MONTH_NAMES_ID = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
] as const;

const MAX_EXPORT_ROWS = 25000;
const BATCH_SIZE = 1000;

type PostgrestLikeError = {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
};

/**
 * Fetches all rows from a Supabase query using 1,000-row `.range()` pagination
 * so large multi-month / all-time exports never silently truncate at PostgREST's 1,000-row cap.
 */
async function fetchAllPaginatedRows<T>(
  buildQuery: () => unknown,
  maxRows: number = MAX_EXPORT_ROWS
): Promise<{ data: T[]; error: PostgrestLikeError | null }> {
  const firstQuery = buildQuery() as {
    range?: (
      from: number,
      to: number
    ) => Promise<{ data: T[] | null; error: PostgrestLikeError | null }>;
  } & PromiseLike<{ data: T[] | null; error: PostgrestLikeError | null }>;

  if (typeof firstQuery.range !== 'function') {
    const singleRes = await firstQuery;
    return { data: singleRes.data ?? [], error: singleRes.error };
  }

  const all: T[] = [];
  let offset = 0;

  while (all.length < maxRows) {
    const batchLimit = Math.min(BATCH_SIZE, maxRows - all.length);
    const q = (offset === 0 ? firstQuery : buildQuery()) as {
      range: (
        from: number,
        to: number
      ) => Promise<{ data: T[] | null; error: PostgrestLikeError | null }>;
    };
    const { data, error } = await q.range(offset, offset + batchLimit - 1);
    if (error) {
      return { data: all, error };
    }
    const batch = data ?? [];
    all.push(...batch);
    if (batch.length < batchLimit) {
      break;
    }
    offset += batch.length;
  }

  return { data: all, error: null };
}

function formatWibDateTimeLabel(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) return '-';
  const { date, time } = formatWibDateAndTime(isoTimestamp);
  if (!date) return '-';
  return `${date} ${time} WIB`;
}

function mapTransactionTypeLabel(type: string): string {
  switch (type) {
    case 'income':
      return 'Pemasukan';
    case 'expense':
      return 'Pengeluaran';
    case 'transfer':
      return 'Transfer';
    case 'adjustment':
      return 'Penyesuaian';
    case 'talangan':
      return 'Talangan';
    case 'pelunasan':
      return 'Pelunasan';
    default:
      return type;
  }
}

function mapDebtStatusLabel(status: string): string {
  switch (status) {
    case 'paid':
      return 'Lunas';
    case 'partial':
      return 'Cicilan';
    case 'unpaid':
    default:
      return 'Belum Lunas';
  }
}

function mapResolutionLabel(resolutionType: string): string {
  switch (resolutionType) {
    case 'matched':
      return 'Cocok (Tanpa Selisih)';
    case 'adjustment':
      return 'Penyesuaian Saldo';
    case 'recorded_mutation':
      return 'Mutasi Tercatat';
    case 'cache_repair':
      return 'Perbaikan Cache Ledger';
    default:
      return resolutionType;
  }
}

function resolveAdjustmentSignedDelta(
  amount: number,
  signedDelta: number | null | undefined,
  description: string
): number {
  if (signedDelta !== null && signedDelta !== undefined && Number.isFinite(signedDelta)) {
    return Number(signedDelta);
  }
  if (description.includes('(+Rp')) return Math.abs(amount);
  if (description.includes('(-Rp')) return -Math.abs(amount);
  return 0;
}

function computeLastDayOfMonth(month: string): string {
  const [yStr, mStr] = month.split('-');
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(lastDay).padStart(2, '0')}`;
}

function resolvePeriodBounds(
  input: ExportReportPeriodInput,
  now: Date
): {
  scope: ExportReportScope;
  periodLabel: string;
  periodStartWib: string;
  periodEndWib: string;
  startIso: string | null;
  endExclusiveIso: string | null;
} {
  if (input.scope === 'month') {
    const m = getWibMonthRange(input.month);
    const [yStr, mStr] = m.month.split('-');
    const mIdx = Number.parseInt(mStr, 10) - 1;
    return {
      scope: 'month',
      periodLabel: `${MONTH_NAMES_ID[mIdx] ?? mStr} ${yStr}`,
      periodStartWib: `${m.month}-01`,
      periodEndWib: computeLastDayOfMonth(m.month),
      startIso: m.startIso,
      endExclusiveIso: m.endExclusiveIso,
    };
  }

  if (input.scope === 'custom') {
    const fromRange = getWibDayRange(input.from);
    const toRange = getWibDayRange(input.to);
    if (fromRange.date > toRange.date) {
      throw new Error('Tanggal "from" tidak boleh lebih besar dari tanggal "to".');
    }
    return {
      scope: 'custom',
      periodLabel: `${fromRange.date} s.d. ${toRange.date}`,
      periodStartWib: fromRange.date,
      periodEndWib: toRange.date,
      startIso: fromRange.startIso,
      endExclusiveIso: toRange.endExclusiveIso,
    };
  }

  const todayWib = getCurrentWibDate(now);
  return {
    scope: 'all',
    periodLabel: 'Semua Waktu',
    periodStartWib: todayWib,
    periodEndWib: todayWib,
    startIso: null,
    endExclusiveIso: null,
  };
}

export async function buildFinancialReportSnapshot(
  supabase: SupabaseClient,
  params: {
    userId: string;
    defaultWalletId?: string | null;
    period: ExportReportPeriodInput;
    now?: Date;
  }
): Promise<FinancialReportSnapshot> {
  const { userId, defaultWalletId = null, period } = params;
  const now = params.now ?? new Date();
  const bounds = resolvePeriodBounds(period, now);

  const [
    walletsRes,
    categoriesRes,
    txRes,
    debtsRes,
    debtPaymentsRes,
    budgetsRes,
    reconciliationsRes,
    ledgerRpcRes,
  ] = await Promise.all([
    supabase
      .from('wallets')
      .select(
        'id, name, type, initial_balance, current_balance, is_archived, archived_at, last_reconciled_at, created_at'
      )
      .eq('user_id', userId)
      .order('is_archived', { ascending: true })
      .order('created_at', { ascending: true }),

    supabase
      .from('categories')
      .select('id, name')
      .or(`user_id.eq.${userId},user_id.is.null`),

    fetchAllPaginatedRows<Record<string, unknown>>(() => {
      let q = supabase
        .from('transactions')
        .select(
          'id, wallet_id, target_wallet_id, category_id, type, amount, signed_delta, description, source, transaction_date, created_at'
        )
        .eq('user_id', userId)
        .is('deleted_at', null);

      if (bounds.startIso && bounds.endExclusiveIso) {
        q = q
          .gte('transaction_date', bounds.startIso)
          .lt('transaction_date', bounds.endExclusiveIso);
      }

      return q
        .order('transaction_date', { ascending: true })
        .order('created_at', { ascending: true });
    }),

    fetchAllPaginatedRows<Record<string, unknown>>(() =>
      supabase
        .from('debts')
        .select(
          'id, direction, counterparty_name, total_amount, paid_amount, due_date, note, status, affects_wallet, source_wallet_id, created_at'
        )
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
    ),

    fetchAllPaginatedRows<Record<string, unknown>>(() => {
      let q = supabase
        .from('debt_payments')
        .select('id, debt_id, wallet_id, amount, note, paid_at')
        .eq('user_id', userId);

      if (bounds.startIso && bounds.endExclusiveIso) {
        q = q
          .gte('paid_at', bounds.startIso)
          .lt('paid_at', bounds.endExclusiveIso);
      }

      return q.order('paid_at', { ascending: false });
    }),

    supabase
      .from('category_budgets')
      .select('id, category, monthly_limit')
      .eq('user_id', userId)
      .order('category', { ascending: true }),

    fetchAllPaginatedRows<Record<string, unknown>>(() => {
      let q = supabase
        .from('wallet_reconciliations')
        .select(
          'id, account_id, recorded_balance, actual_balance, delta, resolution_type, note, reconciled_at'
        )
        .eq('user_id', userId);

      if (bounds.startIso && bounds.endExclusiveIso) {
        q = q
          .gte('reconciled_at', bounds.startIso)
          .lt('reconciled_at', bounds.endExclusiveIso);
      }

      return q.order('reconciled_at', { ascending: false });
    }),

    typeof supabase.rpc === 'function'
      ? supabase.rpc('check_ledger_integrity_for_user', { p_user_id: userId })
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (walletsRes.error) {
    throw new Error(`Supabase export wallets failed: ${walletsRes.error.code ?? 'ERR'}`);
  }
  if (categoriesRes.error) {
    throw new Error(
      `Supabase export categories failed: ${categoriesRes.error.code ?? 'ERR'}`
    );
  }
  if (txRes.error) {
    throw new Error(`Supabase export transactions failed: ${txRes.error.code ?? 'ERR'}`);
  }
  if (debtsRes.error) {
    throw new Error(`Supabase export debts failed: ${debtsRes.error.code ?? 'ERR'}`);
  }
  if (debtPaymentsRes.error) {
    throw new Error(
      `Supabase export debt_payments failed: ${debtPaymentsRes.error.code ?? 'ERR'}`
    );
  }
  if (budgetsRes.error) {
    throw new Error(`Supabase export budgets failed: ${budgetsRes.error.code ?? 'ERR'}`);
  }
  if (reconciliationsRes.error) {
    throw new Error(
      `Supabase export reconciliations failed: ${reconciliationsRes.error.code ?? 'ERR'}`
    );
  }

  // Ledger drift map — fail closed if integrity RPC errors (never falsely stamp ledgerHealthy: true)
  if (ledgerRpcRes.error) {
    console.error('[supabase] export check_ledger_integrity_for_user failed:', {
      code: ledgerRpcRes.error.code,
      message: ledgerRpcRes.error.message,
    });
    throw new Error(
      `Supabase export ledger integrity failed: ${ledgerRpcRes.error.code ?? 'ERR'}`
    );
  }

  const driftByWalletId = new Map<string, number>();
  let ledgerHealthy = true;
  let totalDrift = 0;

  if (Array.isArray(ledgerRpcRes.data)) {
    for (const row of ledgerRpcRes.data as Array<{
      account_id?: string;
      wallet_id?: string;
      drift?: number;
      is_healthy?: boolean;
    }>) {
      const wid = row.account_id
        ? String(row.account_id)
        : row.wallet_id
          ? String(row.wallet_id)
          : '';
      const drift = Number(row.drift ?? 0);
      if (wid) {
        driftByWalletId.set(wid, drift);
      }
      if (row.is_healthy === false || drift !== 0) {
        ledgerHealthy = false;
      }
      totalDrift += Math.abs(drift);
    }
  }

  const rawWallets = (walletsRes.data ?? []) as Array<Record<string, unknown>>;
  const walletNameMap = new Map<string, string>();
  for (const w of rawWallets) {
    const id = String(w.id);
    const name = String(w.name ?? 'Dompet');
    const isArchived = Boolean(w.is_archived);
    walletNameMap.set(id, isArchived ? `${name} (Diarsipkan)` : name);
  }

  const categoryMap = new Map<string, string>(
    ((categoriesRes.data ?? []) as Array<Record<string, unknown>>).map((c) => [
      String(c.id),
      String(c.name ?? 'Lainnya'),
    ])
  );

  // Process transactions + compute Cashflow Purity & per-wallet period net mutation
  const periodMutationByWallet = new Map<string, number>();
  const addWalletMutation = (walletId: string, delta: number) => {
    if (!walletId || !Number.isFinite(delta) || delta === 0) return;
    periodMutationByWallet.set(
      walletId,
      (periodMutationByWallet.get(walletId) ?? 0) + delta
    );
  };

  let periodIncome = 0;
  let periodExpense = 0;
  const expenseCategoryAgg = new Map<
    string,
    { categoryName: string; transactionCount: number; amount: number }
  >();
  const spentByNormalizedCategory = new Map<string, number>();

  const transactions: ExportReportTransactionItem[] = txRes.data.map((row) => {
    const id = String(row.id);
    const walletId = String(row.wallet_id ?? '');
    const targetWalletId = row.target_wallet_id ? String(row.target_wallet_id) : null;
    const categoryId = row.category_id ? String(row.category_id) : null;
    const type = String(row.type ?? 'expense');
    const amount = Math.abs(Number(row.amount ?? 0));
    const description = String(row.description ?? '');
    const source = String(row.source ?? 'whatsapp');
    const transactionDate = String(row.transaction_date ?? '');
    const { date: dateWib, time: timeWib } = formatWibDateAndTime(transactionDate);

    const rawSignedDelta =
      row.signed_delta !== null && row.signed_delta !== undefined
        ? Number(row.signed_delta)
        : null;

    let signedDelta = 0;
    let cashflowImpact: 'Masuk' | 'Keluar' | 'Netral' = 'Netral';

    if (type === 'income') {
      signedDelta = amount;
      cashflowImpact = 'Masuk';
      periodIncome += amount;
      addWalletMutation(walletId, amount);
    } else if (type === 'expense') {
      signedDelta = -amount;
      cashflowImpact = 'Keluar';
      periodExpense += amount;
      addWalletMutation(walletId, -amount);
    } else if (type === 'transfer') {
      signedDelta = -amount;
      cashflowImpact = 'Netral';
      addWalletMutation(walletId, -amount);
      if (targetWalletId) {
        addWalletMutation(targetWalletId, amount);
      }
    } else if (type === 'adjustment') {
      signedDelta = resolveAdjustmentSignedDelta(amount, rawSignedDelta, description);
      cashflowImpact = 'Netral';
      addWalletMutation(walletId, signedDelta);
    } else if (type === 'talangan') {
      signedDelta = -amount;
      cashflowImpact = 'Netral';
      addWalletMutation(walletId, -amount);
    } else if (type === 'pelunasan') {
      signedDelta = amount;
      cashflowImpact = 'Netral';
      addWalletMutation(walletId, amount);
    }

    const fallbackCat =
      type === 'transfer'
        ? 'Transfer'
        : type === 'adjustment'
          ? 'Penyesuaian'
          : type === 'talangan'
            ? 'Talangan'
            : type === 'pelunasan'
              ? 'Pelunasan'
              : 'Lainnya';

    const categoryName =
      (categoryId ? categoryMap.get(categoryId) : undefined) ?? fallbackCat;

    if (type === 'expense' && amount > 0) {
      const catEntry = expenseCategoryAgg.get(categoryName);
      if (catEntry) {
        catEntry.amount += amount;
        catEntry.transactionCount += 1;
      } else {
        expenseCategoryAgg.set(categoryName, {
          categoryName,
          transactionCount: 1,
          amount,
        });
      }

      const canonicalCat = normalizeExpenseCategory(categoryName);
      spentByNormalizedCategory.set(
        canonicalCat,
        (spentByNormalizedCategory.get(canonicalCat) ?? 0) + amount
      );
    }

    return {
      id,
      dateWib,
      timeWib,
      type,
      typeLabel: mapTransactionTypeLabel(type),
      categoryName,
      description,
      walletName: walletNameMap.get(walletId) ?? 'Dompet',
      targetWalletName: targetWalletId
        ? (walletNameMap.get(targetWalletId) ?? 'Dompet Tujuan')
        : null,
      amount,
      signedDelta,
      cashflowImpact,
      source,
    };
  });

  // Update all-time period bounds from actual transactions if available
  let periodStartWib = bounds.periodStartWib;
  let periodEndWib = bounds.periodEndWib;
  if (bounds.scope === 'all' && transactions.length > 0) {
    periodStartWib = transactions[0].dateWib || periodStartWib;
    periodEndWib = transactions[transactions.length - 1].dateWib || periodEndWib;
  }

  // Fold wallet-affecting debt principals and debt payments into periodNetMutation
  // so export wallet mutations match compute_wallet_ledger_net (initial + netMutation = currentBalance).
  const debtDirectionById = new Map<string, 'payable' | 'receivable'>();
  const startMs = bounds.startIso ? Date.parse(bounds.startIso) : Number.NaN;
  const endMs = bounds.endExclusiveIso ? Date.parse(bounds.endExclusiveIso) : Number.NaN;
  const hasPeriodWindow = Number.isFinite(startMs) && Number.isFinite(endMs);

  for (const d of debtsRes.data) {
    const id = String(d.id);
    const direction: 'payable' | 'receivable' =
      String(d.direction) === 'payable' ? 'payable' : 'receivable';
    debtDirectionById.set(id, direction);

    if (Boolean(d.affects_wallet) && d.source_wallet_id) {
      const createdMs = d.created_at ? Date.parse(String(d.created_at)) : Number.NaN;
      const inPeriod =
        !hasPeriodWindow ||
        (Number.isFinite(createdMs) && createdMs >= startMs && createdMs < endMs);
      if (inPeriod) {
        const principal = Math.abs(Number(d.total_amount ?? 0));
        addWalletMutation(
          String(d.source_wallet_id),
          direction === 'payable' ? principal : -principal
        );
      }
    }
  }

  for (const p of debtPaymentsRes.data) {
    if (!p.wallet_id) continue;
    const amt = Math.abs(Number(p.amount ?? 0));
    const dir = debtDirectionById.get(String(p.debt_id ?? '')) ?? 'receivable';
    addWalletMutation(String(p.wallet_id), dir === 'payable' ? -amt : amt);
  }

  // Build wallets array (active first, archived second)
  const wallets: ExportReportWalletItem[] = rawWallets.map((w) => {
    const id = String(w.id);
    const isArchived = Boolean(w.is_archived);
    const updatedSource =
      (w.last_reconciled_at as string | null | undefined) ??
      (w.archived_at as string | null | undefined) ??
      (w.created_at as string | null | undefined) ??
      null;

    return {
      id,
      name: String(w.name ?? 'Dompet'),
      type: String(w.type ?? 'cash'),
      isDefault: defaultWalletId !== null && id === defaultWalletId,
      isArchived,
      initialBalance: Number(w.initial_balance ?? 0),
      periodNetMutation: periodMutationByWallet.get(id) ?? 0,
      currentBalance: Number(w.current_balance ?? 0),
      ledgerDrift: driftByWalletId.get(id) ?? 0,
      updatedAtWib: formatWibDateTimeLabel(updatedSource),
    };
  });

  const totalLiquidBalance = wallets
    .filter((w) => !w.isArchived)
    .reduce((sum, w) => sum + w.currentBalance, 0);

  // Build debts array (active & paid, including affects_wallet = false)
  const debtLookup = new Map<
    string,
    { jenis: 'Utang' | 'Piutang'; partyName: string }
  >();

  let totalReceivable = 0;
  let totalPayable = 0;

  const debts: ExportReportDebtItem[] = debtsRes.data.map((d) => {
    const id = String(d.id);
    const direction =
      String(d.direction) === 'payable' ? 'payable' : 'receivable';
    const jenis: 'Utang' | 'Piutang' =
      direction === 'payable' ? 'Utang' : 'Piutang';
    const partyName = String(d.counterparty_name ?? 'Pihak Lain');
    const status = String(d.status ?? 'unpaid');
    const principalAmount = Number(d.total_amount ?? 0);
    const paidAmount = Number(d.paid_amount ?? 0);
    const remainingAmount = Math.max(0, principalAmount - paidAmount);

    debtLookup.set(id, { jenis, partyName });

    if (status !== 'paid' && remainingAmount > 0) {
      if (direction === 'receivable') {
        totalReceivable += remainingAmount;
      } else {
        totalPayable += remainingAmount;
      }
    }

    return {
      id,
      jenis,
      direction,
      partyName,
      status,
      statusLabel: mapDebtStatusLabel(status),
      affectsWallet: Boolean(d.affects_wallet),
      principalAmount,
      paidAmount,
      remainingAmount,
      dueDateWib: d.due_date ? String(d.due_date) : null,
      createdAtWib: formatWibDateTimeLabel(
        d.created_at ? String(d.created_at) : null
      ),
      note: d.note ? String(d.note) : null,
    };
  });

  // Build debt payments array
  const debtPayments: ExportReportDebtPaymentItem[] = debtPaymentsRes.data.map(
    (p) => {
      const debtInfo = debtLookup.get(String(p.debt_id ?? ''));
      const walletId = p.wallet_id ? String(p.wallet_id) : '';
      return {
        id: String(p.id),
        paidAtWib: formatWibDateTimeLabel(p.paid_at ? String(p.paid_at) : null),
        jenis: debtInfo?.jenis ?? 'Piutang',
        partyName: debtInfo?.partyName ?? 'Pihak Lain',
        walletName: walletNameMap.get(walletId) ?? 'Dompet',
        amount: Number(p.amount ?? 0),
        note: p.note ? String(p.note) : null,
      };
    }
  );

  // Build budgets array
  const budgets: ExportReportBudgetItem[] = (
    (budgetsRes.data ?? []) as Array<Record<string, unknown>>
  ).map((b) => {
    const category = normalizeExpenseCategory(String(b.category ?? 'Lainnya'));
    const limit = Number(b.monthly_limit ?? 0);
    const spent = spentByNormalizedCategory.get(category) ?? 0;
    const remaining = limit - spent;
    const safeLimit = Math.max(limit, 1);
    const usagePercent = Math.round((spent / safeLimit) * 1000) / 10;
    const status: 'Aman' | 'Waspada' | 'Melebihi' =
      usagePercent >= 100 ? 'Melebihi' : usagePercent >= 80 ? 'Waspada' : 'Aman';

    return {
      id: String(b.id),
      category,
      limit,
      spent,
      remaining,
      usagePercent,
      status,
    };
  });

  // Build reconciliations array
  const reconciliations: ExportReportReconciliationItem[] =
    reconciliationsRes.data.map((r) => {
      const accountId = String(r.account_id ?? '');
      const resolutionType = String(r.resolution_type ?? 'matched');
      return {
        id: String(r.id),
        reconciledAtWib: formatWibDateTimeLabel(
          r.reconciled_at ? String(r.reconciled_at) : null
        ),
        walletName: walletNameMap.get(accountId) ?? 'Dompet',
        recordedBalance: Number(r.recorded_balance ?? 0),
        actualBalance: Number(r.actual_balance ?? 0),
        delta: Number(r.delta ?? 0),
        resolutionType,
        resolutionLabel: mapResolutionLabel(resolutionType),
        note: r.note ? String(r.note) : null,
      };
    });

  const netCashflow = periodIncome - periodExpense;
  const savingsRatePercent =
    periodIncome > 0
      ? Math.round((netCashflow / periodIncome) * 1000) / 10
      : null;

  const expenseByCategory: ExportReportExpenseCategoryItem[] = Array.from(
    expenseCategoryAgg.values()
  )
    .map((item) => ({
      ...item,
      percent:
        periodExpense > 0
          ? Math.round((item.amount / periodExpense) * 1000) / 10
          : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  return {
    metadata: {
      generatedAtWib: formatWibDateTimeLabel(now.toISOString()),
      periodLabel: bounds.periodLabel,
      periodStartWib,
      periodEndWib,
      scope: bounds.scope,
      currency: 'IDR',
      ledgerHealthy,
      totalDrift,
    },
    summary: {
      totalLiquidBalance,
      totalReceivable,
      totalPayable,
      netWorth: totalLiquidBalance + totalReceivable - totalPayable,
      periodIncome,
      periodExpense,
      netCashflow,
      savingsRatePercent,
      transactionCount: transactions.length,
      expenseByCategory,
    },
    wallets,
    transactions,
    debts,
    debtPayments,
    budgets,
    reconciliations,
  };
}
