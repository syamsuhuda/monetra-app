import type { SupabaseClient } from '@supabase/supabase-js';
import {
  NegativeTargetBalanceError,
  WalletArchivedError,
  isNegativeTargetBalanceError,
  isWalletArchivedError,
  parseInsufficientBalanceError,
} from '../../lib/insufficientBalance';
import type {
  ReconcileBalanceRpcResult,
  TransferInput,
  TransferRpcResult,
  UserRecord,
  WalletRecord,
} from '../../types/domain';

export interface ManagedWalletItem {
  id: string;
  name: string;
  slug: string;
  type: 'cash' | 'bank' | 'ewallet' | 'investment';
  initialBalance: number;
  currentBalance: number;
  isArchived: boolean;
  isEmergencyFund: boolean;
  archivedAt: string | null;
  lastReconciledAt: string | null;
  isDefault: boolean;
}

export class WalletServiceError extends Error {
  constructor(
    public readonly code:
      | 'WALLET_NOT_FOUND'
      | 'WALLET_NAME_REQUIRED'
      | 'WALLET_NAME_DUPLICATE'
      | 'WALLET_INVALID_INITIAL_BALANCE'
      | 'WALLET_BALANCE_NOT_ZERO'
      | 'LAST_ACTIVE_WALLET'
      | 'WALLET_ARCHIVED'
      | 'SAME_WALLET_TRANSFER',
    message: string,
    public readonly status: 400 | 404 | 409 = 400
  ) {
    super(message);
    this.name = 'WalletServiceError';
  }
}

function slugifyWalletName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'dompet';
}

export class WalletService {
  constructor(private readonly supabase: SupabaseClient) {}

  async getUserWallets(userId: string): Promise<WalletRecord[]> {
    const { data, error } = await this.supabase
      .from('wallets')
      .select(
        'id, user_id, name, slug, type, initial_balance, current_balance, is_archived, is_emergency_fund, last_reconciled_at'
      )
      .eq('user_id', userId)
      .eq('is_archived', false)
      .order('created_at', { ascending: true });

    if (error) {
      throw new Error(`Supabase wallets lookup failed: ${error.code ?? 'ERR'}`);
    }

    return (data ?? []) as WalletRecord[];
  }

  async getAllUserWallets(userId: string): Promise<WalletRecord[]> {
    const { data, error } = await this.supabase
      .from('wallets')
      .select('id, user_id, name, slug, type, initial_balance, current_balance, is_archived, is_emergency_fund')
      .eq('user_id', userId)
      .order('created_at', { ascending: true });

    if (error) {
      throw new Error(`Supabase wallets lookup failed: ${error.code ?? 'ERR'}`);
    }

    return (data ?? []) as WalletRecord[];
  }

  async listManagedWallets(
    userId: string,
    includeArchived: boolean = true
  ): Promise<{ wallets: ManagedWalletItem[]; defaultWalletId: string | null }> {
    let walletQuery = this.supabase
      .from('wallets')
      .select(
        'id, name, slug, type, initial_balance, current_balance, is_archived, is_emergency_fund, archived_at, last_reconciled_at, created_at'
      )
      .eq('user_id', userId)
      .order('is_archived', { ascending: true })
      .order('created_at', { ascending: true });

    if (!includeArchived) {
      walletQuery = walletQuery.eq('is_archived', false);
    }

    const [walletsRes, userRes] = await Promise.all([
      walletQuery,
      this.supabase
        .from('users')
        .select('default_wallet_id')
        .eq('id', userId)
        .maybeSingle(),
    ]);

    if (walletsRes.error) {
      throw new Error(`Supabase wallets list failed: ${walletsRes.error.code ?? 'ERR'}`);
    }

    const rawDefaultId =
      (userRes.data as { default_wallet_id?: string | null } | null)
        ?.default_wallet_id ?? null;
    const rows = (walletsRes.data ?? []) as Array<{
      id: string;
      name: string;
      slug: string;
      type: string;
      initial_balance: number;
      current_balance: number;
      is_archived: boolean;
      is_emergency_fund?: boolean;
      archived_at?: string | null;
      last_reconciled_at?: string | null;
    }>;

    const activeRows = rows.filter((r) => !r.is_archived);
    const effectiveDefaultId =
      rawDefaultId && activeRows.some((r) => r.id === rawDefaultId)
        ? rawDefaultId
        : activeRows[0]?.id ?? null;

    return {
      defaultWalletId: effectiveDefaultId,
      wallets: rows.map((r) => ({
        id: String(r.id),
        name: String(r.name),
        slug: String(r.slug),
        type: (r.type as ManagedWalletItem['type']) || 'cash',
        initialBalance: Number(r.initial_balance ?? 0),
        currentBalance: Number(r.current_balance ?? 0),
        isArchived: Boolean(r.is_archived),
        isEmergencyFund: Boolean(r.is_emergency_fund),
        archivedAt: r.archived_at ?? null,
        lastReconciledAt: r.last_reconciled_at ?? null,
        isDefault: String(r.id) === effectiveDefaultId && !r.is_archived,
      })),
    };
  }

  async createWallet(
    userId: string,
    input: {
      name: string;
      initialBalance?: number;
      type?: 'cash' | 'bank' | 'ewallet' | 'investment';
      isEmergencyFund?: boolean;
    }
  ): Promise<ManagedWalletItem> {
    const cleanName = input.name.trim();
    if (!cleanName || cleanName.length > 50) {
      throw new WalletServiceError(
        'WALLET_NAME_REQUIRED',
        'Nama dompet wajib diisi (maks 50 karakter).',
        400
      );
    }

    const initialBalance = Math.round(input.initialBalance ?? 0);
    if (!Number.isSafeInteger(initialBalance) || initialBalance < 0) {
      throw new WalletServiceError(
        'WALLET_INVALID_INITIAL_BALANCE',
        'Saldo awal dompet harus berupa angka >= 0.',
        400
      );
    }

    const activeWallets = await this.getUserWallets(userId);
    const duplicate = activeWallets.find(
      (w) => w.name.trim().toLowerCase() === cleanName.toLowerCase()
    );
    if (duplicate) {
      throw new WalletServiceError(
        'WALLET_NAME_DUPLICATE',
        `Dompet "${cleanName}" sudah ada di daftar dompet aktif.`,
        409
      );
    }

    const baseSlug = slugifyWalletName(cleanName);
    const slugTaken = activeWallets.some(
      (w) => w.slug.toLowerCase() === baseSlug
    );
    const slug = slugTaken
      ? `${baseSlug}-${Math.random().toString(36).slice(2, 6)}`
      : baseSlug;

    const walletType = input.type ?? 'bank';
    const { data, error } = await this.supabase
      .from('wallets')
      .insert({
        user_id: userId,
        name: cleanName,
        slug,
        type: walletType,
        initial_balance: initialBalance,
        current_balance: initialBalance,
        is_archived: false,
        ...(input.isEmergencyFund !== undefined
          ? { is_emergency_fund: Boolean(input.isEmergencyFund) }
          : {}),
        ledger_baseline_synced: true,
      })
      .select(
        'id, name, slug, type, initial_balance, current_balance, is_archived, is_emergency_fund, archived_at, last_reconciled_at'
      )
      .single();

    if (error || !data) {
      if (error?.code === '23505') {
        throw new WalletServiceError(
          'WALLET_NAME_DUPLICATE',
          `Dompet "${cleanName}" sudah ada.`,
          409
        );
      }
      throw new Error(`Supabase createWallet failed: ${error?.code ?? 'ERR'}`);
    }

    const created = data as {
      id: string;
      name: string;
      slug: string;
      type: ManagedWalletItem['type'];
      initial_balance: number;
      current_balance: number;
      is_archived: boolean;
      is_emergency_fund?: boolean;
      archived_at?: string | null;
      last_reconciled_at?: string | null;
    };

    let isDefault = false;
    if (activeWallets.length === 0) {
      await this.supabase
        .from('users')
        .update({ default_wallet_id: created.id })
        .eq('id', userId);
      isDefault = true;
    }

    return {
      id: String(created.id),
      name: String(created.name),
      slug: String(created.slug),
      type: created.type ?? walletType,
      initialBalance: Number(created.initial_balance ?? initialBalance),
      currentBalance: Number(created.current_balance ?? initialBalance),
      isArchived: Boolean(created.is_archived),
      isEmergencyFund: Boolean(created.is_emergency_fund ?? input.isEmergencyFund),
      archivedAt: created.archived_at ?? null,
      lastReconciledAt: created.last_reconciled_at ?? null,
      isDefault,
    };
  }

  async updateWallet(
    userId: string,
    walletId: string,
    patch: {
      name?: string;
      isArchived?: boolean;
      isEmergencyFund?: boolean;
    }
  ): Promise<ManagedWalletItem> {
    const { data: existing, error: findErr } = await this.supabase
      .from('wallets')
      .select(
        'id, user_id, name, slug, type, initial_balance, current_balance, is_archived, is_emergency_fund, archived_at, last_reconciled_at'
      )
      .eq('id', walletId)
      .eq('user_id', userId)
      .maybeSingle();

    if (findErr) {
      throw new Error(`Supabase wallet lookup failed: ${findErr.code ?? 'ERR'}`);
    }
    if (!existing) {
      throw new WalletServiceError('WALLET_NOT_FOUND', 'Dompet tidak ditemukan.', 404);
    }

    const row = existing as {
      id: string;
      name: string;
      slug: string;
      type: ManagedWalletItem['type'];
      initial_balance: number;
      current_balance: number;
      is_archived: boolean;
      is_emergency_fund?: boolean;
      archived_at?: string | null;
      last_reconciled_at?: string | null;
    };

    const activeWallets = await this.getUserWallets(userId);
    const updates: Record<string, unknown> = {};
    const targetName =
      patch.name !== undefined ? patch.name.trim() : row.name;

    if (patch.name !== undefined) {
      if (!targetName || targetName.length > 50) {
        throw new WalletServiceError(
          'WALLET_NAME_REQUIRED',
          'Nama dompet wajib diisi (maks 50 karakter).',
          400
        );
      }
      const willBeActive =
        patch.isArchived !== undefined ? !patch.isArchived : !row.is_archived;
      if (willBeActive) {
        const dup = activeWallets.find(
          (w) =>
            w.id !== walletId &&
            w.name.trim().toLowerCase() === targetName.toLowerCase()
        );
        if (dup) {
          throw new WalletServiceError(
            'WALLET_NAME_DUPLICATE',
            `Dompet "${targetName}" sudah ada di daftar dompet aktif.`,
            409
          );
        }
      }
      updates.name = targetName;
      updates.slug = slugifyWalletName(targetName);
    }

    const shouldArchiveAtomically = patch.isArchived === true && !row.is_archived;
    const willBeArchived =
      patch.isArchived !== undefined ? patch.isArchived : row.is_archived;

    if (patch.isEmergencyFund !== undefined) {
      if (willBeArchived && patch.isEmergencyFund) {
        throw new WalletServiceError(
          'WALLET_ARCHIVED',
          'Dompet yang diarsipkan tidak dapat ditandai sebagai Dana Darurat.',
          400
        );
      }
      updates.is_emergency_fund = Boolean(patch.isEmergencyFund);
    }

    if (patch.isArchived === false && row.is_archived) {
      const dup = activeWallets.find(
        (w) =>
          w.id !== walletId &&
          w.name.trim().toLowerCase() === targetName.toLowerCase()
      );
      if (dup) {
        throw new WalletServiceError(
          'WALLET_NAME_DUPLICATE',
          `Tidak bisa mengaktifkan kembali karena dompet "${targetName}" sudah ada.`,
          409
        );
      }
      updates.is_archived = false;
      updates.archived_at = null;
    }

    let updatedRow = row;
    if (Object.keys(updates).length > 0) {
      let updateQuery = this.supabase
        .from('wallets')
        .update(updates)
        .eq('id', walletId)
        .eq('user_id', userId);

      // CONC-M4: Prevent non-unarchive updates from mutating a concurrently archived wallet
      if (patch.isArchived !== false && !row.is_archived) {
        updateQuery = updateQuery.eq('is_archived', false);
      }

      const { data: saved, error: updErr } = await updateQuery
        .select(
          'id, name, slug, type, initial_balance, current_balance, is_archived, is_emergency_fund, archived_at, last_reconciled_at'
        )
        .single();

      if (updErr || !saved) {
        if (updErr?.code === '23505') {
          throw new WalletServiceError(
            'WALLET_NAME_DUPLICATE',
            `Dompet "${targetName}" sudah ada.`,
            409
          );
        }
        throw new Error(`Supabase updateWallet failed: ${updErr?.code ?? 'ERR'}`);
      }
      updatedRow = saved as typeof row;
    }

    let currentDefaultId: string | null = null;
    if (shouldArchiveAtomically) {
      const { data: archRes, error: archErr } = await this.supabase.rpc(
        'archive_wallet_atomic',
        {
          p_user_id: userId,
          p_wallet_id: walletId,
        }
      );

      if (archErr) {
        const msg = archErr.message ?? '';
        if (msg.includes('WALLET_BALANCE_NOT_ZERO')) {
          throw new WalletServiceError(
            'WALLET_BALANCE_NOT_ZERO',
            'Kosongkan saldo dompet ke Rp0 lewat Transfer atau Cocokkan Saldo sebelum mengarsipkan.',
            400
          );
        }
        if (msg.includes('LAST_ACTIVE_WALLET')) {
          throw new WalletServiceError(
            'LAST_ACTIVE_WALLET',
            'Minimal harus ada 1 dompet aktif.',
            400
          );
        }
        if (msg.includes('WALLET_NOT_FOUND')) {
          throw new WalletServiceError(
            'WALLET_NOT_FOUND',
            'Dompet tidak ditemukan.',
            404
          );
        }
        throw new Error(`Supabase archive_wallet_atomic failed: ${archErr.code ?? 'ERR'}`);
      }

      const archObj = (archRes ?? {}) as { newDefaultWalletId?: string | null };
      currentDefaultId = archObj.newDefaultWalletId ?? null;
      updatedRow = {
        ...updatedRow,
        is_archived: true,
        archived_at: updatedRow.archived_at ?? new Date().toISOString(),
      };
    } else {
      const { data: userData } = await this.supabase
        .from('users')
        .select('default_wallet_id')
        .eq('id', userId)
        .maybeSingle();

      currentDefaultId =
        (userData as { default_wallet_id?: string | null } | null)
          ?.default_wallet_id ?? null;
    }

    return {
      id: String(updatedRow.id),
      name: String(updatedRow.name),
      slug: String(updatedRow.slug),
      type: updatedRow.type,
      initialBalance: Number(updatedRow.initial_balance ?? 0),
      currentBalance: Number(updatedRow.current_balance ?? 0),
      isArchived: Boolean(updatedRow.is_archived),
      isEmergencyFund: Boolean(updatedRow.is_emergency_fund),
      archivedAt: updatedRow.archived_at ?? null,
      lastReconciledAt: updatedRow.last_reconciled_at ?? null,
      isDefault:
        !updatedRow.is_archived && String(updatedRow.id) === currentDefaultId,
    };
  }

  async setDefaultWallet(
    userId: string,
    walletId: string
  ): Promise<{ defaultWalletId: string }> {
    const { data: existing, error: findErr } = await this.supabase
      .from('wallets')
      .select('id, is_archived')
      .eq('id', walletId)
      .eq('user_id', userId)
      .maybeSingle();

    if (findErr) {
      throw new Error(`Supabase wallet lookup failed: ${findErr.code ?? 'ERR'}`);
    }
    if (!existing) {
      throw new WalletServiceError('WALLET_NOT_FOUND', 'Dompet tidak ditemukan.', 404);
    }
    if ((existing as { is_archived?: boolean }).is_archived) {
      throw new WalletServiceError(
        'WALLET_ARCHIVED',
        'Dompet yang diarsipkan tidak bisa dijadikan dompet utama.',
        400
      );
    }

    const { error: updErr } = await this.supabase
      .from('users')
      .update({ default_wallet_id: walletId })
      .eq('id', userId);

    if (updErr) {
      throw new Error(`Supabase setDefaultWallet failed: ${updErr.code ?? 'ERR'}`);
    }

    return { defaultWalletId: walletId };
  }

  async resolveWallet(
    user: UserRecord,
    walletSlug: string | null,
    getWalletsFn: (userId: string) => Promise<WalletRecord[]> = (uid) =>
      this.getUserWallets(uid)
  ): Promise<{ wallet: WalletRecord | null; availableWallets: WalletRecord[] }> {
    const wallets = await getWalletsFn(user.id);
    if (wallets.length === 0) {
      return { wallet: null, availableWallets: [] };
    }

    if (walletSlug) {
      const target = walletSlug.toLowerCase();
      const matched = wallets.find(
        (w) => w.slug.toLowerCase() === target || w.name.toLowerCase() === target
      );
      return { wallet: matched ?? null, availableWallets: wallets };
    }

    const defaultWallet =
      (user.default_wallet_id
        ? wallets.find((w) => w.id === user.default_wallet_id)
        : undefined) ?? wallets[0];

    return { wallet: defaultWallet, availableWallets: wallets };
  }

  async transferBetweenWallets(
    input: TransferInput
  ): Promise<TransferRpcResult> {
    if (input.fromWalletId === input.toWalletId) {
      throw new WalletServiceError(
        'SAME_WALLET_TRANSFER',
        'Dompet asal dan tujuan transfer tidak boleh sama.',
        400
      );
    }

    const { data, error } = await this.supabase.rpc('transfer_between_wallets', {
      p_user_id: input.userId,
      p_from_wallet_id: input.fromWalletId,
      p_to_wallet_id: input.toWalletId,
      p_amount: input.amount,
      p_admin_fee: input.adminFee ?? 0,
      p_description: input.description ?? 'Transfer antar dompet',
      p_source: input.source ?? 'whatsapp',
      p_external_message_id: input.externalMessageId ?? null,
      p_transaction_date: input.transactionDate ?? null,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'transfer');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      throw new Error(
        `Supabase transfer_between_wallets failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as TransferRpcResult;
  }

  async reconcileWalletBalance(
    userId: string,
    walletId: string,
    targetBalance: number,
    externalMessageId?: string | null
  ): Promise<ReconcileBalanceRpcResult> {
    if (!Number.isFinite(targetBalance) || Math.round(targetBalance) < 0) {
      throw new NegativeTargetBalanceError(
        'Saldo dompet target tidak boleh negatif (minimal Rp0).'
      );
    }

    const { data, error } = await this.supabase.rpc(
      'reconcile_wallet_balance',
      {
        p_user_id: userId,
        p_wallet_id: walletId,
        p_target_balance: Math.round(targetBalance),
        p_external_message_id: externalMessageId ?? null,
      }
    );

    if (error) {
      if (isNegativeTargetBalanceError(error)) {
        throw new NegativeTargetBalanceError();
      }
      const insufficient = parseInsufficientBalanceError(error, 'outflow');
      if (insufficient) {
        throw new NegativeTargetBalanceError();
      }
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      throw new Error(
        `Supabase reconcile_wallet_balance failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as ReconcileBalanceRpcResult;
  }
}
