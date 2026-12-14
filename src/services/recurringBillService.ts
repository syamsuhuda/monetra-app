import type { SupabaseClient } from '@supabase/supabase-js';
import {
  InsufficientBalanceError,
  WalletArchivedError,
  extractErrorMessage,
  parseInsufficientBalanceError,
} from '../lib/insufficientBalance';
import {
  getCurrentWibDate,
  getCurrentWibMonth,
  getWibDayRange,
} from '../utils/wibDate';

export const MAX_RECURRING_BILL_AMOUNT = 1_000_000_000_000;
export const MAX_INTERVAL_MONTHS = 120;

export interface RecurringBillRow {
  id: string;
  user_id: string;
  name: string;
  amount: number;
  category_id: string | null;
  default_wallet_id: string | null;
  interval_months: number;
  due_day: number;
  next_due_date: string;
  reminder_days_before: number[];
  is_active: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface RecurringBillItem {
  id: string;
  userId: string;
  name: string;
  amount: number;
  categoryId: string | null;
  categoryName: string | null;
  defaultWalletId: string | null;
  defaultWalletName: string | null;
  intervalMonths: number;
  dueDay: number;
  nextDueDate: string;
  reminderDaysBefore: number[];
  isActive: boolean;
  notes: string | null;
  daysUntilDue: number;
  cycleLabel: string;
  dueStatusLabel: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecurringBillsSummary {
  activeCount: number;
  pausedCount: number;
  dueThisMonthCount: number;
  dueThisMonthTotal: number;
  overdueCount: number;
  dueTodayCount: number;
  urgentCount: number;
  todayWib: string;
  currentMonthWib: string;
}

export interface RecurringBillsListResult {
  bills: RecurringBillItem[];
  summary: RecurringBillsSummary;
}

export interface CreateRecurringBillInput {
  name: string;
  amount: number;
  categoryId?: string | null;
  defaultWalletId?: string | null;
  intervalMonths: number;
  dueDay?: number;
  nextDueDate: string;
  reminderDaysBefore?: number[];
  isActive?: boolean;
  notes?: string | null;
}

export interface UpdateRecurringBillInput {
  name?: string;
  amount?: number;
  categoryId?: string | null;
  defaultWalletId?: string | null;
  intervalMonths?: number;
  dueDay?: number;
  nextDueDate?: string;
  reminderDaysBefore?: number[];
  isActive?: boolean;
  notes?: string | null;
  expectedUpdatedAt?: string | null;
}

export interface PayRecurringBillInput {
  billId: string;
  walletId: string;
  actualAmount?: number | null;
  paidDate?: string | null;
  expectedCycleDueDate?: string | null;
  source?: 'whatsapp' | 'telegram' | 'web' | 'mobile';
  externalMessageId?: string | null;
}

export interface PayRecurringBillResult {
  paymentId: string;
  transactionId: string;
  billId: string;
  billName: string;
  cycleDueDate: string;
  nextDueDate: string;
  paidDate: string;
  amountPaid: number;
  walletId: string;
  walletName: string;
  walletBalance: number;
  totalBalance: number;
  transactionDate: string;
}

export class RecurringBillServiceError extends Error {
  readonly code: string;
  readonly status: 400 | 404 | 409 | 422 | 500;

  constructor(
    code: string,
    message: string,
    status: 400 | 404 | 409 | 422 | 500 = 400
  ) {
    super(message);
    this.name = 'RecurringBillServiceError';
    this.code = code;
    this.status = status;
  }
}

const YMD_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseStrictYmd(ymd: string): { year: number; month: number; day: number } {
  const trimmed = ymd.trim();
  const match = trimmed.match(YMD_REGEX);
  if (!match) {
    throw new RecurringBillServiceError(
      'INVALID_DATE',
      `Format tanggal tidak valid: "${ymd}". Gunakan YYYY-MM-DD.`,
      400
    );
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);

  // Validate real calendar date using getWibDayRange
  try {
    getWibDayRange(trimmed);
  } catch {
    throw new RecurringBillServiceError(
      'INVALID_DATE',
      `Tanggal kalender tidak valid: "${ymd}".`,
      400
    );
  }

  return { year, month, day };
}

function daysInCalendarMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

/**
 * Default reminder schedule by billing cadence:
 * - Monthly (`intervalMonths === 1`): H-1 and H-0 (`[1, 0]`)
 * - Multi-month / Annual (`intervalMonths >= 2`): H-7, H-1, and H-0 (`[7, 1, 0]`)
 */
export function defaultReminderDaysForInterval(intervalMonths: number): number[] {
  return intervalMonths >= 2 ? [7, 1, 0] : [1, 0];
}

export function normalizeReminderDays(
  raw: number[] | undefined | null,
  intervalMonths: number
): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return defaultReminderDaysForInterval(intervalMonths);
  }
  const unique = new Set<number>();
  for (const v of raw) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 60) {
      unique.add(v);
    }
  }
  if (unique.size === 0) {
    return defaultReminderDaysForInterval(intervalMonths);
  }
  return Array.from(unique)
    .sort((a, b) => b - a)
    .slice(0, 10);
}

/**
 * Calendar-safe anchor-day next due date calculation (pure YYYY-MM-DD math, zero TZ drift).
 * Example: dueDay=31, 2026-01-31 + 1 month -> 2026-02-28 -> +1 month -> 2026-03-31.
 */
export function computeNextDueDate(
  currentDueDate: string,
  dueDay: number,
  intervalMonths: number
): string {
  const { year, month } = parseStrictYmd(currentDueDate);
  if (!Number.isInteger(intervalMonths) || intervalMonths < 1 || intervalMonths > MAX_INTERVAL_MONTHS) {
    throw new RecurringBillServiceError(
      'INVALID_INTERVAL',
      'Interval siklus minimal 1 bulan dan maksimal 120 bulan.',
      400
    );
  }
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
    throw new RecurringBillServiceError(
      'INVALID_DUE_DAY',
      'Tanggal jatuh tempo (anchor day) harus antara 1 sampai 31.',
      400
    );
  }

  const totalMonths0 = year * 12 + (month - 1) + intervalMonths;
  const targetYear = Math.floor(totalMonths0 / 12);
  const targetMonth = (totalMonths0 % 12) + 1;
  const lastDay = daysInCalendarMonth(targetYear, targetMonth);
  const clampedDay = Math.min(dueDay, lastDay);

  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

/**
 * Computes exact signed integer calendar days `targetYmd - baseYmd`.
 */
export function diffCalendarDays(targetYmd: string, baseYmd: string): number {
  const t = parseStrictYmd(targetYmd);
  const b = parseStrictYmd(baseYmd);
  const tMs = Date.UTC(t.year, t.month - 1, t.day);
  const bMs = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((tMs - bMs) / 86_400_000);
}

export function formatCycleLabel(intervalMonths: number): string {
  if (intervalMonths === 1) return 'Bulanan';
  if (intervalMonths === 12) return 'Tahunan';
  return `Per ${intervalMonths} Bulan`;
}

export function formatDueStatusLabel(diffDays: number): string {
  if (diffDays < 0) return `Terlambat ${Math.abs(diffDays)} hari`;
  if (diffDays === 0) return 'Hari ini';
  if (diffDays === 1) return 'Besok';
  return `H-${diffDays}`;
}

const MONTH_ID_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
];

export function formatIndonesianDateYmd(ymd: string): string {
  const m = ymd.match(YMD_REGEX);
  if (!m) return ymd;
  const year = m[1];
  const monthIdx = Number.parseInt(m[2], 10) - 1;
  const day = Number.parseInt(m[3], 10);
  return `${day} ${MONTH_ID_SHORT[monthIdx] ?? m[2]} ${year}`;
}

function mapRecurringBillRow(
  row: RecurringBillRow,
  todayWib: string,
  walletNames: Map<string, string>,
  categoryNames: Map<string, string>
): RecurringBillItem {
  const daysUntilDue = diffCalendarDays(row.next_due_date, todayWib);
  const intervalMonths = Math.max(1, Number(row.interval_months) || 1);
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    amount: Math.round(Number(row.amount) || 0),
    categoryId: row.category_id ?? null,
    categoryName: row.category_id ? (categoryNames.get(row.category_id) ?? null) : null,
    defaultWalletId: row.default_wallet_id ?? null,
    defaultWalletName: row.default_wallet_id
      ? (walletNames.get(row.default_wallet_id) ?? null)
      : null,
    intervalMonths,
    dueDay: Number(row.due_day) || 1,
    nextDueDate: row.next_due_date,
    reminderDaysBefore: normalizeReminderDays(row.reminder_days_before, intervalMonths),
    isActive: Boolean(row.is_active),
    notes: row.notes ?? null,
    daysUntilDue,
    cycleLabel: formatCycleLabel(intervalMonths),
    dueStatusLabel: formatDueStatusLabel(daysUntilDue),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listRecurringBills(
  supabase: SupabaseClient,
  userId: string,
  options?: { activeOnly?: boolean; now?: Date }
): Promise<RecurringBillsListResult> {
  const now = options?.now ?? new Date();
  const todayWib = getCurrentWibDate(now);
  const currentMonthWib = getCurrentWibMonth(now);

  let query = supabase
    .from('recurring_bills')
    .select('*')
    .eq('user_id', userId)
    .order('is_active', { ascending: false })
    .order('next_due_date', { ascending: true })
    .order('name', { ascending: true });

  if (options?.activeOnly) {
    query = query.eq('is_active', true);
  }

  const [billsRes, walletsRes, categoriesRes] = await Promise.all([
    query,
    supabase.from('wallets').select('id, name').eq('user_id', userId),
    supabase
      .from('categories')
      .select('id, name')
      .or(`user_id.is.null,user_id.eq.${userId}`),
  ]);

  if (billsRes.error) {
    throw new RecurringBillServiceError(
      'LIST_RECURRING_BILLS_FAILED',
      'Gagal memuat daftar tagihan rutin.',
      500
    );
  }

  const walletNames = new Map<string, string>();
  for (const w of (walletsRes.data ?? []) as Array<{ id: string; name: string }>) {
    walletNames.set(w.id, w.name);
  }
  const categoryNames = new Map<string, string>();
  for (const cat of (categoriesRes.data ?? []) as Array<{ id: string; name: string }>) {
    categoryNames.set(cat.id, cat.name);
  }

  const rows = (billsRes.data ?? []) as RecurringBillRow[];
  const bills = rows.map((row) =>
    mapRecurringBillRow(row, todayWib, walletNames, categoryNames)
  );

  let activeCount = 0;
  let pausedCount = 0;
  let dueThisMonthCount = 0;
  let dueThisMonthTotal = 0;
  let overdueCount = 0;
  let dueTodayCount = 0;

  for (const bill of bills) {
    if (!bill.isActive) {
      pausedCount += 1;
      continue;
    }
    activeCount += 1;
    if (bill.nextDueDate.startsWith(currentMonthWib) || bill.daysUntilDue < 0) {
      dueThisMonthCount += 1;
      dueThisMonthTotal += bill.amount;
    }
    if (bill.daysUntilDue < 0) {
      overdueCount += 1;
    } else if (bill.daysUntilDue === 0) {
      dueTodayCount += 1;
    }
  }

  return {
    bills,
    summary: {
      activeCount,
      pausedCount,
      dueThisMonthCount,
      dueThisMonthTotal,
      overdueCount,
      dueTodayCount,
      urgentCount: overdueCount + dueTodayCount,
      todayWib,
      currentMonthWib,
    },
  };
}

/**
 * Returns active bills due in a specific WIB month (YYYY-MM), plus overdue bills
 * when querying the current month — designed for Stage 2 Safe-to-Spend integration.
 */
export async function listUpcomingBillsForMonth(
  supabase: SupabaseClient,
  userId: string,
  month?: string,
  now: Date = new Date()
): Promise<{
  month: string;
  bills: RecurringBillItem[];
  totalAmount: number;
}> {
  const targetMonth = month?.trim() || getCurrentWibMonth(now);
  const currentMonth = getCurrentWibMonth(now);
  const { bills } = await listRecurringBills(supabase, userId, {
    activeOnly: true,
    now,
  });

  const matching = bills.filter((bill) => {
    if (bill.nextDueDate.startsWith(targetMonth)) return true;
    if (targetMonth === currentMonth && bill.daysUntilDue < 0) return true;
    return false;
  });

  return {
    month: targetMonth,
    bills: matching,
    totalAmount: matching.reduce((sum, b) => sum + b.amount, 0),
  };
}

async function validateWalletAndCategoryOwnership(
  supabase: SupabaseClient,
  userId: string,
  walletId: string | null | undefined,
  categoryId: string | null | undefined
): Promise<void> {
  if (walletId) {
    const { data: wallet, error } = await supabase
      .from('wallets')
      .select('id, is_archived')
      .eq('id', walletId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error || !wallet) {
      throw new RecurringBillServiceError(
        'WALLET_NOT_FOUND',
        'Dompet default yang dipilih tidak ditemukan.',
        400
      );
    }
    if ((wallet as { is_archived?: boolean }).is_archived) {
      throw new WalletArchivedError(
        'Dompet yang sudah diarsipkan tidak dapat dijadikan dompet default tagihan.'
      );
    }
  }

  if (categoryId) {
    const { data: cat, error } = await supabase
      .from('categories')
      .select('id, type')
      .eq('id', categoryId)
      .or(`user_id.is.null,user_id.eq.${userId}`)
      .maybeSingle();

    if (error || !cat) {
      throw new RecurringBillServiceError(
        'CATEGORY_NOT_FOUND',
        'Kategori yang dipilih tidak ditemukan.',
        400
      );
    }
    if ((cat as { type?: string }).type !== 'expense') {
      throw new RecurringBillServiceError(
        'INVALID_CATEGORY_TYPE',
        'Tagihan rutin wajib menggunakan kategori pengeluaran.',
        400
      );
    }
  }
}

export async function createRecurringBill(
  supabase: SupabaseClient,
  userId: string,
  input: CreateRecurringBillInput,
  now: Date = new Date()
): Promise<RecurringBillItem> {
  const name = input.name.trim();
  if (!name || name.length > 120) {
    throw new RecurringBillServiceError(
      'INVALID_NAME',
      'Nama tagihan wajib diisi (maksimal 120 karakter).',
      400
    );
  }
  const amount = Math.round(input.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_RECURRING_BILL_AMOUNT) {
    throw new RecurringBillServiceError(
      'INVALID_AMOUNT',
      'Nominal tagihan harus lebih dari Rp0.',
      400
    );
  }
  const intervalMonths = Math.round(input.intervalMonths);
  if (!Number.isInteger(intervalMonths) || intervalMonths < 1 || intervalMonths > MAX_INTERVAL_MONTHS) {
    throw new RecurringBillServiceError(
      'INVALID_INTERVAL',
      'Siklus tagihan minimal 1 bulan dan maksimal 120 bulan.',
      400
    );
  }

  const parsedDue = parseStrictYmd(input.nextDueDate);
  const dueDay =
    input.dueDay !== undefined ? Math.round(input.dueDay) : parsedDue.day;
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
    throw new RecurringBillServiceError(
      'INVALID_DUE_DAY',
      'Tanggal jatuh tempo (due_day) harus antara 1 sampai 31.',
      400
    );
  }

  await validateWalletAndCategoryOwnership(
    supabase,
    userId,
    input.defaultWalletId,
    input.categoryId
  );

  const reminderDaysBefore = normalizeReminderDays(
    input.reminderDaysBefore,
    intervalMonths
  );
  const cleanNotes = input.notes?.trim() ? input.notes.trim().slice(0, 500) : null;

  const { data, error } = await supabase
    .from('recurring_bills')
    .insert({
      user_id: userId,
      name,
      amount,
      category_id: input.categoryId ?? null,
      default_wallet_id: input.defaultWalletId ?? null,
      interval_months: intervalMonths,
      due_day: dueDay,
      next_due_date: input.nextDueDate.trim(),
      reminder_days_before: reminderDaysBefore,
      is_active: input.isActive ?? true,
      notes: cleanNotes,
    })
    .select('*')
    .single();

  if (error || !data) {
    throw new RecurringBillServiceError(
      'CREATE_RECURRING_BILL_FAILED',
      'Gagal menyimpan tagihan rutin baru.',
      500
    );
  }

  const { bills } = await listRecurringBills(supabase, userId, { now });
  const created = bills.find((b) => b.id === (data as RecurringBillRow).id);
  if (created) return created;

  return mapRecurringBillRow(
    data as RecurringBillRow,
    getCurrentWibDate(now),
    new Map(),
    new Map()
  );
}

export async function updateRecurringBill(
  supabase: SupabaseClient,
  userId: string,
  billId: string,
  patch: UpdateRecurringBillInput,
  now: Date = new Date()
): Promise<RecurringBillItem> {
  const { data: existing, error: fetchError } = await supabase
    .from('recurring_bills')
    .select('*')
    .eq('id', billId)
    .eq('user_id', userId)
    .maybeSingle();

  if (fetchError) {
    throw new RecurringBillServiceError(
      'FETCH_RECURRING_BILL_FAILED',
      'Gagal memeriksa data tagihan rutin.',
      500
    );
  }
  if (!existing) {
    throw new RecurringBillServiceError(
      'RECURRING_BILL_NOT_FOUND',
      'Tagihan rutin tidak ditemukan.',
      404
    );
  }

  const current = existing as RecurringBillRow;

  // CONC-H6: Optimistic concurrency check
  if (
    patch.expectedUpdatedAt &&
    current.updated_at &&
    current.updated_at !== patch.expectedUpdatedAt
  ) {
    throw new RecurringBillServiceError(
      'CONFLICT_STALE_DATA',
      'Tagihan rutin ini baru saja diubah dari perangkat lain. Muat ulang lalu coba lagi ya.',
      409
    );
  }

  const updatePayload: Record<string, unknown> = {
    updated_at: now.toISOString(),
  };

  if (patch.name !== undefined) {
    const cleanName = patch.name.trim();
    if (!cleanName || cleanName.length > 120) {
      throw new RecurringBillServiceError(
        'INVALID_NAME',
        'Nama tagihan wajib diisi (maksimal 120 karakter).',
        400
      );
    }
    updatePayload.name = cleanName;
  }

  if (patch.amount !== undefined) {
    const cleanAmount = Math.round(patch.amount);
    if (!Number.isFinite(cleanAmount) || cleanAmount <= 0 || cleanAmount > MAX_RECURRING_BILL_AMOUNT) {
      throw new RecurringBillServiceError(
        'INVALID_AMOUNT',
        'Nominal tagihan harus lebih dari Rp0.',
        400
      );
    }
    updatePayload.amount = cleanAmount;
  }

  const effectiveInterval =
    patch.intervalMonths !== undefined
      ? Math.round(patch.intervalMonths)
      : current.interval_months;

  if (patch.intervalMonths !== undefined) {
    if (
      !Number.isInteger(effectiveInterval) ||
      effectiveInterval < 1 ||
      effectiveInterval > MAX_INTERVAL_MONTHS
    ) {
      throw new RecurringBillServiceError(
        'INVALID_INTERVAL',
        'Siklus tagihan minimal 1 bulan dan maksimal 120 bulan.',
        400
      );
    }
    updatePayload.interval_months = effectiveInterval;
  }

  if (patch.nextDueDate !== undefined) {
    parseStrictYmd(patch.nextDueDate);
    updatePayload.next_due_date = patch.nextDueDate.trim();
  }

  if (patch.dueDay !== undefined) {
    const cleanDueDay = Math.round(patch.dueDay);
    if (!Number.isInteger(cleanDueDay) || cleanDueDay < 1 || cleanDueDay > 31) {
      throw new RecurringBillServiceError(
        'INVALID_DUE_DAY',
        'Tanggal jatuh tempo (due_day) harus antara 1 sampai 31.',
        400
      );
    }
    updatePayload.due_day = cleanDueDay;
  }

  if (patch.reminderDaysBefore !== undefined) {
    updatePayload.reminder_days_before = normalizeReminderDays(
      patch.reminderDaysBefore,
      effectiveInterval
    );
  }

  if (patch.isActive !== undefined) {
    updatePayload.is_active = Boolean(patch.isActive);
  }

  if (patch.notes !== undefined) {
    updatePayload.notes = patch.notes?.trim()
      ? patch.notes.trim().slice(0, 500)
      : null;
  }

  if (patch.defaultWalletId !== undefined || patch.categoryId !== undefined) {
    await validateWalletAndCategoryOwnership(
      supabase,
      userId,
      patch.defaultWalletId ?? undefined,
      patch.categoryId ?? undefined
    );
    if (patch.defaultWalletId !== undefined) {
      updatePayload.default_wallet_id = patch.defaultWalletId;
    }
    if (patch.categoryId !== undefined) {
      updatePayload.category_id = patch.categoryId;
    }
  }

  const { error: updateError } = await supabase
    .from('recurring_bills')
    .update(updatePayload)
    .eq('id', billId)
    .eq('user_id', userId);

  if (updateError) {
    throw new RecurringBillServiceError(
      'UPDATE_RECURRING_BILL_FAILED',
      'Gagal memperbarui tagihan rutin.',
      500
    );
  }

  const { bills } = await listRecurringBills(supabase, userId, { now });
  const updated = bills.find((b) => b.id === billId);
  if (!updated) {
    throw new RecurringBillServiceError(
      'RECURRING_BILL_NOT_FOUND',
      'Tagihan rutin tidak ditemukan setelah diperbarui.',
      404
    );
  }
  return updated;
}

export async function deleteRecurringBill(
  supabase: SupabaseClient,
  userId: string,
  billId: string
): Promise<{ deleted: true; id: string }> {
  const { data, error } = await supabase
    .from('recurring_bills')
    .delete()
    .eq('id', billId)
    .eq('user_id', userId)
    .select('id')
    .maybeSingle();

  if (error) {
    throw new RecurringBillServiceError(
      'DELETE_RECURRING_BILL_FAILED',
      'Gagal menghapus tagihan rutin.',
      500
    );
  }
  if (!data) {
    throw new RecurringBillServiceError(
      'RECURRING_BILL_NOT_FOUND',
      'Tagihan rutin tidak ditemukan.',
      404
    );
  }

  return { deleted: true, id: billId };
}

export async function payRecurringBill(
  supabase: SupabaseClient,
  userId: string,
  input: PayRecurringBillInput
): Promise<PayRecurringBillResult> {
  if (input.actualAmount !== undefined && input.actualAmount !== null) {
    const amt = Math.round(input.actualAmount);
    if (!Number.isFinite(amt) || amt <= 0 || amt > MAX_RECURRING_BILL_AMOUNT) {
      throw new RecurringBillServiceError(
        'INVALID_AMOUNT',
        'Nominal bayar aktual harus lebih dari Rp0.',
        400
      );
    }
  }

  let cleanPaidDate: string | null = null;
  if (input.paidDate && input.paidDate.trim()) {
    parseStrictYmd(input.paidDate);
    cleanPaidDate = input.paidDate.trim();
  }

  let cleanExpectedCycle: string | null = null;
  if (input.expectedCycleDueDate && input.expectedCycleDueDate.trim()) {
    parseStrictYmd(input.expectedCycleDueDate);
    cleanExpectedCycle = input.expectedCycleDueDate.trim();
  }

  const rpcPayload: Record<string, unknown> = {
    p_user_id: userId,
    p_bill_id: input.billId,
    p_wallet_id: input.walletId,
    p_actual_amount:
      input.actualAmount !== undefined && input.actualAmount !== null
        ? Math.round(input.actualAmount)
        : null,
    p_paid_date: cleanPaidDate,
    p_source: input.source ?? 'web',
    p_external_message_id: input.externalMessageId ?? null,
  };
  if (cleanExpectedCycle) {
    rpcPayload.p_expected_cycle_due_date = cleanExpectedCycle;
  }

  const { data, error } = await supabase.rpc('pay_recurring_bill_atomic', rpcPayload);

  if (error) {
    const insufficient = parseInsufficientBalanceError(error, 'outflow');
    if (insufficient) {
      throw insufficient;
    }

    const msg = extractErrorMessage(error);
    if (msg.includes('WALLET_ARCHIVED')) {
      throw new WalletArchivedError(
        'Dompet sudah diarsipkan dan tidak bisa dipakai membayar tagihan.'
      );
    }
    if (msg.includes('BILL_CYCLE_ALREADY_PAID') || msg.includes('uq_recurring_bill_payments_cycle')) {
      throw new RecurringBillServiceError(
        'BILL_CYCLE_ALREADY_PAID',
        'Siklus tagihan ini sudah tercatat dibayar sebelumnya.',
        409
      );
    }
    if (msg.includes('RECURRING_BILL_NOT_FOUND')) {
      throw new RecurringBillServiceError(
        'RECURRING_BILL_NOT_FOUND',
        'Tagihan rutin tidak ditemukan.',
        404
      );
    }
    if (msg.includes('WALLET_NOT_FOUND')) {
      throw new RecurringBillServiceError(
        'WALLET_NOT_FOUND',
        'Dompet yang dipilih tidak ditemukan.',
        404
      );
    }
    if (msg.includes('INVALID_AMOUNT')) {
      throw new RecurringBillServiceError(
        'INVALID_AMOUNT',
        'Nominal pembayaran tidak valid.',
        400
      );
    }

    throw new RecurringBillServiceError(
      'PAY_RECURRING_BILL_FAILED',
      'Gagal mencatat pembayaran tagihan rutin.',
      500
    );
  }

  const raw = (data ?? {}) as Record<string, unknown>;
  return {
    paymentId: String(raw.payment_id ?? ''),
    transactionId: String(raw.transaction_id ?? ''),
    billId: String(raw.bill_id ?? input.billId),
    billName: String(raw.bill_name ?? ''),
    cycleDueDate: String(raw.cycle_due_date ?? ''),
    nextDueDate: String(raw.next_due_date ?? ''),
    paidDate: String(raw.paid_date ?? ''),
    amountPaid: Math.round(Number(raw.amount_paid ?? 0)),
    walletId: String(raw.wallet_id ?? input.walletId),
    walletName: String(raw.wallet_name ?? ''),
    walletBalance: Math.round(Number(raw.wallet_balance ?? 0)),
    totalBalance: Math.round(Number(raw.total_balance ?? 0)),
    transactionDate: String(raw.transaction_date ?? ''),
  };
}

export { InsufficientBalanceError, WalletArchivedError };
