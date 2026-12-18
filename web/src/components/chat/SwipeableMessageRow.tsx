import {
  memo,
  type TouchEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  AlertTriangle,
  Copy,
  Image,
  Loader2,
  Pencil,
  ReceiptText,
  Reply,
  RotateCw,
  Undo2,
} from "lucide-react";
import { MarkdownLite } from "../../lib/markdownLite";
import type {
  ChatTransactionMeta,
  SplitBillSharePayload,
  WebChatButton,
  WebChatMessage,
} from "../../types/chat";
import { MonetraAvatar } from "../MonetraLogo";
import { ChatImageThumbnail } from "./ChatImageThumbnail";
import { ChatReconciliationCard } from "./ChatReconciliationCard";
import {
  type BubbleRectSnapshot,
  canReplyToMessage,
  formatMessageTime,
  getBubbleRadiusClass,
  getMessageActiveImageUrl,
} from "./chatMessageUtils";

const SWIPE_LOCK_DISTANCE_PX = 9;
const SWIPE_TRIGGER_THRESHOLD_PX = 46;
const SWIPE_MAX_OFFSET_PX = 68;
const LONG_PRESS_DURATION_MS = 450;
const LONG_PRESS_CANCEL_MOVE_PX = 10;

interface SwipeableMessageRowProps {
  msg: WebChatMessage;
  isFirstInGroup: boolean;
  isLastInGroup: boolean;
  shouldAnimate: boolean;
  isHighlighted: boolean;
  isCopied: boolean;
  isMenuSelected: boolean;
  isSending: boolean;
  isActionsDisabled: boolean;
  hasAnyPendingAction: boolean;
  pendingActionIndex: number | null;
  onTriggerReply: (msg: WebChatMessage) => void;
  onCopyMessage: (msgId: string, text: string) => void;
  onOpenActionMenu: (msg: WebChatMessage, rect: BubbleRectSnapshot) => void;
  onJumpToMessage: (targetId: string) => void;
  onOpenFullscreenImage: (url: string) => void;
  onRefreshExpiredImage: () => void;
  onRetryMessage: (msg: WebChatMessage) => void;
  onActionClick: (messageId: string, btn: WebChatButton, index: number) => void;
  onShareSplitBill?: (payload: SplitBillSharePayload) => void;
  onEditTransaction?: (messageId: string, txMeta: ChatTransactionMeta) => void;
  onCancelTransaction?: (
    messageId: string,
    txMeta: ChatTransactionMeta,
  ) => Promise<void> | void;
  token?: string;
  onUnauthorized?: () => void;
  onReconciled?: () => void;
}

export const SwipeableMessageRow = memo(function SwipeableMessageRow({
  msg,
  isFirstInGroup,
  isLastInGroup,
  shouldAnimate,
  isHighlighted,
  isCopied,
  isMenuSelected,
  isSending,
  isActionsDisabled,
  hasAnyPendingAction,
  pendingActionIndex,
  onTriggerReply,
  onCopyMessage,
  onOpenActionMenu,
  onJumpToMessage,
  onOpenFullscreenImage,
  onRefreshExpiredImage,
  onRetryMessage,
  onActionClick,
  onShareSplitBill,
  onEditTransaction,
  onCancelTransaction,
  token,
  onUnauthorized,
  onReconciled,
}: SwipeableMessageRowProps) {
  const [dragOffset, setDragOffset] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [confirmingCancelTx, setConfirmingCancelTx] = useState(false);
  const [isCancellingTx, setIsCancellingTx] = useState(false);

  const rowRef = useRef<HTMLDivElement | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const directionLockRef = useRef<"none" | "horizontal" | "vertical">("none");
  const offsetRef = useRef(0);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);

  const isUser = msg.role === "user";
  const isFailed = msg.status === "error";
  const canReply = canReplyToMessage(msg);
  const canCopy = Boolean(msg.text && msg.text.trim().length > 0);
  const hasActiveImage = Boolean(getMessageActiveImageUrl(msg));
  const canOpenMenu =
    canReply || canCopy || hasActiveImage || Boolean(msg.splitBillPayload);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => clearLongPressTimer();
  }, [clearLongPressTimer]);

  const measureAnchorRect = useCallback((): BubbleRectSnapshot => {
    const bubbleEl =
      rowRef.current?.querySelector<HTMLElement>('[data-chat-bubble="true"]') ??
      rowRef.current;
    if (!bubbleEl) {
      return {
        top: 200,
        bottom: 260,
        left: 24,
        right: 320,
        width: 296,
        height: 60,
      };
    }
    const r = bubbleEl.getBoundingClientRect();
    return {
      top: r.top,
      bottom: r.bottom,
      left: r.left,
      right: r.right,
      width: r.width,
      height: r.height,
    };
  }, []);

  const handleTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) {
      clearLongPressTimer();
      return;
    }
    const t = e.touches[0];
    touchStartRef.current = { x: t.clientX, y: t.clientY };
    directionLockRef.current = "none";
    offsetRef.current = 0;
    longPressTriggeredRef.current = false;

    const target = e.target as HTMLElement | null;
    const isInteractiveChild = Boolean(
      target?.closest(
        'button, a, img, input, textarea, [data-interactive="true"]',
      ),
    );
    clearLongPressTimer();
    if (canOpenMenu && !isInteractiveChild) {
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        longPressTriggeredRef.current = true;
        directionLockRef.current = "vertical";
        if (
          typeof navigator !== "undefined" &&
          typeof navigator.vibrate === "function"
        ) {
          navigator.vibrate(18);
        }
        onOpenActionMenu(msg, measureAnchorRect());
      }, LONG_PRESS_DURATION_MS);
    }
  };

  const handleTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    if (!touchStartRef.current || e.touches.length !== 1) {
      clearLongPressTimer();
      return;
    }

    const t = e.touches[0];
    const deltaX = t.clientX - touchStartRef.current.x;
    const deltaY = t.clientY - touchStartRef.current.y;

    if (
      Math.abs(deltaX) > LONG_PRESS_CANCEL_MOVE_PX ||
      Math.abs(deltaY) > LONG_PRESS_CANCEL_MOVE_PX
    ) {
      clearLongPressTimer();
    }

    if (
      !canReply ||
      longPressTriggeredRef.current ||
      directionLockRef.current === "vertical"
    ) {
      return;
    }

    if (directionLockRef.current === "none") {
      if (
        Math.abs(deltaX) < SWIPE_LOCK_DISTANCE_PX &&
        Math.abs(deltaY) < SWIPE_LOCK_DISTANCE_PX
      ) {
        return;
      }
      if (deltaX > 0 && deltaX > Math.abs(deltaY) * 1.5) {
        directionLockRef.current = "horizontal";
        setIsDragging(true);
      } else {
        directionLockRef.current = "vertical";
        return;
      }
    }

    if (directionLockRef.current === "horizontal") {
      const clamped = Math.min(SWIPE_MAX_OFFSET_PX, Math.max(0, deltaX * 0.55));
      offsetRef.current = clamped;
      setDragOffset(clamped);
    }
  };

  const finishGesture = () => {
    clearLongPressTimer();
    if (
      !longPressTriggeredRef.current &&
      directionLockRef.current === "horizontal" &&
      offsetRef.current >= SWIPE_TRIGGER_THRESHOLD_PX
    ) {
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.vibrate === "function"
      ) {
        navigator.vibrate(15);
      }
      onTriggerReply(msg);
    }
    touchStartRef.current = null;
    directionLockRef.current = "none";
    offsetRef.current = 0;
    longPressTriggeredRef.current = false;
    setIsDragging(false);
    setDragOffset(0);
  };

  const progress = Math.min(1, dragOffset / SWIPE_TRIGGER_THRESHOLD_PX);
  const reachedThreshold = dragOffset >= SWIPE_TRIGGER_THRESHOLD_PX;
  const activeThumbSrc = msg.imageUrl || msg.imagePreviewUrl || null;

  return (
    <div
      className={`flex w-full flex-col ${
        isUser ? "items-end" : "items-start"
      } ${!isFirstInGroup ? "!mt-1.5" : ""} ${
        shouldAnimate ? "animate-message-in" : ""
      }`}
    >
      <div
        ref={rowRef}
        id={`chat-msg-${msg.id}`}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={finishGesture}
        onTouchCancel={finishGesture}
        onContextMenu={(e) => {
          if (
            longPressTriggeredRef.current ||
            longPressTimerRef.current !== null
          ) {
            e.preventDefault();
            return;
          }
          const selected = window.getSelection()?.toString();
          if (canOpenMenu && (!selected || selected.length === 0)) {
            e.preventDefault();
            onOpenActionMenu(msg, measureAnchorRect());
          }
        }}
        style={{ WebkitTouchCallout: "none" }}
        className={`group relative w-full select-none rounded-2xl transition-all duration-300 md:select-text ${
          isMenuSelected
            ? "relative z-20 bg-emerald-500/10 ring-2 ring-emerald-400/75 dark:bg-emerald-400/10 dark:ring-emerald-400/75"
            : isCopied
              ? "scale-[0.985] bg-emerald-500/15 ring-2 ring-emerald-400/60 dark:bg-emerald-400/15 dark:ring-emerald-400/60"
              : isHighlighted
                ? "bg-emerald-500/15 ring-2 ring-emerald-400/70 dark:bg-emerald-400/15 dark:ring-emerald-400/60"
                : ""
        }`}
      >
        {/* Left Swipe Reply Indicator */}
        {dragOffset > 2 && (
          <div
            aria-hidden="true"
            style={{
              opacity: progress,
              transform: `translateY(-50%) scale(${0.7 + 0.3 * progress})`,
            }}
            className={`pointer-events-none absolute left-1 top-1/2 z-0 flex h-8 w-8 items-center justify-center rounded-full shadow-sm ${
              reachedThreshold
                ? "bg-emerald-500 text-white"
                : "bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-200"
            }`}
          >
            <Reply className="h-4 w-4" />
          </div>
        )}

        <div
          style={{
            transform: dragOffset > 0 ? `translateX(${dragOffset}px)` : undefined,
          }}
          className={`relative z-10 flex w-full items-end gap-2 ${
            isUser ? "justify-end" : "justify-start"
          } ${isDragging ? "" : "transition-transform duration-200 ease-out"}`}
        >
          {/* Desktop-only quick hover buttons (hidden completely on mobile/touch flow) */}
          {isUser && (canCopy || canReply) && (
            <div className="mb-1 hidden shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 md:flex">
              {canCopy && (
                <button
                  type="button"
                  onClick={() => onCopyMessage(msg.id, msg.text)}
                  aria-label="Salin pesan"
                  title="Salin pesan"
                  className="flex h-7 w-7 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-200/80 hover:text-emerald-600 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-emerald-400"
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
              {canReply && (
                <button
                  type="button"
                  onClick={() => onTriggerReply(msg)}
                  aria-label="Balas pesan"
                  title="Balas pesan"
                  className="flex h-7 w-7 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-200/80 hover:text-emerald-600 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-emerald-400"
                >
                  <Reply className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {/* Official Monetra Avatar on bot messages (shown on last message of consecutive group; spacer keeps left edges flush) */}
          {!isUser &&
            (isLastInGroup ? (
              <MonetraAvatar size={28} className="mb-0.5" />
            ) : (
              <span aria-hidden="true" className="w-7 shrink-0" />
            ))}

          <div
            data-chat-bubble="true"
            className={`w-fit min-w-[76px] px-3.5 py-2.5 shadow-sm ${
              isUser
                ? "max-w-[82%] sm:max-w-[72%] md:max-w-[560px]"
                : "max-w-[calc(100%-3.25rem)] sm:max-w-[74%] md:max-w-[580px]"
            } ${getBubbleRadiusClass(
              isUser,
              isFirstInGroup,
              isLastInGroup,
            )} ${
              isUser
                ? isFailed
                  ? "bg-rose-600 text-white dark:bg-rose-700"
                  : "bg-monetra-emerald text-white dark:bg-monetra-emeraldDark"
                : "border border-monetra-lightBorder bg-monetra-lightCard text-slate-800 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-100"
            }`}
          >
            {msg.replyTo && (
              <button
                type="button"
                onClick={() => onJumpToMessage(msg.replyTo!.id)}
                className={`mb-2 block w-full rounded-xl border-l-2 px-2.5 py-1.5 text-left transition-opacity hover:opacity-90 ${
                  isUser
                    ? "border-white/80 bg-black/15 text-white/95"
                    : "border-emerald-500 bg-slate-100/90 text-slate-700 dark:border-emerald-400 dark:bg-slate-800/80 dark:text-slate-200"
                }`}
              >
                <div
                  className={`flex items-center gap-1 text-[10.5px] font-bold ${
                    isUser
                      ? "text-emerald-100"
                      : "text-emerald-700 dark:text-emerald-400"
                  }`}
                >
                  <span>
                    {msg.replyTo.role === "assistant" ? "Monetra" : "Anda"}
                  </span>
                  {msg.replyTo.hasImage && (
                    <Image
                      className="h-3 w-3 opacity-80"
                      aria-hidden="true"
                    />
                  )}
                </div>
                <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug opacity-90">
                  {msg.replyTo.contentPreview}
                </p>
              </button>
            )}

            <ChatImageThumbnail
              src={activeThumbSrc}
              imagePruned={msg.imagePruned}
              isUser={isUser}
              onOpenFullscreen={onOpenFullscreenImage}
              onExpiredOrError={msg.imageUrl ? onRefreshExpiredImage : undefined}
            />

            {isUser ? (
              <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[14.5px] leading-[1.45] tabular-nums">
                {msg.text}
              </p>
            ) : (
              <MarkdownLite text={msg.text} />
            )}

            {!isUser && msg.splitBillPayload && onShareSplitBill && (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  data-interactive="true"
                  onClick={() => onShareSplitBill(msg.splitBillPayload!)}
                  className="inline-flex min-h-[38px] touch-manipulation items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-700 transition-all hover:bg-emerald-100 active:scale-[0.97] dark:border-emerald-500/40 dark:bg-emerald-950/70 dark:text-emerald-300 dark:hover:bg-emerald-900/70"
                >
                  <ReceiptText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Format Tagihan WA</span>
                </button>
              </div>
            )}

            {/* Guardrail / OCR Warning Badges & 1-Tap Transaction Audit Strip */}
            {!isUser &&
              (() => {
                const combinedWarnings = [
                  ...(msg.warnings ?? []),
                  ...(msg.txMeta?.warnings ?? []),
                ];
                const hasWarnings = combinedWarnings.length > 0;
                const txMeta = msg.txMeta ?? null;
                if (!hasWarnings && !txMeta) return null;

                return (
                  <div
                    data-interactive="true"
                    className="mt-2.5 space-y-2 border-t border-slate-200/70 pt-2 dark:border-slate-700/70"
                  >
                    {hasWarnings && (
                      <div className="flex flex-col gap-1">
                        {combinedWarnings.map((warn, wIdx) => (
                          <div
                            key={wIdx}
                            className="inline-flex items-start gap-1.5 rounded-xl border border-amber-300/80 bg-amber-50/90 px-2.5 py-1.5 text-[11px] font-semibold leading-snug text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/50 dark:text-amber-200"
                          >
                            <AlertTriangle
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 break-words">{warn}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {txMeta &&
                      (txMeta.cancelled ? (
                        <div className="inline-flex items-center gap-1.5 rounded-full border border-slate-300/80 bg-slate-100 px-2.5 py-1 text-[11px] font-bold text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400">
                          <span>Dibatalkan</span>
                        </div>
                      ) : confirmingCancelTx ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                            Batalkan transaksi ini?
                          </span>
                          <button
                            type="button"
                            data-interactive="true"
                            disabled={isCancellingTx}
                            onClick={async () => {
                              if (!onCancelTransaction) return;
                              setIsCancellingTx(true);
                              try {
                                await onCancelTransaction(msg.id, txMeta);
                              } finally {
                                setIsCancellingTx(false);
                                setConfirmingCancelTx(false);
                              }
                            }}
                            className="inline-flex min-h-[30px] touch-manipulation items-center gap-1 rounded-full bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white transition-transform active:scale-[0.97] disabled:opacity-50"
                          >
                            {isCancellingTx && (
                              <Loader2
                                className="h-3 w-3 animate-spin"
                                aria-hidden="true"
                              />
                            )}
                            <span>Ya, Batalkan</span>
                          </button>
                          <button
                            type="button"
                            data-interactive="true"
                            disabled={isCancellingTx}
                            onClick={() => setConfirmingCancelTx(false)}
                            className="inline-flex min-h-[30px] touch-manipulation items-center rounded-full border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200"
                          >
                            Tidak
                          </button>
                        </div>
                      ) : (
                        (onEditTransaction || onCancelTransaction) && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {onEditTransaction && (
                              <button
                                type="button"
                                data-interactive="true"
                                disabled={isSending}
                                onClick={() => onEditTransaction(msg.id, txMeta)}
                                className="inline-flex min-h-[32px] touch-manipulation items-center gap-1 rounded-full border border-slate-300/90 bg-slate-50 px-2.5 py-1 text-[11px] font-bold text-slate-700 transition-all hover:border-emerald-500/60 hover:bg-emerald-50 hover:text-emerald-700 active:scale-[0.97] disabled:opacity-50 dark:border-slate-600/80 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-emerald-500/60 dark:hover:text-emerald-300"
                              >
                                <Pencil
                                  className="h-3 w-3 shrink-0"
                                  aria-hidden="true"
                                />
                                <span>Edit</span>
                              </button>
                            )}
                            {onCancelTransaction && (
                              <button
                                type="button"
                                data-interactive="true"
                                disabled={isSending}
                                onClick={() => setConfirmingCancelTx(true)}
                                className="inline-flex min-h-[32px] touch-manipulation items-center gap-1 rounded-full border border-rose-200 bg-rose-50/80 px-2.5 py-1 text-[11px] font-bold text-rose-700 transition-all hover:bg-rose-100 active:scale-[0.97] disabled:opacity-50 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950/80"
                              >
                                <Undo2
                                  className="h-3 w-3 shrink-0"
                                  aria-hidden="true"
                                />
                                <span>Batalkan</span>
                              </button>
                            )}
                          </div>
                        )
                      ))}
                  </div>
                );
              })()}

            {(isLastInGroup || isFailed || msg.status === "sending") && (
              <div
                className={`mt-1 flex select-none items-center justify-end gap-1.5 whitespace-nowrap text-[11px] opacity-75 tabular-nums ${
                  isUser
                    ? "text-emerald-50"
                    : "text-slate-500 dark:text-slate-400"
                }`}
              >
                {msg.status === "sending" && <span>Mengirim...</span>}
                <span>{formatMessageTime(msg.createdAt)}</span>
              </div>
            )}
          </div>

          {/* Desktop-only quick hover buttons (right side for assistant bubble) */}
          {!isUser && (canCopy || canReply) && (
            <div className="mb-1 hidden shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 md:flex">
              {canReply && (
                <button
                  type="button"
                  onClick={() => onTriggerReply(msg)}
                  aria-label="Balas pesan"
                  title="Balas pesan"
                  className="flex h-7 w-7 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-200/80 hover:text-emerald-600 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-emerald-400"
                >
                  <Reply className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
              {canCopy && (
                <button
                  type="button"
                  onClick={() => onCopyMessage(msg.id, msg.text)}
                  aria-label="Salin pesan"
                  title="Salin pesan"
                  className="flex h-7 w-7 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-200/80 hover:text-emerald-600 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-emerald-400"
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Friendly Error & Retry Pill */}
      {isFailed && (
        <div className="animate-slide-up-fade mt-1.5 flex max-w-[84%] items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-300">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="whitespace-pre-line break-words">
            {msg.errorMessage || "Gagal terkirim."}
          </span>
          {msg.retryPayload && (
            <button
              type="button"
              disabled={isSending}
              onClick={() => onRetryMessage(msg)}
              className="inline-flex shrink-0 touch-manipulation items-center gap-1 rounded-lg bg-rose-600 px-2 py-0.5 text-[11px] font-semibold text-white transition-transform duration-100 hover:bg-rose-700 active:scale-[0.96] disabled:opacity-50"
            >
              <RotateCw className="h-3 w-3" aria-hidden="true" />
              <span>Coba Lagi</span>
            </button>
          )}
        </div>
      )}

      {/* Interactive Action Buttons (aligned flush with bot bubble past avatar; skip duplicate tx_undo when txMeta strip handles it) */}
      {!isUser &&
        msg.buttons &&
        msg.buttons.length > 0 &&
        (() => {
          const visibleButtons = msg.txMeta
            ? msg.buttons.filter(
                (b) =>
                  !(
                    b.action === "tx_undo" &&
                    b.payload === msg.txMeta?.transactionId
                  ),
              )
            : msg.buttons;
          if (visibleButtons.length === 0) return null;
          return (
            <div className="mt-2 flex max-w-[92%] flex-wrap gap-2 pl-9">
              {visibleButtons.map((btn, idx) => {
            const actionKey = `${msg.id}:${idx}`;
            const isSpinning = pendingActionIndex === idx;
            const isDisabled =
              isActionsDisabled ||
              (hasAnyPendingAction && !isSpinning) ||
              isSending;

            const isConfirmAction =
              btn.action === "confirm_balance_adjustment" ||
              btn.action === "receipt_confirm";
            const isSecondaryCancelOrUndo =
              btn.action === "cancel_balance_adjustment" ||
              btn.action === "receipt_cancel" ||
              btn.action === "tx_undo" ||
              btn.action === "batch_undo" ||
              /batal/i.test(btn.label);

            const buttonToneClass =
              isDisabled && !isSpinning
                ? "cursor-not-allowed border-slate-200 bg-slate-100/80 text-slate-400 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-500"
                : isConfirmAction
                  ? "border-emerald-600 bg-monetra-emerald text-white shadow-sm shadow-emerald-500/20 hover:bg-emerald-600 dark:border-emerald-500 dark:bg-monetra-emeraldDark dark:hover:bg-emerald-500"
                  : isSecondaryCancelOrUndo
                    ? "border-slate-300 bg-white text-slate-700 shadow-sm hover:bg-slate-50 dark:border-slate-600/80 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                    : "border-emerald-500/50 bg-emerald-50 text-emerald-800 shadow-sm hover:bg-emerald-100 dark:border-emerald-500/50 dark:bg-emerald-950/70 dark:text-emerald-200 dark:hover:bg-emerald-900/70";

            return (
              <button
                key={actionKey}
                type="button"
                disabled={isDisabled}
                onClick={() => onActionClick(msg.id, btn, idx)}
                className={`inline-flex h-9 touch-manipulation items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition-all duration-100 active:scale-[0.97] ${buttonToneClass}`}
              >
                {isSpinning && (
                  <Loader2
                    className="h-3.5 w-3.5 animate-spin"
                    aria-hidden="true"
                  />
                )}
                <span>{btn.label}</span>
              </button>
              );
            })}
            </div>
          );
        })()}
      {/* Interactive 1-Tap Reconciliation Card from prepare_wallet_reconciliation tool */}
      {!isUser && msg.reconciliationPreview && token && (
        <ChatReconciliationCard
          preview={msg.reconciliationPreview}
          token={token}
          onUnauthorized={onUnauthorized ?? (() => {})}
          onReconciled={onReconciled ?? (() => {})}
        />
      )}
    </div>
  );
});
