import type { SupabaseClient } from '@supabase/supabase-js';
import { formatWibDateAndTime } from '../../utils/wibDate';

export const NEAR_DUPLICATE_WINDOW_SECONDS = 120;

export interface ExistingDuplicateTransaction {
  id: string;
  amount: number;
  description: string;
  walletName: string;
  createdAtWib: string;
}

export function normalizeDuplicateDescription(raw: string): string {
  return raw.toLowerCase().replace(/\s+/g, ' ').trim();
}

function descriptionsAreNearDuplicate(a: string, b: string): boolean {
  const normA = normalizeDuplicateDescription(a);
  const normB = normalizeDuplicateDescription(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.includes(normB) || normB.includes(normA)) {
    const shorter = Math.min(normA.length, normB.length);
    const longer = Math.max(normA.length, normB.length);
    if (shorter >= 4 && shorter / longer >= 0.65) return true;
  }
  return false;
}

/**
 * Checks if the user recorded a near-identical transaction within the last 120 seconds
 * STRICTLY BEFORE `requestStartedAtIso` (so multiple identical items inside one batch request
 * never trigger false positives against each other).
 */
export async function findRecentDuplicateTransaction(params: {
  supabase: SupabaseClient | null | undefined;
  userId: string;
  type: 'expense' | 'income';
  amount: number;
  walletId: string;
  walletNameFallback?: string;
  description: string;
  categoryId?: string | null;
  requestStartedAtIso: string;
  windowSeconds?: number;
  ignoreWalletFilter?: boolean;
}): Promise<ExistingDuplicateTransaction | null> {
  const {
    supabase,
    userId,
    type,
    amount,
    walletId,
    walletNameFallback = 'Dompet',
    description,
    categoryId = null,
    requestStartedAtIso,
    windowSeconds = NEAR_DUPLICATE_WINDOW_SECONDS,
    ignoreWalletFilter = false,
  } = params;

  if (!supabase || typeof supabase.from !== 'function') return null;

  const refMs = Date.parse(requestStartedAtIso);
  if (Number.isNaN(refMs)) return null;
  const windowStartIso = new Date(refMs - windowSeconds * 1000).toISOString();

  try {
    let query = supabase
      .from('transactions')
      .select('id, amount, description, wallet_id, category_id, created_at')
      .eq('user_id', userId)
      .eq('type', type)
      .eq('amount', amount);

    if (!ignoreWalletFilter) {
      query = query.eq('wallet_id', walletId);
    }

    const { data, error } = await query
      .is('deleted_at', null)
      .gte('created_at', windowStartIso)
      .lt('created_at', requestStartedAtIso)
      .order('created_at', { ascending: false })
      .limit(5);
    if (error || !Array.isArray(data) || data.length === 0) return null;

    const rows = data as Array<{
      id: string;
      amount: number;
      description: string;
      wallet_id?: string | null;
      category_id?: string | null;
      created_at: string;
      wallets?: { name?: string } | Array<{ name?: string }> | null;
    }>;

    const normInputDesc = normalizeDuplicateDescription(description);

    for (const row of rows) {
      const normRowDesc = normalizeDuplicateDescription(row.description ?? '');
      const exactDescMatch = Boolean(normInputDesc && normInputDesc === normRowDesc);
      const sameCategoryNearDesc =
        Boolean(categoryId && row.category_id && categoryId === row.category_id) &&
        descriptionsAreNearDuplicate(normInputDesc, normRowDesc);

      if (exactDescMatch || sameCategoryNearDesc) {
        const walletJoined = Array.isArray(row.wallets)
          ? row.wallets[0]
          : row.wallets;
        let resolvedWalletName = walletJoined?.name;
        if (!resolvedWalletName && row.wallet_id) {
          const wRes = await Promise.resolve(
            supabase
              .from('wallets')
              .select('name')
              .eq('id', row.wallet_id)
              .eq('user_id', userId)
              .maybeSingle()
          ).catch(() => null);
          resolvedWalletName = (wRes?.data as { name?: string } | null)?.name;
        }
        const { date, time } = formatWibDateAndTime(row.created_at);
        const createdAtWib = date && time ? `${date} ${time} WIB` : row.created_at;
        return {
          id: row.id,
          amount: Number(row.amount),
          description: row.description,
          walletName: resolvedWalletName ?? walletNameFallback,
          createdAtWib,
        };
      }
    }
  } catch {
    // Fail-open if a minimal unit-test mock doesn't stub `transactions` duplicate query
    return null;
  }

  return null;
}
