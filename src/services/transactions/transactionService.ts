import type { SupabaseClient } from '@supabase/supabase-js';
import { getWibPeriodRange } from '../../lib/formatter';
import {
  InsufficientBalanceError,
  WalletArchivedError,
  isWalletArchivedError,
  parseInsufficientBalanceError,
} from '../../lib/insufficientBalance';
import type {
  CategoryRecord,
  ConfirmPendingReceiptRpcResult,
  ConfirmSplitSelfResult,
  ConfirmSplitTalanganResult,
  PendingReceiptItem,
  PendingReceiptRecord,
  PeriodSummaryRpcResult,
  QuickTalanganRpcResult,
  ReceivableRecord,
  ReconcileBalanceRpcResult,
  RecordTransactionInput,
  RecordTransactionRpcResult,
  SettleReceivableResult,
  TransferInput,
  TransferRpcResult,
  UndoBatchRpcResult,
  UndoTransactionRpcResult,
  UpdateTransactionCategoryRpcResult,
  UpdateTransactionWalletRpcResult,
  UserRecord,
  WalletRecord,
} from '../../types/domain';
import type { SplitBillResult } from '../splitBillService';
import type { SplitDraftState } from '../splitBillSession';
import { CategoryService } from './categoryService';
import {
  FinancialQueryService,
  type FinancialQuerySummary,
  type RecentContextTransactionItem,
} from './financialQueryService';
import { ReceiptDraftService } from './receiptDraftService';
import { WalletService } from './walletService';

/**
 * Facade over modular transaction, wallet, category, receipt-draft, and query services.
 * Shares a single SupabaseClient instance across all internal sub-services and preserves
 * 100% of existing public method signatures.
 */
export class TransactionService {
  private readonly walletService: WalletService;
  private readonly categoryService: CategoryService;
  private readonly receiptDraftService: ReceiptDraftService;
  private readonly financialQueryService: FinancialQueryService;

  constructor(private readonly supabase: SupabaseClient) {
    this.walletService = new WalletService(supabase);
    this.categoryService = new CategoryService(supabase);
    this.receiptDraftService = new ReceiptDraftService(supabase);
    this.financialQueryService = new FinancialQueryService(supabase);
  }

  getClient(): SupabaseClient {
    return this.supabase;
  }

  getSupabaseClient(): SupabaseClient {
    return this.supabase;
  }

  async findWhitelistedUser(phoneNumber: string): Promise<UserRecord | null> {
    const { data, error } = await this.supabase
      .from('users')
      .select('id, phone_number, telegram_chat_id, full_name, default_wallet_id, currency, timezone')
      .eq('phone_number', phoneNumber)
      .maybeSingle();

    if (error) {
      throw new Error(`Supabase user lookup failed: ${error.code ?? 'ERR'}`);
    }

    return data as UserRecord | null;
  }

  async findUserByTelegramChatId(chatId: number): Promise<UserRecord | null> {
    const { data, error } = await this.supabase
      .from('users')
      .select('id, phone_number, telegram_chat_id, full_name, default_wallet_id, currency, timezone')
      .eq('telegram_chat_id', chatId)
      .maybeSingle();

    if (error) {
      throw new Error(`Supabase telegram user lookup failed: ${error.code ?? 'ERR'}`);
    }

    return data as UserRecord | null;
  }

  async resolveCanonicalUser(
    appUserId?: string,
    defaultFullName = 'Syamsu Huda'
  ): Promise<UserRecord | null> {
    if (appUserId && appUserId.trim()) {
      const { data, error } = await this.supabase
        .from('users')
        .select('id, phone_number, telegram_chat_id, full_name, default_wallet_id, currency, timezone')
        .eq('id', appUserId.trim())
        .maybeSingle();

      if (error) {
        throw new Error(`Supabase canonical user lookup failed: ${error.code ?? 'ERR'}`);
      }
      if (data) {
        return data as UserRecord;
      }
    }

    const { data, error } = await this.supabase
      .from('users')
      .select('id, phone_number, telegram_chat_id, full_name, default_wallet_id, currency, timezone')
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Supabase canonical user lookup failed: ${error.code ?? 'ERR'}`);
    }
    if (data) {
      return data as UserRecord;
    }

    // Safe fallback when database has no users yet and APP_USER_ID is empty
    const { data: created, error: createError } = await this.supabase
      .from('users')
      .insert({
        phone_number: 'monetra-owner',
        full_name: defaultFullName,
        currency: 'IDR',
        timezone: 'Asia/Jakarta',
      })
      .select('id, phone_number, telegram_chat_id, full_name, default_wallet_id, currency, timezone')
      .single();

    if (createError) {
      throw new Error(`Supabase canonical user fallback insert failed: ${createError.code ?? 'ERR'}`);
    }
    return created as UserRecord;
  }

  // --- Wallet Domain Delegations ---

  getUserWallets(userId: string): Promise<WalletRecord[]> {
    return this.walletService.getUserWallets(userId);
  }

  resolveWallet(
    user: UserRecord,
    walletSlug: string | null
  ): Promise<{ wallet: WalletRecord | null; availableWallets: WalletRecord[] }> {
    return this.walletService.resolveWallet(user, walletSlug, (uid) =>
      this.getUserWallets(uid)
    );
  }

  transferBetweenWallets(input: TransferInput): Promise<TransferRpcResult> {
    return this.walletService.transferBetweenWallets(input);
  }

  reconcileWalletBalance(
    userId: string,
    walletId: string,
    targetBalance: number,
    externalMessageId?: string | null
  ): Promise<ReconcileBalanceRpcResult> {
    return this.walletService.reconcileWalletBalance(
      userId,
      walletId,
      targetBalance,
      externalMessageId
    );
  }

  // --- Category Domain Delegations ---

  resolveCategory(
    userId: string,
    type: 'expense' | 'income',
    categorySlug: string | null,
    description: string
  ): Promise<CategoryRecord> {
    return this.categoryService.resolveCategory(
      userId,
      type,
      categorySlug,
      description
    );
  }

  getCategoriesByType(
    userId: string,
    type: 'expense' | 'income'
  ): Promise<CategoryRecord[]> {
    return this.categoryService.getCategoriesByType(userId, type);
  }

  // --- Core Transaction CRUD & Atomic RPCs ---

  async recordTransaction(
    input: RecordTransactionInput
  ): Promise<RecordTransactionRpcResult> {
    const { data, error } = await this.supabase.rpc('record_transaction', {
      p_user_id: input.userId,
      p_wallet_id: input.walletId,
      p_category_id: input.categoryId,
      p_type: input.type,
      p_amount: input.amount,
      p_description: input.description,
      p_source: input.source ?? 'whatsapp',
      p_external_message_id: input.externalMessageId ?? null,
      p_transaction_date: input.transactionDate ?? null,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'outflow');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      if ((error.message ?? '').includes('CATEGORY_TYPE_MISMATCH')) {
        throw new Error('CATEGORY_TYPE_MISMATCH');
      }
      throw new Error(`Supabase record_transaction failed: ${error.code ?? 'ERR'}`);
    }

    return data as RecordTransactionRpcResult;
  }

  /**
   * Atomically records a multi-item batch (zero partial writes on shortfall).
   * Pre-validates cumulative outflows per wallet, prefers the atomic Postgres
   * `record_transactions_batch` RPC, and falls back to sequential `recordTransaction`
   * only when the batch RPC is absent (e.g. legacy test mocks).
   */
  async recordTransactionsBatch(
    inputs: RecordTransactionInput[]
  ): Promise<{
    recordedCount: number;
    items: RecordTransactionRpcResult[];
    totalBalance?: number;
  }> {
    if (inputs.length === 0) {
      return { recordedCount: 0, items: [] };
    }

    const userId = inputs[0].userId;

    // 1. Cumulative per-wallet validation before any write
    let wallets: WalletRecord[] = [];
    if (typeof this.supabase?.from === 'function') {
      try {
        wallets = await this.getAllUserWallets(userId);
      } catch {
        wallets = [];
      }
    }

    if (wallets.length > 0) {
      const walletMap = new Map(wallets.map((w) => [w.id, w]));
      const initBal = new Map<string, number>();
      const runningBal = new Map<string, number>();
      const minRunningBal = new Map<string, number>();
      const failedOrder: string[] = [];

      for (const item of inputs) {
        const w = walletMap.get(item.walletId);
        if (!w) continue;
        if (w.is_archived) {
          throw new WalletArchivedError(
            `Dompet ${w.name} sudah diarsipkan dan tidak dapat digunakan.`
          );
        }
        if (!initBal.has(w.id)) {
          const initial = Math.round(Number(w.current_balance) || 0);
          initBal.set(w.id, initial);
          runningBal.set(w.id, initial);
        }
        const curr = runningBal.get(w.id)!;
        const next =
          item.type === 'expense'
            ? curr - Math.round(item.amount)
            : curr + Math.round(item.amount);
        runningBal.set(w.id, next);
        if (next < 0) {
          const prevMin = minRunningBal.get(w.id);
          if (prevMin === undefined) {
            minRunningBal.set(w.id, next);
            failedOrder.push(w.id);
          } else if (next < prevMin) {
            minRunningBal.set(w.id, next);
          }
        }
      }

      if (failedOrder.length > 0) {
        const failedId = failedOrder[0];
        const w = walletMap.get(failedId)!;
        const initial = initBal.get(failedId)!;
        const shortfall = Math.abs(minRunningBal.get(failedId)!);
        throw new InsufficientBalanceError({
          walletName: w.name,
          currentBalance: Math.max(0, initial),
          requiredAmount: Math.max(0, initial) + shortfall,
          shortfall,
          operation: 'batch',
        });
      }
    }

    // 2. Execute via atomic SQL RPC when available
    const rpcItems = inputs.map((item) => ({
      wallet_id: item.walletId,
      category_id: item.categoryId,
      type: item.type,
      amount: item.amount,
      description: item.description,
      source: item.source ?? 'whatsapp',
      external_message_id: item.externalMessageId ?? null,
      transaction_date: item.transactionDate ?? null,
    }));

    const { data, error } = await this.supabase.rpc('record_transactions_batch', {
      p_user_id: userId,
      p_items: rpcItems,
    });

    if (!error && data && typeof data === 'object') {
      const raw = data as {
        recorded_count?: number;
        items?: RecordTransactionRpcResult[];
        total_balance?: number;
      };
      const items = Array.isArray(raw.items) ? raw.items : [];
      return {
        recordedCount: Number(raw.recorded_count ?? items.length),
        items,
        totalBalance:
          typeof raw.total_balance === 'number' ? raw.total_balance : undefined,
      };
    }

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'batch');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();

      const errText = `${error.code ?? ''} ${error.message ?? ''}`;
      const rpcUnavailable =
        error.code === 'PGRST202' ||
        error.code === '42883' ||
        /could not find the function|unknown rpc|unimplemented/i.test(errText);

      if (!rpcUnavailable) {
        throw new Error(
          `Supabase record_transactions_batch failed: ${error.code ?? 'ERR'}`
        );
      }
    }

    // 3. Fallback when batch RPC isn't registered in DB/mock (cumulative balance already validated)
    const recordedItems: RecordTransactionRpcResult[] = [];
    for (const item of inputs) {
      const res = await this.recordTransaction(item);
      recordedItems.push(res);
    }
    const last = recordedItems[recordedItems.length - 1];
    return {
      recordedCount: recordedItems.length,
      items: recordedItems,
      totalBalance:
        typeof last?.total_balance === 'number' ? last.total_balance : undefined,
    };
  }

  async getTransactionDetail(
    userId: string,
    transactionId: string
  ): Promise<{
    id: string;
    type: 'expense' | 'income' | 'transfer' | 'adjustment';
    amount: number;
    description: string;
    transaction_date: string;
    wallet_id: string;
    wallet_name: string;
    wallet_balance: number;
    category_id: string;
    category_name: string;
    category_icon: string;
    total_balance: number;
  } | null> {
    const { data, error } = await this.supabase
      .from('transactions')
      .select(
        'id, type, amount, description, transaction_date, wallet_id, category_id'
      )
      .eq('id', transactionId)
      .eq('user_id', userId)
      .is('deleted_at', null)
      .maybeSingle();

    if (error || !data) return null;

    const wallets = await this.getAllUserWallets(userId);
    const totalBalance = wallets
      .filter((w) => !w.is_archived)
      .reduce((sum, w) => sum + Number(w.current_balance ?? 0), 0);
    const row = data as unknown as {
      id: string;
      type: 'expense' | 'income' | 'transfer' | 'adjustment';
      amount: number;
      description: string;
      transaction_date: string;
      wallet_id: string;
      category_id: string | null;
      wallet?: { name: string; current_balance: number } | { name: string; current_balance: number }[];
      category?: { name: string; icon: string } | { name: string; icon: string }[];
    };

    const walletFromList = wallets.find((w) => w.id === row.wallet_id);
    const walletEmbedded = Array.isArray(row.wallet) ? row.wallet[0] : row.wallet;
    let categoryEmbedded = Array.isArray(row.category) ? row.category[0] : row.category;

    if (!categoryEmbedded && row.category_id) {
      const catRes = await this.supabase
        .from('categories')
        .select('name, icon')
        .eq('id', row.category_id)
        .maybeSingle();
      if (!catRes.error && catRes.data) {
        categoryEmbedded = catRes.data as { name: string; icon: string };
      }
    }

    return {
      id: row.id,
      type: row.type,
      amount: Number(row.amount),
      description: row.description,
      transaction_date: row.transaction_date,
      wallet_id: row.wallet_id,
      wallet_name: walletFromList?.name ?? walletEmbedded?.name ?? 'Dompet',
      wallet_balance: Number(
        walletFromList?.current_balance ?? walletEmbedded?.current_balance ?? 0
      ),
      category_id: row.category_id ?? '',
      category_name: categoryEmbedded?.name ?? 'Lainnya',
      category_icon: categoryEmbedded?.icon ?? '📌',
      total_balance: totalBalance,
    };
  }

  async findTransactionIdByPrefix(
    userId: string,
    prefix8Hex: string
  ): Promise<string | null> {
    const normalized = prefix8Hex.toLowerCase();
    if (!/^[0-9a-f]{8}$/.test(normalized)) return null;

    const { data, error } = await this.supabase
      .from('transactions')
      .select('id')
      .eq('user_id', userId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error || !data) return null;

    const match = (data as { id: string }[]).find((row) =>
      row.id.toLowerCase().startsWith(normalized)
    );
    return match?.id ?? null;
  }

  async updateTransactionCategory(
    userId: string,
    transactionId: string,
    categoryId: string
  ): Promise<UpdateTransactionCategoryRpcResult> {
    const { data, error } = await this.supabase.rpc(
      'update_transaction_category',
      {
        p_user_id: userId,
        p_transaction_id: transactionId,
        p_category_id: categoryId,
      }
    );

    if (error) {
      throw new Error(
        `Supabase update_transaction_category failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as UpdateTransactionCategoryRpcResult;
  }

  async updateTransactionWallet(
    userId: string,
    transactionId: string,
    newWalletId: string
  ): Promise<UpdateTransactionWalletRpcResult> {
    const { data, error } = await this.supabase.rpc(
      'update_transaction_wallet',
      {
        p_user_id: userId,
        p_transaction_id: transactionId,
        p_new_wallet_id: newWalletId,
      }
    );

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'edit');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      throw new Error(
        `Supabase update_transaction_wallet failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as UpdateTransactionWalletRpcResult;
  }

  async undoTransactionById(
    userId: string,
    transactionId: string
  ): Promise<UndoTransactionRpcResult> {
    const { data, error } = await this.supabase.rpc('undo_transaction_by_id', {
      p_user_id: userId,
      p_transaction_id: transactionId,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'reversal');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      throw new Error(
        `Supabase undo_transaction_by_id failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as UndoTransactionRpcResult;
  }

  async undoTransactionsBatch(
    userId: string,
    externalIdPrefix: string
  ): Promise<UndoBatchRpcResult> {
    const { data, error } = await this.supabase.rpc('undo_transactions_batch', {
      p_user_id: userId,
      p_external_id_prefix: externalIdPrefix,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'reversal');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      throw new Error(
        `Supabase undo_transactions_batch failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as UndoBatchRpcResult;
  }

  async undoLastTransaction(userId: string): Promise<UndoTransactionRpcResult> {
    const { data, error } = await this.supabase.rpc('undo_last_transaction', {
      p_user_id: userId,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'reversal');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      throw new Error(`Supabase undo_last_transaction failed: ${error.code ?? 'ERR'}`);
    }

    return data as UndoTransactionRpcResult;
  }

  async getPeriodSummary(
    userId: string,
    period: 'today' | 'month'
  ): Promise<PeriodSummaryRpcResult> {
    const { startIso, endIso } = getWibPeriodRange(period);

    const { data, error } = await this.supabase.rpc('get_period_summary', {
      p_user_id: userId,
      p_start_ts: startIso,
      p_end_ts: endIso,
    });

    if (error) {
      throw new Error(`Supabase get_period_summary failed: ${error.code ?? 'ERR'}`);
    }

    return data as PeriodSummaryRpcResult;
  }

  async updateTransactionAtomic(params: {
    userId: string;
    txId: string;
    description: string;
    amount: number;
    type: 'income' | 'expense' | 'transfer' | 'adjustment' | 'talangan' | 'pelunasan';
    categoryId: string | null;
    walletId: string;
    transactionDate: string;
  }): Promise<{
    transaction: Record<string, unknown>;
    updatedWallets: Array<{ id: string; name: string; balance: number }>;
  }> {
    const { data, error } = await this.supabase.rpc('update_transaction_atomic', {
      p_user_id: params.userId,
      p_tx_id: params.txId,
      p_description: params.description,
      p_amount: params.amount,
      p_type: params.type,
      p_category_id: params.categoryId,
      p_wallet_id: params.walletId,
      p_tx_date: params.transactionDate,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'outflow');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      const msg = error.message ?? '';
      if (msg.includes('TRANSFER_EDIT_UNSUPPORTED')) {
        throw new Error('TRANSFER_EDIT_UNSUPPORTED');
      }
      if (msg.includes('TX_NOT_FOUND')) {
        throw new Error('TX_NOT_FOUND');
      }
      if (msg.includes('WALLET_NOT_FOUND')) {
        throw new Error('WALLET_NOT_FOUND');
      }
      if (msg.includes('CATEGORY_NOT_FOUND')) {
        throw new Error('CATEGORY_NOT_FOUND');
      }
      if (msg.includes('CATEGORY_TYPE_MISMATCH')) {
        throw new Error('CATEGORY_TYPE_MISMATCH');
      }
      if (msg.includes('INVALID_AMOUNT')) {
        throw new Error('INVALID_AMOUNT');
      }
      if (msg.includes('INVALID_TYPE')) {
        throw new Error('INVALID_TYPE');
      }
      throw new Error(`Supabase update_transaction_atomic failed: ${error.code ?? 'ERR'}`);
    }

    const raw = (data ?? {}) as {
      transaction?: Record<string, unknown>;
      updatedWallets?: Array<{
        id?: string;
        name?: string;
        balance?: number;
        current_balance?: number;
      }>;
    };

    return {
      transaction: raw.transaction ?? {},
      updatedWallets: Array.isArray(raw.updatedWallets)
        ? raw.updatedWallets.map((w) => ({
            id: String(w.id ?? ''),
            name: String(w.name ?? ''),
            balance: Number(w.balance ?? w.current_balance ?? 0),
          }))
        : [],
    };
  }

  async deleteTransactionAtomic(
    userId: string,
    txId: string
  ): Promise<{
    deleted: boolean;
    deletedId: string | null;
    updatedWallets: Array<{ id: string; name: string; balance: number }>;
  }> {
    const { data, error } = await this.supabase.rpc('delete_transaction_atomic', {
      p_user_id: userId,
      p_tx_id: txId,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'reversal');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      const msg = error.message ?? '';
      if (msg.includes('TALANGAN_DELETE_UNSUPPORTED')) {
        throw new Error('TALANGAN_DELETE_UNSUPPORTED');
      }
      throw new Error(`Supabase delete_transaction_atomic failed: ${error.code ?? 'ERR'}`);
    }

    const raw = (data ?? {}) as {
      deleted?: boolean;
      deletedId?: string | null;
      updatedWallets?: Array<{
        id?: string;
        name?: string;
        balance?: number;
        current_balance?: number;
      }>;
    };

    return {
      deleted: Boolean(raw.deleted),
      deletedId: raw.deletedId ?? null,
      updatedWallets: Array.isArray(raw.updatedWallets)
        ? raw.updatedWallets.map((w) => ({
            id: String(w.id ?? ''),
            name: String(w.name ?? ''),
            balance: Number(w.balance ?? w.current_balance ?? 0),
          }))
        : [],
    };
  }

  // --- Receipt Draft, Split Bill & Receivable Delegations ---

  findPendingReceiptByExternalId(
    userId: string,
    externalMessageId: string
  ): Promise<PendingReceiptRecord | null> {
    return this.receiptDraftService.findPendingReceiptByExternalId(
      userId,
      externalMessageId
    );
  }

  createPendingReceipt(input: {
    userId: string;
    externalMessageId: string;
    merchant: string;
    description: string;
    amount: number;
    subtotal?: number | null;
    extraAmount?: number | null;
    type?: 'expense' | 'income';
    categoryId: string | null;
    walletId: string | null;
    occurredAt: string;
    items: PendingReceiptItem[];
    paymentHint?: string | null;
    status?: PendingReceiptRecord['status'];
    splitJson?: SplitBillResult | SplitDraftState | null;
  }): Promise<PendingReceiptRecord> {
    return this.receiptDraftService.createPendingReceipt(input);
  }

  getPendingReceipt(
    userId: string,
    draftId: string
  ): Promise<PendingReceiptRecord | null> {
    return this.receiptDraftService.getPendingReceipt(userId, draftId);
  }

  findPendingReceiptIdByPrefix(
    userId: string,
    prefix8Hex: string
  ): Promise<string | null> {
    return this.receiptDraftService.findPendingReceiptIdByPrefix(
      userId,
      prefix8Hex
    );
  }

  updatePendingReceiptCategory(
    userId: string,
    draftId: string,
    categoryId: string
  ): Promise<PendingReceiptRecord | null> {
    return this.receiptDraftService.updatePendingReceiptCategory(
      userId,
      draftId,
      categoryId
    );
  }

  updatePendingReceiptWallet(
    userId: string,
    draftId: string,
    walletId: string
  ): Promise<PendingReceiptRecord | null> {
    return this.receiptDraftService.updatePendingReceiptWallet(
      userId,
      draftId,
      walletId
    );
  }

  getAwaitingSplitReceipt(
    userId: string
  ): Promise<PendingReceiptRecord | null> {
    return this.receiptDraftService.getAwaitingSplitReceipt(userId);
  }

  updatePendingReceiptStatus(
    userId: string,
    draftId: string,
    status: PendingReceiptRecord['status'],
    splitJson?: SplitBillResult | SplitDraftState | null
  ): Promise<PendingReceiptRecord | null> {
    return this.receiptDraftService.updatePendingReceiptStatus(
      userId,
      draftId,
      status,
      splitJson
    );
  }

  confirmSplitSelfOnly(
    userId: string,
    draftId: string
  ): Promise<ConfirmSplitSelfResult> {
    return this.receiptDraftService.confirmSplitSelfOnly(userId, draftId);
  }

  confirmSplitTalangan(
    userId: string,
    draftId: string
  ): Promise<ConfirmSplitTalanganResult> {
    return this.receiptDraftService.confirmSplitTalangan(userId, draftId);
  }

  listUnpaidReceivables(userId: string): Promise<ReceivableRecord[]> {
    return this.receiptDraftService.listUnpaidReceivables(userId);
  }

  findReceivableIdByPrefix(
    userId: string,
    prefix8Hex: string
  ): Promise<string | null> {
    return this.receiptDraftService.findReceivableIdByPrefix(userId, prefix8Hex);
  }

  settleReceivable(params: {
    userId: string;
    debtorQuery?: string | null;
    receivableId?: string | null;
    amount?: number | null;
    walletId?: string | null;
    externalMessageId?: string | null;
  }): Promise<SettleReceivableResult> {
    return this.receiptDraftService.settleReceivable(params);
  }

  cancelPendingReceipt(userId: string, draftId: string): Promise<boolean> {
    return this.receiptDraftService.cancelPendingReceipt(userId, draftId);
  }

  confirmPendingReceipt(
    userId: string,
    draftId: string
  ): Promise<ConfirmPendingReceiptRpcResult> {
    return this.receiptDraftService.confirmPendingReceipt(userId, draftId);
  }

  getActiveReceiptDraft(userId: string): Promise<PendingReceiptRecord | null> {
    return this.receiptDraftService.getActiveReceiptDraft(userId);
  }

  recordQuickTalangan(params: {
    userId: string;
    walletId: string;
    debtorName: string;
    amount: number;
    description: string;
    source?: 'whatsapp' | 'telegram' | 'web' | 'mobile';
    externalMessageId?: string | null;
    transactionDate?: string | null;
  }): Promise<QuickTalanganRpcResult> {
    return this.receiptDraftService.recordQuickTalangan(params);
  }

  // --- Financial Query & Export Delegations ---

  getAllUserWallets(userId: string): Promise<WalletRecord[]> {
    return this.walletService.getAllUserWallets(userId);
  }

  listWebTransactions(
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
    } = {}
  ) {
    return this.financialQueryService.listWebTransactions(
      userId,
      params,
      (uid) => this.getAllUserWallets(uid)
    );
  }

  exportTransactionsForCsv(
    userId: string,
    range: { startIso: string; endExclusiveIso: string }
  ) {
    return this.financialQueryService.exportTransactionsForCsv(
      userId,
      range,
      (uid) => this.getAllUserWallets(uid)
    );
  }

  queryFinancialData(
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
    return this.financialQueryService.queryFinancialData(userId, params);
  }

  getRecentTransactionsForContext(
    userId: string,
    limit: number = 8,
    lookbackHours: number = 24
  ): Promise<RecentContextTransactionItem[]> {
    return this.financialQueryService.getRecentTransactionsForContext(
      userId,
      limit,
      lookbackHours
    );
  }
}
