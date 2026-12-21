import type { SupabaseClient } from '@supabase/supabase-js';
import { computeSha256Hex } from './idempotencyService';

export interface SyncStateResponse {
  financeVersion: string;
  chatVersion: string;
  settingsVersion: string;
}

interface QueryResultLike<T = unknown> {
  data: T[] | T | null;
  count?: number | null;
  error: { code?: string; message?: string } | null;
}

function sortRowsById(rows: unknown[]): unknown[] {
  return [...rows].sort((a, b) => {
    const idA = String((a as { id?: unknown } | null)?.id ?? '');
    const idB = String((b as { id?: unknown } | null)?.id ?? '');
    return idA.localeCompare(idB);
  });
}

function extractRows(res: QueryResultLike): unknown[] {
  if (Array.isArray(res.data)) return res.data;
  return res.data ? [res.data] : [];
}

function assertNoError(label: string, res: QueryResultLike): void {
  if (res.error) {
    throw new Error(`Sync state query failed (${label}): ${res.error.code ?? 'ERR'}`);
  }
}

async function digestDomain(domain: string, payload: unknown): Promise<string> {
  const hex = await computeSha256Hex(`${domain}:${JSON.stringify(payload)}`);
  return `v1_${hex.slice(0, 24)}`;
}

/**
 * Computes opaque, deterministic SHA-256 sync fingerprints for finance, chat, and settings
 * directly from existing Supabase tables (zero DB migration, zero private data returned).
 */
export async function computeSyncState(
  supabase: SupabaseClient,
  userId: string
): Promise<SyncStateResponse> {
  const [
    walletsRes,
    txActiveCountRes,
    txTotalCountRes,
    txRecentRes,
    debtsRes,
    debtPaymentsRes,
    receivablesRes,
    budgetsRes,
    recurringBillsRes,
    recurringPaymentsRes,
    reconciliationsRes,
    chatMessagesRes,
    pendingReceiptsRes,
    pendingAdjustmentsRes,
    userPrefsRes,
    categoriesRes,
  ] = await Promise.all([
    supabase
      .from('wallets')
      .select('id, name, type, current_balance, is_archived, is_emergency_fund, last_reconciled_at')
      .eq('user_id', userId),
    supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .is('deleted_at', null),
    supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
    supabase
      .from('transactions')
      .select('id, amount, type, wallet_id, category_id, description, transaction_date, deleted_at, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(50),
    supabase
      .from('debts')
      .select('id, direction, status, total_amount, paid_amount, due_date, updated_at')
      .eq('user_id', userId),
    supabase
      .from('debt_payments')
      .select('id, amount, paid_at', { count: 'exact' })
      .eq('user_id', userId)
      .order('paid_at', { ascending: false })
      .limit(1),
    supabase
      .from('receivables')
      .select('id, status, total_amount, paid_amount, settled_at')
      .eq('user_id', userId),
    supabase
      .from('category_budgets')
      .select('id, category, monthly_limit, updated_at')
      .eq('user_id', userId),
    supabase
      .from('recurring_bills')
      .select('id, amount, is_active, next_due_date, updated_at, default_wallet_id, category_id')
      .eq('user_id', userId),
    supabase
      .from('recurring_bill_payments')
      .select('id, amount_paid, paid_date, created_at', { count: 'exact' })
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1),
    supabase
      .from('wallet_reconciliations')
      .select('id, reconciled_at, delta', { count: 'exact' })
      .eq('user_id', userId)
      .order('reconciled_at', { ascending: false })
      .limit(1),
    supabase
      .from('chat_messages')
      .select('id, role, created_at, image_path, image_pruned, tx_meta', { count: 'exact' })
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(30),
    supabase
      .from('pending_receipts')
      .select('id, status, updated_at, amount')
      .eq('user_id', userId)
      .in('status', ['pending', 'awaiting_split', 'split_ready']),
    supabase
      .from('pending_balance_adjustments')
      .select('id, status, created_at')
      .eq('user_id', userId)
      .eq('status', 'pending'),
    supabase
      .from('users')
      .select('default_wallet_id, payment_accounts, emergency_fund_target_months')
      .eq('id', userId)
      .maybeSingle(),
    supabase
      .from('categories')
      .select('id, name, icon, type')
      .eq('user_id', userId),
  ]);

  assertNoError('wallets', walletsRes);
  assertNoError('transactions_active_count', txActiveCountRes);
  assertNoError('transactions_total_count', txTotalCountRes);
  assertNoError('transactions_recent', txRecentRes);
  assertNoError('debts', debtsRes);
  assertNoError('debt_payments', debtPaymentsRes);
  assertNoError('receivables', receivablesRes);
  assertNoError('category_budgets', budgetsRes);
  assertNoError('recurring_bills', recurringBillsRes);
  assertNoError('recurring_bill_payments', recurringPaymentsRes);
  assertNoError('wallet_reconciliations', reconciliationsRes);
  assertNoError('chat_messages', chatMessagesRes);
  assertNoError('pending_receipts', pendingReceiptsRes);
  assertNoError('pending_balance_adjustments', pendingAdjustmentsRes);
  assertNoError('users', userPrefsRes);
  assertNoError('categories', categoriesRes);

  const wallets = sortRowsById(extractRows(walletsRes)) as Array<{
    id?: string;
    name?: string;
    type?: string;
    is_archived?: boolean;
    is_emergency_fund?: boolean;
  }>;
  const categories = sortRowsById(extractRows(categoriesRes));
  const userPrefs = (userPrefsRes.data ?? null) as {
    default_wallet_id?: string | null;
    payment_accounts?: unknown;
    emergency_fund_target_months?: number | null;
  } | null;

  const walletMeta = wallets.map((w) => ({
    id: w.id ?? '',
    name: w.name ?? '',
    type: w.type ?? '',
    is_archived: Boolean(w.is_archived),
    is_emergency_fund: Boolean(w.is_emergency_fund),
  }));

  const [financeVersion, chatVersion, settingsVersion] = await Promise.all([
    digestDomain('finance', {
      wallets,
      txActiveCount: txActiveCountRes.count ?? 0,
      txTotalCount: txTotalCountRes.count ?? 0,
      txRecent: extractRows(txRecentRes),
      debts: sortRowsById(extractRows(debtsRes)),
      debtPaymentsCount: debtPaymentsRes.count ?? 0,
      debtPaymentsLatest: extractRows(debtPaymentsRes),
      receivables: sortRowsById(extractRows(receivablesRes)),
      budgets: sortRowsById(extractRows(budgetsRes)),
      recurringBills: sortRowsById(extractRows(recurringBillsRes)),
      recurringPaymentsCount: recurringPaymentsRes.count ?? 0,
      recurringPaymentsLatest: extractRows(recurringPaymentsRes),
      reconciliationsCount: reconciliationsRes.count ?? 0,
      reconciliationsLatest: extractRows(reconciliationsRes),
      defaultWalletId: userPrefs?.default_wallet_id ?? null,
      emergencyFundTargetMonths: userPrefs?.emergency_fund_target_months ?? null,
      categories,
    }),
    digestDomain('chat', {
      chatCount: chatMessagesRes.count ?? 0,
      chatRecent: extractRows(chatMessagesRes),
      pendingReceipts: sortRowsById(extractRows(pendingReceiptsRes)),
      pendingAdjustments: sortRowsById(extractRows(pendingAdjustmentsRes)),
    }),
    digestDomain('settings', {
      defaultWalletId: userPrefs?.default_wallet_id ?? null,
      paymentAccounts: userPrefs?.payment_accounts ?? [],
      emergencyFundTargetMonths: userPrefs?.emergency_fund_target_months ?? null,
      walletMeta,
      categories,
    }),
  ]);

  return {
    financeVersion,
    chatVersion,
    settingsVersion,
  };
}
