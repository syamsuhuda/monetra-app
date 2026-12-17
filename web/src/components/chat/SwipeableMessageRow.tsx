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
  const timeLabel = formatMessageTime(msg.createdAt);

  return (
    <div
      className={`flex w-full flex-col ${
        isUser ? "items-end" : "items-start"
      } ${isFirstInGroup ? "mt-5 first:mt-0" : "mt-2"} ${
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
        className={`group relative w-full select-none rounded-2xl transition-all duration-200 md:select-text ${
          isMenuSelected
            ? "relative z-20 bg-black/[0.04] ring-2 ring-[#0F0F12]/40 dark:bg-white/[0.06] dark:ring-[#FAFAFA]/45"
            : isCopied
              ? "scale-[0.99] bg-black/[0.04] ring-2 ring-[#0F0F12]/35 dark:bg-white/[0.06] dark:ring-[#FAFAFA]/40"
              : isHighlighted
                ? "bg-black/[0.04] ring-2 ring-[#0F0F12]/40 dark:bg-white/[0.06] dark:ring-[#FAFAFA]/45"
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
            className={`pointer-events-none absolute left-1 top-1/2 z-0 flex h-8 w-8 items-center justify-center rounded-full ${
              reachedThreshold
                ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                : "border border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA]"
            }`}
          >
            <Reply className="h-4 w-4" />
          </div>
        )}

        <div
          style={{
            transform: dragOffset > 0 ? `translateX(${dragOffset}px)` : undefined,
          }}
          className={`relative z-10 flex w-full ${
            isUser ? "items-end justify-end gap-2" : "flex-col items-start"
          } ${isDragging ? "" : "transition-transform duration-200 ease-out"}`}
        >
          {/* Desktop-only quick hover buttons for user pill */}
          {isUser && (canCopy || canReply) && (
            <div className="mb-1 hidden shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 md:flex">
              {canCopy && (
                <button
                  type="button"
                  onClick={() => onCopyMessage(msg.id, msg.text)}
                  aria-label="Salin pesan"
                  title="Salin pesan"
                  className="flex h-7 w-7 items-center justify-center rounded-full text-[#63636E] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#8A8A94] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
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
                  className="flex h-7 w-7 items-center justify-center rounded-full text-[#63636E] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#8A8A94] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
                >
                  <Reply className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {isUser ? (
            /* Compact Neutral Pill for User Message */
            <div
              data-chat-bubble="true"
              className={`w-fit max-w-[84%] min-w-[72px] rounded-[22px] rounded-br-md px-4 py-2.5 sm:max-w-[74%] md:max-w-[560px] ${
                isFailed
                  ? "bg-rose-600 text-white dark:bg-rose-700"
                  : "border border-black/[0.06] bg-monetra-lightMuted text-[#0F0F12] dark:border-white/[0.08] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]"
              }`}
            >
              {msg.replyTo && (
                <button
                  type="button"
                  onClick={() => onJumpToMessage(msg.replyTo!.id)}
                  className={`mb-2 block w-full rounded-xl border-l-2 px-2.5 py-1.5 text-left transition-opacity hover:opacity-90 ${
                    isFailed
                      ? "border-white/80 bg-black/15 text-white"
                      : "border-[#0F0F12] bg-monetra-lightCard text-[#0F0F12] dark:border-[#FAFAFA] dark:bg-monetra-darkCard dark:text-[#FAFAFA]"
                  }`}
                >
                  <div className="flex items-center gap-1 text-[11px] font-bold">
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
                  <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug opacity-80">
                    {msg.replyTo.contentPreview}
                  </p>
                </button>
              )}

              <ChatImageThumbnail
                src={activeThumbSrc}
                imagePruned={msg.imagePruned}
                isUser={true}
                onOpenFullscreen={onOpenFullscreenImage}
                onExpiredOrError={msg.imageUrl ? onRefreshExpiredImage : undefined}
              />

              <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[14.5px] leading-[1.5] tabular-nums">
                {msg.text}
              </p>

              {(isLastInGroup || isFailed || msg.status === "sending") && (
                <div
                  className={`mt-1 flex select-none items-center justify-end gap-1.5 whitespace-nowrap text-[11px] tabular-nums ${
                    isFailed
                      ? "text-white/90"
                      : "text-[#63636E] dark:text-[#8A8A94]"
                  }`}
                >
                  {msg.status === "sending" && <span>Mengirim...</span>}
                  <span>{timeLabel}</span>
                </div>
              )}
            </div>
          ) : (
            /* Editorial AI Stream for Monetra (No Bubble Box, Clean Open Canvas) */
            <div data-chat-bubble="true" className="w-full py-0.5">
              {/* Thin Editorial Header Bar on First Message in Turn */}
              {isFirstInGroup && (
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#52525B] dark:text-[#A1A1AA]">
                    <MonetraAvatar size={18} />
                    <span className="font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                      Monetra
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums text-[#63636E] dark:text-[#8A8A94]">
                      {timeLabel}
                    </span>
                  </div>

                  {(canCopy || canReply) && (
                    <div className="hidden shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 md:flex">
                      {canReply && (
                        <button
                          type="button"
                          onClick={() => onTriggerReply(msg)}
                          aria-label="Balas pesan"
                          title="Balas pesan"
                          className="flex h-7 w-7 items-center justify-center rounded-full text-[#63636E] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#8A8A94] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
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
                          className="flex h-7 w-7 items-center justify-center rounded-full text-[#63636E] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#8A8A94] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
                        >
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {msg.replyTo && (
                <button
                  type="button"
                  onClick={() => onJumpToMessage(msg.replyTo!.id)}
                  className="mb-2.5 block w-full max-w-xl rounded-2xl border border-monetra-lightBorder border-l-2 border-l-[#0F0F12] bg-monetra-lightCard px-3 py-2 text-left transition-colors hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:border-l-[#FAFAFA] dark:bg-monetra-darkCard dark:hover:bg-monetra-darkMuted"
                >
                  <div className="flex items-center gap-1 text-[11px] font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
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
                  <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-[#52525B] dark:text-[#A1A1AA]">
                    {msg.replyTo.contentPreview}
                  </p>
                </button>
              )}

              <ChatImageThumbnail
                src={activeThumbSrc}
                imagePruned={msg.imagePruned}
                isUser={false}
                onOpenFullscreen={onOpenFullscreenImage}
                onExpiredOrError={msg.imageUrl ? onRefreshExpiredImage : undefined}
              />

              <div className="text-[15px] leading-[1.6] text-[#0F0F12] dark:text-[#FAFAFA]">
                <MarkdownLite text={msg.text} />
              </div>

              {msg.splitBillPayload && onShareSplitBill && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-interactive="true"
                    onClick={() => onShareSplitBill(msg.splitBillPayload!)}
                    className="inline-flex min-h-[38px] touch-manipulation items-center gap-1.5 rounded-full border border-monetra-lightBorder bg-monetra-lightCard px-3.5 py-1.5 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted active:scale-[0.97] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                  >
                    <ReceiptText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Format Tagihan WA</span>
                  </button>
                </div>
              )}

              {/* Guardrail / OCR Warning Badges & 1-Tap Transaction Audit Strip */}
              {(() => {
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
                    className="mt-3 space-y-2 border-t border-monetra-lightBorder pt-2.5 dark:border-monetra-darkBorder"
                  >
                    {hasWarnings && (
                      <div className="flex flex-col gap-1.5">
                        {combinedWarnings.map((warn, wIdx) => (
                          <div
                            key={wIdx}
                            className="inline-flex w-fit items-start gap-1.5 rounded-2xl border border-amber-300/80 bg-amber-50 px-3 py-1.5 text-[11px] font-semibold leading-snug text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/50 dark:text-amber-200"
                          >
                            <AlertTriangle
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-400"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 break-words">{warn}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {txMeta &&
                      (txMeta.cancelled ? (
                        <div className="inline-flex items-center gap-1.5 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted px-2.5 py-1 text-[11px] font-bold text-[#63636E] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#8A8A94]">
                          <span>Dibatalkan</span>
                        </div>
                      ) : confirmingCancelTx ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-rose-700 dark:text-rose-300">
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
                            className="inline-flex min-h-[34px] touch-manipulation items-center gap-1 rounded-full bg-rose-600 px-3 py-1 text-xs font-bold text-white transition-transform hover:bg-rose-700 active:scale-[0.97] disabled:opacity-50"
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
                            className="inline-flex min-h-[34px] touch-manipulation items-center rounded-full border border-monetra-lightBorder bg-monetra-lightCard px-3 py-1 text-xs font-semibold text-[#52525B] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA]"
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
                                className="inline-flex min-h-[36px] touch-manipulation items-center gap-1.5 rounded-full border border-monetra-lightBorder bg-monetra-lightCard px-3.5 py-1 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted active:scale-[0.97] disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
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
                                className="inline-flex min-h-[36px] touch-manipulation items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-3.5 py-1 text-xs font-bold text-rose-700 transition-colors hover:bg-rose-100 active:scale-[0.97] disabled:opacity-50 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950/80"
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

              {/* Consecutive assistant message subtle desktop hover actions */}
              {!isFirstInGroup && (canCopy || canReply) && (
                <div className="mt-1 hidden items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 md:flex">
                  {canReply && (
                    <button
                      type="button"
                      onClick={() => onTriggerReply(msg)}
                      aria-label="Balas pesan"
                      title="Balas pesan"
                      className="flex h-7 w-7 items-center justify-center rounded-full text-[#63636E] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#8A8A94] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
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
                      className="flex h-7 w-7 items-center justify-center rounded-full text-[#63636E] transition-colors hover:bg-monetra-lightMuted hover:text-[#0F0F12] dark:text-[#8A8A94] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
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

      {/* Interactive Action Buttons (cleanly aligned with editorial stream; skip duplicate tx_undo when txMeta strip handles it) */}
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
            <div className="mt-2.5 flex flex-wrap gap-2">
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
                    ? "cursor-not-allowed border-monetra-lightBorder bg-monetra-lightMuted text-[#63636E] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#8A8A94]"
                    : isConfirmAction
                      ? "border-[#0F0F12] bg-[#0F0F12] text-white hover:bg-[#27272A] dark:border-[#FAFAFA] dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                      : isSecondaryCancelOrUndo
                        ? "border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
                        : "border-monetra-lightBorder bg-monetra-lightCard text-[#0F0F12] hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted";

                return (
                  <button
                    key={actionKey}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => onActionClick(msg.id, btn, idx)}
                    className={`inline-flex min-h-[40px] touch-manipulation items-center gap-1.5 rounded-full border px-4 text-xs font-bold transition-colors duration-150 active:scale-[0.97] ${buttonToneClass}`}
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

      {/* Interactive 1-Tap Reconciliation Bento Card */}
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
