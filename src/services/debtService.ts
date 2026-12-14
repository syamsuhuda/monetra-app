import type { SupabaseClient } from '@supabase/supabase-js';
import {
  InsufficientBalanceError,
  WalletArchivedError,
  isWalletArchivedError,
  parseInsufficientBalanceError,
} from '../lib/insufficientBalance';
import { getCurrentWibDate } from '../utils/wibDate';

export type DebtDirection = 'payable' | 'receivable';
export type DebtStatus = 'unpaid' | 'partial' | 'paid';

export interface DebtPaymentItem {
  id: string;
  debtId: string;
  walletId: string;
  walletName: string;
  amount: number;
  note: string | null;
  paidAt: string;
}

export interface DebtItem {
  id: string;
  direction: DebtDirection;
  counterpartyName: string;
  totalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  dueDate: string | null;
  lastRemindedDate: string | null;
  note: string | null;
  status: DebtStatus;
  sourceWalletId: string | null;
  affectsWallet: boolean;
  createdAt: string;
  updatedAt: string;
  payments: DebtPaymentItem[];
}

export interface DebtUpdatedWallet {
  id: string;
  name: string;
  balance: number;
}

export interface DebtListResponse {
  debts: DebtItem[];
  summary: {
    totalPayableRemaining: number;
    totalReceivableRemaining: number;
    activePayableCount: number;
    activeReceivableCount: number;
  };
}

export interface DebtReminderItem {
  id: string;
  counterpartyName: string;
  totalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  dueDate: string | null;
  lastRemindedDate: string | null;
  note: string | null;
  status: DebtStatus;
  daysOverdue?: number;
  daysUntilDue?: number;
}

export interface DebtRemindersResponse {
  todayWib: string;
  urgentCount: number;
  totalPayableRemaining: number;
  needsDailyChatReminder: boolean;
  overdue: DebtReminderItem[];
  dueSoon: DebtReminderItem[];
  upcoming: DebtReminderItem[];
}

function addDaysToYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function diffYmdDays(laterYmd: string, earlierYmd: string): number {
  const [y1, m1, d1] = laterYmd.split('-').map((n) => Number.parseInt(n, 10));
  const [y2, m2, d2] = earlierYmd.split('-').map((n) => Number.parseInt(n, 10));
  const ms1 = Date.UTC(y1, m1 - 1, d1);
  const ms2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((ms1 - ms2) / (24 * 60 * 60 * 1000));
}

function mapDebtRow(
  row: Record<string, unknown>,
  payments: DebtPaymentItem[]
): DebtItem {
  const totalAmount = Number(row.total_amount ?? 0);
  const paidAmount = Number(row.paid_amount ?? 0);
  return {
    id: String(row.id),
    direction: (row.direction as DebtDirection) ?? 'receivable',
    counterpartyName: String(row.counterparty_name ?? ''),
    totalAmount,
    paidAmount,
    remainingAmount: Math.max(0, totalAmount - paidAmount),
    dueDate: row.due_date ? String(row.due_date) : null,
    lastRemindedDate: row.last_reminded_date
      ? String(row.last_reminded_date)
      : null,
    note: row.note ? String(row.note) : null,
    status: (row.status as DebtStatus) ?? 'unpaid',
    sourceWalletId: row.source_wallet_id ? String(row.source_wallet_id) : null,
    affectsWallet: Boolean(row.affects_wallet),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    payments,
  };
}

export async function listDebts(
  supabase: SupabaseClient,
  userId: string,
  options: {
    direction?: 'all' | DebtDirection;
    status?: 'active' | 'paid' | 'all';
  } = {}
): Promise<DebtListResponse> {
  const [debtsRes, paymentsRes, walletsRes] = await Promise.all([
    supabase
      .from('debts')
      .select('*')
      .eq('user_id', userId)
      .order('due_date', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: false }),
    supabase
      .from('debt_payments')
      .select('id, debt_id, wallet_id, amount, note, paid_at')
      .eq('user_id', userId)
      .order('paid_at', { ascending: false }),
    supabase
      .from('wallets')
      .select('id, name')
      .eq('user_id', userId),
  ]);

  if (debtsRes.error) {
    console.error('[supabase] listDebts failed:', debtsRes.error);
    throw new Error(`Supabase listDebts failed: ${debtsRes.error.code ?? 'ERR'}`);
  }
  if (paymentsRes.error) {
    console.error('[supabase] listDebts payments failed:', paymentsRes.error);
    throw new Error(`Supabase listDebts payments failed: ${paymentsRes.error.code ?? 'ERR'}`);
  }
  if (walletsRes.error) {
    console.error('[supabase] listDebts wallets failed:', walletsRes.error);
    throw new Error(`Supabase listDebts wallets failed: ${walletsRes.error.code ?? 'ERR'}`);
  }

  const walletMap = new Map(
    (walletsRes.data ?? []).map((w) => [String(w.id), String(w.name)])
  );

  const paymentsByDebt = new Map<string, DebtPaymentItem[]>();
  for (const p of (paymentsRes.data ?? []) as Array<Record<string, unknown>>) {
    const debtId = String(p.debt_id);
    const walletId = String(p.wallet_id);
    const list = paymentsByDebt.get(debtId) ?? [];
    list.push({
      id: String(p.id),
      debtId,
      walletId,
      walletName: walletMap.get(walletId) ?? 'Dompet',
      amount: Number(p.amount ?? 0),
      note: p.note ? String(p.note) : null,
      paidAt: String(p.paid_at),
    });
    paymentsByDebt.set(debtId, list);
  }

  const allMapped = ((debtsRes.data ?? []) as Array<Record<string, unknown>>).map(
    (row) => mapDebtRow(row, paymentsByDebt.get(String(row.id)) ?? [])
  );

  let totalPayableRemaining = 0;
  let totalReceivableRemaining = 0;
  let activePayableCount = 0;
  let activeReceivableCount = 0;

  for (const d of allMapped) {
    if (d.status === 'paid') continue;
    if (d.direction === 'payable') {
      totalPayableRemaining += d.remainingAmount;
      activePayableCount += 1;
    } else {
      totalReceivableRemaining += d.remainingAmount;
      activeReceivableCount += 1;
    }
  }

  const dirFilter = options.direction ?? 'all';
  const statusFilter = options.status ?? 'active';

  const filtered = allMapped.filter((d) => {
    if (dirFilter !== 'all' && d.direction !== dirFilter) return false;
    if (statusFilter === 'active' && d.status === 'paid') return false;
    if (statusFilter === 'paid' && d.status !== 'paid') return false;
    return true;
  });

  return {
    debts: filtered,
    summary: {
      totalPayableRemaining,
      totalReceivableRemaining,
      activePayableCount,
      activeReceivableCount,
    },
  };
}

export async function createDebt(
  supabase: SupabaseClient,
  userId: string,
  input: {
    direction: DebtDirection;
    counterpartyName: string;
    totalAmount: number;
    dueDate?: string | null;
    note?: string | null;
    affectsWallet?: boolean;
    walletId?: string | null;
    idempotencyKey?: string | null;
  }
): Promise<{ debt: DebtItem; updatedWallet: DebtUpdatedWallet | null }> {
  const affectsWallet = Boolean(input.affectsWallet);
  if (affectsWallet && (!input.walletId || !input.walletId.trim())) {
    throw new Error('WALLET_REQUIRED');
  }

  const rpcPayload: Record<string, unknown> = {
    p_user_id: userId,
    p_direction: input.direction,
    p_counterparty_name: input.counterpartyName.trim(),
    p_total_amount: input.totalAmount,
    p_due_date: input.dueDate ?? null,
    p_note: input.note?.trim() || null,
    p_affects_wallet: affectsWallet,
    p_source_wallet_id: affectsWallet ? input.walletId : null,
  };
  if (input.idempotencyKey !== undefined) {
    rpcPayload.p_idempotency_key = input.idempotencyKey ?? null;
  }

  const { data, error } = await supabase.rpc('create_debt_atomic', rpcPayload);

  if (error || !data) {
    const insufficient = parseInsufficientBalanceError(error, 'debt');
    if (insufficient) throw insufficient;
    if (isWalletArchivedError(error)) throw new WalletArchivedError();
    const msg = error?.message ?? '';
    if (msg.includes('WALLET_REQUIRED')) throw new Error('WALLET_REQUIRED');
    if (msg.includes('WALLET_NOT_FOUND')) throw new Error('WALLET_NOT_FOUND');
    if (msg.includes('INVALID_AMOUNT')) throw new Error('INVALID_AMOUNT');
    if (msg.includes('INVALID_DIRECTION')) throw new Error('INVALID_DIRECTION');
    if (msg.includes('INVALID_COUNTERPARTY')) throw new Error('INVALID_COUNTERPARTY');
    console.error('[supabase] create_debt_atomic failed:', error);
    throw new Error(`Supabase create_debt_atomic failed: ${error?.code ?? 'ERR'}`);
  }

  const payload = data as {
    debt: Record<string, unknown>;
    updatedWallet: DebtUpdatedWallet | null;
  };
  return {
    debt: mapDebtRow(payload.debt, []),
    updatedWallet: payload.updatedWallet ?? null,
  };
}

export async function recordDebtPayment(
  supabase: SupabaseClient,
  userId: string,
  input: {
    debtId: string;
    walletId: string;
    amount: number;
    note?: string | null;
    idempotencyKey?: string | null;
  }
): Promise<{
  payment: Record<string, unknown>;
  debt: Record<string, unknown>;
  updatedWalletBalance: number;
  idempotentHit?: boolean;
}> {
  if (!input.walletId || !input.walletId.trim()) {
    throw new Error('WALLET_NOT_FOUND');
  }

  const { data, error } = await supabase.rpc('record_debt_payment_atomic', {
    p_user_id: userId,
    p_debt_id: input.debtId,
    p_wallet_id: input.walletId,
    p_amount: input.amount,
    p_note: input.note ?? null,
    p_idempotency_key: input.idempotencyKey ?? null,
  });

  if (error) {
    const insufficient = parseInsufficientBalanceError(error, 'debt');
    if (insufficient) throw insufficient;
    if (isWalletArchivedError(error)) throw new WalletArchivedError();
    const msg = error.message ?? '';
    if (msg.includes('DEBT_ALREADY_PAID')) throw new Error('DEBT_ALREADY_PAID');
    if (msg.includes('PAYMENT_EXCEEDS_REMAINING')) {
      throw new Error('PAYMENT_EXCEEDS_REMAINING');
    }
    if (msg.includes('DEBT_NOT_FOUND')) throw new Error('DEBT_NOT_FOUND');
    if (msg.includes('WALLET_NOT_FOUND')) throw new Error('WALLET_NOT_FOUND');
    if (msg.includes('INVALID_AMOUNT')) throw new Error('INVALID_AMOUNT');
    console.error('[supabase] record_debt_payment_atomic failed:', error);
    throw new Error(
      `Supabase record_debt_payment_atomic failed: ${error.code ?? 'ERR'}`
    );
  }

  return data as {
    payment: Record<string, unknown>;
    debt: Record<string, unknown>;
    updatedWalletBalance: number;
    idempotentHit?: boolean;
  };
}

export function normalizeCounterpartyName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function cleanCounterpartyQuery(raw: string): string {
  return normalizeCounterpartyName(raw)
    .replace(/^(?:ke|kepada|dari)\s+/i, '')
    .replace(/\s+(?:hutang|utang|pinjaman|piutang|talangan)$/i, '')
    .trim();
}

export interface SettleDebtAllocation {
  debtId: string;
  counterpartyName: string;
  paidAmount: number;
  remainingAfter: number;
  statusAfter: DebtStatus;
}

export type SettleDebtByCounterpartyResult =
  | {
      ok: true;
      direction: DebtDirection;
      counterpartyName: string;
      paidAmount: number;
      walletId: string;
      walletName: string;
      updatedWalletBalance: number;
      remainingTotalAfter: number;
      isFullyPaid: boolean;
      allocations: SettleDebtAllocation[];
    }
  | {
      ok: false;
      code:
        | 'INVALID_COUNTERPARTY'
        | 'INVALID_AMOUNT'
        | 'NOT_FOUND'
        | 'WRONG_DIRECTION'
        | 'AMBIGUOUS_TARGET'
        | 'EXCEEDS_REMAINING';
      message: string;
      remainingAvailable?: number;
      matchedCounterpartyName?: string;
    };

function formatRupiahSimple(n: number): string {
  const abs = Math.abs(Math.round(n));
  const formatted = abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return n < 0 ? `-Rp${formatted}` : `Rp${formatted}`;
}

function matchDebtsByCounterpartyTiered(
  debts: DebtItem[],
  normQuery: string
): DebtItem[] {
  const active = debts.filter((d) => d.status !== 'paid' && d.remainingAmount > 0);

  const exact = active.filter(
    (d) => normalizeCounterpartyName(d.counterpartyName) === normQuery
  );
  if (exact.length > 0) return sortDebtsFifo(exact);

  const prefix = active.filter((d) =>
    normalizeCounterpartyName(d.counterpartyName).startsWith(normQuery)
  );
  if (prefix.length > 0) return sortDebtsFifo(prefix);

  if (normQuery.length < 3) return [];

  const substring = active.filter((d) =>
    normalizeCounterpartyName(d.counterpartyName).includes(normQuery)
  );
  return sortDebtsFifo(substring);
}

function sortDebtsFifo(debts: DebtItem[]): DebtItem[] {
  return [...debts].sort((a, b) => {
    const cCmp = a.createdAt.localeCompare(b.createdAt);
    if (cCmp !== 0) return cCmp;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Unified Single Source of Truth for chat-based partial installments & full settlements
 * against `public.debts` via `recordDebtPayment` (`record_debt_payment_atomic`).
 */
export async function settleDebtByCounterparty(
  supabase: SupabaseClient,
  userId: string,
  input: {
    counterpartyQuery: string;
    direction?: 'all' | DebtDirection;
    amount?: number | null;
    walletId: string;
    walletName: string;
    note?: string | null;
    idempotencyKey?: string | null;
  }
): Promise<SettleDebtByCounterpartyResult> {
  const normQuery = cleanCounterpartyQuery(input.counterpartyQuery);
  if (!normQuery) {
    return {
      ok: false,
      code: 'INVALID_COUNTERPARTY',
      message: 'Nama pihak pinjaman tidak boleh kosong, Bos.',
    };
  }

  if (
    input.amount !== undefined &&
    input.amount !== null &&
    (!Number.isFinite(input.amount) || Math.round(input.amount) <= 0)
  ) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: 'Nominal pembayaran harus lebih dari Rp0, Bos.',
    };
  }

  const allActive = await listDebts(supabase, userId, {
    direction: 'all',
    status: 'active',
  });
  const activeDebts = allActive.debts.filter(
    (d) => d.status !== 'paid' && d.remainingAmount > 0
  );

  const requestedDir = input.direction ?? 'all';
  const candidatePool =
    requestedDir === 'all'
      ? activeDebts
      : activeDebts.filter((d) => d.direction === requestedDir);

  const matched = matchDebtsByCounterpartyTiered(candidatePool, normQuery);

  if (matched.length === 0) {
    // Check opposite direction so we can give a clear, actionable explanation
    if (requestedDir !== 'all') {
      const oppositeDir: DebtDirection =
        requestedDir === 'receivable' ? 'payable' : 'receivable';
      const oppositePool = activeDebts.filter((d) => d.direction === oppositeDir);
      const oppositeMatch = matchDebtsByCounterpartyTiered(oppositePool, normQuery);
      if (oppositeMatch.length > 0) {
        const totalOpp = oppositeMatch.reduce((s, d) => s + d.remainingAmount, 0);
        const targetLabel =
          requestedDir === 'receivable'
            ? 'piutang (Dipinjam Teman)'
            : 'utang (Utangku)';
        const oppLabel =
          oppositeDir === 'receivable'
            ? 'piutang (Dipinjam Teman)'
            : 'utang (Utangku)';
        return {
          ok: false,
          code: 'WRONG_DIRECTION',
          matchedCounterpartyName: oppositeMatch[0].counterpartyName,
          remainingAvailable: totalOpp,
          message: `Tidak ada ${targetLabel} aktif atas nama "${input.counterpartyQuery}", tapi ada catatan ${oppLabel} untuk ${oppositeMatch[0].counterpartyName} sebesar ${formatRupiahSimple(totalOpp)}.`,
        };
      }
    }

    const activeSummary = activeDebts
      .slice(0, 5)
      .map(
        (d) =>
          `${d.counterpartyName} (${d.direction === 'receivable' ? 'Dipinjam Teman' : 'Utangku'} ${formatRupiahSimple(d.remainingAmount)})`
      )
      .join(', ');

    const dirText =
      requestedDir === 'receivable'
        ? 'piutang (Dipinjam Teman)'
        : requestedDir === 'payable'
          ? 'utang (Utangku)'
          : 'pinjaman';

    return {
      ok: false,
      code: 'NOT_FOUND',
      message: activeSummary
        ? `Tidak ditemukan ${dirText} aktif atas nama "${input.counterpartyQuery}". Daftar aktif saat ini: ${activeSummary}.`
        : `Belum ada catatan ${dirText} aktif saat ini, Bos.`,
    };
  }

  // Detect ambiguity when query matches multiple distinct counterparties or both directions
  const distinctTargets = new Map<
    string,
    { counterpartyName: string; direction: DebtDirection; totalRemaining: number }
  >();
  for (const d of matched) {
    const key = `${d.direction}::${normalizeCounterpartyName(d.counterpartyName)}`;
    const existing = distinctTargets.get(key);
    if (existing) {
      existing.totalRemaining += d.remainingAmount;
    } else {
      distinctTargets.set(key, {
        counterpartyName: d.counterpartyName,
        direction: d.direction,
        totalRemaining: d.remainingAmount,
      });
    }
  }

  if (distinctTargets.size > 1) {
    const optionsText = Array.from(distinctTargets.values())
      .map(
        (t) =>
          `${t.counterpartyName} (${t.direction === 'receivable' ? 'Dipinjam Teman' : 'Utangku'} ${formatRupiahSimple(t.totalRemaining)})`
      )
      .join(', ');
    return {
      ok: false,
      code: 'AMBIGUOUS_TARGET',
      message: `Ditemukan beberapa catatan pinjaman yang cocok dengan "${input.counterpartyQuery}": ${optionsText}. Sebutkan nama & jenis (utang/piutang) yang lebih spesifik ya, Bos.`,
    };
  }

  // Group matched debts to the primary matched counterparty & direction (FIFO)
  const primaryName = matched[0].counterpartyName;
  const primaryNorm = normalizeCounterpartyName(primaryName);
  const primaryDirection = matched[0].direction;
  const fifoDebts = matched.filter(
    (d) =>
      d.direction === primaryDirection &&
      normalizeCounterpartyName(d.counterpartyName) === primaryNorm
  );

  const totalRemaining = fifoDebts.reduce((s, d) => s + d.remainingAmount, 0);
  const payTotal =
    input.amount !== undefined && input.amount !== null
      ? Math.round(input.amount)
      : totalRemaining;

  if (payTotal > totalRemaining) {
    return {
      ok: false,
      code: 'EXCEEDS_REMAINING',
      matchedCounterpartyName: primaryName,
      remainingAvailable: totalRemaining,
      message: `Nominal ${formatRupiahSimple(payTotal)} melebihi sisa pinjaman ${primaryName} sebesar ${formatRupiahSimple(totalRemaining)}.`,
    };
  }

  // Pre-validate total payable outlay BEFORE FIFO loop so multi-debt settlement never partial-pays
  if (primaryDirection === 'payable' && typeof supabase.from === 'function') {
    try {
      const walletLookup = await supabase
        .from('wallets')
        .select('id, name, current_balance, is_archived')
        .eq('id', input.walletId)
        .eq('user_id', userId)
        .maybeSingle();

      const wRow = walletLookup?.data as
        | { name?: string; current_balance?: number; is_archived?: boolean }
        | null
        | undefined;
      if (!walletLookup?.error && wRow) {
        if (wRow.is_archived) {
          throw new WalletArchivedError();
        }
        if (Number.isFinite(Number(wRow.current_balance))) {
          const currentBal = Math.round(Number(wRow.current_balance));
          if (currentBal < payTotal) {
            throw new InsufficientBalanceError({
              walletName: wRow.name || input.walletName,
              currentBalance: Math.max(0, currentBal),
              requiredAmount: payTotal,
              shortfall: payTotal - Math.max(0, currentBal),
              operation: 'debt',
            });
          }
        }
      }
    } catch (err) {
      if (
        err instanceof InsufficientBalanceError ||
        err instanceof WalletArchivedError
      ) {
        throw err;
      }
      // Minimal test mocks without full `.from('wallets')` chain fall through to atomic RPC
    }
  }

  // CONC-H3: Prefer single atomic multi-debt FIFO RPC when settling > 1 debts
  if (fifoDebts.length > 1 && typeof supabase.rpc === 'function') {
    const { data: fifoData, error: fifoErr } = await supabase.rpc(
      'settle_debts_fifo_atomic',
      {
        p_user_id: userId,
        p_debt_ids: fifoDebts.map((d) => d.id),
        p_wallet_id: input.walletId,
        p_total_amount: payTotal,
        p_note: input.note ?? null,
        p_idempotency_key: input.idempotencyKey ?? null,
      }
    );

    if (!fifoErr && fifoData && typeof fifoData === 'object' && 'allocations' in fifoData) {
      const raw = fifoData as {
        paidAmount?: number;
        walletId?: string;
        walletName?: string;
        updatedWalletBalance?: number;
        remainingTotalAfter?: number;
        isFullyPaid?: boolean;
        allocations?: SettleDebtAllocation[];
      };
      const allocs = Array.isArray(raw.allocations) ? raw.allocations : [];
      const remAfter = Math.max(0, Number(raw.remainingTotalAfter ?? totalRemaining - payTotal));
      return {
        ok: true,
        direction: primaryDirection,
        counterpartyName: primaryName,
        paidAmount: Math.round(Number(raw.paidAmount ?? payTotal)),
        walletId: String(raw.walletId ?? input.walletId),
        walletName: String(raw.walletName ?? input.walletName),
        updatedWalletBalance: Math.round(Number(raw.updatedWalletBalance ?? 0)),
        remainingTotalAfter: remAfter,
        isFullyPaid: Boolean(raw.isFullyPaid ?? remAfter === 0),
        allocations: allocs,
      };
    }

    if (fifoErr) {
      const insufficient = parseInsufficientBalanceError(fifoErr, 'debt');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(fifoErr)) throw new WalletArchivedError();

      const errText = `${fifoErr.code ?? ''} ${fifoErr.message ?? ''}`;
      const rpcUnavailable =
        fifoErr.code === 'PGRST202' ||
        fifoErr.code === '42883' ||
        /could not find the function|unknown rpc|unimplemented/i.test(errText);
      if (!rpcUnavailable) {
        if (errText.includes('PAYMENT_EXCEEDS_REMAINING')) {
          return {
            ok: false,
            code: 'EXCEEDS_REMAINING',
            matchedCounterpartyName: primaryName,
            remainingAvailable: totalRemaining,
            message: `Nominal ${formatRupiahSimple(payTotal)} melebihi sisa pinjaman ${primaryName}.`,
          };
        }
        throw new Error(`Supabase settle_debts_fifo_atomic failed: ${fifoErr.code ?? 'ERR'}`);
      }
    }
  }

  let leftToAllocate = payTotal;
  let updatedWalletBalance = 0;
  const allocations: SettleDebtAllocation[] = [];

  for (let i = 0; i < fifoDebts.length && leftToAllocate > 0; i++) {
    const debt = fifoDebts[i];
    const chunk = Math.min(leftToAllocate, debt.remainingAmount);
    const key = input.idempotencyKey
      ? fifoDebts.length > 1
        ? `${input.idempotencyKey}_d${i + 1}`
        : input.idempotencyKey
      : null;

    const payRes = await recordDebtPayment(supabase, userId, {
      debtId: debt.id,
      walletId: input.walletId,
      amount: chunk,
      note: input.note ?? null,
      idempotencyKey: key,
    });

    updatedWalletBalance = payRes.updatedWalletBalance;
    const remAfter = Math.max(0, debt.remainingAmount - chunk);
    allocations.push({
      debtId: debt.id,
      counterpartyName: debt.counterpartyName,
      paidAmount: chunk,
      remainingAfter: remAfter,
      statusAfter: remAfter === 0 ? 'paid' : 'partial',
    });

    leftToAllocate -= chunk;
  }

  const remainingTotalAfter = Math.max(0, totalRemaining - payTotal);

  return {
    ok: true,
    direction: primaryDirection,
    counterpartyName: primaryName,
    paidAmount: payTotal,
    walletId: input.walletId,
    walletName: input.walletName,
    updatedWalletBalance,
    remainingTotalAfter,
    isFullyPaid: remainingTotalAfter === 0,
    allocations,
  };
}

export async function updateDebt(
  supabase: SupabaseClient,
  userId: string,
  debtId: string,
  input: {
    counterpartyName?: string;
    dueDate?: string | null;
    note?: string | null;
    totalAmount?: number;
    affectsWallet?: boolean;
    sourceWalletId?: string | null;
    expectedUpdatedAt?: string | null;
  }
): Promise<{ debt: DebtItem; updatedWallet: DebtUpdatedWallet | null }> {
  // CONC-H6: Optional optimistic concurrency check before update_debt_atomic
  if (input.expectedUpdatedAt && typeof supabase.from === 'function') {
    const { data: currentDebt, error: checkErr } = await supabase
      .from('debts')
      .select('id, updated_at')
      .eq('id', debtId)
      .eq('user_id', userId)
      .maybeSingle();
    if (!checkErr && currentDebt) {
      const storedUpdatedAt = String((currentDebt as { updated_at?: string }).updated_at ?? '');
      if (storedUpdatedAt && storedUpdatedAt !== input.expectedUpdatedAt) {
        throw new Error('CONFLICT_STALE_DATA');
      }
    }
  }

  const rpcPayload: Record<string, unknown> = {
    p_user_id: userId,
    p_debt_id: debtId,
    p_counterparty_name:
      input.counterpartyName !== undefined ? input.counterpartyName.trim() : null,
    p_total_amount: input.totalAmount !== undefined ? input.totalAmount : null,
    p_due_date:
      input.dueDate !== undefined && input.dueDate !== null ? input.dueDate : null,
    p_clear_due_date: input.dueDate === null,
    p_note: input.note !== undefined ? input.note : null,
    p_update_note: input.note !== undefined,
  };
  if (input.affectsWallet !== undefined || input.sourceWalletId !== undefined) {
    rpcPayload.p_affects_wallet =
      input.affectsWallet !== undefined ? input.affectsWallet : null;
    rpcPayload.p_source_wallet_id =
      input.sourceWalletId !== undefined ? input.sourceWalletId : null;
  }

  const { data, error } = await supabase.rpc('update_debt_atomic', rpcPayload);

  if (error || !data) {
    const insufficient = parseInsufficientBalanceError(error, 'reversal');
    if (insufficient) throw insufficient;
    if (isWalletArchivedError(error)) throw new WalletArchivedError();
    const msg = error?.message ?? '';
    if (msg.includes('DEBT_NOT_FOUND')) throw new Error('DEBT_NOT_FOUND');
    if (msg.includes('TOTAL_BELOW_PAID')) throw new Error('TOTAL_BELOW_PAID');
    if (msg.includes('INVALID_AMOUNT')) throw new Error('INVALID_AMOUNT');
    if (msg.includes('DEBT_HAS_PAYMENTS')) throw new Error('DEBT_HAS_PAYMENTS');
    if (msg.includes('WALLET_REQUIRED')) throw new Error('WALLET_REQUIRED');
    if (msg.includes('WALLET_NOT_FOUND')) throw new Error('WALLET_NOT_FOUND');
    if (msg.includes('SPLIT_BILL_WALLET_LOCKED')) {
      throw new Error('SPLIT_BILL_WALLET_LOCKED');
    }
    console.error('[supabase] update_debt_atomic failed:', error);
    throw new Error(`Supabase update_debt_atomic failed: ${error?.code ?? 'ERR'}`);
  }

  const payload = data as {
    debt: Record<string, unknown>;
    updatedWallet: DebtUpdatedWallet | null;
  };
  return {
    debt: mapDebtRow(payload.debt, []),
    updatedWallet: payload.updatedWallet ?? null,
  };
}

export async function deleteDebt(
  supabase: SupabaseClient,
  userId: string,
  debtId: string
): Promise<{
  deleted: boolean;
  deletedId: string | null;
  updatedWallet: DebtUpdatedWallet | null;
}> {
  // Prevent deleting split-bill / quick-talangan receivables without reversing the underlying wallet outflow
  if (typeof supabase.from === 'function') {
    const rcvTable = supabase.from('receivables') as unknown as
      | {
          select?: (cols: string) => {
            eq?: (col: string, val: string) => {
              eq?: (col: string, val: string) => {
                maybeSingle?: () => PromiseLike<{
                  data: unknown;
                  error: { code?: string } | null;
                }>;
              };
            };
          };
        }
      | undefined;
    if (rcvTable && typeof rcvTable.select === 'function') {
      const q1 = rcvTable.select('id');
      const q2 = typeof q1?.eq === 'function' ? q1.eq('id', debtId) : null;
      const q3 = typeof q2?.eq === 'function' ? q2.eq('user_id', userId) : null;
      if (q3 && typeof q3.maybeSingle === 'function') {
        const { data: linkedRcv, error: linkedErr } = await q3.maybeSingle();
        if (linkedErr) {
          console.error('[supabase] receivables lookup failed before deleteDebt:', linkedErr);
          throw new Error(`Supabase receivables lookup failed: ${linkedErr.code ?? 'ERR'}`);
        }
        if (linkedRcv) {
          throw new Error('TALANGAN_DELETE_UNSUPPORTED');
        }
      }
    }
  }

  const { data, error } = await supabase.rpc('delete_debt_atomic', {
    p_user_id: userId,
    p_debt_id: debtId,
  });

  if (error) {
    const insufficient = parseInsufficientBalanceError(error, 'reversal');
    if (insufficient) throw insufficient;
    if (isWalletArchivedError(error)) throw new WalletArchivedError();
    const msg = error.message ?? '';
    if (msg.includes('DEBT_HAS_PAYMENTS')) throw new Error('DEBT_HAS_PAYMENTS');
    if (msg.includes('TALANGAN_DELETE_UNSUPPORTED')) {
      throw new Error('TALANGAN_DELETE_UNSUPPORTED');
    }
    console.error('[supabase] delete_debt_atomic failed:', error);
    throw new Error(`Supabase delete_debt_atomic failed: ${error.code ?? 'ERR'}`);
  }

  const payload = (data ?? {}) as {
    deleted?: boolean;
    deletedId?: string | null;
    updatedWallet?: DebtUpdatedWallet | null;
  };

  return {
    deleted: Boolean(payload.deleted),
    deletedId: payload.deletedId ?? null,
    updatedWallet: payload.updatedWallet ?? null,
  };
}

export async function getDebtReminders(
  supabase: SupabaseClient,
  userId: string,
  now: Date = new Date()
): Promise<DebtRemindersResponse> {
  const todayWib = getCurrentWibDate(now);
  const threeDaysAheadWib = addDaysToYmd(todayWib, 3);

  const { data, error } = await supabase
    .from('debts')
    .select('*')
    .eq('user_id', userId)
    .eq('direction', 'payable')
    .in('status', ['unpaid', 'partial'])
    .order('due_date', { ascending: true, nullsFirst: false });

  if (error) {
    console.error('[supabase] getDebtReminders failed:', error);
    throw new Error(`Supabase getDebtReminders failed: ${error.code ?? 'ERR'}`);
  }

  const overdue: DebtReminderItem[] = [];
  const dueSoon: DebtReminderItem[] = [];
  const upcoming: DebtReminderItem[] = [];
  let totalPayableRemaining = 0;

  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const totalAmount = Number(row.total_amount ?? 0);
    const paidAmount = Number(row.paid_amount ?? 0);
    const remainingAmount = Math.max(0, totalAmount - paidAmount);
    totalPayableRemaining += remainingAmount;

    const dueDate = row.due_date ? String(row.due_date) : null;
    const lastRemindedDate = row.last_reminded_date
      ? String(row.last_reminded_date)
      : null;

    const baseItem: DebtReminderItem = {
      id: String(row.id),
      counterpartyName: String(row.counterparty_name ?? ''),
      totalAmount,
      paidAmount,
      remainingAmount,
      dueDate,
      lastRemindedDate,
      note: row.note ? String(row.note) : null,
      status: (row.status as DebtStatus) ?? 'unpaid',
    };

    if (dueDate && dueDate < todayWib) {
      overdue.push({
        ...baseItem,
        daysOverdue: diffYmdDays(todayWib, dueDate),
      });
    } else if (dueDate && dueDate >= todayWib && dueDate <= threeDaysAheadWib) {
      dueSoon.push({
        ...baseItem,
        daysUntilDue: diffYmdDays(dueDate, todayWib),
      });
    } else {
      upcoming.push(baseItem);
    }
  }

  const urgentItems = [...overdue, ...dueSoon];
  const needsDailyChatReminder = urgentItems.some(
    (item) => item.lastRemindedDate !== todayWib
  );

  return {
    todayWib,
    urgentCount: urgentItems.length,
    totalPayableRemaining,
    needsDailyChatReminder,
    overdue,
    dueSoon,
    upcoming,
  };
}

export async function ackDebtReminders(
  supabase: SupabaseClient,
  userId: string,
  now: Date = new Date()
): Promise<{ todayWib: string; acknowledgedCount: number }> {
  const todayWib = getCurrentWibDate(now);
  const threeDaysAheadWib = addDaysToYmd(todayWib, 3);

  const { data, error } = await supabase
    .from('debts')
    .update({
      last_reminded_date: todayWib,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('direction', 'payable')
    .in('status', ['unpaid', 'partial'])
    .lte('due_date', threeDaysAheadWib)
    .select('id');

  if (error) {
    console.error('[supabase] ackDebtReminders failed:', error);
    throw new Error(`Supabase ackDebtReminders failed: ${error.code ?? 'ERR'}`);
  }

  return {
    todayWib,
    acknowledgedCount: Array.isArray(data) ? data.length : 0,
  };
}
