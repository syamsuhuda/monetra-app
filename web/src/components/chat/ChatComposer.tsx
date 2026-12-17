import {
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  BarChart3,
  Camera,
  Handshake,
  HelpCircle,
  Image,
  Loader2,
  Reply,
  SendHorizontal,
  Wallet,
  X,
} from "lucide-react";
import type { WebChatReplyPreview } from "../../types/chat";
import type { CompressedImageResult } from "../../utils/imageCompress";

const QUICK_ACTIONS = [
  { label: "Saldo", text: "saldo", icon: Wallet },
  { label: "Rekap", text: "rekap", icon: BarChart3 },
  { label: "Pinjaman", text: "pinjaman", icon: Handshake },
  { label: "Bantuan", text: "bantuan", icon: HelpCircle },
] as const;

interface ChatComposerProps {
  dockRef: RefObject<HTMLDivElement>;
  textareaRef: RefObject<HTMLTextAreaElement>;
  inputText: string;
  onInputChange: (value: string) => void;
  isSending: boolean;
  isCompressing: boolean;
  replyingTo: WebChatReplyPreview | null;
  onCancelReply: () => void;
  pendingReceipt: CompressedImageResult | null;
  onRemovePendingReceipt: () => void;
  onSelectReceiptFile: (file: File) => void;
  onQuickAction: (text: string) => void;
  onPrimarySend: () => void;
  onInputFocus: () => void;
}

export function ChatComposer({
  dockRef,
  textareaRef,
  inputText,
  onInputChange,
  isSending,
  isCompressing,
  replyingTo,
  onCancelReply,
  pendingReceipt,
  onRemovePendingReceipt,
  onSelectReceiptFile,
  onQuickAction,
  onPrimarySend,
  onInputFocus,
}: ChatComposerProps) {
  const [isReceiptPickerOpen, setIsReceiptPickerOpen] = useState(false);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 92)}px`;
  }, [textareaRef]);

  useEffect(() => {
    adjustTextareaHeight();
  }, [inputText, adjustTextareaHeight]);

  useEffect(() => {
    if (!isReceiptPickerOpen) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsReceiptPickerOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isReceiptPickerOpen]);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    onSelectReceiptFile(file);
  };

  const canSend =
    !isSending &&
    !isCompressing &&
    (Boolean(pendingReceipt) || inputText.trim().length > 0);
  const showQuickChips =
    inputText.trim().length === 0 && pendingReceipt === null;

  // Prevent focus steal on mousedown so mobile virtual keyboard stays open and
  // Send/action buttons never suffer a swallowed click from synchronous blur/layout shift.
  const preventFocusSteal = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSend) return;
    onPrimarySend();
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      const isCoarsePointer =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(pointer: coarse)").matches;
      if (isCoarsePointer) {
        return;
      }
      event.preventDefault();
      if (!canSend) return;
      onPrimarySend();
    }
  };

  return (
    <>
      <div
        ref={dockRef}
        className="flex-none shrink-0 bg-monetra-lightBg px-3 pb-2.5 pt-1.5 dark:bg-monetra-darkBg"
      >
        {/* Symmetrical 4-Column Quick Action Bar */}
        {showQuickChips && (
          <div className="mb-2 grid grid-cols-4 gap-1.5">
            {QUICK_ACTIONS.map((action) => {
              const Icon = action.icon;
              return (
                <button
                  key={action.text}
                  type="button"
                  disabled={isSending}
                  onMouseDown={preventFocusSteal}
                  onClick={() => onQuickAction(action.text)}
                  className="flex min-h-[38px] min-w-0 touch-manipulation select-none items-center justify-center gap-1 rounded-full border border-monetra-lightBorder bg-monetra-lightCard px-2 text-xs font-semibold tracking-tight text-slate-700 transition-colors duration-150 hover:border-monetra-cobalt/40 hover:bg-monetra-cobaltSoft hover:text-monetra-cobaltStrong active:scale-[0.97] disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200 dark:hover:border-monetra-cobaltDark/50 dark:hover:bg-blue-950/50 dark:hover:text-monetra-cobaltDarkText"
                >
                  <Icon
                    className="pointer-events-none h-3.5 w-3.5 shrink-0 text-monetra-cobalt dark:text-monetra-cobaltDarkText"
                    aria-hidden="true"
                  />
                  <span className="pointer-events-none truncate">
                    {action.label}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Reply Preview Bar above Composer */}
        {replyingTo && (
          <div className="animate-slide-up-fade mb-2 flex items-center gap-2.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3 py-2 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
            <div className="min-w-0 flex-1 border-l-2 border-monetra-cobalt pl-2.5 dark:border-monetra-cobaltDarkText">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText">
                <Reply className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {replyingTo.role === "assistant"
                    ? "Membalas Monetra"
                    : "Membalas Anda"}
                </span>
              </div>
              <p className="mt-0.5 line-clamp-2 text-xs leading-snug text-slate-600 dark:text-slate-300">
                {replyingTo.contentPreview}
              </p>
            </div>
            <button
              type="button"
              onMouseDown={preventFocusSteal}
              onClick={onCancelReply}
              aria-label="Batalkan balasan"
              className="flex h-10 w-10 shrink-0 touch-manipulation select-none items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-monetra-lightMuted hover:text-rose-600 dark:text-slate-400 dark:hover:bg-monetra-darkMuted dark:hover:text-rose-400"
            >
              <X className="pointer-events-none h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Receipt Thumbnail Preview Card */}
        {pendingReceipt && (
          <div className="animate-slide-up-fade mb-2 flex items-center gap-3 rounded-2xl border border-monetra-cobalt/35 bg-monetra-lightCard p-2 dark:border-monetra-cobaltDark/40 dark:bg-monetra-darkCard">
            <img
              src={pendingReceipt.previewUrl}
              alt="Struk siap dikirim"
              width={56}
              height={56}
              className="h-14 w-14 shrink-0 rounded-xl object-cover"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-bold text-slate-900 dark:text-slate-50">
                Struk siap dibaca Monetra
              </p>
              <p className="text-[11px] font-medium tabular-nums text-slate-500 dark:text-slate-400">
                {pendingReceipt.width}×{pendingReceipt.height} ·{" "}
                {Math.max(1, Math.round(pendingReceipt.blob.size / 1024))} KB
              </p>
            </div>
            <button
              type="button"
              onMouseDown={preventFocusSteal}
              onClick={onRemovePendingReceipt}
              aria-label="Hapus lampiran struk"
              className="flex h-10 w-10 shrink-0 touch-manipulation select-none items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-monetra-lightMuted hover:text-rose-600 active:scale-[0.96] dark:text-slate-400 dark:hover:bg-monetra-darkMuted dark:hover:text-rose-400"
            >
              <X className="pointer-events-none h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Floating Capsule Composer (44px Touch Standard, single form submit path) */}
        <form
          onSubmit={handleFormSubmit}
          className="flex items-end gap-1.5 rounded-[26px] border border-monetra-lightBorder bg-monetra-lightCard p-1.5 shadow-[0_6px_20px_rgba(15,23,42,0.06)] transition-colors focus-within:border-monetra-cobalt dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:shadow-[0_8px_24px_rgba(0,0,0,0.32)] dark:focus-within:border-monetra-cobaltDark"
        >
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={handleFileChange}
            className="hidden"
          />
          <input
            ref={galleryInputRef}
            type="file"
            accept="image/*"
            onChange={handleFileChange}
            className="hidden"
          />

          <button
            type="button"
            disabled={isSending || isCompressing}
            onMouseDown={preventFocusSteal}
            onClick={() => setIsReceiptPickerOpen(true)}
            title="Kirim foto struk (Kamera atau Galeri)"
            aria-label="Kirim foto struk"
            className="flex h-11 w-11 shrink-0 touch-manipulation select-none items-center justify-center rounded-full bg-monetra-lightMuted text-slate-700 transition-colors duration-150 hover:bg-monetra-cobaltSoft hover:text-monetra-cobaltStrong active:scale-95 disabled:opacity-50 dark:bg-monetra-darkMuted dark:text-slate-200 dark:hover:bg-blue-950/60 dark:hover:text-monetra-cobaltDarkText"
          >
            {isCompressing ? (
              <Loader2
                className="pointer-events-none h-5 w-5 animate-spin text-monetra-cobalt dark:text-monetra-cobaltDarkText"
                aria-hidden="true"
              />
            ) : (
              <Camera className="pointer-events-none h-5 w-5" aria-hidden="true" />
            )}
          </button>

          <label htmlFor="chat-message-input" className="sr-only">
            Tulis catatan atau tanya Monetra
          </label>
          <div className="flex min-h-[44px] flex-1 items-center px-2 py-2.5">
            <textarea
              id="chat-message-input"
              ref={textareaRef}
              rows={1}
              enterKeyHint="send"
              value={inputText}
              onChange={(e) => onInputChange(e.target.value)}
              onFocus={onInputFocus}
              onKeyDown={handleTextareaKeyDown}
              readOnly={isSending}
              aria-disabled={isSending}
              placeholder={
                pendingReceipt
                  ? "Tambah catatan struk (opsional)..."
                  : "Tulis catatan atau tanya Monetra..."
              }
              className={`max-h-[92px] w-full resize-none bg-transparent text-[14px] leading-5 text-slate-900 placeholder:text-slate-500 !outline-none dark:text-slate-100 dark:placeholder:text-slate-400 ${
                isSending ? "opacity-70" : ""
              }`}
            />
          </div>

          <button
            type="submit"
            disabled={!canSend}
            onMouseDown={preventFocusSteal}
            aria-label="Kirim pesan"
            className={`flex h-11 w-11 shrink-0 touch-manipulation select-none items-center justify-center rounded-full transition-all duration-150 ${
              canSend
                ? "bg-monetra-cobalt text-white hover:bg-monetra-cobaltStrong active:scale-95 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
                : "bg-monetra-lightMuted text-slate-400 dark:bg-monetra-darkMuted dark:text-slate-500"
            }`}
          >
            {isSending ? (
              <Loader2 className="pointer-events-none h-5 w-5 animate-spin" aria-hidden="true" />
            ) : (
              <SendHorizontal className="pointer-events-none h-5 w-5" aria-hidden="true" />
            )}
          </button>
        </form>
      </div>

      {/* Receipt Source Picker Bottom Sheet (Camera vs Gallery) */}
      {isReceiptPickerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/55 p-0 sm:items-center sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsReceiptPickerOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="receipt-picker-title"
            className="safe-pb animate-slide-up-fade w-full max-w-[440px] rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden dark:bg-slate-700" />
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2
                  id="receipt-picker-title"
                  className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50"
                >
                  Kirim Foto Struk
                </h2>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Pilih sumber foto untuk dibaca otomatis
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsReceiptPickerOpen(false)}
                aria-label="Tutup pilihan foto struk"
                className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-slate-600 transition-colors hover:bg-slate-200/70 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 space-y-2.5">
              <button
                type="button"
                onClick={() => {
                  setIsReceiptPickerOpen(false);
                  cameraInputRef.current?.click();
                }}
                className="flex min-h-[60px] w-full touch-manipulation items-center gap-3.5 rounded-2xl border border-monetra-cobalt/30 bg-monetra-cobaltSoft px-4 py-3 text-left transition-colors hover:border-monetra-cobalt active:scale-[0.98] dark:border-monetra-cobaltDark/40 dark:bg-blue-950/40 dark:hover:border-monetra-cobaltDark"
              >
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-monetra-cobalt text-white dark:bg-monetra-cobaltStrong">
                  <Camera className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-slate-900 dark:text-slate-50">
                    Ambil Foto (Kamera)
                  </div>
                  <div className="text-xs text-slate-600 dark:text-slate-300">
                    Foto struk langsung dari kamera HP
                  </div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsReceiptPickerOpen(false);
                  galleryInputRef.current?.click();
                }}
                className="flex min-h-[60px] w-full touch-manipulation items-center gap-3.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-4 py-3 text-left transition-colors hover:border-slate-300 hover:bg-slate-100 active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:hover:border-slate-600 dark:hover:bg-slate-800"
              >
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-slate-900 text-white dark:bg-slate-700">
                  <Image className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-slate-900 dark:text-slate-50">
                    Pilih dari Galeri
                  </div>
                  <div className="text-xs text-slate-600 dark:text-slate-300">
                    Pilih gambar struk yang sudah tersimpan
                  </div>
                </div>
              </button>
            </div>

            <p className="mt-3 text-center text-[11px] font-medium text-slate-500 dark:text-slate-400">
              Monetra menyimpan hingga 30 foto struk terbaru dan membersihkan
              foto terlama otomatis.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
