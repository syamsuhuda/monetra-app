import {
  type MouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { ArrowDown, Check, Loader2, X } from "lucide-react";
import { useFinancialData } from "../../context/FinancialDataContext";
import { useChatSession } from "../../hooks/useChatSession";
import {
  ApiError,
  ackDebtReminders,
  deleteTransaction,
  fetchSecurityStatus,
  getWebAuthnStatus,
  toFriendlyErrorMessage,
  type SecurityStatusResponse,
  type WebAuthnStatus,
} from "../../lib/api";
import type {
  AuthSession,
  ChatTransactionMeta,
  DebtRemindersResponse,
  SplitBillSharePayload,
  WebChatButton,
  WebChatMessage,
} from "../../types/chat";
import { copyTextToClipboard } from "../../utils/clipboard";
import {
  computeDistanceFromBottom,
  evaluateScrollAnchor,
} from "../../utils/viewportMetrics";
import { BiometricSheet } from "../BiometricSheet";
import { ChangeEmailSheet } from "../ChangeEmailSheet";
import { ExportCsvSheet } from "../ExportCsvSheet";
import { MonetraAvatar, MonetraLogo } from "../MonetraLogo";
import { SettingsSheet } from "../SettingsSheet";
import { ImageLightboxModal } from "../common/ImageLightboxModal";
import { SplitBillShareSheet } from "../sheets/SplitBillShareSheet";
import { ChatComposer } from "./ChatComposer";
import { ChatHeader } from "./ChatHeader";
import { MessageActionMenu } from "./MessageActionMenu";
import { QuickEditTransactionSheet } from "./QuickEditTransactionSheet";
import { SwipeableMessageRow } from "./SwipeableMessageRow";
import {
  type BubbleRectSnapshot,
  type MessageActionMenuState,
  canReplyToMessage,
  toReplyPreview,
} from "./chatMessageUtils";

interface ChatTabProps {
  token: string;
  isActive?: boolean;
  isKeyboardOpen?: boolean;
  onUnauthorized: () => void;
  onLogout: () => void;
  queuedMessage: string | null;
  onConsumeQueuedMessage: () => void;
  reminders?: DebtRemindersResponse | null;
  onGoToDebts?: (debtId?: string) => void;
  onAckReminders?: () => void;
  onSessionUpdate?: (next: AuthSession) => void;
}

const EMPTY_EXAMPLES = [
  { label: "Kopi 25k spay", text: "Kopi 25k spay" },
  { label: "Cek saldo", text: "saldo" },
  { label: "Cara split bill", text: "Cara split bill" },
];

export function ChatTab({
  token,
  isActive = true,
  isKeyboardOpen = false,
  onUnauthorized,
  onLogout,
  queuedMessage,
  onConsumeQueuedMessage,
  reminders,
  onGoToDebts,
  onAckReminders,
  onSessionUpdate,
}: ChatTabProps) {
  const { notifyDataChanged } = useFinancialData();
  const [notifInfoBanner, setNotifInfoBanner] = useState<string | null>(null);
  const [inputText, setInputText] = useState("");
  const [showScrollButton, setShowScrollButton] = useState(false);
  const [biometricStatus, setBiometricStatus] = useState<WebAuthnStatus | null>(
    null,
  );
  const [securityStatus, setSecurityStatus] =
    useState<SecurityStatusResponse | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isBiometricOpen, setIsBiometricOpen] = useState(false);
  const [biometricMode, setBiometricMode] = useState<
    "biometric" | "change_pin"
  >("biometric");
  const [isChangeEmailOpen, setIsChangeEmailOpen] = useState(false);
  const [isExportCsvOpen, setIsExportCsvOpen] = useState(false);
  const [fullscreenImageUrl, setFullscreenImageUrl] = useState<string | null>(
    null,
  );
  const [actionMenu, setActionMenu] = useState<MessageActionMenuState | null>(
    null,
  );
  const [sharingSplitPayload, setSharingSplitPayload] =
    useState<SplitBillSharePayload | null>(null);
  const [editingTxState, setEditingTxState] = useState<{
    messageId: string;
    txMeta: ChatTransactionMeta;
  } | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<
    string | null
  >(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [copyToastText, setCopyToastText] = useState<string | null>(null);

  const ackedTodayRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const copiedHighlightTimerRef = useRef<number | null>(null);
  const copyToastTimerRef = useRef<number | null>(null);
  const focusReplyRafRef = useRef<number | null>(null);
  const overlayHistoryPushedRef = useRef<boolean>(false);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isNearBottomRef = useRef(true);
  const prevClientHeightRef = useRef<number>(0);
  const anchorRafRef = useRef<number | null>(null);
  const anchorTimeoutRef = useRef<number | null>(null);

  const [notifPermission, setNotifPermission] = useState<
    NotificationPermission | "unsupported"
  >(() =>
    typeof window !== "undefined" && "Notification" in window
      ? Notification.permission
      : "unsupported",
  );

  // Daily debt reminder ack
  useEffect(() => {
    if (
      reminders?.needsDailyChatReminder &&
      reminders.urgentCount > 0 &&
      ackedTodayRef.current !== reminders.todayWib
    ) {
      ackedTodayRef.current = reminders.todayWib;
      void ackDebtReminders(token, onUnauthorized)
        .then(() => {
          onAckReminders?.();
        })
        .catch(() => {});
    }
  }, [reminders, token, onUnauthorized, onAckReminders]);

  const handleBellClick = useCallback(async () => {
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

  const refreshSecurityStatus = useCallback(() => {
    void fetchSecurityStatus(token, onUnauthorized)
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
  }, [token, onUnauthorized]);

  useEffect(() => {
    refreshSecurityStatus();
  }, [refreshSecurityStatus]);

  // Unified single-slot History API handler shared by Image Lightbox, Message Action Menu,
  // & SplitBillShareSheet so Android Back closes whichever overlay is active without races.
  const closeActiveOverlay = useCallback((source: "ui" | "popstate") => {
    setFullscreenImageUrl(null);
    setActionMenu(null);
    setSharingSplitPayload(null);
    if (source === "ui" && overlayHistoryPushedRef.current) {
      overlayHistoryPushedRef.current = false;
      window.history.back();
    } else if (source === "popstate") {
      overlayHistoryPushedRef.current = false;
    }
  }, []);

  const hasActiveOverlay = Boolean(
    fullscreenImageUrl || actionMenu || sharingSplitPayload,
  );

  useEffect(() => {
    if (!hasActiveOverlay) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    if (!overlayHistoryPushedRef.current) {
      const nextState = {
        ...(typeof window.history.state === "object" &&
        window.history.state !== null
          ? window.history.state
          : {}),
        monetraChatOverlay: true,
      };
      window.history.pushState(nextState, "");
      overlayHistoryPushedRef.current = true;
    }

    const handlePopState = () => {
      if (overlayHistoryPushedRef.current) {
        closeActiveOverlay("popstate");
      }
    };

    const handleEscapeKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        closeActiveOverlay("ui");
      }
    };

    window.addEventListener("popstate", handlePopState);
    window.addEventListener("keydown", handleEscapeKey);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener("keydown", handleEscapeKey);
    };
  }, [hasActiveOverlay, closeActiveOverlay]);

  const clearPendingAnchorTimers = useCallback(() => {
    if (anchorRafRef.current !== null) {
      window.cancelAnimationFrame(anchorRafRef.current);
      anchorRafRef.current = null;
    }
    if (anchorTimeoutRef.current !== null) {
      window.clearTimeout(anchorTimeoutRef.current);
      anchorTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPendingAnchorTimers();
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (copiedHighlightTimerRef.current !== null) {
        window.clearTimeout(copiedHighlightTimerRef.current);
      }
      if (copyToastTimerRef.current !== null) {
        window.clearTimeout(copyToastTimerRef.current);
      }
      if (focusReplyRafRef.current !== null) {
        window.cancelAnimationFrame(focusReplyRafRef.current);
      }
    };
  }, [clearPendingAnchorTimers]);

  const pinToBottomInstant = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    prevClientHeightRef.current = el.clientHeight;
    isNearBottomRef.current = true;
    setShowScrollButton(false);
  }, []);

  const scheduleStickyBottomAnchor = useCallback(() => {
    clearPendingAnchorTimers();
    anchorRafRef.current = window.requestAnimationFrame(() => {
      anchorRafRef.current = null;
      if (isNearBottomRef.current) {
        pinToBottomInstant();
      }
    });
    anchorTimeoutRef.current = window.setTimeout(() => {
      anchorTimeoutRef.current = null;
      if (isNearBottomRef.current) {
        pinToBottomInstant();
      }
    }, 160);
  }, [clearPendingAnchorTimers, pinToBottomInstant]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (behavior === "auto") {
      el.scrollTop = el.scrollHeight;
      prevClientHeightRef.current = el.clientHeight;
    } else {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
    isNearBottomRef.current = true;
    setShowScrollButton(false);
  }, []);

  const handleHistoryLoaded = useCallback(() => {
    scrollToBottom("auto");
  }, [scrollToBottom]);

  const handleBeforeSend = useCallback(() => {
    isNearBottomRef.current = true;
  }, []);

  const handleResetSuccess = useCallback(() => {
    setShowScrollButton(false);
  }, []);

  const handleImageUrlReplaced = useCallback(
    (localPreviewUrl: string, serverImageUrl: string) => {
      setFullscreenImageUrl((current) =>
        current === localPreviewUrl ? serverImageUrl : current,
      );
    },
    [],
  );

  const {
    messages,
    isLoadingHistory,
    isSending,
    isCompressing,
    pendingActionKey,
    disabledMessageIds,
    pendingReceipt,
    errorBanner,
    setErrorBanner,
    replyingTo,
    setReplyingTo,
    historyIdsRef,
    refreshSignedImageUrls,
    sendText,
    sendReceipt,
    retryMessage,
    handleActionClick,
    selectReceiptFile,
    clearPendingReceipt,
    updateMessageTxMeta,
    duplicateReceiptPrompt,
    confirmDuplicateReceipt,
    dismissDuplicateReceipt,
  } = useChatSession({
    token,
    isActive,
    onUnauthorized,
    notifyDataChanged,
    queuedMessage,
    onConsumeQueuedMessage,
    onHistoryLoaded: handleHistoryLoaded,
    onBeforeSend: handleBeforeSend,
    onResetSuccess: handleResetSuccess,
    onImageUrlReplaced: handleImageUrlReplaced,
  });

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = computeDistanceFromBottom({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
    });
    const evaluation = evaluateScrollAnchor({
      distanceFromBottom,
      prevClientHeight: prevClientHeightRef.current,
      nextClientHeight: el.clientHeight,
      wasNearBottom: isNearBottomRef.current,
    });
    prevClientHeightRef.current = el.clientHeight;

    if (evaluation.shouldPinToBottom) {
      pinToBottomInstant();
      return;
    }

    isNearBottomRef.current = evaluation.isNearBottom;
    setShowScrollButton(evaluation.shouldShowScrollButton);
  }, [pinToBottomInstant]);

  // Sticky-to-bottom anchor when scroll container shrinks (keyboard, reply bar, multiline textarea)
  useEffect(() => {
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl || typeof ResizeObserver === "undefined") return;

    prevClientHeightRef.current = scrollEl.clientHeight;

    const handleContainerResize = () => {
      const currentEl = scrollContainerRef.current;
      if (!currentEl) return;
      const nextH = currentEl.clientHeight;
      const prevH = prevClientHeightRef.current;
      prevClientHeightRef.current = nextH;

      if (prevH > 0 && nextH > 0 && nextH < prevH && isNearBottomRef.current) {
        scheduleStickyBottomAnchor();
      }
    };

    const observer = new ResizeObserver(handleContainerResize);
    observer.observe(scrollEl);
    if (composerDockRef.current) {
      observer.observe(composerDockRef.current);
    }

    return () => {
      observer.disconnect();
    };
  }, [scheduleStickyBottomAnchor]);

  // Re-anchor smoothly when mobile keyboard transitions open while user is at the bottom
  useEffect(() => {
    if (isKeyboardOpen && isActive && isNearBottomRef.current) {
      scheduleStickyBottomAnchor();
    }
  }, [isKeyboardOpen, isActive, scheduleStickyBottomAnchor]);

  useEffect(() => {
    if (isNearBottomRef.current) {
      scrollToBottom(isKeyboardOpen ? "auto" : "smooth");
    }
  }, [messages, isSending, isKeyboardOpen, scrollToBottom]);

  // Stable callbacks for memoized SwipeableMessageRow
  const handleCopyMessage = useCallback(async (msgId: string, text: string) => {
    const cleanText = text.trim();
    if (!cleanText) return;
    const copied = await copyTextToClipboard(cleanText);
    if (copied) {
      setCopiedMessageId(msgId);
      if (copiedHighlightTimerRef.current !== null) {
        window.clearTimeout(copiedHighlightTimerRef.current);
      }
      copiedHighlightTimerRef.current = window.setTimeout(() => {
        setCopiedMessageId((current) => (current === msgId ? null : current));
        copiedHighlightTimerRef.current = null;
      }, 320);
    }
    setCopyToastText(copied ? "Pesan disalin" : "Gagal menyalin pesan");
    if (copyToastTimerRef.current !== null) {
      window.clearTimeout(copyToastTimerRef.current);
    }
    copyToastTimerRef.current = window.setTimeout(() => {
      setCopyToastText(null);
      copyToastTimerRef.current = null;
    }, 1800);
  }, []);

  const handleSelectReply = useCallback(
    (msg: WebChatMessage) => {
      if (!canReplyToMessage(msg)) return;
      setReplyingTo(toReplyPreview(msg));
      if (focusReplyRafRef.current !== null) {
        window.cancelAnimationFrame(focusReplyRafRef.current);
      }
      focusReplyRafRef.current = window.requestAnimationFrame(() => {
        focusReplyRafRef.current = null;
        textareaRef.current?.focus();
      });
    },
    [setReplyingTo],
  );

  const handleOpenActionMenu = useCallback(
    (message: WebChatMessage, rect: BubbleRectSnapshot) => {
      setActionMenu({ message, rect });
    },
    [],
  );

  const handleJumpToMessage = useCallback((targetId: string) => {
    const el = document.getElementById(`chat-msg-${targetId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedMessageId(targetId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedMessageId((current) =>
        current === targetId ? null : current,
      );
      highlightTimerRef.current = null;
    }, 1250);
  }, []);

  const handleOpenFullscreenImage = useCallback((url: string) => {
    setFullscreenImageUrl(url);
  }, []);

  const handleOpenSplitShare = useCallback((payload: SplitBillSharePayload) => {
    setSharingSplitPayload(payload);
  }, []);

  const handleRefreshExpiredImage = useCallback(() => {
    void refreshSignedImageUrls(true);
  }, [refreshSignedImageUrls]);

  const handleRetryMessageStable = useCallback(
    (msg: WebChatMessage) => {
      void retryMessage(msg);
    },
    [retryMessage],
  );

  const handleActionClickStable = useCallback(
    (messageId: string, btn: WebChatButton, index: number) => {
      void handleActionClick(messageId, btn, index);
    },
    [handleActionClick],
  );

  const handleSendTextFromComposer = useCallback(
    (text: string) => {
      if (!text.trim() || isSending) return;
      setInputText("");
      void sendText(text);
    },
    [isSending, sendText],
  );

  const handlePrimarySend = useCallback(() => {
    if (pendingReceipt) {
      const caption = inputText;
      setInputText("");
      void sendReceipt(caption);
    } else {
      handleSendTextFromComposer(inputText);
    }
  }, [handleSendTextFromComposer, inputText, pendingReceipt, sendReceipt]);

  const handleInputFocus = useCallback(() => {
    if (isNearBottomRef.current) {
      scheduleStickyBottomAnchor();
    }
  }, [scheduleStickyBottomAnchor]);

  const handleChatAreaClick = (event: MouseEvent<HTMLDivElement>) => {
    const selectedText = window.getSelection()?.toString();
    if (selectedText && selectedText.length > 0) return;

    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        'button, a, textarea, input, img, code, [data-interactive="true"]',
      )
    ) {
      return;
    }

    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  };

  const handleEditTransaction = useCallback(
    (messageId: string, txMeta: ChatTransactionMeta) => {
      setEditingTxState({ messageId, txMeta });
    },
    [],
  );

  const handleCancelTransaction = useCallback(
    async (messageId: string, txMeta: ChatTransactionMeta) => {
      setErrorBanner(null);
      try {
        await deleteTransaction(token, txMeta.transactionId, onUnauthorized);
        updateMessageTxMeta(messageId, (prev) => ({
          ...prev,
          cancelled: true,
        }));
        notifyDataChanged();
      } catch (err) {
        if (
          err instanceof ApiError &&
          [400, 404, 409, 422].includes(err.status) &&
          err.code !== "REQUEST_IN_PROGRESS" &&
          err.code !== "DUPLICATE_TRANSACTION_DETECTED"
        ) {
          notifyDataChanged();
        }
        setErrorBanner(
          toFriendlyErrorMessage(err, "Gagal membatalkan transaksi."),
        );
      }
    },
    [notifyDataChanged, onUnauthorized, setErrorBanner, token, updateMessageTxMeta],
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-monetra-lightBg dark:bg-monetra-darkBg">
      <ChatHeader
        urgentDebtCount={reminders?.urgentCount ?? 0}
        onBellClick={() => void handleBellClick()}
        onOpenSettings={() => setIsSettingsOpen(true)}
      />

      {/* Notification Info Banner */}
      {notifInfoBanner && (
        <div className="mx-3 mt-2.5 flex items-center justify-between gap-2 rounded-2xl border border-monetra-cobalt/30 bg-monetra-cobaltSoft px-3.5 py-2.5 text-xs font-semibold text-monetra-cobaltStrong dark:border-monetra-cobaltDark/40 dark:bg-blue-950/60 dark:text-blue-200">
          <span>{notifInfoBanner}</span>
          <button
            type="button"
            onClick={() => setNotifInfoBanner(null)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-blue-200/50 dark:hover:bg-blue-900/50"
            aria-label="Tutup info notifikasi"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Error Banner */}
      {errorBanner && (
        <div
          role="alert"
          className="animate-slide-up-fade mx-3 mt-2.5 flex items-center justify-between gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-200"
        >
          <span className="whitespace-pre-line break-words">{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="flex h-8 w-8 shrink-0 touch-manipulation items-center justify-center rounded-full hover:bg-rose-200/60 active:scale-[0.96] dark:hover:bg-rose-900/50"
            aria-label="Tutup pesan error"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Duplicate Receipt Confirmation Banner */}
      {duplicateReceiptPrompt && (
        <div
          role="alertdialog"
          aria-label="Konfirmasi upload struk duplikat"
          className="animate-slide-up-fade mx-3 mt-2.5 rounded-3xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-100"
        >
          <p className="font-semibold leading-snug">
            Struk yang sama persis baru saja diunggah pada{" "}
            {duplicateReceiptPrompt.duplicateOf.uploadedAtWib} (
            {duplicateReceiptPrompt.duplicateOf.summary}). Tetap proses ulang?
          </p>
          <div className="mt-2.5 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={isSending}
              onClick={dismissDuplicateReceipt}
              className="min-h-[36px] rounded-xl border border-amber-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100/70 disabled:opacity-50 dark:border-amber-700 dark:bg-monetra-darkCard dark:text-amber-200"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={isSending}
              onClick={() => void confirmDuplicateReceipt()}
              className="min-h-[36px] rounded-xl bg-amber-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50"
            >
              Tetap Proses
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Chat Area + Floating Scroll Button */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          onClick={handleChatAreaClick}
          className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain px-3.5 py-4 sm:px-4"
        >
          {/* Daily Debt Reminder Card */}
          {reminders &&
            reminders.urgentCount > 0 &&
            reminders.needsDailyChatReminder && (
              <div className="mb-4 rounded-3xl border border-amber-200 bg-amber-50 p-4 dark:border-amber-900/60 dark:bg-amber-950/40">
                <div className="text-xs font-extrabold text-amber-900 dark:text-amber-200">
                  Pengingat Pinjaman Harian
                </div>
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">
                  Ada {reminders.urgentCount} pinjaman yang sudah lewat atau
                  mendekati jatuh tempo:
                </p>
                <ul className="mt-2 space-y-1 text-xs font-semibold text-amber-900 dark:text-amber-100">
                  {[...reminders.overdue, ...reminders.dueSoon]
                    .slice(0, 3)
                    .map((item) => (
                      <li
                        key={item.id}
                        className="flex items-center justify-between gap-2"
                      >
                        <span className="truncate">• {item.counterpartyName}</span>
                        <span className="shrink-0 tabular-nums">
                          Rp{item.remainingAmount.toLocaleString("id-ID")}
                        </span>
                      </li>
                    ))}
                </ul>
                <button
                  type="button"
                  onClick={() => {
                    const first = reminders.overdue[0] ?? reminders.dueSoon[0];
                    onGoToDebts?.(first?.id);
                  }}
                  className="mt-3 inline-flex min-h-[38px] touch-manipulation items-center justify-center rounded-2xl bg-amber-700 px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-amber-800 active:scale-95 dark:bg-amber-600 dark:hover:bg-amber-500"
                >
                  Lihat & Bayar
                </button>
              </div>
            )}

          {isLoadingHistory ? (
            <div className="flex h-full flex-col items-center justify-center gap-2.5 text-sm font-medium text-slate-600 dark:text-slate-400">
              <Loader2
                className="h-6 w-6 animate-spin text-monetra-cobalt dark:text-monetra-cobaltDarkText"
                aria-hidden="true"
              />
              <span>Memuat obrolan...</span>
            </div>
          ) : messages.length === 0 ? (
            <div className="animate-view-enter mx-auto mt-6 max-w-[336px] rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 text-center dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
              <div className="mx-auto mb-3 flex w-fit">
                <MonetraLogo size={48} />
              </div>
              <h2 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
                Catat cepat lewat chat
              </h2>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                Ketik pengeluaran, pemasukan, kirim foto struk, atau pilih
                pintasan di bawah.
              </p>
              <div className="mt-4 flex flex-col gap-2">
                {EMPTY_EXAMPLES.map((example) => (
                  <button
                    key={example.text}
                    type="button"
                    disabled={isSending}
                    onClick={() => handleSendTextFromComposer(example.text)}
                    className="flex min-h-[44px] touch-manipulation items-center justify-between rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2.5 text-left text-xs font-semibold text-slate-800 transition-colors duration-150 hover:border-monetra-cobalt/40 hover:bg-monetra-cobaltSoft hover:text-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200 dark:hover:border-monetra-cobaltDark/50 dark:hover:bg-blue-950/50 dark:hover:text-blue-200"
                  >
                    <span>&ldquo;{example.label}&rdquo;</span>
                    <span className="text-[11px] font-bold text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText">
                      Kirim
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-3 pb-1">
              {messages.map((msg, index) => {
                const prevMsg = index > 0 ? messages[index - 1] : null;
                const nextMsg =
                  index < messages.length - 1 ? messages[index + 1] : null;
                const isFirstInGroup = prevMsg?.role !== msg.role;
                const isLastInGroup = nextMsg?.role !== msg.role;
                const shouldAnimate = !historyIdsRef.current.has(msg.id);
                const pendingPrefix = `${msg.id}:`;
                const pendingActionIndex =
                  pendingActionKey && pendingActionKey.startsWith(pendingPrefix)
                    ? Number.parseInt(
                        pendingActionKey.slice(pendingPrefix.length),
                        10,
                      )
                    : null;

                return (
                  <SwipeableMessageRow
                    key={msg.id}
                    msg={msg}
                    isFirstInGroup={isFirstInGroup}
                    isLastInGroup={isLastInGroup}
                    shouldAnimate={shouldAnimate}
                    isHighlighted={highlightedMessageId === msg.id}
                    isCopied={copiedMessageId === msg.id}
                    isMenuSelected={actionMenu?.message.id === msg.id}
                    isSending={isSending}
                    isActionsDisabled={
                      disabledMessageIds.has(msg.id) ||
                      Boolean(msg.actionsDisabled)
                    }
                    hasAnyPendingAction={pendingActionKey !== null}
                    pendingActionIndex={pendingActionIndex}
                    onTriggerReply={handleSelectReply}
                    onCopyMessage={handleCopyMessage}
                    onOpenActionMenu={handleOpenActionMenu}
                    onJumpToMessage={handleJumpToMessage}
                    onOpenFullscreenImage={handleOpenFullscreenImage}
                    onRefreshExpiredImage={handleRefreshExpiredImage}
                    onRetryMessage={handleRetryMessageStable}
                    onActionClick={handleActionClickStable}
                    onShareSplitBill={handleOpenSplitShare}
                    onEditTransaction={handleEditTransaction}
                    onCancelTransaction={handleCancelTransaction}
                    token={token}
                    onUnauthorized={onUnauthorized}
                    onReconciled={notifyDataChanged}
                  />
                );
              })}

              {/* Typing Indicator */}
              {isSending && (
                <div className="animate-message-in flex w-full items-end gap-2">
                  <MonetraAvatar size={28} className="mb-0.5" />
                  <div className="inline-flex items-center gap-1.5 rounded-2xl rounded-bl-sm border border-monetra-lightBorder bg-monetra-lightCard px-4 py-3 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
                    <span className="typing-dot-1 h-2 w-2 rounded-full bg-monetra-cobalt dark:bg-monetra-cobaltDarkText" />
                    <span className="typing-dot-2 h-2 w-2 rounded-full bg-monetra-cobalt dark:bg-monetra-cobaltDarkText" />
                    <span className="typing-dot-3 h-2 w-2 rounded-full bg-monetra-cobalt dark:bg-monetra-cobaltDarkText" />
                  </div>
                </div>
              )}
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        {/* Copy Toast Feedback */}
        {copyToastText && (
          <div
            role="status"
            aria-live="polite"
            className="animate-slide-up-fade pointer-events-none absolute bottom-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white shadow-lg dark:bg-slate-100 dark:text-slate-900"
          >
            <Check
              className="h-3.5 w-3.5 text-emerald-400 dark:text-emerald-600"
              aria-hidden="true"
            />
            <span>{copyToastText}</span>
          </div>
        )}

        {/* Floating Scroll-To-Bottom Button */}
        {showScrollButton && (
          <div className="pointer-events-none absolute bottom-3 right-3.5 z-10">
            <button
              type="button"
              onClick={() => scrollToBottom("smooth")}
              aria-label="Gulir ke pesan terbaru"
              className="animate-slide-up-fade pointer-events-auto flex h-11 w-11 touch-manipulation items-center justify-center rounded-full border border-monetra-lightBorder bg-monetra-lightCard text-slate-700 shadow-md transition-colors duration-150 hover:border-monetra-cobalt/40 hover:text-monetra-cobaltStrong active:scale-[0.96] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200 dark:hover:border-monetra-cobaltDark/50 dark:hover:text-monetra-cobaltDarkText"
            >
              <ArrowDown className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      <ChatComposer
        dockRef={composerDockRef}
        textareaRef={textareaRef}
        inputText={inputText}
        onInputChange={setInputText}
        isSending={isSending}
        isCompressing={isCompressing}
        replyingTo={replyingTo}
        onCancelReply={() => setReplyingTo(null)}
        pendingReceipt={pendingReceipt}
        onRemovePendingReceipt={clearPendingReceipt}
        onSelectReceiptFile={(file) => void selectReceiptFile(file)}
        onQuickAction={handleSendTextFromComposer}
        onPrimarySend={handlePrimarySend}
        onInputFocus={handleInputFocus}
      />

      {/* WhatsApp-Style Long-Press Message Action Menu */}
      {actionMenu && (
        <MessageActionMenu
          menuState={actionMenu}
          manageHistory={false}
          onClose={() => closeActiveOverlay("ui")}
          onReply={(msg) => {
            closeActiveOverlay("ui");
            handleSelectReply(msg);
          }}
          onCopy={(msg) => {
            closeActiveOverlay("ui");
            void handleCopyMessage(msg.id, msg.text);
          }}
          onViewImage={(imageUrl) => {
            // Seamlessly reuse the active overlay History API slot (no double history.back() race)
            setActionMenu(null);
            setFullscreenImageUrl(imageUrl);
          }}
          onShareSplitBill={(payload) => {
            setActionMenu(null);
            setSharingSplitPayload(payload);
          }}
        />
      )}

      {/* Fullscreen Image Preview & Zoom Modal */}
      <ImageLightboxModal
        imageUrl={fullscreenImageUrl}
        manageHistory={false}
        onClose={() => closeActiveOverlay("ui")}
      />

      {/* WhatsApp Split Bill Share Preview Sheet */}
      <SplitBillShareSheet
        isOpen={Boolean(sharingSplitPayload)}
        target={
          sharingSplitPayload
            ? { kind: "split_bill", payload: sharingSplitPayload }
            : null
        }
        token={token}
        onUnauthorized={onUnauthorized}
        manageHistory={false}
        onClose={() => closeActiveOverlay("ui")}
        onOpenPaymentSettings={() => setIsSettingsOpen(true)}
      />

      <SettingsSheet
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        token={token}
        onUnauthorized={onUnauthorized}
        securityStatus={securityStatus}
        biometricStatus={biometricStatus}
        notifPermission={notifPermission}
        urgentDebtCount={reminders?.urgentCount ?? 0}
        isResettingChat={isSending}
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
        onRequestNotifications={handleBellClick}
        onConfirmResetChat={async () => {
          await sendText("/reset");
        }}
        onLogout={onLogout}
      />

      <BiometricSheet
        isOpen={isBiometricOpen}
        onClose={() => setIsBiometricOpen(false)}
        token={token}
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
        token={token}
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
        token={token}
        onUnauthorized={onUnauthorized}
      />

      <QuickEditTransactionSheet
        isOpen={Boolean(editingTxState)}
        txMeta={editingTxState?.txMeta ?? null}
        token={token}
        onUnauthorized={onUnauthorized}
        onClose={() => setEditingTxState(null)}
        onSaved={(updatedMeta) => {
          if (editingTxState) {
            updateMessageTxMeta(editingTxState.messageId, () => updatedMeta);
          }
          setEditingTxState(null);
          notifyDataChanged();
        }}
      />
    </div>
  );
}
