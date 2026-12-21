export {
  ApiError,
  clearSession,
  fetchSyncState,
  getStoredSession,
  saveSession,
  toFriendlyErrorMessage,
  type SyncStateResponse,
} from "./client";

export {
  confirmChangeEmailNewOtp,
  confirmChangePinOtp,
  confirmResetPinOtp,
  deleteWebAuthnCredentials,
  fetchSecurityStatus,
  getAuthStatus,
  getWebAuthnLoginOptions,
  getWebAuthnRegisterOptions,
  getWebAuthnStatus,
  loginWithPin,
  logoutAllDevices,
  requestChangeEmailNewOtp,
  requestChangeEmailOldOtp,
  requestChangePinOtp,
  requestResetPinOtp,
  verifyChangeEmailOldOtp,
  verifyChangePinOtp,
  verifyResetPinOtp,
  verifyWebAuthnLogin,
  verifyWebAuthnRegister,
  type AuthStatusResponse,
  type PinOtpRequestResponse,
  type PinOtpVerifyResponse,
  type SecurityStatusResponse,
  type WebAuthnStatus,
} from "./auth";

export {
  fetchHistory,
  sendAction,
  sendChatMessage,
  sendReceiptImage,
  type SendChatMessageResult,
  type SendReceiptImageResult,
} from "./chat";

export {
  createManualTransaction,
  createWallet,
  deleteBudget,
  deleteTransaction,
  downloadCsvReport,
  exportBackupSnapshot,
  fetchCategories,
  fetchDashboard,
  fetchDashboardAnalytics,
  fetchFinancialReportSnapshot,
  fetchManagedWallets,
  fetchPaymentAccounts,
  fetchTransactions,
  restoreBackupSnapshot,
  savePaymentAccounts,
  setDefaultWallet,
  triggerBlobDownload,
  updateEmergencyFundTarget,
  updateTransaction,
  updateWallet,
  upsertBudget,
  validateBackupSnapshot,
  type FinancialReportPeriodParams,
  type BackupRestoreResponse,
  type BackupValidateResponse,
} from "./finance";

export {
  ackDebtReminders,
  createDebt,
  deleteDebt,
  fetchDebtReminders,
  fetchDebts,
  recordDebtPayment,
  updateDebt,
} from "./debts";

export {
  fetchLedgerHealth,
  fetchReconciliationHistory,
  fetchReconciliationOverview,
  repairLedgerBalanceCache,
  submitReconciliation,
} from "./reconciliations";

export {
  createRecurringBill,
  deleteRecurringBill,
  fetchRecurringBills,
  payRecurringBill,
  updateRecurringBill,
  type CreateRecurringBillPayload,
  type PayRecurringBillPayload,
  type UpdateRecurringBillPayload,
} from "./recurringBills";
