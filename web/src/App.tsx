import { useCallback, useEffect, useRef, useState } from "react";
import {
  BarChart3,
  CalendarClock,
  MessageCircle,
  ReceiptText,
  Settings,
  X,
} from "lucide-react";
import { AppUpdateModal } from "./components/AppUpdateModal";
import { BillsTab, type BillsSubTabKey } from "./components/BillsTab";
import { BiometricSheet } from "./components/BiometricSheet";
import { ChangeEmailSheet } from "./components/ChangeEmailSheet";
import { ChatTab } from "./components/chat/ChatTab";
import { DashboardTab } from "./components/DashboardTab";
import { ExportCsvSheet } from "./components/ExportCsvSheet";
import { HistoryTab } from "./components/HistoryTab";
import { PinLoginScreen } from "./components/PinLoginScreen";
import {
  SettingsSheet,
  type SettingsSubView,
} from "./components/SettingsSheet";
import {
  FinancialDataProvider,
  useFinancialData,
} from "./context/FinancialDataContext";
import { useAppUpdate } from "./hooks/useAppUpdate";
import { useVisualViewportHeight } from "./hooks/useVisualViewportHeight";
import {
  clearSession,
  fetchDebtReminders,
  fetchSecurityStatus,
  getStoredSession,
  getWebAuthnStatus,
  type SecurityStatusResponse,
  type WebAuthnStatus,
} from "./lib/api";
import type {
  AppTab,
  AuthSession,
  DebtRemindersResponse,
} from "./types/chat";

const TABS: Array<{
  id: AppTab;
  label: string;
  icon: typeof MessageCircle;
  isCenter?: boolean;
}> = [
  { id: "chat", label: "Chat", icon: MessageCircle },
  { id: "history", label: "Riwayat", icon: ReceiptText },
  { id: "dashboard", label: "Dashboard", icon: BarChart3, isCenter: true },
  { id: "bills", label: "Tagihan", icon: CalendarClock },
  { id: "settings", label: "Setelan", icon: Settings },
];

const NOTIF_STORAGE_KEY = "monetra_debt_notif_date";

async function maybeSendBrowserDebtNotification(
  reminders: DebtRemindersResponse,
): Promise<void> {
  if (typeof window === "undefined" || !("Notification" in window)) return;
  if (Notification.permission !== "granted") return;
  if (reminders.urgentCount <= 0) return;

  try {
    if (localStorage.getItem(NOTIF_STORAGE_KEY) === reminders.todayWib) return;
    localStorage.setItem(NOTIF_STORAGE_KEY, reminders.todayWib);

    const top = reminders.overdue[0] ?? reminders.dueSoon[0];
    const body = top
      ? `${top.counterpartyName} (Rp${top.remainingAmount.toLocaleString("id-ID")}) ${
          reminders.urgentCount > 1
            ? `dan ${reminders.urgentCount - 1} pinjaman lainnya`
            : "butuh perhatian"
        }.`
      : `Ada ${reminders.urgentCount} pinjaman jatuh tempo.`;

    if ("serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.ready;
      if (reg && typeof reg.showNotification === "function") {
        await reg.showNotification("Pengingat Pinjaman Monetra", { body });
        return;
      }
    }
    new Notification("Pengingat Pinjaman Monetra", { body });
  } catch {
    // Ignore notification delivery errors
  }
}

function AuthenticatedShell({
  session,
  onUnauthorized,
  onLogout,
  onSessionUpdate,
}: {
  session: AuthSession;
  onUnauthorized: () => void;
  onLogout: () => void;
  onSessionUpdate: (next: AuthSession) => void;
}) {
  const { dataVersion, financeVersion } = useFinancialData();
  const financeSyncVersion = financeVersion ?? dataVersion;
  const [activeTab, setActiveTab] = useState<AppTab>("chat");
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null);
  const [billsSubTab, setBillsSubTab] = useState<BillsSubTabKey>("bills");
  const [payDebtId, setPayDebtId] = useState<string | null>(null);
  const [reminders, setReminders] = useState<DebtRemindersResponse | null>(
    null,
  );
  const [bannerDismissed, setBannerDismissed] = useState<boolean>(false);
  const [securityStatus, setSecurityStatus] =
    useState<SecurityStatusResponse | null>(null);
  const [biometricStatus, setBiometricStatus] = useState<WebAuthnStatus | null>(
    null,
  );
  const [isBiometricOpen, setIsBiometricOpen] = useState(false);
  const [biometricMode, setBiometricMode] = useState<
    "biometric" | "change_pin"
  >("biometric");
  const [isChangeEmailOpen, setIsChangeEmailOpen] = useState(false);
  const [isExportCsvOpen, setIsExportCsvOpen] = useState(false);
  const [settingsSubView, setSettingsSubView] =
    useState<SettingsSubView>("main");
  const [isResettingChat, setIsResettingChat] = useState(false);
  const resetChatHandlerRef = useRef<(() => Promise<void>) | null>(null);
  const [notifInfoBanner, setNotifInfoBanner] = useState<string | null>(null);
  const [notifPermission, setNotifPermission] = useState<
    NotificationPermission | "unsupported"
  >(() =>
    typeof window !== "undefined" && "Notification" in window
      ? Notification.permission
      : "unsupported",
  );
  const { isKeyboardOpen } = useVisualViewportHeight({
    lockViewportPan: activeTab === "chat",
  });
  const hideBottomNavForKeyboard = activeTab === "chat" && isKeyboardOpen;

  const refreshSecurityStatus = useCallback(() => {
    void fetchSecurityStatus(session.token, onUnauthorized)
      .then((sec) => {
        setSecurityStatus(sec);
        setBiometricStatus({
          enabled: sec.webauthnEnabled,
          count: sec.webauthnCount,
        });
      })
      .catch(() => {
        void getWebAuthnStatus()
          .then((status) => setBiometricStatus(status))
          .catch(() => {});
      });
  }, [session.token, onUnauthorized]);

  useEffect(() => {
    refreshSecurityStatus();
  }, [refreshSecurityStatus]);

  const handleRequestNotifications = useCallback(async () => {
    if (typeof window === "undefined" || !("Notification" in window)) {
      setNotifPermission("unsupported");
      setNotifInfoBanner("Browser ini tidak mendukung notifikasi.");
      return;
    }
    if (Notification.permission === "default") {
      const perm = await Notification.requestPermission();
      setNotifPermission(perm);
      setNotifInfoBanner(
        perm === "granted"
          ? "Notifikasi pengingat pinjaman aktif."
          : "Izin notifikasi ditolak di browser.",
      );
      return;
    }
    setNotifPermission(Notification.permission);
    if (Notification.permission === "denied") {
      setNotifInfoBanner(
        "Izin notifikasi diblokir. Aktifkan lewat pengaturan situs browser.",
      );
      return;
    }
    setNotifInfoBanner(
      reminders && reminders.urgentCount > 0
        ? `Notifikasi aktif. Ada ${reminders.urgentCount} pinjaman mendekati atau lewat jatuh tempo.`
        : "Notifikasi aktif. Tidak ada pinjaman jatuh tempo saat ini.",
    );
  }, [reminders]);

  const loadReminders = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await fetchDebtReminders(session.token, onUnauthorized, signal);
        if (signal?.aborted) return;
        setReminders(res);
        void maybeSendBrowserDebtNotification(res);
      } catch {
        // Ignore transient or aborted reminder fetch failures
      }
    },
    [session.token, onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadReminders(controller.signal);
    return () => controller.abort();
  }, [loadReminders, financeSyncVersion]);

  const handleGoToChatWithPrompt = useCallback((prompt: string) => {
    setQueuedPrompt(prompt);
    setActiveTab("chat");
  }, []);

  const handleGoToDebts = useCallback((debtId?: string) => {
    setBillsSubTab("debts");
    if (debtId) setPayDebtId(debtId);
    setActiveTab("bills");
  }, []);

  const handleOpenPaymentSettings = useCallback(() => {
    setSettingsSubView("payment_accounts");
    setActiveTab("settings");
  }, []);

  const handleRegisterResetChat = useCallback(
    (handler: (() => Promise<void>) | null) => {
      resetChatHandlerRef.current = handler;
    },
    [],
  );

  const handleConfirmResetChat = useCallback(async () => {
    if (!resetChatHandlerRef.current) return;
    setIsResettingChat(true);
    try {
      await resetChatHandlerRef.current();
    } finally {
      setIsResettingChat(false);
    }
  }, []);

  const urgentDebt = reminders?.overdue[0] ?? reminders?.dueSoon[0] ?? null;

  return (
    <div className="fixed inset-0 flex h-[var(--app-height,100dvh)] w-full flex-col overflow-hidden bg-[#F7F9FC] dark:bg-[#0B1120]">
      <div
        key="main-shell"
        className="animate-view-enter mx-auto flex h-full w-full max-w-[480px] flex-col overflow-hidden bg-[#F7F9FC] sm:border-x sm:border-monetra-lightBorder sm:shadow-xl dark:bg-[#0B1120] sm:dark:border-monetra-darkBorder"
      >
        {/* Sticky Debt Reminder Banner */}
        {reminders &&
          reminders.urgentCount > 0 &&
          urgentDebt &&
          !bannerDismissed && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-100">
              <div className="flex min-w-0 items-center gap-2">
                <CalendarClock
                  className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400"
                  aria-hidden="true"
                />
                <span className="truncate font-semibold">
                  Utangku ke {urgentDebt.counterpartyName} (Rp
                  {urgentDebt.remainingAmount.toLocaleString("id-ID")})
                  {reminders.urgentCount > 1
                    ? ` +${reminders.urgentCount - 1} lainnya`
                    : ""}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleGoToDebts(urgentDebt.id)}
                  className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white active:scale-95"
                >
                  Bayar
                </button>
                <button
                  type="button"
                  onClick={() => setBannerDismissed(true)}
                  aria-label="Tutup pengingat"
                  className="rounded p-1 text-rose-600 hover:bg-rose-200/50 dark:text-rose-300"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

        {/* Main Content Area */}
        <main className="flex min-h-0 flex-1 flex-col">
          <div
            className={
              activeTab === "chat"
                ? "animate-view-enter flex min-h-0 flex-1 flex-col"
                : "hidden"
            }
          >
            <ChatTab
              token={session.token}
              isActive={activeTab === "chat"}
              isKeyboardOpen={isKeyboardOpen}
              onUnauthorized={onUnauthorized}
              queuedMessage={queuedPrompt}
              onConsumeQueuedMessage={() => setQueuedPrompt(null)}
              reminders={reminders}
              onGoToDebts={handleGoToDebts}
              onAckReminders={() => {
                setReminders((prev) =>
                  prev ? { ...prev, needsDailyChatReminder: false } : prev,
                );
              }}
              onOpenPaymentSettings={handleOpenPaymentSettings}
              onRegisterResetChat={handleRegisterResetChat}
            />
          </div>

          {activeTab === "dashboard" && (
            <DashboardTab
              token={session.token}
              onUnauthorized={onUnauthorized}
              onGoToChatWithPrompt={handleGoToChatWithPrompt}
              onGoToDebts={handleGoToDebts}
              onGoToHistory={() => {
                setActiveTab("history");
              }}
            />
          )}

          {activeTab === "history" && (
            <HistoryTab
              token={session.token}
              onUnauthorized={onUnauthorized}
              onGoToChatWithPrompt={handleGoToChatWithPrompt}
            />
          )}

          {activeTab === "bills" && (
            <BillsTab
              token={session.token}
              onUnauthorized={onUnauthorized}
              initialSubTab={billsSubTab}
              initialPayDebtId={payDebtId}
              urgentDebtCount={reminders?.urgentCount ?? 0}
              onConsumedPayIntent={() => setPayDebtId(null)}
              onRemindersChanged={() => void loadReminders()}
            />
          )}

          {activeTab === "settings" && (
            <SettingsSheet
              mode="page"
              isOpen
              onClose={() => setActiveTab("dashboard")}
              initialSubView={settingsSubView}
              onSubViewConsumed={() => setSettingsSubView("main")}
              token={session.token}
              onUnauthorized={onUnauthorized}
              securityStatus={securityStatus}
              biometricStatus={biometricStatus}
              notifPermission={notifPermission}
              notifInfoBanner={notifInfoBanner}
              onDismissNotifBanner={() => setNotifInfoBanner(null)}
              urgentDebtCount={reminders?.urgentCount ?? 0}
              isResettingChat={isResettingChat}
              onOpenBiometric={() => {
                setBiometricMode("biometric");
                setIsBiometricOpen(true);
              }}
              onOpenChangePin={() => {
                setBiometricMode("change_pin");
                setIsBiometricOpen(true);
              }}
              onOpenChangeEmail={() => setIsChangeEmailOpen(true)}
              onOpenExportCsv={() => setIsExportCsvOpen(true)}
              onRequestNotifications={handleRequestNotifications}
              onConfirmResetChat={handleConfirmResetChat}
              onLogout={onLogout}
            />
          )}
        </main>

        {/* Bottom 5-Slot Navigation Bar (auto-hidden on mobile Chat while keyboard is open) */}
        {!hideBottomNavForKeyboard && (
          <nav
            aria-label="Navigasi utama"
            className="safe-pb relative z-20 flex-none shrink-0 border-t border-slate-200/90 bg-white/95 px-1.5 pt-1 backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/95"
          >
            <div className="grid grid-cols-5 items-end">
              {TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.id;
                const showBadge =
                  tab.id === "bills" &&
                  reminders !== null &&
                  reminders.urgentCount > 0;

                if (tab.isCenter) {
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => setActiveTab(tab.id)}
                      className="group relative flex min-h-[54px] cursor-pointer touch-manipulation flex-col items-center justify-end pb-1 text-[10px] font-bold transition-transform duration-100 active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-1 rounded-xl"
                    >
                      <span
                        className={`-mt-5 mb-0.5 flex h-12 w-12 items-center justify-center rounded-full shadow-md ring-4 ring-white transition-all duration-150 dark:ring-slate-900 ${
                          isActive
                            ? "bg-emerald-600 text-white shadow-emerald-600/35 dark:bg-emerald-500 dark:text-slate-950"
                            : "bg-emerald-500 text-white shadow-emerald-500/25 group-hover:bg-emerald-600 dark:bg-emerald-600 dark:group-hover:bg-emerald-500"
                        }`}
                      >
                        <Icon
                          className="h-5 w-5"
                          strokeWidth={isActive ? 2.4 : 2.1}
                          aria-hidden="true"
                        />
                      </span>
                      <span
                        className={
                          isActive
                            ? "text-emerald-700 dark:text-emerald-400"
                            : "text-slate-500 dark:text-slate-400"
                        }
                      >
                        {tab.label}
                      </span>
                    </button>
                  );
                }

                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => setActiveTab(tab.id)}
                    className={`relative flex min-h-[54px] cursor-pointer touch-manipulation flex-col items-center justify-center gap-0.5 rounded-xl py-1 text-[10px] font-semibold transition-colors duration-100 active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                      isActive
                        ? "font-bold text-emerald-700 dark:text-emerald-400"
                        : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                    }`}
                  >
                    <div className="relative">
                      <Icon
                        className="h-5 w-5"
                        strokeWidth={isActive ? 2.3 : 1.9}
                        aria-hidden="true"
                      />
                      {showBadge && (
                        <span className="absolute -right-2 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-600 px-1 text-[9px] font-bold text-white shadow-sm">
                          {reminders.urgentCount}
                        </span>
                      )}
                    </div>
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </nav>
        )}

        <BiometricSheet
          isOpen={isBiometricOpen}
          onClose={() => setIsBiometricOpen(false)}
          token={session.token}
          onUnauthorized={onUnauthorized}
          status={biometricStatus}
          onStatusChange={(next) => {
            setBiometricStatus(next);
            refreshSecurityStatus();
          }}
          onSessionUpdate={onSessionUpdate}
          mode={biometricMode}
        />

        <ChangeEmailSheet
          isOpen={isChangeEmailOpen}
          onClose={() => setIsChangeEmailOpen(false)}
          token={session.token}
          currentMaskedEmail={securityStatus?.maskedEmail ?? null}
          onUnauthorized={onUnauthorized}
          onEmailUpdated={(nextMaskedEmail) => {
            setSecurityStatus((prev) =>
              prev
                ? {
                    ...prev,
                    maskedEmail: nextMaskedEmail,
                    emailConfigured: true,
                  }
                : prev,
            );
            refreshSecurityStatus();
          }}
        />

        <ExportCsvSheet
          isOpen={isExportCsvOpen}
          onClose={() => setIsExportCsvOpen(false)}
          token={session.token}
          onUnauthorized={onUnauthorized}
        />
      </div>
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState<AuthSession | null>(() =>
    getStoredSession(),
  );
  const { isModalOpen, isUpdating, applyUpdate, dismissTemporarily } =
    useAppUpdate();

  const handleUnauthorized = useCallback(() => {
    clearSession();
    setSession(null);
  }, []);

  const handleLogout = useCallback(() => {
    clearSession();
    setSession(null);
  }, []);

  const updateModal = (
    <AppUpdateModal
      isOpen={isModalOpen}
      isUpdating={isUpdating}
      onUpdate={() => {
        void applyUpdate();
      }}
      onLater={dismissTemporarily}
    />
  );

  if (!session) {
    return (
      <>
        <PinLoginScreen
          key="pin-screen"
          onSuccess={(nextSession) => setSession(nextSession)}
        />
        {updateModal}
      </>
    );
  }

  return (
    <>
      <FinancialDataProvider
        authToken={session.token}
        onUnauthorized={handleUnauthorized}
      >
        <AuthenticatedShell
          session={session}
          onUnauthorized={handleUnauthorized}
          onLogout={handleLogout}
          onSessionUpdate={(nextSession) => setSession(nextSession)}
        />
      </FinancialDataProvider>
      {updateModal}
    </>
  );
}
