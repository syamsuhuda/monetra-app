export interface WebChatButton {
  label: string;
  action: string;
  payload?: string;
}

export interface WebChatReplyPreview {
  id: string;
  role: "user" | "assistant";
  contentPreview: string;
  createdAt: string;
  hasImage: boolean;
}

export interface DuplicateReceiptInfo {
  messageId: string;
  uploadedAtWib: string;
  summary: string;
}

export interface ExistingDuplicateTransactionInfo {
  id: string;
  amount: number;
  description: string;
  walletName: string;
  createdAtWib: string;
}

export type RetryPayload =
  | {
      kind: "text";
      text: string;
      replyTo?: WebChatReplyPreview;
      clientRequestId?: string;
    }
  | {
      kind: "receipt";
      blob: Blob;
      fileName: string;
      caption: string;
      replyTo?: WebChatReplyPreview;
      clientRequestId?: string;
      forceDuplicate?: boolean;
    };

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
  splitMode: "itemized" | "equal" | "custom";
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
  type: "expense" | "income" | "transfer";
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
    signedDelta?: number;
    description: string;
    categoryName: string;
    transactionDate: string;
  }>;
}

export interface WebChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  buttons?: WebChatButton[];
  createdAt: string;
  imagePreviewUrl?: string;
  imageUrl?: string;
  imagePath?: string;
  imagePruned?: boolean;
  replyTo?: WebChatReplyPreview;
  splitBillPayload?: SplitBillSharePayload | null;
  txMeta?: ChatTransactionMeta | null;
  reconciliationPreview?: ReconciliationPreviewPayload | null;
  warnings?: string[];
  actionsDisabled?: boolean;
  status?: "sending" | "sent" | "error";
  errorMessage?: string;
  retryPayload?: RetryPayload;
}

export interface AuthSession {
  token: string;
  expiresAt: string;
}

export type AppTab = "chat" | "history" | "dashboard" | "bills" | "settings";

export type TransactionType =
  | "income"
  | "expense"
  | "transfer"
  | "adjustment"
  | "talangan"
  | "pelunasan";

export interface WebTransactionItem {
  id: string;
  walletId: string;
  walletName: string;
  categoryId: string | null;
  categoryName: string;
  categorySlug: string | null;
  categoryIcon: string | null;
  type: TransactionType;
  amount: number;
  signedDelta?: number | null;
  description: string;
  source: string | null;
  transactionDate: string;
  createdAt: string;
}

export interface WebTransactionWallet {
  id: string;
  name: string;
  balance: number;
  isEmergencyFund?: boolean;
  lastReconciledAt?: string | null;
  isDefault?: boolean;
}

export type ManagedWalletType = "cash" | "bank" | "ewallet" | "investment";

export interface ManagedWalletItem {
  id: string;
  name: string;
  slug: string;
  type: ManagedWalletType;
  initialBalance: number;
  currentBalance: number;
  isArchived: boolean;
  isEmergencyFund?: boolean;
  archivedAt: string | null;
  lastReconciledAt: string | null;
  isDefault: boolean;
}

export interface CreateTransactionPayload {
  description: string;
  amount: number;
  type: "income" | "expense" | "transfer";
  categoryId?: string | null;
  walletId: string;
  toWalletId?: string | null;
  adminFee?: number;
  transactionDate?: string | null;
  allowDuplicate?: boolean;
}

export interface WebTransactionCategory {
  id: string;
  name: string;
  slug: string;
  type: "income" | "expense" | "transfer";
  icon: string | null;
}

export interface WebTransactionsResponse {
  month: string;
  activeDaysInMonth?: number[];
  transactions: WebTransactionItem[];
  wallets: WebTransactionWallet[];
  categories: WebTransactionCategory[];
  summary: {
    totalIncome: number;
    totalExpense: number;
    netCashflow: number;
    count: number;
  };
  pagination: {
    limit: number;
    offset: number;
    hasMore: boolean;
  };
}

export interface UpdateTransactionPayload {
  description: string;
  amount: number;
  type: TransactionType;
  categoryId: string | null;
  walletId: string;
  transactionDate: string;
}

export type BudgetStatus = "safe" | "warning" | "exceeded";

export interface DashboardBudgetItem {
  id: string;
  category: string;
  monthlyLimit: number;
  spent: number;
  remaining: number;
  percentage: number;
  status: BudgetStatus;
}

export interface WebDashboardResponse {
  month: string;
  wallets: WebTransactionWallet[];
  totalBalance: number;
  netWorth?: {
    liquidBalance: number;
    totalReceivable: number;
    totalPayable: number;
    netWorth: number;
  };
  cashflow: {
    totalIncome: number;
    totalExpense: number;
    netCashflow: number;
  };
  comparison: {
    previousMonth: string;
    previousMonthExpense: number;
    expenseChangePercent: number;
  };
  dailyBurnRate: number;
  categoryBreakdown: Array<{
    category: string;
    amount: number;
    percentage: number;
  }>;
  budgets: DashboardBudgetItem[];
}

export type DashboardTrendMode = "6m" | "7d";
export type BudgetAlertStatus = "safe" | "warning" | "over";

export interface DashboardActiveDebtSummary {
  totalOwedByMe: number;
  totalOwedToMe: number;
  activeCount: number;
  nearestDueDate: string | null;
}

export interface DashboardTopBudgetAlert {
  id: string;
  categoryName: string;
  spent: number;
  limit: number;
  usagePercent: number;
  status: BudgetAlertStatus;
}

export interface DashboardAnalyticsKpis {
  totalBalance: number;
  monthlyIncome: number;
  monthlyExpense: number;
  netCashflow: number;
  savingsRatePercent: number | null;
  expenseMomDeltaPercent: number | null;
  incomeMomDeltaPercent: number | null;
  previousMonth: string;
  previousMonthExpense: number;
  previousMonthIncome: number;
  dailyBurnRate: number;
  projectedMonthlyExpense: number | null;
  isCurrentMonth: boolean;
  isEarlyMonthProjection?: boolean;
  elapsedDays: number;
  totalDaysInMonth: number;
  activeDebtSummary: DashboardActiveDebtSummary;
  topBudgetAlerts: DashboardTopBudgetAlert[];
}

export interface DashboardCashflowTrendPoint {
  label: string;
  monthKey?: string;
  dateKey?: string;
  income: number;
  expense: number;
  net: number;
}

export interface DashboardExpenseCategoryItem {
  categoryId: string;
  categoryName: string;
  amount: number;
  percent: number;
  transactionCount: number;
}

export interface DashboardWalletBalanceItem {
  walletId: string;
  walletName: string;
  balance: number;
  percent: number;
}

export type SafeToSpendBasis = "hybrid_budget" | "operational_balance";
export type EmergencyFundBaselineSource =
  | "historical_avg"
  | "monthly_budget"
  | "current_month"
  | "none";

export interface DashboardSafeToSpendSummary {
  isCurrentMonth: boolean;
  todayWib: string;
  remainingDaysInMonth: number;
  basis: SafeToSpendBasis;
  operationalBalance: number;
  emergencyFundBalance: number;
  totalMonthlyBudget: number;
  currentMonthOrganicExpense: number;
  remainingBudget: number | null;
  committedBillsRemaining: number;
  committedBillsCount: number;
  availableFreePool: number;
  safeToSpendPerDay: number | null;
  isOverCommitted: boolean;
}

export interface DashboardEmergencyFundSummary {
  emergencyFundBalance: number;
  emergencyWalletCount: number;
  emergencyWalletNames: string[];
  targetMonths: number;
  monthlyExpenseBaseline: number;
  baselineSource: EmergencyFundBaselineSource;
  baselineMonthsCount: number;
  runwayMonths: number | null;
  targetAmount: number;
  shortfallAmount: number;
  progressPercent: number;
}

export interface DashboardAnalyticsResponse {
  month: string;
  trendMode: DashboardTrendMode;
  kpis: DashboardAnalyticsKpis;
  safeToSpend?: DashboardSafeToSpendSummary;
  emergencyFund?: DashboardEmergencyFundSummary;
  cashflowTrend: DashboardCashflowTrendPoint[];
  expenseByCategory: {
    totalExpense: number;
    items: DashboardExpenseCategoryItem[];
  };
  balanceByWallet: {
    totalPositiveBalance: number;
    items: DashboardWalletBalanceItem[];
  };
}

export type ReconciliationResolutionType =
  | "matched"
  | "adjustment"
  | "recorded_mutation";

export type WalletFreshnessStatus = "never" | "fresh" | "aging" | "stale";

export interface ReconciliationRecentTx {
  id: string;
  type: string;
  amount: number;
  signedDelta?: number;
  description: string;
  categoryName: string;
  transactionDate: string;
}

export interface ReconciliationOverviewWallet {
  accountId: string;
  accountName: string;
  walletType: string;
  balance: number;
  lastReconciledAt: string | null;
  freshnessStatus: WalletFreshnessStatus;
  daysSinceReconciled: number | null;
  transactionsSinceCheckpointCount: number;
  recentTransactionsSinceCheckpoint: ReconciliationRecentTx[];
}

export interface ReconciliationCategoryOption {
  id: string;
  name: string;
  slug: string;
  type: "expense" | "income";
}

export interface ReconciliationOverviewResponse {
  wallets: ReconciliationOverviewWallet[];
  categories: {
    expense: ReconciliationCategoryOption[];
    income: ReconciliationCategoryOption[];
  };
}

export interface ExecuteReconciliationPayload {
  accountId: string;
  actualBalance: number;
  resolutionType: ReconciliationResolutionType;
  categoryId?: string | null;
  note?: string | null;
  idempotencyKey?: string;
  expectedRecordedBalance?: number | null;
}

export interface ExecuteReconciliationResult {
  reconciliationId: string;
  accountId: string;
  accountName: string;
  recordedBalance: number;
  actualBalance: number;
  delta: number;
  resolutionType: ReconciliationResolutionType | "cache_repair";
  transactionId: string | null;
  reconciledAt: string;
  idempotentReplay: boolean;
}

export interface ReconciliationHistoryItem {
  id: string;
  accountId: string;
  accountName: string;
  recordedBalance: number;
  actualBalance: number;
  delta: number;
  resolutionType: ReconciliationResolutionType | "cache_repair";
  adjustmentTransactionId: string | null;
  note: string | null;
  reconciledAt: string;
}

export interface LedgerAccountHealthItem {
  accountId: string;
  accountName: string;
  storedBalance: number;
  computedBalance: number;
  drift: number;
  isHealthy: boolean;
}

export interface FlaggedAuditTransaction {
  transactionId: string;
  accountId: string;
  accountName: string;
  type: string;
  amount: number;
  description: string;
  categoryName: string;
  transactionDate: string;
  flagCode:
    | "POTENTIAL_DUPLICATE"
    | "OCR_MATH_WARNING"
    | "ANOMALY_HIGH_AMOUNT"
    | "DEFAULT_WALLET_FALLBACK";
  flagReason: string;
  severity: "high" | "medium";
}

export interface LedgerHealthResponse {
  isAllHealthy: boolean;
  totalDriftCount: number;
  accounts: LedgerAccountHealthItem[];
  flaggedTransactions: FlaggedAuditTransaction[];
}

export interface RepairBalanceCacheResult {
  reconciliationId: string | null;
  accountId: string;
  accountName: string;
  previousBalance: number;
  repairedBalance: number;
  driftResolved: number;
  repairedAt: string;
}

export type DebtDirection = "payable" | "receivable";
export type DebtStatus = "unpaid" | "partial" | "paid";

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
  sourceWalletId?: string | null;
  affectsWallet?: boolean;
  createdAt: string;
  updatedAt: string;
  payments: DebtPaymentItem[];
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

export interface RecurringBillsListResponse {
  bills: RecurringBillItem[];
  summary: RecurringBillsSummary;
}

export interface PayRecurringBillResponse {
  ok: true;
  payment: {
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
  };
}
