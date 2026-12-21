import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import {
  buildInvalidPinResponsePayload,
  buildPinHardLockedResponsePayload,
  buildPinLockedResponsePayload,
  computeEffectivePinLockStatus,
  getSecuritySettingsStrict,
  PinLockoutServiceError,
  PinPepperConfigError,
  recordPinFailureAtomic,
  requirePinPepper,
  resetPinLockoutAtomic,
  upgradePinHashToPeppered,
  verifyAccessPin,
  verifyPinHashWithStatus,
} from './authService';
import {
  dispatchPinIntrusionAlert,
  type RequestSecurityMeta,
  type SecurityActionSource,
} from './securityAlertService';
import type { Env } from '../types/env';

export const MAX_SAFE_AMOUNT = 1_000_000_000_000;
export const MAX_BACKUP_PAYLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

const NullableString = z.string().nullable().optional();
const NullableUuid = z.string().uuid().nullable().optional();
const SafeIntAmount = z
  .number()
  .int()
  .min(-MAX_SAFE_AMOUNT)
  .max(MAX_SAFE_AMOUNT);
const SafeNonNegativeIntAmount = z
  .number()
  .int()
  .min(0, 'Saldo dompet tidak boleh negatif (minimal Rp0).')
  .max(MAX_SAFE_AMOUNT);
const SafePositiveIntAmount = z
  .number()
  .int()
  .min(1)
  .max(MAX_SAFE_AMOUNT);
const SafeNumericAmount = z.coerce
  .number()
  .finite()
  .min(-MAX_SAFE_AMOUNT)
  .max(MAX_SAFE_AMOUNT);

const BackupWalletSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(100),
  slug: z.string().trim().min(1).max(120),
  type: z.enum(['cash', 'bank', 'ewallet', 'investment']),
  initial_balance: SafeIntAmount,
  current_balance: SafeNonNegativeIntAmount,
  is_archived: z.boolean(),
  is_emergency_fund: z.boolean().optional(),
  archived_at: NullableString,
  last_reconciled_at: NullableString,
  ledger_baseline_synced: z.boolean().optional(),
  created_at: NullableString,
});

const BackupCategorySchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(100),
  slug: z.string().trim().min(1).max(120),
  type: z.enum(['expense', 'income']),
  icon: NullableString,
  color: NullableString,
  created_at: NullableString,
});

const BackupSystemCategoryRefSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(120),
  type: z.enum(['expense', 'income']),
});

const BackupPaymentAccountSchema = z.object({
  id: z.string().min(1).max(100),
  label: z.string().min(1).max(100),
  accountNumber: z.string().min(1).max(100),
  accountName: z.string().min(1).max(120),
  isDefault: z.boolean().optional(),
});

const BackupSavingsGoalSchema = z.object({
  id: z.string().uuid(),
  linked_wallet_id: NullableUuid,
  name: z.string().trim().min(1).max(120),
  target_amount: SafePositiveIntAmount,
  current_amount: SafeNonNegativeIntAmount,
  target_date: NullableString,
  status: z.enum(['active', 'completed', 'paused']),
  created_at: NullableString,
});

const BackupBudgetSchema = z.object({
  id: z.string().uuid(),
  category: z.string().trim().min(1).max(120),
  monthly_limit: SafePositiveIntAmount,
  created_at: NullableString,
  updated_at: NullableString,
});

const BackupReceivableSchema = z.object({
  id: z.string().uuid(),
  debtor_name: z.string().trim().min(1).max(160),
  debtor_name_normalized: NullableString,
  merchant: NullableString,
  items_summary: NullableString,
  total_amount: SafeNumericAmount.refine((v) => v > 0, 'total_amount harus > 0'),
  paid_amount: SafeNumericAmount.refine((v) => v >= 0, 'paid_amount harus >= 0'),
  status: z.enum(['unpaid', 'partial', 'paid', 'cancelled']),
  wallet_id: NullableUuid,
  receipt_draft_id: z.null().optional(),
  occurred_at: NullableString,
  settled_at: NullableString,
  created_at: NullableString,
});

const BackupDebtSchema = z.object({
  id: z.string().uuid(),
  direction: z.enum(['payable', 'receivable']),
  counterparty_name: z.string().trim().min(1).max(160),
  total_amount: SafePositiveIntAmount,
  paid_amount: SafeNonNegativeIntAmount,
  due_date: NullableString,
  last_reminded_date: NullableString,
  note: NullableString,
  status: z.enum(['unpaid', 'partial', 'paid']),
  source_wallet_id: NullableUuid,
  affects_wallet: z.boolean(),
  created_at: NullableString,
  updated_at: NullableString,
});

const BackupTransactionSchema = z.object({
  id: z.string().uuid(),
  wallet_id: z.string().uuid(),
  target_wallet_id: NullableUuid,
  to_wallet_id: NullableUuid,
  category_id: z.string().uuid(),
  type: z.enum(['expense', 'income', 'transfer', 'adjustment', 'talangan', 'pelunasan']),
  amount: SafePositiveIntAmount,
  signed_delta: SafeIntAmount.nullable().optional(),
  description: z.string().max(1000).nullable().optional(),
  source: z.enum(['whatsapp', 'telegram', 'web', 'mobile']).optional(),
  external_message_id: z.string().max(128).nullable().optional(),
  transaction_date: NullableString,
  created_at: NullableString,
  deleted_at: NullableString,
});

const BackupDebtPaymentSchema = z.object({
  id: z.string().uuid(),
  debt_id: z.string().uuid(),
  wallet_id: z.string().uuid(),
  amount: SafePositiveIntAmount,
  idempotency_key: NullableString,
  note: NullableString,
  paid_at: NullableString,
});

const BackupWalletReconciliationSchema = z.object({
  id: z.string().uuid(),
  account_id: z.string().uuid(),
  recorded_balance: SafeNumericAmount,
  actual_balance: SafeNumericAmount,
  delta: SafeNumericAmount,
  resolution_type: z.enum(['matched', 'adjustment', 'recorded_mutation', 'cache_repair']),
  adjustment_transaction_id: NullableUuid,
  note: NullableString,
  idempotency_key: NullableString,
  reconciled_at: NullableString,
});

const BackupRecurringBillSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(120),
  amount: SafePositiveIntAmount,
  category_id: NullableUuid,
  default_wallet_id: NullableUuid,
  interval_months: z.number().int().min(1).max(120),
  due_day: z.number().int().min(1).max(31),
  next_due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reminder_days_before: z.array(z.number().int().min(0).max(60)).optional().default([1, 0]),
  is_active: z.boolean().optional().default(true),
  notes: NullableString,
  created_at: NullableString,
  updated_at: NullableString,
});

const BackupRecurringBillPaymentSchema = z.object({
  id: z.string().uuid(),
  recurring_bill_id: z.string().uuid(),
  cycle_due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  paid_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount_paid: SafePositiveIntAmount,
  wallet_id: z.string().uuid(),
  transaction_id: NullableUuid,
  created_at: NullableString,
});

export const BackupCountsSchema = z.object({
  wallets: z.number().int().min(0),
  categories: z.number().int().min(0),
  paymentAccounts: z.number().int().min(0),
  savingsGoals: z.number().int().min(0),
  budgets: z.number().int().min(0),
  receivables: z.number().int().min(0),
  debts: z.number().int().min(0),
  transactions: z.number().int().min(0),
  debtPayments: z.number().int().min(0),
  walletReconciliations: z.number().int().min(0),
  recurringBills: z.number().int().min(0).optional(),
  recurringBillPayments: z.number().int().min(0).optional(),
});

export const BackupSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  exportedAt: z.string().min(1),
  userPreferences: z
    .object({
      defaultWalletId: NullableUuid,
      emergencyFundTargetMonths: z.number().int().min(1).max(60).optional(),
    })
    .optional()
    .default({ defaultWalletId: null }),
  systemCategoryRefs: z.array(BackupSystemCategoryRefSchema).optional().default([]),
  counts: BackupCountsSchema.optional(),
  data: z.object({
    wallets: z.array(BackupWalletSchema).min(1, 'Backup wajib memiliki minimal 1 dompet.'),
    categories: z.array(BackupCategorySchema).default([]),
    paymentAccounts: z.array(BackupPaymentAccountSchema).default([]),
    savingsGoals: z.array(BackupSavingsGoalSchema).default([]),
    budgets: z.array(BackupBudgetSchema).default([]),
    receivables: z.array(BackupReceivableSchema).default([]),
    debts: z.array(BackupDebtSchema).default([]),
    transactions: z.array(BackupTransactionSchema).default([]),
    debtPayments: z.array(BackupDebtPaymentSchema).default([]),
    walletReconciliations: z.array(BackupWalletReconciliationSchema).default([]),
    recurringBills: z.array(BackupRecurringBillSchema).optional(),
    recurringBillPayments: z.array(BackupRecurringBillPaymentSchema).optional(),
  }),
});

export type BackupCounts = z.infer<typeof BackupCountsSchema>;
export type ValidatedBackupSnapshot = z.infer<typeof BackupSnapshotSchema>;

export class BackupServiceError extends Error {
  readonly status: 400 | 422 | 500;
  readonly code: string;

  constructor(code: string, message: string, status: 400 | 422 | 500 = 422) {
    super(message);
    this.name = 'BackupServiceError';
    this.code = code;
    this.status = status;
  }
}

export type StepUpPinResult =
  | { ok: true }
  | {
      ok: false;
      status: 401 | 423 | 500 | 503;
      body: {
        ok?: false;
        error: string;
        code: string;
        message?: string;
        isHardLocked?: boolean;
        lockoutLevel?: number;
        hardLockedAt?: string | null;
        lockedUntil?: string;
        retryAfterSeconds?: number;
        remainingAttempts?: number;
        attemptsUntilNextLockout?: number;
        attemptsRemainingBeforeHardLock?: number;
        maxAttempts?: number;
        recoveryMethods?: string[];
      };
      retryAfterSeconds?: number;
    };

/**
 * Step-Up PIN verification reusing the exact fail-closed Migration 035 escalating lockout,
 * Hard Lockout, and real-time intrusion alert mechanism from authService.ts.
 */
export async function verifyStepUpPin(
  supabase: SupabaseClient,
  env: Env,
  pin: string,
  options?: {
    meta?: RequestSecurityMeta;
    source?: SecurityActionSource;
    onBackgroundTask?: (task: Promise<unknown>) => void;
  }
): Promise<StepUpPinResult> {
  const subject = env.APP_USER_ID?.trim() || 'monetra-owner';
  const reqMeta: RequestSecurityMeta = options?.meta ?? {
    ip: null,
    country: null,
    userAgent: null,
  };

  let settings;
  try {
    settings = await getSecuritySettingsStrict(supabase, subject);
  } catch (err) {
    if (err instanceof PinLockoutServiceError) {
      return {
        ok: false,
        status: 503,
        body: {
          error: 'Layanan keamanan sementara tidak tersedia. Coba lagi sebentar ya.',
          code: 'SECURITY_SERVICE_UNAVAILABLE',
        },
      };
    }
    throw err;
  }

  const preLockStatus = computeEffectivePinLockStatus(settings);
  if (preLockStatus.isHardLocked) {
    return {
      ok: false,
      status: 423,
      body: buildPinHardLockedResponsePayload({
        lockoutLevel: preLockStatus.lockoutLevel,
        hardLockedAt: preLockStatus.hardLockedAt,
      }),
    };
  }
  if (preLockStatus.isLocked && preLockStatus.lockedUntil) {
    return {
      ok: false,
      status: 423,
      retryAfterSeconds: preLockStatus.retryAfterSeconds,
      body: buildPinLockedResponsePayload({
        lockoutLevel: preLockStatus.lockoutLevel,
        retryAfterSeconds: preLockStatus.retryAfterSeconds,
        lockedUntil: preLockStatus.lockedUntil,
        attemptsRemainingBeforeHardLock: preLockStatus.attemptsRemainingBeforeHardLock,
      }),
    };
  }

  let isPinValid = false;
  let needsRehash = false;
  let validPepper: string | null = null;
  if (settings.pinHash) {
    try {
      validPepper = requirePinPepper(env);
      const verifyRes = await verifyPinHashWithStatus(
        pin,
        settings.pinHash,
        validPepper
      );
      isPinValid = verifyRes.valid;
      needsRehash = verifyRes.needsRehash;
    } catch (err) {
      if (err instanceof PinPepperConfigError) {
        console.error('[auth-security] Fail-closed PIN configuration error:', err.message);
        return {
          ok: false,
          status: 503,
          body: {
            error: 'Layanan keamanan sementara tidak tersedia. Coba lagi sebentar ya.',
            code: 'SECURITY_SERVICE_UNAVAILABLE',
          },
        };
      }
      throw err;
    }
  } else {
    if (!env.APP_ACCESS_PIN) {
      return {
        ok: false,
        status: 500,
        body: {
          error: 'Konfigurasi PIN belum tersedia di server.',
          code: 'AUTH_NOT_CONFIGURED',
        },
      };
    }
    isPinValid = verifyAccessPin(pin, env.APP_ACCESS_PIN);
  }

  if (!isPinValid) {
    let attemptResult;
    try {
      attemptResult = await recordPinFailureAtomic(supabase, subject, {
        ip: reqMeta.ip,
        userAgent: reqMeta.userAgent,
      });
    } catch {
      return {
        ok: false,
        status: 503,
        body: {
          error: 'Layanan keamanan sementara tidak tersedia. Coba lagi sebentar ya.',
          code: 'SECURITY_SERVICE_UNAVAILABLE',
        },
      };
    }

    if (attemptResult.shouldSendAlert) {
      const alertTask = dispatchPinIntrusionAlert({
        supabase,
        env,
        userId: subject,
        alertLevel: attemptResult.alertLevel,
        failedAttempts: attemptResult.failedAttempts,
        isHardLocked: attemptResult.isHardLocked,
        retryAfterSeconds: attemptResult.retryAfterSeconds,
        source: options?.source ?? 'Backup & Restore',
        meta: reqMeta,
      });
      if (options?.onBackgroundTask) {
        options.onBackgroundTask(alertTask);
      } else {
        void alertTask.catch(() => {});
      }
    }

    if (attemptResult.isHardLocked) {
      return {
        ok: false,
        status: 423,
        body: buildPinHardLockedResponsePayload({
          lockoutLevel: attemptResult.lockoutLevel,
          hardLockedAt: attemptResult.hardLockedAt,
        }),
      };
    }

    if (attemptResult.isLocked && attemptResult.lockedUntil) {
      return {
        ok: false,
        status: 423,
        retryAfterSeconds: attemptResult.retryAfterSeconds,
        body: buildPinLockedResponsePayload({
          lockoutLevel: attemptResult.lockoutLevel,
          retryAfterSeconds: attemptResult.retryAfterSeconds,
          lockedUntil: attemptResult.lockedUntil,
          attemptsRemainingBeforeHardLock: attemptResult.attemptsRemainingBeforeHardLock,
        }),
      };
    }

    return {
      ok: false,
      status: 401,
      body: buildInvalidPinResponsePayload({
        attemptsUntilNextLockout: attemptResult.attemptsUntilNextLockout,
        attemptsRemainingBeforeHardLock: attemptResult.attemptsRemainingBeforeHardLock,
      }),
    };
  }

  await resetPinLockoutAtomic(supabase, subject);

  if (needsRehash && settings.pinHash && validPepper) {
    await upgradePinHashToPeppered(supabase, subject, pin, validPepper, settings.pinHash);
  }

  return { ok: true };
}

function assertUniqueIds(items: Array<{ id: string }>, label: string): Set<string> {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) {
      throw new BackupServiceError(
        'DUPLICATE_RECORD_ID',
        `Terdapat ID duplikat pada data ${label} di dalam file backup.`,
        422
      );
    }
    seen.add(item.id);
  }
  return seen;
}

/**
 * Computes normalized counts directly from snapshot data arrays.
 */
export function computeSnapshotCounts(snapshot: ValidatedBackupSnapshot): BackupCounts {
  return {
    wallets: snapshot.data.wallets.length,
    categories: snapshot.data.categories.length,
    paymentAccounts: snapshot.data.paymentAccounts.length,
    savingsGoals: snapshot.data.savingsGoals.length,
    budgets: snapshot.data.budgets.length,
    receivables: snapshot.data.receivables.length,
    debts: snapshot.data.debts.length,
    transactions: snapshot.data.transactions.length,
    debtPayments: snapshot.data.debtPayments.length,
    walletReconciliations: snapshot.data.walletReconciliations.length,
    recurringBills: (snapshot.data.recurringBills ?? []).length,
    recurringBillPayments: (snapshot.data.recurringBillPayments ?? []).length,
  };
}

/**
 * Validates internal referential integrity and business invariants of a decrypted snapshot
 * before previewing or executing restore.
 */
export function validateBackupReferentialIntegrity(snapshot: ValidatedBackupSnapshot): string[] {
  const warnings: string[] = [];

  const activeWallets = snapshot.data.wallets.filter((w) => !w.is_archived);
  if (activeWallets.length < 1) {
    throw new BackupServiceError(
      'INVALID_BACKUP_NO_ACTIVE_WALLET',
      'File backup harus memiliki minimal 1 dompet aktif.',
      422
    );
  }

  for (const w of snapshot.data.wallets) {
    if (w.current_balance < 0) {
      throw new BackupServiceError(
        'NEGATIVE_WALLET_BALANCE',
        `Saldo dompet ${w.name} di file backup tidak boleh negatif.`,
        422
      );
    }
    if (w.is_archived && w.current_balance !== 0) {
      throw new BackupServiceError(
        'ARCHIVE_NONZERO_BALANCE',
        `Dompet terarsip ${w.name} harus memiliki saldo Rp0.`,
        422
      );
    }
  }

  const walletIds = assertUniqueIds(snapshot.data.wallets, 'dompet');
  assertUniqueIds(snapshot.data.categories, 'kategori');
  assertUniqueIds(snapshot.data.savingsGoals, 'target tabungan');
  assertUniqueIds(snapshot.data.budgets, 'anggaran');
  assertUniqueIds(snapshot.data.receivables, 'piutang split bill');
  const debtIds = assertUniqueIds(snapshot.data.debts, 'utang/piutang');
  assertUniqueIds(snapshot.data.transactions, 'transaksi');
  assertUniqueIds(snapshot.data.debtPayments, 'pembayaran utang');
  assertUniqueIds(snapshot.data.walletReconciliations, 'rekonsiliasi dompet');
  const recurringBills = snapshot.data.recurringBills ?? [];
  const recurringBillPayments = snapshot.data.recurringBillPayments ?? [];
  const recurringBillIds = assertUniqueIds(recurringBills, 'tagihan rutin');
  assertUniqueIds(recurringBillPayments, 'riwayat bayar tagihan rutin');

  for (const tx of snapshot.data.transactions) {
    if (!walletIds.has(tx.wallet_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada transaksi yang merujuk ke dompet yang tidak ditemukan di file backup.',
        422
      );
    }
    if (tx.target_wallet_id && !walletIds.has(tx.target_wallet_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada transaksi transfer yang merujuk ke dompet tujuan yang tidak ditemukan di file backup.',
        422
      );
    }
    if (tx.to_wallet_id && !walletIds.has(tx.to_wallet_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada transaksi transfer yang merujuk ke dompet tujuan yang tidak ditemukan di file backup.',
        422
      );
    }
  }

  for (const debt of snapshot.data.debts) {
    if (debt.paid_amount > debt.total_amount) {
      throw new BackupServiceError(
        'INVALID_DEBT_AMOUNTS',
        'Nominal terbayar pada catatan utang melebihi total utang.',
        422
      );
    }
    if (debt.source_wallet_id && !walletIds.has(debt.source_wallet_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada catatan utang yang merujuk ke dompet yang tidak ditemukan di file backup.',
        422
      );
    }
  }

  for (const dp of snapshot.data.debtPayments) {
    if (!debtIds.has(dp.debt_id)) {
      throw new BackupServiceError(
        'INVALID_DEBT_REFERENCE',
        'Ada riwayat pembayaran utang yang merujuk ke catatan utang yang tidak ada.',
        422
      );
    }
    if (dp.wallet_id && !walletIds.has(dp.wallet_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada riwayat pembayaran utang yang merujuk ke dompet yang tidak ada.',
        422
      );
    }
  }

  for (const rec of snapshot.data.receivables) {
    if (rec.wallet_id && !walletIds.has(rec.wallet_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada catatan piutang yang merujuk ke dompet yang tidak ditemukan di file backup.',
        422
      );
    }
  }

  for (const wr of snapshot.data.walletReconciliations) {
    if (!walletIds.has(wr.account_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada riwayat rekonsiliasi yang merujuk ke dompet yang tidak ditemukan di file backup.',
        422
      );
    }
  }

  for (const rb of recurringBills) {
    if (rb.default_wallet_id && !walletIds.has(rb.default_wallet_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada tagihan rutin yang merujuk ke dompet yang tidak ditemukan di file backup.',
        422
      );
    }
  }

  for (const rbp of recurringBillPayments) {
    if (!recurringBillIds.has(rbp.recurring_bill_id)) {
      throw new BackupServiceError(
        'INVALID_BACKUP_RECURRING_BILL_REFERENCE',
        'Ada riwayat pembayaran tagihan yang merujuk ke tagihan rutin yang tidak ada.',
        422
      );
    }
    if (!walletIds.has(rbp.wallet_id)) {
      throw new BackupServiceError(
        'INVALID_WALLET_REFERENCE',
        'Ada riwayat pembayaran tagihan yang merujuk ke dompet yang tidak ditemukan di file backup.',
        422
      );
    }
  }

  const defaultWalletId = snapshot.userPreferences?.defaultWalletId;
  if (defaultWalletId && !activeWallets.some((w) => w.id === defaultWalletId)) {
    warnings.push('Dompet utama pada backup tidak aktif dan akan direset otomatis saat pemulihan.');
  }

  return warnings;
}

/**
 * Exports a single-transaction snapshot for the canonical user via migration 033 RPC.
 */
export async function exportUserBackupSnapshot(
  supabase: SupabaseClient,
  userId: string
): Promise<ValidatedBackupSnapshot> {
  const { data, error } = await supabase.rpc('export_user_backup_snapshot', {
    p_user_id: userId,
  });

  if (error || !data) {
    throw new BackupServiceError(
      'BACKUP_EXPORT_FAILED',
      'Gagal mengekspor data backup dari database.',
      500
    );
  }

  return data as ValidatedBackupSnapshot;
}

/**
 * Fetches current record counts for the user to power the read-only restore diff preview.
 */
export async function fetchCurrentBackupCounts(
  supabase: SupabaseClient,
  userId: string
): Promise<BackupCounts> {
  const [
    walletsRes,
    categoriesRes,
    userRes,
    goalsRes,
    budgetsRes,
    receivablesRes,
    debtsRes,
    txRes,
    debtPaymentsRes,
    reconsRes,
    recurringBillsRes,
    recurringBillPaymentsRes,
  ] = await Promise.all([
    supabase.from('wallets').select('id', { count: 'exact', head: true }).eq('user_id', userId),
    supabase.from('categories').select('id', { count: 'exact', head: true }).eq('user_id', userId),
    supabase.from('users').select('payment_accounts').eq('id', userId).maybeSingle(),
    supabase
      .from('savings_goals')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
    supabase
      .from('category_budgets')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
    supabase
      .from('receivables')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
    supabase.from('debts').select('id', { count: 'exact', head: true }).eq('user_id', userId),
    supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
    supabase
      .from('debt_payments')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
    supabase
      .from('wallet_reconciliations')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
    supabase
      .from('recurring_bills')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
    supabase
      .from('recurring_bill_payments')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId),
  ]);

  const failedQuery = [
    ['wallets', walletsRes.error],
    ['categories', categoriesRes.error],
    ['users', userRes.error],
    ['savings_goals', goalsRes.error],
    ['category_budgets', budgetsRes.error],
    ['receivables', receivablesRes.error],
    ['debts', debtsRes.error],
    ['transactions', txRes.error],
    ['debt_payments', debtPaymentsRes.error],
    ['wallet_reconciliations', reconsRes.error],
    ['recurring_bills', recurringBillsRes.error],
    ['recurring_bill_payments', recurringBillPaymentsRes.error],
  ].find(([, err]) => Boolean(err));

  if (failedQuery) {
    const [tableName, err] = failedQuery as [string, { code?: string; message?: string }];
    console.error(`[backup] fetchCurrentBackupCounts failed on ${tableName}:`, err);
    throw new Error(
      `Gagal membaca ringkasan data saat ini (${tableName}: ${err?.code ?? 'DB_ERROR'}).`
    );
  }

  const paymentAccountsRaw = userRes.data?.payment_accounts;
  const paymentAccountsCount = Array.isArray(paymentAccountsRaw)
    ? paymentAccountsRaw.length
    : 0;

  return {
    wallets: walletsRes.count ?? 0,
    categories: categoriesRes.count ?? 0,
    paymentAccounts: paymentAccountsCount,
    savingsGoals: goalsRes.count ?? 0,
    budgets: budgetsRes.count ?? 0,
    receivables: receivablesRes.count ?? 0,
    debts: debtsRes.count ?? 0,
    transactions: txRes.count ?? 0,
    debtPayments: debtPaymentsRes.count ?? 0,
    walletReconciliations: reconsRes.count ?? 0,
    recurringBills: recurringBillsRes.count ?? 0,
    recurringBillPayments: recurringBillPaymentsRes.count ?? 0,
  };
}

/**
 * Read-only dry-run validation & diff preview for a decrypted backup snapshot.
 */
export async function validateBackupSnapshotPreview(
  supabase: SupabaseClient,
  userId: string,
  rawSnapshot: unknown
): Promise<{
  valid: true;
  schemaVersion: 1;
  exportedAt: string;
  backupCounts: BackupCounts;
  currentCounts: BackupCounts;
  warnings: string[];
}> {
  const parsed = BackupSnapshotSchema.safeParse(rawSnapshot);
  if (!parsed.success) {
    throw new BackupServiceError(
      'INVALID_BACKUP_SCHEMA',
      parsed.error.issues[0]?.message ?? 'Struktur data di dalam file backup tidak valid.',
      422
    );
  }

  const warnings = validateBackupReferentialIntegrity(parsed.data);
  const backupCounts = computeSnapshotCounts(parsed.data);
  const currentCounts = await fetchCurrentBackupCounts(supabase, userId);

  return {
    valid: true,
    schemaVersion: parsed.data.schemaVersion,
    exportedAt: parsed.data.exportedAt,
    backupCounts,
    currentCounts,
    warnings,
  };
}

/**
 * Executes atomic all-or-nothing restore via migration 033 RPC, mapping ledger drift
 * or integrity failures cleanly to HTTP 422 without leaking raw SQL internals.
 */
export async function restoreUserBackupAtomic(
  supabase: SupabaseClient,
  userId: string,
  rawSnapshot: unknown
): Promise<{
  restoredAt: string;
  restoredCounts: BackupCounts;
}> {
  const parsed = BackupSnapshotSchema.safeParse(rawSnapshot);
  if (!parsed.success) {
    throw new BackupServiceError(
      'INVALID_BACKUP_SCHEMA',
      parsed.error.issues[0]?.message ?? 'Struktur data di dalam file backup tidak valid.',
      422
    );
  }

  validateBackupReferentialIntegrity(parsed.data);

  const { data, error } = await supabase.rpc('restore_user_backup_atomic', {
    p_user_id: userId,
    p_snapshot: parsed.data,
  });

  if (error) {
    const rawMessage = String(error.message ?? '');
    if (rawMessage.includes('RESTORE_LEDGER_DRIFT_DETECTED')) {
      throw new BackupServiceError(
        'RESTORE_LEDGER_DRIFT_DETECTED',
        'Pemulihan dibatalkan otomatis: saldo dompet di file backup tidak sinkron dengan riwayat ledger. Data saat ini tetap utuh.',
        422
      );
    }
    if (
      rawMessage.includes('INVALID_BACKUP_') ||
      rawMessage.includes('INVALID_WALLET_REFERENCE') ||
      rawMessage.includes('INVALID_DEBT_REFERENCE') ||
      rawMessage.includes('INVALID_AMOUNT_OUT_OF_RANGE') ||
      rawMessage.includes('UNSUPPORTED_SCHEMA_VERSION') ||
      rawMessage.includes('INVALID_SNAPSHOT_') ||
      rawMessage.includes('duplicate key value')
    ) {
      throw new BackupServiceError(
        'INVALID_BACKUP_INTEGRITY',
        'File backup tidak lolos pemeriksaan integritas database. Pemulihan dibatalkan dan data saat ini tetap aman.',
        422
      );
    }

    throw new BackupServiceError(
      'BACKUP_RESTORE_FAILED',
      'Terjadi gangguan saat memulihkan data. Semua perubahan telah dibatalkan otomatis.',
      500
    );
  }

  const result = (data ?? {}) as {
    restoredAt?: string;
    restoredCounts?: BackupCounts;
  };

  return {
    restoredAt: result.restoredAt ?? new Date().toISOString(),
    restoredCounts: result.restoredCounts ?? computeSnapshotCounts(parsed.data),
  };
}
