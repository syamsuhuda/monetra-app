import { describe, expect, it } from 'vitest';
import {
  BackupServiceError,
  BackupSnapshotSchema,
  computeSnapshotCounts,
  validateBackupReferentialIntegrity,
  type ValidatedBackupSnapshot,
} from './backupService';

const WALLET_1 = '11111111-1111-4111-8111-111111111111';
const WALLET_2 = '22222222-2222-4222-8222-222222222222';
const CAT_1 = '33333333-3333-4333-8333-333333333333';
const TX_1 = '44444444-4444-4444-8444-444444444444';
const DEBT_1 = '55555555-5555-4555-8555-555555555555';
const DP_1 = '66666666-6666-4666-8666-666666666666';

function buildValidSnapshot(): ValidatedBackupSnapshot {
  return BackupSnapshotSchema.parse({
    schemaVersion: 1,
    exportedAt: '2026-11-24T07:00:00.000Z',
    userPreferences: { defaultWalletId: WALLET_1 },
    systemCategoryRefs: [
      { id: CAT_1, name: 'Makanan', slug: 'makanan', type: 'expense' },
    ],
    data: {
      wallets: [
        {
          id: WALLET_1,
          name: 'BCA',
          slug: 'bca',
          type: 'bank',
          initial_balance: 1_000_000,
          current_balance: 900_000,
          is_archived: false,
        },
        {
          id: WALLET_2,
          name: 'OVO Lama',
          slug: 'ovo-lama',
          type: 'ewallet',
          initial_balance: 0,
          current_balance: 0,
          is_archived: true,
        },
      ],
      categories: [],
      paymentAccounts: [],
      savingsGoals: [],
      budgets: [],
      receivables: [],
      debts: [
        {
          id: DEBT_1,
          direction: 'receivable',
          counterparty_name: 'Budi',
          total_amount: 500_000,
          paid_amount: 100_000,
          status: 'partial',
          source_wallet_id: WALLET_1,
          affects_wallet: false,
        },
      ],
      transactions: [
        {
          id: TX_1,
          wallet_id: WALLET_1,
          category_id: CAT_1,
          type: 'expense',
          amount: 100_000,
          description: 'Makan siang',
          source: 'web',
        },
      ],
      debtPayments: [
        {
          id: DP_1,
          debt_id: DEBT_1,
          wallet_id: WALLET_1,
          amount: 100_000,
        },
      ],
      walletReconciliations: [],
    },
  });
}

describe('backupService validation & referential invariants', () => {
  it('accepts a valid snapshot and computes accurate counts', () => {
    const snap = buildValidSnapshot();
    const warnings = validateBackupReferentialIntegrity(snap);
    expect(warnings).toEqual([]);

    const counts = computeSnapshotCounts(snap);
    expect(counts.wallets).toBe(2);
    expect(counts.transactions).toBe(1);
    expect(counts.debts).toBe(1);
    expect(counts.debtPayments).toBe(1);
  });

  it('rejects snapshots with zero active (all archived) wallets', () => {
    const snap = buildValidSnapshot();
    snap.data.wallets[0]!.is_archived = true;

    expect(() => validateBackupReferentialIntegrity(snap)).toThrowError(BackupServiceError);
    try {
      validateBackupReferentialIntegrity(snap);
    } catch (err) {
      expect((err as BackupServiceError).code).toBe('INVALID_BACKUP_NO_ACTIVE_WALLET');
    }
  });

  it('rejects transactions pointing to non-existent wallets', () => {
    const snap = buildValidSnapshot();
    snap.data.transactions[0]!.wallet_id = '99999999-9999-4999-8999-999999999999';

    try {
      validateBackupReferentialIntegrity(snap);
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(BackupServiceError);
      expect((err as BackupServiceError).code).toBe('INVALID_WALLET_REFERENCE');
    }
  });

  it('rejects debt payments pointing to non-existent debts', () => {
    const snap = buildValidSnapshot();
    snap.data.debtPayments[0]!.debt_id = '99999999-9999-4999-8999-999999999999';

    try {
      validateBackupReferentialIntegrity(snap);
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(BackupServiceError);
      expect((err as BackupServiceError).code).toBe('INVALID_DEBT_REFERENCE');
    }
  });

  it('rejects duplicate wallet IDs and debt paid_amount > total_amount', () => {
    const dupSnap = buildValidSnapshot();
    dupSnap.data.wallets.push({ ...dupSnap.data.wallets[0]! });
    expect(() => validateBackupReferentialIntegrity(dupSnap)).toThrowError(
      BackupServiceError
    );

    const overpaidSnap = buildValidSnapshot();
    overpaidSnap.data.debts[0]!.paid_amount = 999_999;
    try {
      validateBackupReferentialIntegrity(overpaidSnap);
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as BackupServiceError).code).toBe('INVALID_DEBT_AMOUNTS');
    }
  });

  it('warns when defaultWalletId points to an archived wallet', () => {
    const snap = buildValidSnapshot();
    snap.userPreferences = { defaultWalletId: WALLET_2 };
    const warnings = validateBackupReferentialIntegrity(snap);
    expect(warnings.length).toBe(1);
  });
});
