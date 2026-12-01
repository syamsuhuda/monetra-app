import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeExpenseCategory } from '../../constants/categories';
import { resolveWalletAlias } from '../../parser/messageParser';
import type { WalletRecord } from '../../types/domain';
import {
  formatWibDateAndTime,
  getCurrentWibMonth,
  getWibDayOfMonth,
  getWibDayRange,
  getWibMonthRange,
} from '../../utils/wibDate';

export interface FinancialQueryRow {
  id: string;
  type: string;
  amount: number;
  description: string;
  transaction_date: string;
  wallet_name: string;
  wallet_slug: string;
  category_name: string;
  category_slug: string;
  category_icon: string;
}

export interface FinancialQuerySummary {
  period: string;
  start_iso: string;
  end_iso: string;
  total_expense: number;
  total_income: number;
  net_cashflow: number;
  tx_count: number;
  shown_count?: number;
  truncated?: boolean;
  is_empty?: boolean;
  expense_by_category: Array<{ category: string; icon: string; total: number }>;
  transactions: FinancialQueryRow[];
}

export interface RecentContextTransactionItem {
  id: string;
  type: 'expense' | 'income';
  description: string;
  amount: number;
  walletId: string;
  walletName: string;
  categoryId: string | null;
  categoryName: string;
  transactionDate: string;
  createdAt: string;
}

const EXCLUDED_CASHFLOW_TYPES = new Set([
  'transfer',
  'adjustment',
  'talangan',
  'pelunasan',
]);

function normalizeCustomWibYmd(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const formatted = formatWibDateAndTime(trimmed);
  if (formatted.date) {
    return formatted.date;
  }
  throw new Error(`INVALID_CUSTOM_DATE: Format tanggal tidak valid (${trimmed}).`);
}

export function computeWibQueryRange(
  params: {
    period?: 'today' | 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'custom';
    start_date?: string;
    end_date?: string;
  },
  now: Date = new Date()
): { startIso: string; endExclusiveIso: string; periodLabel: string } {
  const WIB_MS = 7 * 60 * 60 * 1000;
  const wibNow = new Date(now.getTime() + WIB_MS);
  const y = wibNow.getUTCFullYear();
  const m = wibNow.getUTCMonth();
  const d = wibNow.getUTCDate();
  const period = params.period ?? 'this_month';

  const tomorrowStartIso = new Date(
    Date.UTC(y, m, d + 1, 0, 0, 0) - WIB_MS
  ).toISOString();

  if (period === 'custom' && params.start_date) {
    const startYmd = normalizeCustomWibYmd(params.start_date);
    const startIso = getWibDayRange(startYmd).startIso;

    let endExclusiveIso = tomorrowStartIso;
    let endLabel = 'sekarang';
    if (params.end_date) {
      const endYmd = normalizeCustomWibYmd(params.end_date);
      endExclusiveIso = getWibDayRange(endYmd).endExclusiveIso;
      endLabel = endYmd;
    }

    if (Date.parse(endExclusiveIso) <= Date.parse(startIso)) {
      throw new Error('INVALID_CUSTOM_DATE: Tanggal akhir tidak boleh sebelum tanggal awal.');
    }

    return {
      startIso,
      endExclusiveIso,
      periodLabel: `${startYmd} s/d ${endLabel}`,
    };
  }

  if (period === 'today') {
    const startUtc = Date.UTC(y, m, d, 0, 0, 0) - WIB_MS;
    return {
      startIso: new Date(startUtc).toISOString(),
      endExclusiveIso: tomorrowStartIso,
      periodLabel: 'hari ini',
    };
  }

  if (period === 'this_week') {
    const dow = wibNow.getUTCDay();
    const diffToMonday = dow === 0 ? 6 : dow - 1;
    const startUtc = Date.UTC(y, m, d - diffToMonday, 0, 0, 0) - WIB_MS;
    return {
      startIso: new Date(startUtc).toISOString(),
      endExclusiveIso: tomorrowStartIso,
      periodLabel: 'minggu ini',
    };
  }

  if (period === 'last_week') {
    const dow = wibNow.getUTCDay();
    const diffToMonday = dow === 0 ? 6 : dow - 1;
    const thisMondayUtc = Date.UTC(y, m, d - diffToMonday, 0, 0, 0) - WIB_MS;
    const lastMondayUtc = Date.UTC(y, m, d - diffToMonday - 7, 0, 0, 0) - WIB_MS;
    return {
      startIso: new Date(lastMondayUtc).toISOString(),
      endExclusiveIso: new Date(thisMondayUtc).toISOString(),
      periodLabel: 'minggu lalu',
    };
  }

  if (period === 'last_month') {
    const startUtc = Date.UTC(y, m - 1, 1, 0, 0, 0) - WIB_MS;
    const endExclusiveUtc = Date.UTC(y, m, 1, 0, 0, 0) - WIB_MS;
    return {
      startIso: new Date(startUtc).toISOString(),
      endExclusiveIso: new Date(endExclusiveUtc).toISOString(),
      periodLabel: 'bulan lalu',
    };
  }

  const startUtc = Date.UTC(y, m, 1, 0, 0, 0) - WIB_MS;
  const nextMonthUtc = Date.UTC(y, m + 1, 1, 0, 0, 0) - WIB_MS;
  return {
    startIso: new Date(startUtc).toISOString(),
    endExclusiveIso: new Date(nextMonthUtc).toISOString(),
    periodLabel: 'bulan ini',
  };
}

/**
 * Pure aggregator for financial query rows.
 * Strictly excludes transfer, adjustment, talangan, and pelunasan from expense/income totals.
 */
export function aggregateFinancialRows(
  rows: FinancialQueryRow[],
  options: {
    periodLabel: string;
    startIso: string;
    endIso: string;
    categoryFilter?: string;
    walletFilter?: string;
    keywordFilter?: string;
    limit?: number;
  }
): FinancialQuerySummary {
  const rawCatFilter = options.categoryFilter?.trim() || '';
  const catFilter = rawCatFilter.toLowerCase();
  const normalizedCatFilter = rawCatFilter
    ? normalizeExpenseCategory(rawCatFilter).toLowerCase()
    : '';
  const rawWalFilter = options.walletFilter?.trim() || '';
  const walFilter = rawWalFilter.toLowerCase();
  const resolvedWalAlias = rawWalFilter
    ? (resolveWalletAlias(rawWalFilter, true) ?? '').toLowerCase()
    : '';
  const kwFilter = options.keywordFilter?.trim().toLowerCase();

  const filtered = rows.filter((r) => {
    if (catFilter) {
      const rowCatLower = r.category_name.toLowerCase();
      const rowSlugLower = r.category_slug.toLowerCase();
      const rowCanonicalLower = normalizeExpenseCategory(r.category_name).toLowerCase();
      const matchedCat =
        rowCatLower.includes(catFilter) ||
        rowSlugLower.includes(catFilter) ||
        (normalizedCatFilter !== 'lainnya' && rowCanonicalLower === normalizedCatFilter);
      if (!matchedCat) {
        return false;
      }
    }
    if (walFilter) {
      const rowWalLower = r.wallet_name.toLowerCase();
      const rowSlugLower = r.wallet_slug.toLowerCase();
      const matchedWal =
        rowWalLower.includes(walFilter) ||
        rowSlugLower.includes(walFilter) ||
        (resolvedWalAlias &&
          (rowWalLower.includes(resolvedWalAlias) ||
            rowSlugLower.includes(resolvedWalAlias)));
      if (!matchedWal) {
        return false;
      }
    }
    if (kwFilter && !r.description.toLowerCase().includes(kwFilter)) {
      return false;
    }
    return true;
  });

  let totalExpense = 0;
  let totalIncome = 0;
  const byCatMap = new Map<string, { category: string; icon: string; total: number }>();

  for (const r of filtered) {
    if (EXCLUDED_CASHFLOW_TYPES.has(r.type)) {
      continue;
    }
    if (r.type === 'expense') {
      totalExpense += r.amount;
      const existing = byCatMap.get(r.category_name);
      if (existing) {
        existing.total += r.amount;
      } else {
        byCatMap.set(r.category_name, {
          category: r.category_name,
          icon: r.category_icon,
          total: r.amount,
        });
      }
    } else if (r.type === 'income') {
      totalIncome += r.amount;
    }
  }

  const expenseByCategory = Array.from(byCatMap.values()).sort(
    (a, b) => b.total - a.total
  );
  const shownTransactions = filtered.slice(0, options.limit ?? 10);

  return {
    period: options.periodLabel,
    start_iso: options.startIso,
    end_iso: options.endIso,
    total_expense: totalExpense,
    total_income: totalIncome,
    net_cashflow: totalIncome - totalExpense,
    tx_count: filtered.length,
    shown_count: shownTransactions.length,
    truncated: filtered.length > shownTransactions.length,
    is_empty: filtered.length === 0,
    expense_by_category: expenseByCategory,
    transactions: shownTransactions,
  };
}

export class FinancialQueryService {
  constructor(private readonly supabase: SupabaseClient) {}

  async listWebTransactions(
    userId: string,
    params: {
      month?: string;
      date?: string;
      scope?: 'month' | 'all';
      q?: string;
      walletId?: string;
      category?: string;
      type?: 'all' | 'income' | 'expense' | 'transfer' | 'adjustment';
      limit?: number;
      offset?: number;
    } = {},
    getUserWalletsFn: (userId: string) => Promise<WalletRecord[]>
  ): Promise<{
    month: string;
    activeDaysInMonth: number[];
    transactions: Array<{
      id: string;
      walletId: string;
      walletName: string;
      categoryId: string | null;
      categoryName: string;
      categorySlug: string | null;
      categoryIcon: string | null;
      type: 'income' | 'expense' | 'transfer' | 'adjustment' | 'talangan' | 'pelunasan';
      amount: number;
      signedDelta: number | null;
      description: string;
      source: string | null;
      transactionDate: string;
      createdAt: string;
    }>;
    wallets: Array<{ id: string; name: string; balance: number }>;
    categories: Array<{
      id: string;
      name: string;
      slug: string;
      type: 'income' | 'expense' | 'transfer';
      icon: string | null;
    }>;
    summary: {
      totalIncome: number;
      totalExpense: number;
      netCashflow: number;
      count: number;
    };
    pagination: {
      limit: number;
      offset: number;
      hasMore: boolean;
    };
  }> {
    const trimmedDate = params.date?.trim() || '';
    const scope: 'month' | 'all' =
      params.scope === 'all' && !trimmedDate ? 'all' : 'month';
    const month = trimmedDate
      ? trimmedDate.slice(0, 7)
      : params.month?.trim() || getCurrentWibMonth();
    const monthRange = getWibMonthRange(month);
    const activeRange = trimmedDate ? getWibDayRange(trimmedDate) : monthRange;
    const { startIso, endExclusiveIso } = activeRange;
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 100);
    const offset = Math.max(params.offset ?? 0, 0);
    const typeFilter = params.type && params.type !== 'all' ? params.type : null;
    const trimmedQ = params.q?.trim() || '';

    const [userWallets, categoriesRes] = await Promise.all([
      getUserWalletsFn(userId),
      this.supabase
        .from('categories')
        .select('id, name, slug, type, icon')
        .or(`user_id.eq.${userId},user_id.is.null`)
        .order('name', { ascending: true }),
    ]);

    if (categoriesRes.error) {
      console.error('[supabase] listWebTransactions categories failed:', {
        code: categoriesRes.error.code,
        message: categoriesRes.error.message,
        details: categoriesRes.error.details,
        hint: categoriesRes.error.hint,
      });
      throw new Error(
        `Supabase listWebTransactions categories failed: ${categoriesRes.error.code ?? 'ERR'}`
      );
    }

    const activeWallets = userWallets.filter((w) => !w.is_archived);
    const wallets = activeWallets.map((w) => ({
      id: String(w.id),
      name: String(w.name),
      balance: Number(w.current_balance ?? 0),
    }));

    const allWalletNameMap = new Map(
      userWallets.map((w) => [
        String(w.id),
        w.is_archived ? `${String(w.name)} (Diarsipkan)` : String(w.name),
      ])
    );

    const categories = (categoriesRes.data ?? []).map((c) => ({
      id: String(c.id),
      name: String(c.name),
      slug: String(c.slug),
      type: c.type as 'income' | 'expense' | 'transfer',
      icon: (c.icon as string | null) ?? null,
    }));

    let resolvedCategoryId: string | null = null;
    if (params.category?.trim()) {
      const catInput = params.category.trim();
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (uuidPattern.test(catInput)) {
        resolvedCategoryId = catInput;
      } else {
        const lowerCat = catInput.toLowerCase();
        const matched = categories.find(
          (c) => c.slug.toLowerCase() === lowerCat || c.name.toLowerCase() === lowerCat
        );
        if (matched) {
          resolvedCategoryId = matched.id;
        }
      }
    }

    const escapedSearch = trimmedQ
      ? trimmedQ
          .replace(/\\/g, '\\\\')
          .replace(/%/g, '\\%')
          .replace(/_/g, '\\_')
      : '';

    const applyFilters = <T extends ReturnType<typeof this.supabase.from>>(query: any) => {
      let q = query
        .eq('user_id', userId)
        .is('deleted_at', null);

      if (scope !== 'all') {
        q = q
          .gte('transaction_date', startIso)
          .lt('transaction_date', endExclusiveIso);
      }

      if (params.walletId) {
        q = q.eq('wallet_id', params.walletId);
      }
      if (resolvedCategoryId) {
        q = q.eq('category_id', resolvedCategoryId);
      }
      if (typeFilter) {
        q = q.eq('type', typeFilter);
      }
      if (escapedSearch) {
        q = q.ilike('description', `%${escapedSearch}%`);
      }
      return q;
    };

    const listQuery = applyFilters(
      this.supabase
        .from('transactions')
        .select(
          'id, wallet_id, category_id, type, amount, signed_delta, description, source, transaction_date, created_at'
        )
    )
      .order('transaction_date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit);

    const useRpcSummary = typeof this.supabase.rpc === 'function';
    const summaryPromise = useRpcSummary
      ? this.supabase.rpc('get_web_transactions_summary', {
          p_user_id: userId,
          p_start_ts: scope === 'all' ? null : startIso,
          p_end_ts: scope === 'all' ? null : endExclusiveIso,
          p_type: typeFilter,
          p_wallet_id: params.walletId ?? null,
          p_category_id: resolvedCategoryId,
          p_search_escaped: escapedSearch || null,
        })
      : applyFilters(
          this.supabase.from('transactions').select('type, amount')
        );

    const activeDaysQuery = this.supabase
      .from('transactions')
      .select('transaction_date')
      .eq('user_id', userId)
      .is('deleted_at', null)
      .gte('transaction_date', monthRange.startIso)
      .lt('transaction_date', monthRange.endExclusiveIso);

    const [listRes, summaryRes, activeDaysRes] = await Promise.all([
      listQuery,
      summaryPromise,
      activeDaysQuery,
    ]);

    if (listRes.error) {
      console.error('[supabase] listWebTransactions failed:', {
        code: listRes.error.code,
        message: listRes.error.message,
        details: listRes.error.details,
        hint: listRes.error.hint,
      });
      throw new Error(`Supabase listWebTransactions failed: ${listRes.error.code ?? 'ERR'}`);
    }
    if (summaryRes.error) {
      console.error('[supabase] listWebTransactions summary failed:', {
        code: summaryRes.error.code,
        message: summaryRes.error.message,
        details: summaryRes.error.details,
        hint: summaryRes.error.hint,
      });
      throw new Error(`Supabase listWebTransactions summary failed: ${summaryRes.error.code ?? 'ERR'}`);
    }

    const rawRows = (listRes.data ?? []) as Array<Record<string, unknown>>;
    const hasMore = rawRows.length > limit;
    const slicedRows = rawRows.slice(0, limit);

    const categoryMap = new Map(categories.map((c) => [c.id, c]));

    const transactions = slicedRows.map((row) => {
      const walletId = String(row.wallet_id);
      const categoryId = row.category_id ? String(row.category_id) : null;
      const matchedCat = categoryId ? categoryMap.get(categoryId) : undefined;
      const txType = row.type as
        | 'income'
        | 'expense'
        | 'transfer'
        | 'adjustment'
        | 'talangan'
        | 'pelunasan';

      return {
        id: String(row.id),
        walletId,
        walletName: allWalletNameMap.get(walletId) ?? 'Dompet',
        categoryId,
        categoryName:
          matchedCat?.name ??
          (txType === 'transfer'
            ? 'Transfer'
            : txType === 'adjustment'
              ? 'Penyesuaian'
              : txType === 'talangan'
                ? 'Talangan'
                : txType === 'pelunasan'
                  ? 'Pelunasan'
                  : 'Lainnya'),
        categorySlug: matchedCat?.slug ?? null,
        categoryIcon: matchedCat?.icon ?? null,
        type: txType,
        amount: Number(row.amount ?? 0),
        signedDelta:
          row.signed_delta !== null && row.signed_delta !== undefined
            ? Number(row.signed_delta)
            : null,
        description: String(row.description ?? ''),
        source: row.source ? String(row.source) : null,
        transactionDate: String(row.transaction_date),
        createdAt: String(row.created_at),
      };
    });

    let totalIncome = 0;
    let totalExpense = 0;
    let totalCount = 0;
    if (
      useRpcSummary &&
      summaryRes.data &&
      !Array.isArray(summaryRes.data) &&
      typeof summaryRes.data === 'object'
    ) {
      const agg = summaryRes.data as {
        count?: number | string;
        total_income?: number | string;
        total_expense?: number | string;
      };
      totalCount = Number(agg.count ?? 0);
      totalIncome = Number(agg.total_income ?? 0);
      totalExpense = Number(agg.total_expense ?? 0);
    } else {
      const summaryRows = (summaryRes.data ?? []) as Array<{ type: string; amount: number }>;
      totalCount = summaryRows.length;
      for (const r of summaryRows) {
        if (r.type === 'income') {
          totalIncome += Number(r.amount ?? 0);
        } else if (r.type === 'expense') {
          totalExpense += Number(r.amount ?? 0);
        }
      }
    }

    const activeDaySet = new Set<number>();
    if (!activeDaysRes.error && Array.isArray(activeDaysRes.data)) {
      for (const row of activeDaysRes.data as Array<{ transaction_date?: string }>) {
        if (!row.transaction_date) continue;
        const day = getWibDayOfMonth(row.transaction_date);
        if (day !== null) activeDaySet.add(day);
      }
    }
    const activeDaysInMonth = Array.from(activeDaySet).sort((a, b) => a - b);

    return {
      month,
      activeDaysInMonth,
      transactions,
      wallets,
      categories,
      summary: {
        totalIncome,
        totalExpense,
        netCashflow: totalIncome - totalExpense,
        count: totalCount,
      },
      pagination: {
        limit,
        offset,
        hasMore,
      },
    };
  }

  /**
   * Fetches all active transactions (deleted_at IS NULL) within a WIB date range
   * in 1,000-row batches (up to 10,000 rows) in chronological ASC order for CSV export.
   */
  async exportTransactionsForCsv(
    userId: string,
    range: { startIso: string; endExclusiveIso: string },
    getUserWalletsFn: (userId: string) => Promise<WalletRecord[]>
  ): Promise<{
    rows: Array<{
      id: string;
      walletId: string;
      walletName: string;
      categoryName: string;
      type: 'income' | 'expense' | 'transfer' | 'adjustment' | 'talangan' | 'pelunasan';
      amount: number;
      signedDelta: number | null;
      description: string;
      transactionDate: string;
    }>;
  }> {
    const BATCH_SIZE = 1000;
    const MAX_EXPORT_ROWS = 10000;

    const [userWallets, categoriesRes] = await Promise.all([
      getUserWalletsFn(userId),
      this.supabase
        .from('categories')
        .select('id, name')
        .or(`user_id.eq.${userId},user_id.is.null`),
    ]);

    if (categoriesRes.error) {
      throw new Error(
        `Supabase exportTransactionsForCsv categories failed: ${categoriesRes.error.code ?? 'ERR'}`
      );
    }

    const walletMap = new Map(
      userWallets.map((w) => [
        String(w.id),
        w.is_archived ? `${String(w.name)} (Diarsipkan)` : String(w.name),
      ])
    );
    const categoryMap = new Map(
      (categoriesRes.data ?? []).map((c) => [String(c.id), String(c.name)])
    );

    const rawAll: Array<Record<string, unknown>> = [];
    let offset = 0;

    while (rawAll.length < MAX_EXPORT_ROWS) {
      const remaining = MAX_EXPORT_ROWS - rawAll.length;
      const batchLimit = Math.min(BATCH_SIZE, remaining);
      const { data, error } = await this.supabase
        .from('transactions')
        .select(
          'id, wallet_id, category_id, type, amount, signed_delta, description, transaction_date, created_at'
        )
        .eq('user_id', userId)
        .is('deleted_at', null)
        .gte('transaction_date', range.startIso)
        .lt('transaction_date', range.endExclusiveIso)
        .order('transaction_date', { ascending: true })
        .order('created_at', { ascending: true })
        .range(offset, offset + batchLimit - 1);

      if (error) {
        throw new Error(
          `Supabase exportTransactionsForCsv failed: ${error.code ?? 'ERR'}`
        );
      }

      const batch = (data ?? []) as Array<Record<string, unknown>>;
      rawAll.push(...batch);

      if (batch.length < batchLimit) {
        break;
      }
      offset += batch.length;
    }

    const rows = rawAll.map((row) => {
      const walletId = String(row.wallet_id);
      const categoryId = row.category_id ? String(row.category_id) : null;
      const type = row.type as
        | 'income'
        | 'expense'
        | 'transfer'
        | 'adjustment'
        | 'talangan'
        | 'pelunasan';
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

      return {
        id: String(row.id),
        walletId,
        walletName: walletMap.get(walletId) ?? 'Dompet',
        categoryName:
          (categoryId ? categoryMap.get(categoryId) : undefined) ?? fallbackCat,
        type,
        amount: Number(row.amount ?? 0),
        signedDelta:
          row.signed_delta !== null && row.signed_delta !== undefined
            ? Number(row.signed_delta)
            : null,
        description: String(row.description ?? ''),
        transactionDate: String(row.transaction_date),
      };
    });

    return { rows };
  }

  async queryFinancialData(
    userId: string,
    params: {
      period?: 'today' | 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'custom';
      start_date?: string;
      end_date?: string;
      category_name?: string;
      wallet_name?: string;
      search_keyword?: string;
      limit?: number;
    }
  ): Promise<FinancialQuerySummary> {
    const { startIso, endExclusiveIso, periodLabel } = computeWibQueryRange(params);

    const buildQuery = () =>
      this.supabase
        .from('transactions')
        .select('id, type, amount, description, transaction_date, wallet_id, category_id')
        .eq('user_id', userId)
        .is('deleted_at', null)
        .gte('transaction_date', startIso)
        .lt('transaction_date', endExclusiveIso)
        .order('transaction_date', { ascending: false });

    const BATCH_SIZE = 1000;
    const MAX_QUERY_ROWS = 5000;
    const rawRows: unknown[] = [];

    const firstProbe = buildQuery() as unknown as {
      range?: (from: number, to: number) => Promise<{ data: unknown[] | null; error: { code?: string } | null }>;
      limit?: (n: number) => Promise<{ data: unknown[] | null; error: { code?: string } | null }>;
    };

    if (typeof firstProbe.range === 'function') {
      let offset = 0;
      while (rawRows.length < MAX_QUERY_ROWS) {
        const batchLimit = Math.min(BATCH_SIZE, MAX_QUERY_ROWS - rawRows.length);
        const q = (offset === 0 ? firstProbe : buildQuery()) as unknown as {
          range: (from: number, to: number) => Promise<{ data: unknown[] | null; error: { code?: string } | null }>;
        };
        const { data, error } = await q.range(offset, offset + batchLimit - 1);
        if (error) {
          throw new Error(`Supabase queryFinancialData failed: ${error.code ?? 'ERR'}`);
        }
        const batch = data ?? [];
        rawRows.push(...batch);
        if (batch.length < batchLimit) break;
        offset += batch.length;
      }
    } else if (typeof firstProbe.limit === 'function') {
      const { data, error } = await firstProbe.limit(MAX_QUERY_ROWS);
      if (error) {
        throw new Error(`Supabase queryFinancialData failed: ${error.code ?? 'ERR'}`);
      }
      rawRows.push(...(data ?? []));
    }

    const [walletsMap, categoriesMap] = await this.loadLookupMaps(userId, true);

    const normalizedRows: FinancialQueryRow[] = (rawRows as unknown as Array<{
      id: string;
      type: string;
      amount: number;
      description: string;
      transaction_date: string;
      wallet_id?: string | null;
      category_id?: string | null;
      wallet?: { name: string; slug: string } | { name: string; slug: string }[];
      category?: { name: string; slug: string; icon: string } | { name: string; slug: string; icon: string }[];
    }>).map((r) => {
      const embeddedW = Array.isArray(r.wallet) ? r.wallet[0] : r.wallet;
      const embeddedC = Array.isArray(r.category) ? r.category[0] : r.category;
      const mappedW = r.wallet_id ? walletsMap.get(String(r.wallet_id)) : undefined;
      const mappedC = r.category_id ? categoriesMap.get(String(r.category_id)) : undefined;
      return {
        id: r.id,
        type: r.type,
        amount: Number(r.amount),
        description: r.description,
        transaction_date: r.transaction_date,
        wallet_name: mappedW?.name ?? embeddedW?.name ?? '-',
        wallet_slug: mappedW?.slug ?? embeddedW?.slug ?? '-',
        category_name: mappedC?.name ?? embeddedC?.name ?? 'Lainnya',
        category_slug: mappedC?.slug ?? embeddedC?.slug ?? 'lainnya',
        category_icon: mappedC?.icon ?? embeddedC?.icon ?? '📌',
      };
    });

    return aggregateFinancialRows(normalizedRows, {
      periodLabel,
      startIso,
      endIso: endExclusiveIso,
      categoryFilter: params.category_name,
      walletFilter: params.wallet_name,
      keywordFilter: params.search_keyword,
      limit: params.limit ?? 10,
    });
  }

  private async loadLookupMaps(
    userId: string,
    strict: boolean = false
  ): Promise<[
    Map<string, { name: string; slug: string }>,
    Map<string, { name: string; slug: string; icon: string }>
  ]> {
    const walletsMap = new Map<string, { name: string; slug: string }>();
    const categoriesMap = new Map<string, { name: string; slug: string; icon: string }>();
    if (!this.supabase || typeof this.supabase.from !== 'function') {
      return [walletsMap, categoriesMap];
    }

    const [walletsRes, categoriesRes] = await Promise.all([
      (async () => {
        try {
          return await this.supabase
            .from('wallets')
            .select('id, name, slug')
            .eq('user_id', userId);
        } catch (err) {
          if (strict) throw err;
          console.warn('[financial-query] wallets lookup failed:', err);
          return { data: null, error: null };
        }
      })(),
      (async () => {
        try {
          return await this.supabase
            .from('categories')
            .select('id, name, slug, icon')
            .or(`user_id.eq.${userId},user_id.is.null`);
        } catch (err) {
          if (strict) throw err;
          console.warn('[financial-query] categories lookup failed:', err);
          return { data: null, error: null };
        }
      })(),
    ]);

    if (strict && walletsRes?.error) {
      throw new Error(
        `Supabase lookup wallets failed: ${walletsRes.error.code ?? 'ERR'}`
      );
    }
    if (strict && categoriesRes?.error) {
      throw new Error(
        `Supabase lookup categories failed: ${categoriesRes.error.code ?? 'ERR'}`
      );
    }

    if (Array.isArray(walletsRes?.data)) {
      for (const w of walletsRes.data as Array<{ id?: string; name?: string; slug?: string }>) {
        if (w?.id) {
          walletsMap.set(String(w.id), {
            name: String(w.name ?? '-'),
            slug: String(w.slug ?? '-'),
          });
        }
      }
    }
    if (Array.isArray(categoriesRes?.data)) {
      for (const c of categoriesRes.data as Array<{
        id?: string;
        name?: string;
        slug?: string;
        icon?: string;
      }>) {
        if (c?.id) {
          categoriesMap.set(String(c.id), {
            name: String(c.name ?? 'Lainnya'),
            slug: String(c.slug ?? 'lainnya'),
            icon: String(c.icon ?? '📌'),
          });
        }
      }
    }

    return [walletsMap, categoriesMap];
  }

  /**
   * Fetches up to `limit` most recent non-deleted expense/income transactions within `lookbackHours`
   * for AI prompt context and atomic correction matching. Uses flat selects to avoid PostgREST FK
   * embedding ambiguity (`transactions -> wallets`). Fails open (`[]`) on minimal test mocks.
   */
  async getRecentTransactionsForContext(
    userId: string,
    limit: number = 8,
    lookbackHours: number = 24
  ): Promise<RecentContextTransactionItem[]> {
    if (!this.supabase || typeof this.supabase.from !== 'function') {
      return [];
    }

    const cutoffIso = new Date(
      Date.now() - Math.max(1, lookbackHours) * 60 * 60 * 1000
    ).toISOString();

    try {
      const [{ data, error }, [walletsMap, categoriesMap]] = await Promise.all([
        this.supabase
          .from('transactions')
          .select(
            'id, type, description, amount, wallet_id, category_id, transaction_date, created_at'
          )
          .eq('user_id', userId)
          .in('type', ['expense', 'income'])
          .is('deleted_at', null)
          .gte('created_at', cutoffIso)
          .order('created_at', { ascending: false })
          .limit(limit),
        this.loadLookupMaps(userId),
      ]);

      if (error || !Array.isArray(data)) return [];

      return (
        data as unknown as Array<{
          id: string;
          type: 'expense' | 'income';
          description: string;
          amount: number;
          wallet_id: string;
          category_id: string | null;
          transaction_date: string;
          created_at: string;
          wallet?: { name?: string } | Array<{ name?: string }> | null;
          category?: { name?: string } | Array<{ name?: string }> | null;
        }>
      ).map((r) => {
        const wEmbedded = Array.isArray(r.wallet) ? r.wallet[0] : r.wallet;
        const cEmbedded = Array.isArray(r.category) ? r.category[0] : r.category;
        const wMapped = r.wallet_id ? walletsMap.get(String(r.wallet_id)) : undefined;
        const cMapped = r.category_id ? categoriesMap.get(String(r.category_id)) : undefined;
        return {
          id: String(r.id),
          type: r.type,
          description: String(r.description ?? ''),
          amount: Number(r.amount ?? 0),
          walletId: String(r.wallet_id ?? ''),
          walletName: String(wMapped?.name ?? wEmbedded?.name ?? '-'),
          categoryId: r.category_id ? String(r.category_id) : null,
          categoryName: String(cMapped?.name ?? cEmbedded?.name ?? 'Lainnya'),
          transactionDate: String(r.transaction_date ?? r.created_at),
          createdAt: String(r.created_at ?? r.transaction_date),
        };
      });
    } catch {
      return [];
    }
  }
}
