import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  History,
  Loader2,
  RefreshCw,
  Scale,
  ShieldCheck,
  Wallet,
  X,
} from "lucide-react";
import {
  ApiError,
  fetchLedgerHealth,
  fetchReconciliationHistory,
  fetchReconciliationOverview,
  repairLedgerBalanceCache,
  submitReconciliation,
  toFriendlyErrorMessage,
} from "../../lib/api";
import { formatRupiah } from "../../lib/currency";
import type {
  LedgerHealthResponse,
  ReconciliationHistoryItem,
  ReconciliationOverviewResponse,
  ReconciliationOverviewWallet,
  ReconciliationResolutionType,
} from "../../types/chat";
import { computeWalletFreshness } from "../../utils/freshness";
import { generateIdempotencyKey } from "../../utils/idempotency";

export interface AuditReconcileSheetProps {
  isOpen: boolean;
  token: string;
  onUnauthorized: () => void;
  onClose: () => void;
  onDataChanged: () => void;
  onJumpToHistory?: () => void;
  initialTab?: "reconcile" | "health";
}

interface WalletDraftState {
  inputText: string;
  resolutionType: Exclude<ReconciliationResolutionType, "matched">;
  categoryId: string;
  note: string;
  showRecent: boolean;
  idempotencyKey: string;
  submitting: boolean;
  error: string | null;
  doneMessage: string | null;
}

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const MONTH_SHORT_ID = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

function formatWibDateTimeShort(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const wib = new Date(ms + WIB_OFFSET_MS);
  const d = wib.getUTCDate();
  const mon = MONTH_SHORT_ID[wib.getUTCMonth()] ?? "";
  const hh = String(wib.getUTCHours()).padStart(2, "0");
  const mm = String(wib.getUTCMinutes()).padStart(2, "0");
  return `${d} ${mon}, ${hh}:${mm}`;
}

/**
 * Formats user non-negative numeric input with Indonesian thousands separator.
 */
export function formatThousandsInput(raw: string): string {
  const digits = raw.trim().replace(/[^\d]/g, "");
  if (!digits) return "";
  return Number(digits).toLocaleString("id-ID");
}

export function parseThousandsInput(formatted: string): number | null {
  const trimmed = formatted.trim();
  if (!trimmed || trimmed.startsWith("-")) return null;
  const digits = trimmed.replace(/[^\d]/g, "");
  if (!digits) return null;
  const num = Number.parseInt(digits, 10);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || /aborted/i.test(err.message))
  );
}

function flagBadgeLabel(
  code:
    | "POTENTIAL_DUPLICATE"
    | "OCR_MATH_WARNING"
    | "ANOMALY_HIGH_AMOUNT"
    | "DEFAULT_WALLET_FALLBACK",
): string {
  switch (code) {
    case "POTENTIAL_DUPLICATE":
      return "Potensi Ganda";
    case "OCR_MATH_WARNING":
      return "Selisih OCR";
    case "ANOMALY_HIGH_AMOUNT":
      return "Nominal Tak Biasa";
    case "DEFAULT_WALLET_FALLBACK":
      return "Dompet Default";
  }
}

function resolutionLabel(type: string): string {
  switch (type) {
    case "matched":
      return "Cocok";
    case "adjustment":
      return "Penyesuaian";
    case "recorded_mutation":
      return "Mutasi Nyata";
    case "cache_repair":
      return "Sinkron Cache";
    default:
      return type;
  }
}

export function AuditReconcileSheet({
  isOpen,
  token,
  onUnauthorized,
  onClose,
  onDataChanged,
  onJumpToHistory,
  initialTab = "reconcile",
}: AuditReconcileSheetProps) {
  const [activeTab, setActiveTab] = useState<"reconcile" | "health">(initialTab);
  const [overview, setOverview] = useState<ReconciliationOverviewResponse | null>(
    null,
  );
  const [health, setHealth] = useState<LedgerHealthResponse | null>(null);
  const [history, setHistory] = useState<ReconciliationHistoryItem[]>([]);

  const [isLoadingOverview, setIsLoadingOverview] = useState(false);
  const [isLoadingHealth, setIsLoadingHealth] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [repairingAccountId, setRepairingAccountId] = useState<string | null>(
    null,
  );
  const [drafts, setDrafts] = useState<Record<string, WalletDraftState>>({});

  const overviewAbortRef = useRef<AbortController | null>(null);
  const healthAbortRef = useRef<AbortController | null>(null);
  const overviewSeqRef = useRef(0);
  const healthSeqRef = useRef(0);
  const submittingWalletsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
    } else {
      setDrafts({});
      setGlobalError(null);
      overviewAbortRef.current?.abort();
      healthAbortRef.current?.abort();
    }
  }, [isOpen, initialTab]);

  const loadOverview = useCallback(async () => {
    overviewAbortRef.current?.abort();
    const controller = new AbortController();
    overviewAbortRef.current = controller;
    const seq = ++overviewSeqRef.current;

    setIsLoadingOverview(true);
    setGlobalError(null);
    try {
      const res = await fetchReconciliationOverview(
        token,
        onUnauthorized,
        controller.signal,
      );
      if (seq !== overviewSeqRef.current) return;
      setOverview(res);
    } catch (err) {
      if (seq !== overviewSeqRef.current || isAbortError(err)) return;
      if (err instanceof ApiError && err.status === 401) return;
      setGlobalError(
        toFriendlyErrorMessage(err, "Gagal memuat data dompet untuk audit."),
      );
    } finally {
      if (seq === overviewSeqRef.current) {
        setIsLoadingOverview(false);
      }
    }
  }, [token, onUnauthorized]);

  const loadHealthAndHistory = useCallback(async () => {
    healthAbortRef.current?.abort();
    const controller = new AbortController();
    healthAbortRef.current = controller;
    const seq = ++healthSeqRef.current;

    setIsLoadingHealth(true);
    setGlobalError(null);
    try {
      const [healthRes, historyRes] = await Promise.all([
        fetchLedgerHealth(token, onUnauthorized, controller.signal),
        fetchReconciliationHistory(
          token,
          { limit: 10 },
          onUnauthorized,
          controller.signal,
        ),
      ]);
      if (seq !== healthSeqRef.current) return;
      setHealth(healthRes);
      setHistory(historyRes);
    } catch (err) {
      if (seq !== healthSeqRef.current || isAbortError(err)) return;
      if (err instanceof ApiError && err.status === 401) return;
      setGlobalError(
        toFriendlyErrorMessage(err, "Gagal memeriksa integritas saldo."),
      );
    } finally {
      if (seq === healthSeqRef.current) {
        setIsLoadingHealth(false);
      }
    }
  }, [token, onUnauthorized]);

  useEffect(() => {
    if (!isOpen) return;
    void loadOverview();
    void loadHealthAndHistory();
    return () => {
      overviewAbortRef.current?.abort();
      healthAbortRef.current?.abort();
    };
  }, [isOpen, loadOverview, loadHealthAndHistory]);

  const getDraft = useCallback(
    (wallet: ReconciliationOverviewWallet): WalletDraftState => {
      const existing = drafts[wallet.accountId];
      if (existing) return existing;
      return {
        inputText: "",
        resolutionType: "adjustment",
        categoryId: "",
        note: "",
        showRecent: false,
        idempotencyKey: generateIdempotencyKey(),
        submitting: false,
        error: null,
        doneMessage: null,
      };
    },
    [drafts],
  );

  const patchDraft = useCallback(
    (
      wallet: ReconciliationOverviewWallet,
      patch: Partial<WalletDraftState>,
    ) => {
      setDrafts((prev) => {
        const current = prev[wallet.accountId] ?? {
          inputText: "",
          resolutionType: "adjustment",
          categoryId: "",
          note: "",
          showRecent: false,
          idempotencyKey: generateIdempotencyKey(),
          submitting: false,
          error: null,
          doneMessage: null,
        };
        return {
          ...prev,
          [wallet.accountId]: { ...current, ...patch },
        };
      });
    },
    [],
  );

  const handleSaveReconcile = async (
    wallet: ReconciliationOverviewWallet,
    actualBalance: number,
    resolutionType: ReconciliationResolutionType,
  ) => {
    const draft = getDraft(wallet);
    if (submittingWalletsRef.current.has(wallet.accountId) || draft.submitting) {
      return;
    }
    if (!Number.isFinite(actualBalance) || actualBalance < 0) {
      patchDraft(wallet, {
        error: "Saldo dompet tidak boleh negatif (minimal Rp0).",
      });
      return;
    }

    submittingWalletsRef.current.add(wallet.accountId);
    patchDraft(wallet, { submitting: true, error: null, doneMessage: null });

    try {
      const res = await submitReconciliation(
        token,
        {
          accountId: wallet.accountId,
          actualBalance,
          resolutionType,
          categoryId:
            resolutionType === "recorded_mutation" && draft.categoryId
              ? draft.categoryId
              : null,
          note: draft.note.trim() || null,
          idempotencyKey: draft.idempotencyKey,
          expectedRecordedBalance: wallet.balance,
        },
        onUnauthorized,
      );

      // Update wallet in-place immediately
      setOverview((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          wallets: prev.wallets.map((w) =>
            w.accountId === wallet.accountId
              ? {
                  ...w,
                  balance: res.actualBalance,
                  lastReconciledAt: res.reconciledAt,
                  freshnessStatus: "fresh",
                  daysSinceReconciled: 0,
                  transactionsSinceCheckpointCount: 0,
                  recentTransactionsSinceCheckpoint: [],
                }
              : w,
          ),
        };
      });

      patchDraft(wallet, {
        inputText: "",
        note: "",
        submitting: false,
        idempotencyKey: generateIdempotencyKey(),
        doneMessage:
          res.delta === 0
            ? `Checkpoint ${wallet.accountName} tersimpan (Cocok!).`
            : `Saldo ${wallet.accountName} dicocokkan menjadi ${formatRupiah(res.actualBalance)}.`,
      });

      onDataChanged();
      void loadHealthAndHistory();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      const shouldRotateKey =
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.code !== "REQUEST_IN_PROGRESS";
      const isStaleError =
        err instanceof ApiError &&
        (err.code === "STALE_WALLET_BALANCE" ||
          ([400, 404, 409, 422].includes(err.status) &&
            err.code !== "REQUEST_IN_PROGRESS" &&
            err.code !== "DUPLICATE_TRANSACTION_DETECTED"));

      patchDraft(wallet, {
        submitting: false,
        ...(shouldRotateKey ? { idempotencyKey: generateIdempotencyKey() } : {}),
        error: toFriendlyErrorMessage(err, "Gagal menyimpan rekonsiliasi."),
      });

      if (isStaleError) {
        onDataChanged();
        void loadOverview();
      }
    } finally {
      submittingWalletsRef.current.delete(wallet.accountId);
    }
  };

  const handleRepairCache = async (accountId: string) => {
    if (repairingAccountId) return;
    setRepairingAccountId(accountId);
    setGlobalError(null);
    try {
      await repairLedgerBalanceCache(token, accountId, onUnauthorized);
      onDataChanged();
      await Promise.all([loadOverview(), loadHealthAndHistory()]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setGlobalError(
        toFriendlyErrorMessage(err, "Gagal menyinkronkan cache saldo."),
      );
    } finally {
      setRepairingAccountId(null);
    }
  };

  const flaggedCount = health?.flaggedTransactions.length ?? 0;
  const driftCount = health?.totalDriftCount ?? 0;
  const isAnySubmitting =
    repairingAccountId !== null ||
    Object.values(drafts).some((d) => d.submitting);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isAnySubmitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, isAnySubmitting, onClose]);

  const badgeAlertCount = useMemo(
    () => flaggedCount + driftCount,
    [flaggedCount, driftCount],
  );

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 lg:items-stretch lg:justify-end"
      role="dialog"
      aria-modal="true"
      aria-label="Audit & Cocokkan Saldo"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isAnySubmitting) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade flex h-[92dvh] max-h-[860px] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightBg shadow-2xl lg:h-[100dvh] lg:max-h-none lg:max-w-lg lg:rounded-none lg:border-l lg:border-t-0 dark:border-monetra-darkBorder dark:bg-monetra-darkBg">
        {/* Sticky Header */}
        <div className="shrink-0 border-b border-monetra-lightBorder bg-monetra-lightCard px-5 pb-3.5 pt-3 lg:pt-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15 lg:hidden dark:bg-white/20" />
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-monetra-lightMuted text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                <Scale className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2 className="truncate text-base font-extrabold tracking-tight text-[#0F0F12] dark:text-[#FAFAFA]">
                  Audit & Cocokkan Saldo
                </h2>
                <p className="truncate text-xs text-[#63636E] dark:text-[#8A8A94]">
                  Samakan saldo nyata & cek integritas saldo
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={isAnySubmitting}
              onClick={onClose}
              aria-label="Tutup panel audit"
              className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-[#52525B] transition-colors hover:bg-black/10 active:scale-[0.96] disabled:opacity-40 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#A1A1AA] dark:hover:bg-white/10"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {/* 2-Tab Monochrome Switcher */}
          <div
            role="tablist"
            aria-label="Tab Audit Saldo"
            className="mt-3.5 grid grid-cols-2 gap-1 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "reconcile"}
              onClick={() => setActiveTab("reconcile")}
              className={`min-h-[38px] touch-manipulation rounded-full px-3 py-1.5 text-xs font-bold transition-colors ${
                activeTab === "reconcile"
                  ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                  : "text-[#52525B] hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:text-[#FAFAFA]"
              }`}
            >
              Cocokkan Saldo
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "health"}
              onClick={() => setActiveTab("health")}
              className={`inline-flex min-h-[38px] touch-manipulation items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-bold transition-colors ${
                activeTab === "health"
                  ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                  : "text-[#52525B] hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:text-[#FAFAFA]"
              }`}
            >
              <span>Integritas Saldo</span>
              {badgeAlertCount > 0 && (
                <span className="rounded-full bg-amber-500 px-1.5 py-0.2 text-[10px] font-bold tabular-nums text-white">
                  {badgeAlertCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto px-4 py-4">
          {globalError && (
            <div className="flex items-center justify-between gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="whitespace-pre-line break-words">{globalError}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  void loadOverview();
                  void loadHealthAndHistory();
                }}
                className="shrink-0 font-bold underline"
              >
                Ulangi
              </button>
            </div>
          )}

          {/* TAB 1: COCOKKAN SALDO (BATCH CEPAT) */}
          {activeTab === "reconcile" && (
            <>
              {isLoadingOverview && !overview ? (
                <div className="space-y-3">
                  <div className="h-32 animate-pulse rounded-3xl bg-monetra-lightCard dark:bg-monetra-darkCard" />
                  <div className="h-32 animate-pulse rounded-3xl bg-monetra-lightCard dark:bg-monetra-darkCard" />
                </div>
              ) : (
                (overview?.wallets ?? []).map((wallet) => {
                  const draft = getDraft(wallet);
                  const freshness = computeWalletFreshness(
                    wallet.lastReconciledAt,
                  );
                  const parsedActual = parseThousandsInput(draft.inputText);
                  const hasInput = parsedActual !== null;
                  const delta = hasInput ? parsedActual - wallet.balance : null;
                  const categoryOptions =
                    delta !== null && delta > 0
                      ? (overview?.categories.income ?? [])
                      : (overview?.categories.expense ?? []);

                  const freshnessTone =
                    freshness.status === "fresh"
                      ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                      : freshness.status === "stale"
                        ? "bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                        : "bg-monetra-lightMuted text-slate-600 dark:bg-monetra-darkMuted dark:text-slate-300";

                  return (
                    <article
                      key={wallet.accountId}
                      data-testid={`reconcile-wallet-card-${wallet.accountId}`}
                      className="min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 shadow-sm dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
                    >
                      {/* Wallet Header */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <Wallet
                            className="h-4 w-4 shrink-0 text-[#0F0F12] dark:text-[#FAFAFA]"
                            aria-hidden="true"
                          />
                          <h3 className="truncate text-sm font-extrabold text-[#0F0F12] dark:text-[#FAFAFA]">
                            {wallet.accountName}
                          </h3>
                        </div>

                        <span
                          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${freshnessTone}`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              freshness.status === "fresh"
                                ? "bg-emerald-500"
                                : freshness.status === "stale"
                                  ? "bg-amber-500"
                                  : "bg-[#63636E]"
                            }`}
                          />
                          {freshness.label}
                        </span>
                      </div>

                      {/* 2-Column Recorded vs Actual Comparison Block */}
                      <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div className="flex flex-col justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                          <span className="text-[11px] font-semibold text-[#63636E] dark:text-[#8A8A94]">
                            Saldo Monetra
                          </span>
                          <span className="mt-0.5 text-base font-extrabold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
                            {formatRupiah(wallet.balance)}
                          </span>
                        </div>

                        <div>
                          <label
                            htmlFor={`actual-balance-${wallet.accountId}`}
                            className="mb-1 block text-[11px] font-semibold text-[#52525B] dark:text-[#A1A1AA]"
                          >
                            Saldo Nyata (m-banking / fisik)
                          </label>
                          <div className="relative flex items-center">
                            <span className="pointer-events-none absolute left-3 text-xs font-bold text-[#63636E] dark:text-[#8A8A94]">
                              Rp
                            </span>
                            <input
                              id={`actual-balance-${wallet.accountId}`}
                              type="text"
                              inputMode="numeric"
                              placeholder={Math.abs(wallet.balance).toLocaleString(
                                "id-ID",
                              )}
                              disabled={draft.submitting}
                              value={draft.inputText}
                              onChange={(e) =>
                                patchDraft(wallet, {
                                  inputText: formatThousandsInput(e.target.value),
                                  error: null,
                                  doneMessage: null,
                                  idempotencyKey: generateIdempotencyKey(),
                                })
                              }
                              className="min-h-[44px] w-full rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted py-2 pl-9 pr-3 text-sm font-extrabold tabular-nums text-[#0F0F12] focus:border-[#0F0F12] focus:bg-white focus:outline-none disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA] dark:focus:bg-monetra-darkCard"
                            />
                          </div>
                        </div>
                      </div>

                      {/* Live Delta Indicator */}
                      {hasInput && delta !== null && (
                        <div className="mt-2.5 space-y-2.5">
                          <div
                            data-testid={`live-delta-${wallet.accountId}`}
                            className={`flex items-center justify-between rounded-xl px-3 py-2 text-xs font-bold tabular-nums ${
                              delta === 0
                                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                                : delta > 0
                                  ? "bg-emerald-50/80 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                                  : "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                            }`}
                          >
                            <span>Selisih Live</span>
                            <span>
                              {delta === 0
                                ? "Rp0 · Cocok!"
                                : delta > 0
                                  ? `+${formatRupiah(delta)}`
                                  : `-${formatRupiah(Math.abs(delta))}`}
                            </span>
                          </div>

                          {/* Case Delta === 0: 1-tap Sudah Cocok */}
                          {delta === 0 ? (
                            <button
                              type="button"
                              disabled={draft.submitting}
                              onClick={() =>
                                void handleSaveReconcile(
                                  wallet,
                                  parsedActual,
                                  "matched",
                                )
                              }
                              className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-1.5 rounded-2xl bg-[#0F0F12] py-2.5 text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-[0.98] disabled:opacity-60 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                            >
                              {draft.submitting ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Check className="h-3.5 w-3.5" />
                              )}
                              <span>Sudah Cocok</span>
                            </button>
                          ) : (
                            <>
                              {/* Collapsible Recent Transactions Since Checkpoint */}
                              <div className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                                <button
                                  type="button"
                                  onClick={() =>
                                    patchDraft(wallet, {
                                      showRecent: !draft.showRecent,
                                    })
                                  }
                                  className="flex min-h-[38px] w-full items-center justify-between px-3 py-2 text-[11px] font-semibold text-slate-600 dark:text-slate-300"
                                >
                                  <span>
                                    Mutasi Sejak Cek Terakhir (
                                    {wallet.transactionsSinceCheckpointCount}{" "}
                                    transaksi)
                                  </span>
                                  {draft.showRecent ? (
                                    <ChevronUp className="h-3.5 w-3.5" />
                                  ) : (
                                    <ChevronDown className="h-3.5 w-3.5" />
                                  )}
                                </button>
                                {draft.showRecent && (
                                  <div className="space-y-1.5 border-t border-monetra-lightBorder px-3 py-2 dark:border-monetra-darkBorder">
                                    {wallet.recentTransactionsSinceCheckpoint
                                      .length === 0 ? (
                                      <p className="text-[11px] text-slate-400">
                                        Belum ada mutasi sejak cek terakhir.
                                      </p>
                                    ) : (
                                      wallet.recentTransactionsSinceCheckpoint.map(
                                        (tx) => {
                                          const signedDelta =
                                            typeof tx.signedDelta === "number"
                                              ? tx.signedDelta
                                              : tx.type === "income"
                                                ? tx.amount
                                                : -tx.amount;
                                          const isPositive = signedDelta >= 0;
                                          return (
                                            <div
                                              key={tx.id}
                                              className="flex items-center justify-between gap-2 text-[11px]"
                                            >
                                              <div className="min-w-0">
                                                <div className="truncate font-semibold text-slate-800 dark:text-slate-200">
                                                  {tx.description}
                                                </div>
                                                <div className="text-[10px] text-slate-400">
                                                  {formatWibDateTimeShort(
                                                    tx.transactionDate,
                                                  )}{" "}
                                                  · {tx.categoryName}
                                                </div>
                                              </div>
                                              <span
                                                className={`shrink-0 font-bold tabular-nums ${
                                                  isPositive
                                                    ? "text-emerald-600 dark:text-emerald-400"
                                                    : "text-rose-600 dark:text-rose-400"
                                                }`}
                                              >
                                                {isPositive ? "+" : "-"}
                                                {formatRupiah(
                                                  Math.abs(signedDelta),
                                                )}
                                              </span>
                                            </div>
                                          );
                                        },
                                      )
                                    )}
                                  </div>
                                )}
                              </div>

                              {/* Resolution Mode Picker */}
                              <div className="space-y-1.5">
                                <label className="flex cursor-pointer items-start gap-2.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                                  <input
                                    type="radio"
                                    name={`res-mode-${wallet.accountId}`}
                                    checked={
                                      draft.resolutionType === "adjustment"
                                    }
                                    onChange={() =>
                                      patchDraft(wallet, {
                                        resolutionType: "adjustment",
                                        idempotencyKey: generateIdempotencyKey(),
                                      })
                                    }
                                    className="mt-0.5 accent-[#0F0F12] dark:accent-[#FAFAFA]"
                                  />
                                  <div className="min-w-0">
                                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                                      Penyesuaian Saldo (Default)
                                    </div>
                                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                      Menyamakan saldo tanpa mengubah grafik
                                      pengeluaran/pemasukan
                                    </div>
                                  </div>
                                </label>

                                <label className="flex cursor-pointer items-start gap-2.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                                  <input
                                    type="radio"
                                    name={`res-mode-${wallet.accountId}`}
                                    checked={
                                      draft.resolutionType ===
                                      "recorded_mutation"
                                    }
                                    onChange={() =>
                                      patchDraft(wallet, {
                                        resolutionType: "recorded_mutation",
                                        idempotencyKey: generateIdempotencyKey(),
                                      })
                                    }
                                    className="mt-0.5 accent-[#0F0F12] dark:accent-[#FAFAFA]"
                                  />
                                  <div className="min-w-0">
                                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                                      Catat sebagai{" "}
                                      {delta > 0 ? "Pemasukan" : "Pengeluaran"}{" "}
                                      Nyata
                                    </div>
                                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                      Masuk hitungan ringkasan & grafik Dashboard
                                    </div>
                                  </div>
                                </label>
                              </div>

                              {/* Category & Note when recorded_mutation */}
                              {draft.resolutionType === "recorded_mutation" && (
                                <div className="space-y-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                                  <div>
                                    <label
                                      htmlFor={`reconcile-cat-${wallet.accountId}`}
                                      className="mb-1 block text-[11px] font-semibold text-slate-600 dark:text-slate-300"
                                    >
                                      Kategori{" "}
                                      {delta > 0 ? "Pemasukan" : "Pengeluaran"}
                                    </label>
                                    <select
                                      id={`reconcile-cat-${wallet.accountId}`}
                                      value={draft.categoryId}
                                      onChange={(e) =>
                                        patchDraft(wallet, {
                                          categoryId: e.target.value,
                                          idempotencyKey: generateIdempotencyKey(),
                                        })
                                      }
                                      className="min-h-[40px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-2.5 py-2 text-xs text-slate-900 focus:border-[#0F0F12] focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
                                    >
                                      <option value="">
                                        Otomatis (Lainnya)
                                      </option>
                                      {categoryOptions.map((cat) => (
                                        <option key={cat.id} value={cat.id}>
                                          {cat.name}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                  <input
                                    type="text"
                                    placeholder="Catatan singkat (opsional)"
                                    maxLength={120}
                                    value={draft.note}
                                    onChange={(e) =>
                                      patchDraft(wallet, {
                                        note: e.target.value,
                                        idempotencyKey: generateIdempotencyKey(),
                                      })
                                    }
                                    className="min-h-[40px] w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-2 text-xs text-slate-900 focus:border-[#0F0F12] focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
                                  />
                                </div>
                              )}

                              <button
                                type="button"
                                disabled={draft.submitting}
                                onClick={() =>
                                  void handleSaveReconcile(
                                    wallet,
                                    parsedActual,
                                    draft.resolutionType,
                                  )
                                }
                                className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-1.5 rounded-2xl bg-[#0F0F12] py-2.5 text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-[0.98] disabled:opacity-60 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                              >
                                {draft.submitting && (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                )}
                                <span>
                                  {draft.resolutionType === "adjustment"
                                    ? "Sesuaikan Saldo"
                                    : "Simpan sebagai Mutasi"}
                                </span>
                              </button>
                            </>
                          )}
                        </div>
                      )}

                      {draft.error && (
                        <div className="mt-2 whitespace-pre-line break-words rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
                          {draft.error}
                        </div>
                      )}

                      {draft.doneMessage && (
                        <div className="mt-2 flex items-center gap-1.5 rounded-2xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] font-semibold text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          <span>{draft.doneMessage}</span>
                        </div>
                      )}
                    </article>
                  );
                })
              )}
            </>
          )}

          {/* TAB 2: INTEGRITAS SALDO & ANTREAN "PERLU DICEK" */}
          {activeTab === "health" && (
            <>
              {/* Balance Integrity Check Card */}
              <section className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 shadow-sm dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheck
                      className={`h-4 w-4 shrink-0 ${
                        health?.isAllHealthy
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-amber-500"
                      }`}
                      aria-hidden="true"
                    />
                    <h3 className="text-xs font-bold text-slate-900 dark:text-slate-50">
                      Cek Integritas Saldo
                    </h3>
                  </div>
                  <button
                    type="button"
                    disabled={isLoadingHealth}
                    onClick={() => void loadHealthAndHistory()}
                    className="inline-flex min-h-[34px] touch-manipulation items-center gap-1.5 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-1 text-[11px] font-bold text-slate-700 transition-colors hover:bg-slate-200/70 disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${isLoadingHealth ? "animate-spin" : ""}`}
                    />
                    <span>Periksa Ulang</span>
                  </button>
                </div>

                {isLoadingHealth && !health ? (
                  <div className="mt-3 h-16 animate-pulse rounded-2xl bg-monetra-lightMuted dark:bg-monetra-darkMuted" />
                ) : health ? (
                  <div className="mt-3 space-y-2">
                    {health.isAllHealthy ? (
                      <div className="flex items-center gap-2 rounded-2xl bg-emerald-50 px-3.5 py-2.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                        <span>Semua dompet sinkron 100% dengan catatan transaksi</span>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="flex items-center gap-2 rounded-2xl bg-amber-50 px-3.5 py-2.5 text-xs font-semibold text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          <span>
                            Terdeteksi {health.totalDriftCount} dompet dengan
                            selisih cache internal
                          </span>
                        </div>
                        {health.accounts
                          .filter((a) => !a.isHealthy)
                          .map((acc) => (
                            <div
                              key={acc.accountId}
                              className="flex items-center justify-between gap-2 rounded-2xl border border-amber-200 bg-amber-50/50 p-3 text-xs dark:border-amber-900/60 dark:bg-amber-950/30"
                            >
                              <div className="min-w-0">
                                <div className="font-bold text-slate-900 dark:text-slate-100">
                                  {acc.accountName}
                                </div>
                                <div className="text-[11px] tabular-nums text-slate-600 dark:text-slate-300">
                                  Tercatat: {formatRupiah(acc.storedBalance)} ·
                                  Hitungan: {formatRupiah(acc.computedBalance)}
                                </div>
                              </div>
                              <button
                                type="button"
                                disabled={repairingAccountId !== null}
                                onClick={() =>
                                  void handleRepairCache(acc.accountId)
                                }
                                className="min-h-[36px] shrink-0 touch-manipulation rounded-xl bg-amber-600 px-3 py-1.5 text-[11px] font-bold text-white transition-colors hover:bg-amber-700 disabled:opacity-60"
                              >
                                {repairingAccountId === acc.accountId
                                  ? "Menyinkronkan..."
                                  : "Sinkronkan Saldo"}
                              </button>
                            </div>
                          ))}
                      </div>
                    )}
                  </div>
                ) : null}
              </section>

              {/* Flagged Transactions ("Perlu Dicek") */}
              <section className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 shadow-sm dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle
                      className="h-4 w-4 text-amber-500"
                      aria-hidden="true"
                    />
                    <h3 className="text-xs font-bold text-slate-900 dark:text-slate-50">
                      Antrean Perlu Dicek
                    </h3>
                  </div>
                  <span className="rounded-full bg-monetra-lightMuted px-2.5 py-0.5 text-[10px] font-bold tabular-nums text-slate-600 dark:bg-monetra-darkMuted dark:text-slate-300">
                    {flaggedCount} item
                  </span>
                </div>

                {!health ? (
                  <p className="mt-2.5 rounded-2xl bg-monetra-lightMuted px-3 py-3 text-center text-xs text-slate-500 dark:bg-monetra-darkMuted dark:text-slate-400">
                    {isLoadingHealth
                      ? "Memuat data pemeriksaan..."
                      : "Data pemeriksaan belum tersedia. Tekan Periksa Ulang."}
                  </p>
                ) : flaggedCount === 0 ? (
                  <p className="mt-2.5 rounded-2xl bg-monetra-lightMuted px-3 py-3 text-center text-xs text-slate-500 dark:bg-monetra-darkMuted dark:text-slate-400">
                    Tidak ada transaksi janggal sejak pemeriksaan terakhir.
                  </p>
                ) : (
                  <div className="mt-2.5 space-y-2">
                    {health?.flaggedTransactions.map((item) => (
                      <div
                        key={`${item.transactionId}-${item.flagCode}`}
                        className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3 text-xs dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                              item.severity === "high"
                                ? "bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300"
                                : "bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300"
                            }`}
                          >
                            {flagBadgeLabel(item.flagCode)}
                          </span>
                          <span className="font-bold tabular-nums text-slate-900 dark:text-slate-100">
                            {formatRupiah(item.amount)}
                          </span>
                        </div>
                        <div className="mt-1.5 font-semibold text-slate-800 dark:text-slate-200">
                          {item.description}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                          {item.flagReason}
                        </div>
                        <div className="mt-2 flex items-center justify-between text-[10px] text-slate-400">
                          <span>
                            {item.accountName} ·{" "}
                            {formatWibDateTimeShort(item.transactionDate)}
                          </span>
                          {onJumpToHistory && (
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onJumpToHistory();
                              }}
                              className="font-bold text-[#0F0F12] hover:underline dark:text-[#FAFAFA]"
                            >
                              Cek di Riwayat →
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Recent Checkpoint History */}
              <section className="rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 shadow-sm dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                <div className="flex items-center gap-2">
                  <History
                    className="h-4 w-4 text-slate-500"
                    aria-hidden="true"
                  />
                  <h3 className="text-xs font-bold text-slate-900 dark:text-slate-50">
                    Riwayat Checkpoint (10 Terakhir)
                  </h3>
                </div>

                {history.length === 0 && !health ? (
                  <p className="mt-2.5 rounded-2xl bg-monetra-lightMuted px-3 py-3 text-center text-xs text-slate-500 dark:bg-monetra-darkMuted dark:text-slate-400">
                    {isLoadingHealth
                      ? "Memuat riwayat pemeriksaan..."
                      : "Riwayat pemeriksaan belum tersedia."}
                  </p>
                ) : history.length === 0 ? (
                  <p className="mt-2.5 rounded-2xl bg-monetra-lightMuted px-3 py-3 text-center text-xs text-slate-500 dark:bg-monetra-darkMuted dark:text-slate-400">
                    Belum ada riwayat rekonsiliasi saldo.
                  </p>
                ) : (
                  <div className="mt-2.5 space-y-2">
                    {history.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-[11px] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-bold text-slate-800 dark:text-slate-100">
                              {item.accountName}
                            </span>
                            <span className="rounded-full bg-monetra-lightCard px-2 py-0.5 text-[9px] font-bold text-slate-600 dark:bg-monetra-darkCard dark:text-slate-300">
                              {resolutionLabel(item.resolutionType)}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1 text-[10px] text-slate-400">
                            <Clock className="h-2.5 w-2.5" />
                            <span>{formatWibDateTimeShort(item.reconciledAt)}</span>
                          </div>
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="font-bold text-slate-900 dark:text-slate-100">
                            {formatRupiah(item.actualBalance)}
                          </div>
                          <div
                            className={`text-[10px] font-semibold ${
                              item.delta === 0
                                ? "text-emerald-600 dark:text-emerald-400"
                                : item.delta > 0
                                  ? "text-emerald-600 dark:text-emerald-400"
                                  : "text-rose-600 dark:text-rose-400"
                            }`}
                          >
                            {item.delta === 0
                              ? "Selisih Rp0"
                              : item.delta > 0
                                ? `+${formatRupiah(item.delta)}`
                                : `-${formatRupiah(Math.abs(item.delta))}`}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
