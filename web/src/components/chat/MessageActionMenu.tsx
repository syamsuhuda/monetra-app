import { useCallback, useEffect, useRef } from "react";
import { Copy, Image, ReceiptText, Reply } from "lucide-react";
import type { SplitBillSharePayload, WebChatMessage } from "../../types/chat";
import {
  type MessageActionMenuState,
  canReplyToMessage,
  formatFullDateTimeWIB,
  getMessageActiveImageUrl,
} from "./chatMessageUtils";

const ACTION_MENU_WIDTH_PX = 228;
const ACTION_MENU_EDGE_MARGIN_PX = 12;

interface MessageActionMenuProps {
  menuState: MessageActionMenuState;
  onClose: () => void;
  onReply: (msg: WebChatMessage) => void;
  onCopy: (msg: WebChatMessage) => void;
  onViewImage: (imageUrl: string) => void;
  onShareSplitBill?: (payload: SplitBillSharePayload) => void;
  /**
   * When true (default), manages its own Browser History API state & Escape handler.
   * Pass false when a parent overlay coordinator shares a single History slot with ImageLightboxModal.
   */
  manageHistory?: boolean;
}

export function MessageActionMenu({
  menuState,
  onClose,
  onReply,
  onCopy,
  onViewImage,
  onShareSplitBill,
  manageHistory = true,
}: MessageActionMenuProps) {
  const historyPushedRef = useRef(false);

  const handleCloseFromUi = useCallback(() => {
    if (manageHistory && historyPushedRef.current) {
      historyPushedRef.current = false;
      window.history.back();
    }
    onClose();
  }, [manageHistory, onClose]);

  useEffect(() => {
    if (!manageHistory) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    if (!historyPushedRef.current) {
      const nextState = {
        ...(typeof window.history.state === "object" &&
        window.history.state !== null
          ? window.history.state
          : {}),
        monetraActionMenu: true,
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

    const handleEscapeKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        handleCloseFromUi();
      }
    };

    window.addEventListener("popstate", handlePopState);
    window.addEventListener("keydown", handleEscapeKey);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener("keydown", handleEscapeKey);
    };
  }, [handleCloseFromUi, manageHistory, onClose]);

  const { message, rect } = menuState;
  const isUser = message.role === "user";
  const allowReply = canReplyToMessage(message);
  const allowCopy = Boolean(message.text && message.text.trim().length > 0);
  const activeImageUrl = getMessageActiveImageUrl(message);

  const hasSplitPayload = Boolean(message.splitBillPayload && onShareSplitBill);
  const actionCount =
    (allowReply ? 1 : 0) +
    (allowCopy ? 1 : 0) +
    (activeImageUrl ? 1 : 0) +
    (hasSplitPayload ? 1 : 0);
  const estimatedHeight = 68 + actionCount * 48;

  const viewportW = typeof window !== "undefined" ? window.innerWidth : 390;
  const viewportH = typeof window !== "undefined" ? window.innerHeight : 844;

  const preferredLeft = isUser
    ? rect.right - ACTION_MENU_WIDTH_PX
    : rect.left;
  const clampedLeft = Math.min(
    Math.max(ACTION_MENU_EDGE_MARGIN_PX, preferredLeft),
    Math.max(
      ACTION_MENU_EDGE_MARGIN_PX,
      viewportW - ACTION_MENU_WIDTH_PX - ACTION_MENU_EDGE_MARGIN_PX,
    ),
  );

  const spaceBelow = viewportH - rect.bottom - 16;
  let topPos: number;
  if (spaceBelow >= estimatedHeight) {
    topPos = rect.bottom + 8;
  } else {
    const aboveTop = rect.top - estimatedHeight - 8;
    topPos = Math.max(
      16,
      Math.min(aboveTop, viewportH - estimatedHeight - 16),
    );
  }

  const previewText = message.text.replace(/\s+/g, " ").trim();
  const timestampLabel = formatFullDateTimeWIB(message.createdAt);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Pilihan pesan"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          handleCloseFromUi();
        }
      }}
      className="animate-menu-fade-in fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px]"
    >
      <div
        style={{
          top: `${topPos}px`,
          left: `${clampedLeft}px`,
          width: `${ACTION_MENU_WIDTH_PX}px`,
        }}
        className="animate-menu-pop-in fixed overflow-hidden rounded-2xl border border-slate-200/80 bg-white/95 shadow-2xl backdrop-blur-md dark:border-white/10 dark:bg-[#18222d]/95"
      >
        {/* Selected Message Mini Preview + WIB Timestamp */}
        <div className="border-b border-slate-200/80 px-3.5 py-2.5 dark:border-white/10">
          <div className="flex items-center justify-between gap-2 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-400">
            <span>{isUser ? "Anda" : "Monetra"}</span>
            {timestampLabel && (
              <span className="truncate font-normal text-slate-400 tabular-nums dark:text-slate-400">
                {timestampLabel}
              </span>
            )}
          </div>
          {previewText && (
            <p className="mt-0.5 line-clamp-1 text-xs text-slate-600 dark:text-slate-300">
              {previewText}
            </p>
          )}
        </div>

        {/* Action Buttons (46px+ touch targets) */}
        <div className="p-1.5">
          {allowReply && (
            <button
              type="button"
              onClick={() => onReply(message)}
              className="flex min-h-[46px] w-full touch-manipulation items-center gap-3 rounded-xl px-3 text-left text-[14px] font-medium text-slate-800 transition-colors hover:bg-slate-100 active:bg-slate-200/80 dark:text-slate-100 dark:hover:bg-white/10 dark:active:bg-white/15"
            >
              <Reply
                className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <span>Balas</span>
            </button>
          )}

          {allowCopy && (
            <button
              type="button"
              onClick={() => onCopy(message)}
              className="flex min-h-[46px] w-full touch-manipulation items-center gap-3 rounded-xl px-3 text-left text-[14px] font-medium text-slate-800 transition-colors hover:bg-slate-100 active:bg-slate-200/80 dark:text-slate-100 dark:hover:bg-white/10 dark:active:bg-white/15"
            >
              <Copy
                className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <span>Salin</span>
            </button>
          )}

          {activeImageUrl && (
            <button
              type="button"
              onClick={() => onViewImage(activeImageUrl)}
              className="flex min-h-[46px] w-full touch-manipulation items-center gap-3 rounded-xl px-3 text-left text-[14px] font-medium text-slate-800 transition-colors hover:bg-slate-100 active:bg-slate-200/80 dark:text-slate-100 dark:hover:bg-white/10 dark:active:bg-white/15"
            >
              <Image
                className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <span>Lihat Gambar</span>
            </button>
          )}

          {message.splitBillPayload && onShareSplitBill && (
            <button
              type="button"
              onClick={() => onShareSplitBill(message.splitBillPayload!)}
              className="flex min-h-[46px] w-full touch-manipulation items-center gap-3 rounded-xl px-3 text-left text-[14px] font-medium text-slate-800 transition-colors hover:bg-slate-100 active:bg-slate-200/80 dark:text-slate-100 dark:hover:bg-white/10 dark:active:bg-white/15"
            >
              <ReceiptText
                className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <span>Bagikan Tagihan WA</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
