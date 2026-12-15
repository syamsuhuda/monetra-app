import { useCallback, useEffect, useState } from "react";
import {
  BarChart3,
  CalendarClock,
  MessageCircle,
  ReceiptText,
  X,
} from "lucide-react";
import { AppUpdateModal } from "./components/AppUpdateModal";
import { ChatTab } from "./components/chat/ChatTab";
import { DashboardTab } from "./components/DashboardTab";
import { HistoryTab } from "./components/HistoryTab";
import { PinLoginScreen } from "./components/PinLoginScreen";
import {
  FinancialDataProvider,
  useFinancialData,
} from "./context/FinancialDataContext";
import { useAppUpdate } from "./hooks/useAppUpdate";
import { useVisualViewportHeight } from "./hooks/useVisualViewportHeight";
import { clearSession, fetchDebtReminders, getStoredSession } from "./lib/api";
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
  const { dataVersion } = useFinancialData();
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
  const { isKeyboardOpen } = useVisualViewportHeight({
    lockViewportPan: activeTab === "chat",
  });
  const hideBottomNavForKeyboard = activeTab === "chat" && isKeyboardOpen;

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
  }, [loadReminders, dataVersion]);

  const handleGoToChatWithPrompt = useCallback((prompt: string) => {
    setQueuedPrompt(prompt);
    setActiveTab("chat");
  }, []);

  const handleGoToDebts = useCallback((debtId?: string) => {
    setHistorySubTab("debts");
    if (debtId) setPayDebtId(debtId);
    setActiveTab("history");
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
            />
          )}

          {activeTab === "history" && (
            <HistoryTab
              token={session.token}
              onUnauthorized={onUnauthorized}
              onGoToChatWithPrompt={handleGoToChatWithPrompt}
              initialSubTab={historySubTab}
              initialPayDebtId={payDebtId}
              urgentDebtCount={reminders?.urgentCount ?? 0}
              onConsumedPayIntent={() => setPayDebtId(null)}
              onRemindersChanged={() => void loadReminders()}
            />
          )}
        </main>

        {/* Bottom 3-Tab Navigation Bar (auto-hidden on mobile Chat while keyboard is open) */}
        {!hideBottomNavForKeyboard && (
          <nav
            aria-label="Navigasi utama"
            className="safe-pb flex-none shrink-0 border-t border-slate-200/90 bg-white/95 px-2 pt-1.5 backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/95"
          >
            <div className="grid grid-cols-3 gap-1.5">
              {TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.id;
                const showBadge =
                  tab.id === "history" &&
                  reminders !== null &&
                  reminders.urgentCount > 0;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => setActiveTab(tab.id)}
                    className={`relative flex min-h-[48px] touch-manipulation flex-col items-center justify-center gap-0.5 rounded-2xl py-1.5 text-[11px] font-bold transition-all duration-100 active:scale-[0.96] ${
                      isActive
                        ? "border border-emerald-200/80 bg-emerald-50 text-emerald-700 shadow-[0_1px_2px_rgba(16,185,129,0.08)] dark:border-emerald-800/70 dark:bg-emerald-950/70 dark:text-emerald-300"
                        : "border border-transparent text-slate-500 hover:bg-slate-100/70 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-200"
                    }`}
                  >
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="absolute top-0.5 h-0.5 w-6 rounded-full bg-emerald-500 dark:bg-emerald-400"
                      />
                    )}
                    <div className="relative">
                      <Icon
                        className="h-5 w-5"
                        strokeWidth={isActive ? 2.4 : 2}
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
