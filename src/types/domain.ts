import type { SplitBillResult } from '../services/splitBillService';
import type { SplitDraftState } from '../services/splitBillSession';

export type TransactionType =
  | 'expense'
  | 'income'
  | 'transfer'
  | 'adjustment'
  | 'talangan'
  | 'pelunasan';

export type BotCommand =
  | 'saldo'
  | 'hari ini'
  | 'bulan ini'
  | 'piutang'
  | 'undo'
  | 'reset'
  | 'help';

export type ParsedMessage =
  | {
      kind: 'command';
      command: BotCommand;
      rawText: string;
    }
  | {
      kind: 'transaction';
      type: 'expense' | 'income';
      amount: number;
      description: string;
      walletSlug: string | null;
      categorySlug: string | null;
      occurredAt?: string | null;
      isBackdated?: boolean;
      rawText: string;
    }
  | {
      kind: 'transfer';
      fromWalletSlug: string;
      toWalletSlug: string;
      amount: number;
      adminFee: number;
      occurredAt?: string | null;
      isBackdated?: boolean;
      rawText: string;
    }
  | {
      kind: 'reconcile';
      walletSlug: string;
      targetBalance: number;
      mode?: 'absolute' | 'relative_add' | 'relative_subtract';
      rawText: string;
    }
  | {
      kind: 'settle_receivable';
      debtorQuery: string;
      amount: number | null;
      walletSlug: string | null;
      rawText: string;
    }
  | {
      kind: 'pay_debt';
      direction: 'receivable' | 'payable';
      counterpartyQuery: string;
      amount: number | null;
      walletSlug: string | null;
      rawText: string;
    }
  | {
      kind: 'unknown';
      rawText: string;
      reason: string;
    };

export interface UserRecord {
  id: string;
  phone_number: string;
  telegram_chat_id?: number | null;
  full_name: string | null;
  default_wallet_id: string | null;
  emergency_fund_target_months?: number;
  currency: string;
  timezone: string;
}

export interface WalletRecord {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  type: 'cash' | 'bank' | 'ewallet' | 'investment';
  initial_balance: number;
  current_balance: number;
  is_archived: boolean;
  is_emergency_fund?: boolean;
  last_reconciled_at?: string | null;
}

export interface CategoryRecord {
  id: string;
  user_id: string | null;
  name: string;
  slug: string;
  type: 'expense' | 'income';
  icon: string;
  color: string;
}

export interface RecordTransactionInput {
  userId: string;
  walletId: string;
  categoryId: string;
  type: 'expense' | 'income';
  amount: number;
  description: string;
  source?: 'whatsapp' | 'telegram' | 'web' | 'mobile';
  externalMessageId?: string | null;
  transactionDate?: string | null;
}

export interface RecordTransactionRpcResult {
  duplicate: boolean;
  transaction_id: string;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
  transaction_date?: string;
}

export interface TransferInput {
  userId: string;
  fromWalletId: string;
  toWalletId: string;
  amount: number;
  adminFee?: number;
  description?: string;
  source?: 'whatsapp' | 'telegram' | 'web' | 'mobile';
  externalMessageId?: string | null;
  transactionDate?: string | null;
}

export interface TransferRpcResult {
  duplicate: boolean;
  transaction_id: string;
  from_wallet_name?: string;
  from_wallet_balance?: number;
  to_wallet_name?: string;
  to_wallet_balance?: number;
  amount?: number;
  admin_fee?: number;
  total_balance?: number;
  transaction_date?: string;
}

export interface ReconcileBalanceRpcResult {
  duplicate: boolean;
  changed?: boolean;
  transaction_id?: string;
  wallet_name?: string;
  previous_balance?: number;
  new_balance?: number;
  diff?: number;
  total_balance?: number;
}

export interface UpdateTransactionCategoryRpcResult {
  updated: boolean;
  message?: string;
  transaction_id?: string;
  type?: 'expense' | 'income';
  amount?: number;
  description?: string;
  transaction_date?: string;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
  category_id?: string;
  category_name?: string;
  category_icon?: string;
}

export interface UpdateTransactionWalletRpcResult {
  updated: boolean;
  message?: string;
  transaction_id?: string;
  type?: 'expense' | 'income';
  amount?: number;
  description?: string;
  transaction_date?: string;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
  category_name?: string;
  category_icon?: string;
}

export interface UndoTransactionRpcResult {
  undone: boolean;
  message?: string;
  transaction_id?: string;
  type?: TransactionType;
  amount?: number;
  description?: string;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
}

export interface UndoBatchRpcResult {
  undone: boolean;
  undone_count: number;
  total_balance?: number;
  message?: string;
}

export interface RecentTransactionItem {
  id: string;
  type: TransactionType;
  amount: number;
  description: string;
  transaction_date: string;
  wallet_name: string;
  category_name: string;
  category_icon: string;
}

export interface PeriodSummaryRpcResult {
  total_income: number;
  total_expense: number;
  net_cashflow: number;
  tx_count: number;
  recent_transactions: RecentTransactionItem[];
}

export interface PendingReceiptItem {
  name: string;
  qty: number;
  unit_price?: number;
  subtotal: number;
}

export interface PendingReceiptRecord {
  id: string;
  user_id: string;
  external_message_id: string;
  merchant: string;
  description: string;
  amount: number;
  subtotal?: number | null;
  extra_amount?: number | null;
  type: 'expense' | 'income';
  category_id: string | null;
  wallet_id: string | null;
  occurred_at: string;
  items_json: PendingReceiptItem[];
  split_json?: SplitBillResult | SplitDraftState | null;
  payment_hint: string | null;
  status: 'pending' | 'awaiting_split' | 'split_ready' | 'confirmed' | 'cancelled';
  created_at: string;
  updated_at?: string;
  expires_at: string;
}

export interface ReceivableRecord {
  id: string;
  user_id: string;
  debtor_name: string;
  debtor_name_normalized: string;
  merchant: string;
  items_summary: string | null;
  total_amount: number;
  paid_amount: number;
  status: 'unpaid' | 'partial' | 'paid' | 'cancelled';
  wallet_id: string | null;
  receipt_draft_id: string | null;
  occurred_at: string;
  settled_at: string | null;
  created_at: string;
}

export interface ConfirmSplitSelfResult {
  confirmed: boolean;
  code?: string;
  message?: string;
  transaction_id?: string;
  amount?: number;
  description?: string;
  transaction_date?: string;
  category_name?: string;
  category_icon?: string;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
  current_balance?: number;
  required_amount?: number;
  shortfall?: number;
}

export interface ConfirmSplitTalanganResult {
  confirmed: boolean;
  code?: string;
  message?: string;
  my_tx_id?: string;
  talangan_tx_id?: string;
  grand_total?: number;
  my_amount?: number;
  others_total?: number;
  receivables_count?: number;
  friend_names?: string;
  merchant?: string;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
  current_balance?: number;
  required_amount?: number;
  shortfall?: number;
}

export interface SettleReceivableResult {
  duplicate?: boolean;
  settled?: boolean;
  message?: string;
  transaction_id?: string;
  debtor_name?: string;
  paid_amount?: number;
  settled_count?: number;
  remaining_debt?: number;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
}

export interface QuickTalanganRpcResult {
  duplicate?: boolean;
  transaction_id?: string;
  receivable_id?: string;
  debtor_name?: string;
  amount?: number;
  description?: string;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
}

export interface WebChatButton {
  label: string;
  action: string;
  payload?: string;
}

export interface WebChatReplyPreview {
  id: string;
  role: 'user' | 'assistant';
  contentPreview: string;
  createdAt: string;
  hasImage: boolean;
}

export interface PaymentAccount {
  id: string;
  label: string;
  accountNumber: string;
  accountName: string;
  isDefault: boolean;
}

export interface SplitBillShareParticipantItem {
  name: string;
  qty?: number;
  amount: number;
}

export interface SplitBillShareParticipant {
  name: string;
  isHost: boolean;
  items?: SplitBillShareParticipantItem[];
  subtotal?: number;
  extraShare?: number;
  discountShare?: number;
  totalAmount: number;
  isPaid?: boolean;
}

export interface SplitBillSharePayload {
  title: string;
  dateIso: string;
  splitMode: 'itemized' | 'equal' | 'custom';
  grandTotal: number;
  subtotal?: number;
  taxAmount?: number;
  serviceAmount?: number;
  discountAmount?: number;
  hostName?: string;
  participants: SplitBillShareParticipant[];
}

export interface ChatTransactionMeta {
  transactionId: string;
  type: 'expense' | 'income' | 'transfer';
  amount: number;
  description: string;
  categoryId: string | null;
  categoryName: string;
  walletId: string;
  walletName: string;
  transactionDate: string;
  usedDefaultWallet?: boolean;
  warnings?: string[];
  cancelled?: boolean;
}

export interface ReconciliationPreviewPayload {
  accountId: string;
  accountName: string;
  recordedBalance: number;
  actualBalance: number;
  delta: number;
  lastReconciledAt: string | null;
  note?: string | null;
  recentTransactions: Array<{
    id: string;
    type: string;
    amount: number;
    description: string;
    categoryName: string;
    transactionDate: string;
  }>;
}

export interface WebChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  buttons?: WebChatButton[];
  createdAt: string;
  imageUrl?: string;
  imagePath?: string;
  imagePruned?: boolean;
  replyTo?: WebChatReplyPreview;
  splitBillPayload?: SplitBillSharePayload | null;
  txMeta?: ChatTransactionMeta | null;
  reconciliationPreview?: ReconciliationPreviewPayload | null;
  warnings?: string[];
}

export interface ConfirmPendingReceiptRpcResult {
  confirmed: boolean;
  code?: string;
  status?: string;
  message?: string;
  transaction_id?: string;
  type?: 'expense' | 'income';
  amount?: number;
  description?: string;
  transaction_date?: string;
  category_name?: string;
  category_icon?: string;
  wallet_name?: string;
  wallet_balance?: number;
  total_balance?: number;
  current_balance?: number;
  required_amount?: number;
  shortfall?: number;
}

export interface BatchSuccessItem {
  lineNumber: number;
  kind: 'transaction' | 'transfer';
  transactionId: string;
  summaryText: string;
  icon: string;
  description: string;
  amount: number;
  walletName: string;
  isBackdated: boolean;
  occurredAt?: Date;
}

export interface BatchFailureItem {
  lineNumber: number;
  rawLine: string;
  reason: string;
}

export type BotEvent =
  | {
      type: 'transaction_recorded';
      transactionId: string;
      txType: 'expense' | 'income';
      description: string;
      amount: number;
      category: CategoryRecord;
      walletName: string;
      walletBalance: number;
      totalBalance: number;
      occurredAt: Date;
      isBackdated: boolean;
    }
  | {
      type: 'transfer_recorded';
      result: TransferRpcResult;
      occurredAt: Date;
      isBackdated: boolean;
    }
  | {
      type: 'reconcile_recorded';
      result: ReconcileBalanceRpcResult;
    }
  | {
      type: 'batch_recorded';
      items: BatchSuccessItem[];
      errors: BatchFailureItem[];
      affectedWallets: WalletRecord[];
      totalBalance: number;
      batchPrefix: string;
    }
  | { type: 'same_wallet_transfer' }
  | {
      type: 'wallet_not_found';
      walletQuery: string;
      availableWallets: WalletRecord[];
    }
  | { type: 'no_active_wallet' }
  | { type: 'help' }
  | { type: 'undo'; result: UndoTransactionRpcResult }
  | { type: 'balance'; wallets: WalletRecord[] }
  | {
      type: 'summary';
      period: 'today' | 'month';
      summary: PeriodSummaryRpcResult;
    }
  | { type: 'receivables_list'; receivables: ReceivableRecord[] }
  | { type: 'receivable_settled'; result: SettleReceivableResult }
  | {
      type: 'split_ready';
      draft: PendingReceiptRecord;
      split: SplitBillResult;
      splitBillPayload?: SplitBillSharePayload;
      walletName: string;
      categoryIcon: string;
      categoryName: string;
    }
  | { type: 'split_cancelled' }
  | { type: 'split_error'; message: string }
  | { type: 'reset_history' }
  | { type: 'agent_reply'; htmlText: string }
  | { type: 'parse_error' };
