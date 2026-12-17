import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  CreditCard,
  ExternalLink,
  ReceiptText,
  X,
} from "lucide-react";
import { fetchPaymentAccounts } from "../../lib/api";
import type {
  DebtItem,
  PaymentAccount,
  SplitBillSharePayload,
} from "../../types/chat";
import { copyTextToClipboard } from "../../utils/clipboard";
import {
  buildWhatsAppShareUrl,
  formatSingleDebtReminderForWhatsApp,
  formatSplitBillForWhatsApp,
  hasDetailedSplitBreakdown,
} from "../../utils/splitBillWhatsappFormatter";

export type SplitBillShareTarget =
  | { kind: "split_bill"; payload: SplitBillSharePayload }
  | { kind: "debt_reminder"; debt: DebtItem };

interface SplitBillShareSheetProps {
  isOpen: boolean;
  target: SplitBillShareTarget | null;
  token: string;
  onUnauthorized: () => void;
  onClose: () => void;
  onOpenPaymentSettings?: () => void;
  /**
   * When true (default), pushes a Browser History API entry so mobile Back closes
   * this sheet instead of exiting the PWA.
   */
  manageHistory?: boolean;
}

/**
 * Renders WhatsApp-style `*bold*` and `_italic_` inline formatting cleanly for live preview,
 * while leaving the underlying raw markdown string untouched for copy / wa.me sharing.
 */
function renderWhatsAppInline(line: string): ReactNode {
  const parts: ReactNode[] = [];
  const tokenRegex =
    /((?<!\w)\*(?!\s)[^*\n]+?(?<!\s)\*(?!\w)|(?<!\w)_(?!\s)[^_\n]+?(?<!\s)_(?!\w))/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      parts.push(line.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith("*") && token.endsWith("*")) {
      parts.push(
        <strong key={keyIdx++} className="font-bold text-zinc-950 dark:text-zinc-50">
          {token.slice(1, -1)}
        </strong>,
      );
    } else if (token.startsWith("_") && token.endsWith("_")) {
      parts.push(
        <em key={keyIdx++} className="italic text-zinc-500 dark:text-zinc-400">
          {token.slice(1, -1)}
        </em>,
      );
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < line.length) {
    parts.push(line.slice(lastIdx));
  }
  return parts.length > 0 ? parts : line;
}

export function SplitBillShareSheet({
  isOpen,
  target,
  token,
  onUnauthorized,
  onClose,
  onOpenPaymentSettings,
  manageHistory = true,
}: SplitBillShareSheetProps) {
  const [accounts, setAccounts] = useState<PaymentAccount[]>([]);
  const [isLoadingAccounts, setIsLoadingAccounts] = useState(false);
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const [detailLevel, setDetailLevel] = useState<"detailed" | "compact">(
    "detailed",
  );
  const [tone, setTone] = useState<"casual" | "formal">("casual");
  const [includeHostShare, setIncludeHostShare] = useState(true);
  const [copied, setCopied] = useState(false);
  const [copyToast, setCopyToast] = useState<string | null>(null);

  const copiedTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const historyPushedRef = useRef(false);

  const handleCloseFromUi = useCallback(() => {
    if (manageHistory && historyPushedRef.current) {
      historyPushedRef.current = false;
      window.history.back();
    }
    onClose();
  }, [manageHistory, onClose]);

  useEffect(() => {
    if (!isOpen || !manageHistory) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    if (!historyPushedRef.current) {
      const nextState = {
        ...(typeof window.history.state === "object" &&
        window.history.state !== null
          ? window.history.state
          : {}),
        monetraSplitShareSheet: true,
      };
      window.history.pushState(nextState, "");
      historyPushedRef.current = true;
    }

    const handlePopState = () => {
      if (historyPushedRef.current) {
        historyPushedRef.current = false;
        onClose();
      }
    };

    const handleEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        handleCloseFromUi();
      }
    };

    window.addEventListener("popstate", handlePopState);
    window.addEventListener("keydown", handleEscape);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [handleCloseFromUi, isOpen, manageHistory, onClose]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen || !target) return;

    setCopied(false);
    setCopyToast(null);
    if (target.kind === "split_bill") {
      setDetailLevel(
        hasDetailedSplitBreakdown(target.payload) ? "detailed" : "compact",
      );
      setIncludeHostShare(true);
    }

    let active = true;
    setIsLoadingAccounts(true);
    fetchPaymentAccounts(token, onUnauthorized)
      .then((list) => {
        if (!active) return;
        setAccounts(list);
        const defaults = list.filter((a) => a.isDefault).map((a) => a.id);
        setSelectedAccountIds(
          defaults.length > 0 ? defaults : list.length > 0 ? [list[0].id] : [],
        );
      })
      .catch(() => {
        if (active) setAccounts([]);
      })
      .finally(() => {
        if (active) setIsLoadingAccounts(false);
      });

    return () => {
      active = false;
    };
  }, [isOpen, target, token, onUnauthorized]);

  const canShowDetailed =
    target?.kind === "split_bill" && hasDetailedSplitBreakdown(target.payload);

  const rawWhatsAppText = useMemo(() => {
    if (!target) return "";
    if (target.kind === "split_bill") {
      return formatSplitBillForWhatsApp(target.payload, {
        detailLevel: canShowDetailed ? detailLevel : "compact",
        includeHostShare,
        selectedAccountIds,
        accounts,
        tone,
      });
    }
    return formatSingleDebtReminderForWhatsApp(target.debt, {
      selectedAccountIds,
      accounts,
      tone,
    });
  }, [
    accounts,
    canShowDetailed,
    detailLevel,
    includeHostShare,
    selectedAccountIds,
    target,
    tone,
  ]);

  if (!isOpen || !target) return null;

  const toggleAccount = (id: string) => {
    setSelectedAccountIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(rawWhatsAppText);
    if (ok) {
      setCopied(true);
      setCopyToast("Tagihan siap ditempel ke WhatsApp");
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copiedTimerRef.current = null;
      }, 1800);
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = window.setTimeout(() => {
        setCopyToast(null);
        toastTimerRef.current = null;
      }, 2200);
    }
  };

  const handleOpenWhatsApp = () => {
    const url = buildWhatsAppShareUrl(rawWhatsAppText);
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const previewLines = rawWhatsAppText.split("\n");

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleCloseFromUi();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="split-share-sheet-title"
        className="safe-pb animate-slide-up-fade flex max-h-[92dvh] w-full max-w-[460px] flex-col overflow-hidden rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightBg shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkBg"
      >
        {/* Header & Drag Handle */}
        <div className="shrink-0 border-b border-monetra-lightBorder bg-monetra-lightCard px-5 pb-3.5 pt-3 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-zinc-300 sm:hidden dark:bg-zinc-700" />
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]">
                <ReceiptText className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2
                  id="split-share-sheet-title"
                  className="truncate text-sm font-bold tracking-tight text-zinc-950 dark:text-zinc-50"
                >
                  {target.kind === "split_bill"
                    ? "Tagihan Siap Kirim ke WhatsApp"
                    : `Tagih ${target.debt.counterpartyName} via WA`}
                </h2>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  Pratinjau langsung format pesan WhatsApp
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleCloseFromUi}
              aria-label="Tutup format tagihan WhatsApp"
              className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-zinc-600 transition-colors hover:bg-zinc-200/70 active:scale-[0.96] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Scrollable Body: Digital Receipt Preview + Compact Controls */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Monochrome Digital Receipt Live Preview */}
          <div className="overflow-hidden rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
            <div className="flex items-center justify-between border-b border-dashed border-monetra-lightBorder bg-monetra-lightMuted/70 px-4 py-2 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted/70">
              <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Pratinjau Pesan
              </span>
              <span className="text-[10px] font-medium text-zinc-500 dark:text-zinc-400">
                WhatsApp
              </span>
            </div>
            <div className="max-h-[34vh] overflow-y-auto px-4 py-3 text-[13px] leading-[1.5] text-zinc-800 dark:text-zinc-200">
              <div className="whitespace-pre-wrap break-words">
                {previewLines.map((line, idx) => (
                  <Fragment key={idx}>
                    {renderWhatsAppInline(line)}
                    {idx < previewLines.length - 1 ? "\n" : null}
                  </Fragment>
                ))}
              </div>
            </div>
          </div>

          {/* Quick Controls */}
          <div className="space-y-3 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
            <div className="flex flex-wrap items-center gap-2">
              {target.kind === "split_bill" && canShowDetailed && (
                <div className="flex flex-1 items-center rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                  <button
                    type="button"
                    onClick={() => setDetailLevel("detailed")}
                    className={`min-h-[34px] flex-1 touch-manipulation rounded-full px-3 text-xs font-bold transition-colors ${
                      detailLevel === "detailed"
                        ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : "text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100"
                    }`}
                  >
                    Rinci
                  </button>
                  <button
                    type="button"
                    onClick={() => setDetailLevel("compact")}
                    className={`min-h-[34px] flex-1 touch-manipulation rounded-full px-3 text-xs font-bold transition-colors ${
                      detailLevel === "compact"
                        ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : "text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100"
                    }`}
                  >
                    Ringkas
                  </button>
                </div>
              )}

              <div className="flex flex-1 items-center rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                <button
                  type="button"
                  onClick={() => setTone("casual")}
                  className={`min-h-[34px] flex-1 touch-manipulation rounded-full px-3 text-xs font-bold transition-colors ${
                    tone === "casual"
                      ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                      : "text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100"
                  }`}
                >
                  Santai
                </button>
                <button
                  type="button"
                  onClick={() => setTone("formal")}
                  className={`min-h-[34px] flex-1 touch-manipulation rounded-full px-3 text-xs font-bold transition-colors ${
                    tone === "formal"
                      ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                      : "text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100"
                  }`}
                >
                  Netral
                </button>
              </div>
            </div>

            {target.kind === "split_bill" && (
              <label className="flex min-h-[42px] cursor-pointer items-center justify-between gap-3 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
                <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                  Sertakan bagian saya (Host)
                </span>
                <input
                  type="checkbox"
                  checked={includeHostShare}
                  onChange={(e) => setIncludeHostShare(e.target.checked)}
                  className="h-4 w-4 accent-[#0F0F12] dark:accent-[#FAFAFA]"
                />
              </label>
            )}

            {/* Payment Accounts Selector */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  <CreditCard className="h-3.5 w-3.5" aria-hidden="true" />
                  Rekening Tujuan
                </span>
                {onOpenPaymentSettings && (
                  <button
                    type="button"
                    onClick={() => {
                      handleCloseFromUi();
                      onOpenPaymentSettings();
                    }}
                    className="text-[11px] font-bold text-zinc-900 underline-offset-2 hover:underline dark:text-zinc-100"
                  >
                    {accounts.length > 0 ? "Kelola Rekening" : "+ Tambah Rekening"}
                  </button>
                )}
              </div>

              {isLoadingAccounts ? (
                <div className="text-xs text-zinc-500 dark:text-zinc-400">Memuat rekening...</div>
              ) : accounts.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-monetra-lightBorder bg-monetra-lightMuted/70 px-3 py-2.5 text-[11px] text-zinc-500 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted/60 dark:text-zinc-400">
                  Belum ada rekening tersimpan. Tambahkan di Pengaturan agar
                  otomatis muncul di footer tagihan.
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {accounts.map((acc) => {
                    const selected = selectedAccountIds.includes(acc.id);
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => toggleAccount(acc.id)}
                        className={`inline-flex min-h-[36px] touch-manipulation items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold transition-all ${
                          selected
                            ? "border-[#0F0F12] bg-[#0F0F12] text-white dark:border-[#FAFAFA] dark:bg-[#FAFAFA] dark:text-[#09090B]"
                            : "border-monetra-lightBorder bg-monetra-lightMuted text-zinc-600 hover:text-zinc-950 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-300 dark:hover:text-zinc-100"
                        }`}
                      >
                        {selected && (
                          <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                        )}
                        <span>{acc.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Copy Toast */}
        {copyToast && (
          <div
            role="status"
            aria-live="polite"
            className="mx-5 mb-2 flex items-center justify-center gap-1.5 rounded-2xl bg-[#0F0F12] px-3 py-2 text-xs font-semibold text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
          >
            <Check className="h-3.5 w-3.5 text-emerald-400 dark:text-emerald-600" aria-hidden="true" />
            <span>{copyToast}</span>
          </div>
        )}

        {/* Sticky Bottom Actions */}
        <div className="flex shrink-0 items-center gap-2.5 border-t border-monetra-lightBorder bg-monetra-lightCard px-5 py-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="flex min-h-[46px] flex-1 touch-manipulation items-center justify-center gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-4 text-sm font-bold text-zinc-800 transition-all hover:bg-zinc-200/80 active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-100 dark:hover:bg-zinc-800"
          >
            {copied ? (
              <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="h-4 w-4" aria-hidden="true" />
            )}
            <span>{copied ? "Tersalin!" : "Salin Teks"}</span>
          </button>

          <button
            type="button"
            onClick={handleOpenWhatsApp}
            className="flex min-h-[46px] flex-[1.3] touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#0F0F12] px-4 text-sm font-bold text-white transition-opacity hover:opacity-90 active:scale-[0.98] dark:bg-[#FAFAFA] dark:text-[#09090B]"
          >
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
            <span>Kirim ke WhatsApp</span>
          </button>
        </div>
      </div>
    </div>
  );
}
