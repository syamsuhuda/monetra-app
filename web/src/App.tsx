import { useCallback, useEffect, useRef, useState } from "react";
import {
  BarChart3,
  Bell,
  CalendarClock,
  MessageCircle,
  Plus,
  ReceiptText,
  Settings,
  X,
} from "lucide-react";
import { AppUpdateModal } from "./components/AppUpdateModal";
import { BiometricSheet } from "./components/BiometricSheet";
import { ChangeEmailSheet } from "./components/ChangeEmailSheet";
import { ChatTab } from "./components/chat/ChatTab";
import { DashboardTab } from "./components/DashboardTab";
import { ExportCsvSheet } from "./components/ExportCsvSheet";
import { HistoryTab } from "./components/HistoryTab";
import { MonetraLogo } from "./components/MonetraLogo";
import { PinLoginScreen } from "./components/PinLoginScreen";
import { QuickAddSheet } from "./components/QuickAddSheet";
import { SettingsSheet } from "./components/SettingsSheet";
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

const TABS: Array<{ id: AppTab; label: string; icon: typeof MessageCircle }> = [
  { id: "chat", label: "Chat", icon: MessageCircle },
  { id: "dashboard", label: "Dashboard", icon: BarChart3 },
  { id: "history", label: "Riwayat", icon: ReceiptText },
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
  const { dataVersion, notifyDataChanged } = useFinancialData();
  const [activeTab, setActiveTab] = useState<AppTab>("chat");
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null);
  const [historySubTab, setHistorySubTab] = useState<
    "transactions" | "bills" | "debts"
  >("transactions");
  const [payDebtId, setPayDebtId] = useState<string | null>(null);
  const [reminders, setReminders] = useState<DebtRemindersResponse | null>(
    null,
  );
  const [bannerDismissed, setBannerDismissed] = useState<boolean>(false);

  // Shell-level overlay state (shared by Desktop Left Sidebar & Dashboard mobile shortcuts)
  const [isQuickAddOpen, setIsQuickAddOpen] = useState<boolean>(false);
  const historyFabHandlerRef = useRef<(() => void) | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [isBiometricOpen, setIsBiometricOpen] = useState<boolean>(false);
  const [biometricMode, setBiometricMode] = useState<
    "biometric" | "change_pin"
  >("biometric");
  const [isChangeEmailOpen, setIsChangeEmailOpen] = useState<boolean>(false);
  const [isExportCsvOpen, setIsExportCsvOpen] = useState<boolean>(false);
  const [shellToast, setShellToast] = useState<string | null>(null);
  const [securityStatus, setSecurityStatus] =
    useState<SecurityStatusResponse | null>(null);
  const [biometricStatus, setBiometricStatus] =
    useState<WebAuthnStatus | null>(null);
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

  useEffect(() => {
    if (!shellToast) return;
    const t = window.setTimeout(() => setShellToast(null), 3000);
    return () => window.clearTimeout(t);
  }, [shellToast]);

  const loadReminders = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await fetchDebtReminders(
          session.token,
          onUnauthorized,
          signal,
        );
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
  }, [loadReminders, dataVersion]);

  const handleRequestNotifications = useCallback(async () => {
    if (typeof window === "undefined" || !("Notification" in window)) {
      setNotifPermission("unsupported");
      setShellToast("Browser ini tidak mendukung notifikasi.");
      return;
    }
    if (Notification.permission === "default") {
      const perm = await Notification.requestPermission();
      setNotifPermission(perm);
      setShellToast(
        perm === "granted"
          ? "Notifikasi pengingat pinjaman aktif."
          : "Izin notifikasi ditolak di browser.",
      );
      return;
    }
    setNotifPermission(Notification.permission);
    if (Notification.permission === "denied") {
      setShellToast(
        "Izin notifikasi diblokir. Aktifkan lewat pengaturan situs browser.",
      );
      return;
    }
    setShellToast(
      reminders && reminders.urgentCount > 0
        ? `Ada ${reminders.urgentCount} pinjaman mendekati atau lewat jatuh tempo.`
        : "Notifikasi aktif. Tidak ada pinjaman jatuh tempo.",
    );
  }, [reminders]);

  const handleGoToChatWithPrompt = useCallback((prompt: string) => {
    setQueuedPrompt(prompt);
    setActiveTab("chat");
  }, []);

  const handleGoToDebts = useCallback((debtId?: string) => {
    setHistorySubTab("debts");
    if (debtId) setPayDebtId(debtId);
    setActiveTab("history");
  }, []);

  const handleGlobalFabClick = useCallback(() => {
    if (activeTab === "history" && historyFabHandlerRef.current) {
      historyFabHandlerRef.current();
      return;
    }
    setIsQuickAddOpen(true);
  }, [activeTab]);

  const fabAriaLabel =
    activeTab === "history" && historySubTab === "bills"
      ? "Tambah tagihan rutin"
      : activeTab === "history" && historySubTab === "debts"
        ? "Catat pinjaman baru"
        : "Catat transaksi baru";

  const urgentDebt = reminders?.overdue[0] ?? reminders?.dueSoon[0] ?? null;
  const urgentCount = reminders?.urgentCount ?? 0;

  return (
    <div className="fixed inset-0 flex h-[var(--app-height,100dvh)] w-full overflow-hidden bg-monetra-lightBg text-[#0F0F12] dark:bg-monetra-darkBg dark:text-[#FAFAFA]">
      <div
        key="main-shell"
        className="animate-view-enter relative flex h-full w-full flex-col overflow-hidden lg:flex-row"
      >
        {/* Desktop Left Sidebar (>= 1024px) */}
        <aside
          aria-label="Sidebar navigasi"
          data-testid="desktop-sidebar"
          className="hidden lg:flex lg:w-64 lg:shrink-0 lg:flex-col lg:border-r lg:border-monetra-lightBorder lg:bg-monetra-lightCard lg:px-4 lg:py-5 dark:lg:border-monetra-darkBorder dark:lg:bg-monetra-darkCard"
        >
          {/* Brand Identity */}
          <div className="flex items-center gap-3 px-2">
            <MonetraLogo size={34} />
            <div className="min-w-0">
              <div className="truncate text-sm font-extrabold tracking-tight text-[#0F0F12] dark:text-[#FAFAFA]">
                Monetra
              </div>
              <div className="truncate text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
                Keuangan Pribadi
              </div>
            </div>
          </div>

          {/* Primary Navigation */}
          <nav
            aria-label="Navigasi desktop"
            className="mt-6 flex flex-1 flex-col gap-1"
          >
            {TABS.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              const showBadge = tab.id === "history" && urgentCount > 0;
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex min-h-[44px] w-full touch-manipulation items-center justify-between gap-3 rounded-2xl px-3.5 text-sm font-bold transition-colors ${
                    isActive
                      ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                      : "text-[#52525B] hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <Icon
                      className="h-[18px] w-[18px] shrink-0"
                      strokeWidth={isActive ? 2.3 : 1.9}
                      aria-hidden="true"
                    />
                    <span className="truncate">{tab.label}</span>
                  </span>
                  {showBadge && (
                    <span
                      className={`inline-flex h-5 min-w-[20px] items-center justify-center rounded-full px-1.5 text-[10px] font-extrabold tabular-nums ${
                        isActive
                          ? "bg-rose-500 text-white"
                          : "bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300"
                      }`}
                    >
                      {urgentCount}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Bottom Utility Actions */}
          <div className="mt-4 space-y-1 border-t border-monetra-lightBorder pt-4 dark:border-monetra-darkBorder">
            <button
              type="button"
              onClick={() => {
                if (urgentCount > 0 && urgentDebt) {
                  handleGoToDebts(urgentDebt.id);
                } else {
                  void handleRequestNotifications();
                }
              }}
              className="flex min-h-[44px] w-full touch-manipulation items-center justify-between gap-3 rounded-2xl px-3.5 text-sm font-semibold text-[#52525B] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
            >
              <span className="flex min-w-0 items-center gap-3">
                <Bell className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                <span className="truncate">Pengingat</span>
              </span>
              {urgentCount > 0 ? (
                <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-amber-100 px-1.5 text-[10px] font-bold tabular-nums text-amber-900 dark:bg-amber-950/70 dark:text-amber-200">
                  {urgentCount}
                </span>
              ) : (
                <span className="text-[11px] font-semibold text-[#63636E] dark:text-[#8A8A94]">
                  {notifPermission === "granted" ? "Aktif" : "Atur"}
                </span>
              )}
            </button>

            <button
              type="button"
              data-testid="sidebar-settings-btn"
              onClick={() => setIsSettingsOpen(true)}
              className="flex min-h-[44px] w-full touch-manipulation items-center gap-3 rounded-2xl px-3.5 text-sm font-semibold text-[#52525B] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
            >
              <Settings className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span className="truncate">Pengaturan</span>
            </button>
          </div>
        </aside>

        {/* Main Workspace (Right Column on Desktop / Full Screen on Mobile) */}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-monetra-lightBg dark:bg-monetra-darkBg">
          {/* Slim Monochrome Due-Date Reminder Banner */}
          {reminders &&
            urgentCount > 0 &&
            urgentDebt &&
            !bannerDismissed && (
              <div className="shrink-0 px-4 pt-2.5 lg:px-8 lg:pt-4">
                <div
                  className={`mx-auto flex w-full items-center justify-between gap-2.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3.5 py-2 text-xs text-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] ${
                    activeTab === "chat" ? "max-w-3xl" : "max-w-6xl"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                      <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    <span className="truncate font-semibold tabular-nums">
                      Utangku ke {urgentDebt.counterpartyName} (Rp
                      {urgentDebt.remainingAmount.toLocaleString("id-ID")})
                      {urgentCount > 1 ? ` +${urgentCount - 1} lainnya` : ""}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleGoToDebts(urgentDebt.id)}
                      className="min-h-[32px] touch-manipulation rounded-full bg-[#0F0F12] px-3 py-1 text-[11px] font-bold text-white transition-colors hover:bg-[#27272A] active:scale-95 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                    >
                      Bayar
                    </button>
                    <button
                      type="button"
                      onClick={() => setBannerDismissed(true)}
                      aria-label="Tutup pengingat"
                      className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-monetra-lightMuted dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            )}

          {/* Main Content Area */}
          <main className="relative flex min-h-0 flex-1 flex-col">
            <div
              className={
                activeTab === "chat"
                  ? `animate-view-enter mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col lg:px-6 ${
                      hideBottomNavForKeyboard ? "" : "pb-[84px] lg:pb-0"
                    }`
                  : "hidden"
              }
            >
              <ChatTab
                token={session.token}
                isActive={activeTab === "chat"}
                isKeyboardOpen={isKeyboardOpen}
                onUnauthorized={onUnauthorized}
                onLogout={onLogout}
                queuedMessage={queuedPrompt}
                onConsumeQueuedMessage={() => setQueuedPrompt(null)}
                reminders={reminders}
                onGoToDebts={handleGoToDebts}
                onAckReminders={() => {
                  setReminders((prev) =>
                    prev ? { ...prev, needsDailyChatReminder: false } : prev,
                  );
                }}
                onSessionUpdate={onSessionUpdate}
              />
            </div>

            {activeTab === "dashboard" && (
              <DashboardTab
                token={session.token}
                onUnauthorized={onUnauthorized}
                onGoToChatWithPrompt={handleGoToChatWithPrompt}
                onGoToDebts={handleGoToDebts}
                onGoToHistory={() => {
                  setHistorySubTab("transactions");
                  setActiveTab("history");
                }}
                onOpenSettings={() => setIsSettingsOpen(true)}
                onOpenExport={() => setIsExportCsvOpen(true)}
              />
            )}

            {activeTab === "history" && (
              <div className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col pb-[84px] lg:px-4 lg:pb-0">
                <HistoryTab
                  token={session.token}
                  onUnauthorized={onUnauthorized}
                  onGoToChatWithPrompt={handleGoToChatWithPrompt}
                  initialSubTab={historySubTab}
                  initialPayDebtId={payDebtId}
                  urgentDebtCount={urgentCount}
                  onSubTabChange={setHistorySubTab}
                  onRegisterFabHandler={(handler) => {
                    historyFabHandlerRef.current = handler;
                  }}
                  onConsumedPayIntent={() => setPayDebtId(null)}
                  onRemindersChanged={() => void loadReminders()}
                />
              </div>
            )}
          </main>

          {/* Single Global Floating Action Button (all tabs except Chat) */}
          {activeTab !== "chat" && (
            <button
              type="button"
              data-testid="global-fab-add"
              aria-label={fabAriaLabel}
              onClick={handleGlobalFabClick}
              className="fixed bottom-[88px] right-4 z-30 flex h-14 w-14 touch-manipulation items-center justify-center rounded-full bg-[#0F0F12] text-white shadow-[0_10px_28px_rgba(0,0,0,0.22)] transition-transform duration-150 hover:bg-[#27272A] active:scale-95 lg:bottom-7 lg:right-7 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:shadow-[0_12px_32px_rgba(0,0,0,0.55)] dark:hover:bg-[#E4E4E7]"
            >
              <Plus className="h-6 w-6" strokeWidth={2.4} aria-hidden="true" />
            </button>
          )}

          {/* Mobile-Only Floating Pill 3-Tab Bottom Dock (< 1024px, hidden when Chat keyboard is open) */}
          {!hideBottomNavForKeyboard && (
            <nav
              aria-label="Navigasi utama"
              data-testid="floating-bottom-dock"
              className="pointer-events-none absolute inset-x-0 bottom-0 z-30 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 lg:hidden"
            >
              <div className="pointer-events-auto mx-auto grid w-full max-w-[360px] grid-cols-3 items-center gap-1 rounded-full border border-[var(--monetra-dock-border)] bg-[var(--monetra-dock-bg)] p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.12)] backdrop-blur-xl dark:shadow-[0_16px_36px_rgba(0,0,0,0.52)]">
                {TABS.map((tab) => {
                  const Icon = tab.icon;
                  const isActive = activeTab === tab.id;
                  const showBadge = tab.id === "history" && urgentCount > 0;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => setActiveTab(tab.id)}
                      className={`relative flex min-h-[46px] touch-manipulation items-center justify-center gap-1.5 rounded-full px-3 py-2 text-xs font-bold transition-all duration-150 active:scale-[0.96] ${
                        isActive
                          ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                          : "text-[#52525B] hover:bg-black/5 hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:bg-white/10 dark:hover:text-[#FAFAFA]"
                      }`}
                    >
                      <div className="relative flex items-center justify-center">
                        <Icon
                          className="h-[18px] w-[18px] shrink-0"
                          strokeWidth={isActive ? 2.3 : 1.9}
                          aria-hidden="true"
                        />
                        {showBadge && (
                          <span
                            className={`absolute -right-2 -top-1.5 flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[9px] font-extrabold tabular-nums ${
                              isActive
                                ? "bg-rose-500 text-white"
                                : "bg-rose-600 text-white"
                            }`}
                          >
                            {urgentCount}
                          </span>
                        )}
                      </div>
                      <span className="truncate">{tab.label}</span>
                    </button>
                  );
                })}
              </div>
            </nav>
          )}

          {shellToast && (
            <div
              role="status"
              className="pointer-events-none fixed bottom-24 left-1/2 z-40 -translate-x-1/2 rounded-full border border-monetra-lightBorder bg-[#0F0F12] px-4 py-2 text-xs font-bold text-white shadow-lg lg:bottom-8 dark:border-monetra-darkBorder dark:bg-[#FAFAFA] dark:text-[#09090B]"
            >
              {shellToast}
            </div>
          )}
        </div>
      </div>

      {/* Shell-Level QuickAdd, Settings, Security & Export Sheets */}
      <QuickAddSheet
        isOpen={isQuickAddOpen}
        onClose={() => setIsQuickAddOpen(false)}
        token={session.token}
        onUnauthorized={onUnauthorized}
        onSaved={(msg) => {
          setIsQuickAddOpen(false);
          setShellToast(msg);
          notifyDataChanged();
        }}
      />

      <SettingsSheet
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        token={session.token}
        onUnauthorized={onUnauthorized}
        securityStatus={securityStatus}
        biometricStatus={biometricStatus}
        notifPermission={notifPermission}
        urgentDebtCount={urgentCount}
        isResettingChat={false}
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
        onConfirmResetChat={async () => {
          setQueuedPrompt("/reset");
          setActiveTab("chat");
        }}
        onLogout={onLogout}
      />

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
      <FinancialDataProvider>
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
