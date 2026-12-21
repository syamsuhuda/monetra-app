import type { SupabaseClient } from '@supabase/supabase-js';
import { computeSha256Hex } from './idempotencyService';

export interface SyncStateResponse {
  financeVersion: string;
  chatVersion: string;
  settingsVersion: string;
}

interface RawSyncStatePayload {
  wallets?: unknown[];
  txActiveCount?: number | null;
  txTotalCount?: number | null;
  txMaxUpdatedAt?: string | null;
  txMaxDeletedAt?: string | null;
  txRecent?: unknown[];
  debts?: unknown[];
  debtPaymentsCount?: number | null;
  debtPaymentsLatest?: unknown[];
  receivables?: unknown[];
  budgets?: unknown[];
  recurringBills?: unknown[];
  recurringPaymentsCount?: number | null;
  recurringPaymentsLatest?: unknown[];
  reconciliationsCount?: number | null;
  reconciliationsLatest?: unknown[];
  chatCount?: number | null;
  chatRecent?: unknown[];
  pendingReceipts?: unknown[];
  pendingAdjustments?: unknown[];
  userPrefs?: {
    default_wallet_id?: string | null;
    payment_accounts?: unknown;
    emergency_fund_target_months?: number | null;
  } | null;
  categories?: unknown[];
}

function sortRowsById(rows: unknown): unknown[] {
  if (!Array.isArray(rows)) return [];
  return [...rows].sort((a, b) => {
    const idA = String((a as { id?: unknown } | null)?.id ?? '');
    const idB = String((b as { id?: unknown } | null)?.id ?? '');
    return idA.localeCompare(idB);
  });
}

function asArray(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

async function digestDomain(domain: string, payload: unknown): Promise<string> {
  const hex = await computeSha256Hex(`${domain}:${JSON.stringify(payload)}`);
  return `v1_${hex.slice(0, 24)}`;
}

/**
 * Computes opaque, deterministic SHA-256 sync fingerprints for finance, chat, and settings
 * using a single read-only PostgreSQL RPC (`get_user_sync_state`).
 * Fail-closed: throws when the RPC fails or returns an invalid payload.
 */
export async function computeSyncState(
  supabase: SupabaseClient,
  userId: string
): Promise<SyncStateResponse> {
  if (!supabase || typeof supabase.rpc !== 'function') {
    throw new Error('Sync state RPC unavailable');
  }

  const { data, error } = await supabase.rpc('get_user_sync_state', {
    p_user_id: userId,
  });

  if (error) {
    throw new Error(`Sync state RPC failed: ${error.code ?? 'ERR'}`);
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Sync state RPC returned empty or invalid payload');
  }

  const raw = data as RawSyncStatePayload;
  const wallets = sortRowsById(raw.wallets) as Array<{
    id?: string;
    name?: string;
    type?: string;
    is_archived?: boolean;
    is_emergency_fund?: boolean;
  }>;
  const categories = sortRowsById(raw.categories);
  const userPrefs = raw.userPrefs ?? null;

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
      txActiveCount: Number(raw.txActiveCount ?? 0),
      txTotalCount: Number(raw.txTotalCount ?? 0),
      txMaxUpdatedAt: raw.txMaxUpdatedAt ?? null,
      txMaxDeletedAt: raw.txMaxDeletedAt ?? null,
      txRecent: asArray(raw.txRecent),
      debts: sortRowsById(raw.debts),
      debtPaymentsCount: Number(raw.debtPaymentsCount ?? 0),
      debtPaymentsLatest: asArray(raw.debtPaymentsLatest),
      receivables: sortRowsById(raw.receivables),
      budgets: sortRowsById(raw.budgets),
      recurringBills: sortRowsById(raw.recurringBills),
      recurringPaymentsCount: Number(raw.recurringPaymentsCount ?? 0),
      recurringPaymentsLatest: asArray(raw.recurringPaymentsLatest),
      reconciliationsCount: Number(raw.reconciliationsCount ?? 0),
      reconciliationsLatest: asArray(raw.reconciliationsLatest),
      defaultWalletId: userPrefs?.default_wallet_id ?? null,
      emergencyFundTargetMonths: userPrefs?.emergency_fund_target_months ?? null,
      categories,
    }),
    digestDomain('chat', {
      chatCount: Number(raw.chatCount ?? 0),
      chatRecent: asArray(raw.chatRecent),
      pendingReceipts: sortRowsById(raw.pendingReceipts),
      pendingAdjustments: sortRowsById(raw.pendingAdjustments),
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