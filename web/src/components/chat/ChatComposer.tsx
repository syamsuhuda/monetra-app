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
    el.style.height = `${Math.min(el.scrollHeight, 108)}px`;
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
        className="flex-none shrink-0 bg-monetra-lightBg px-3 pb-2.5 pt-1.5 lg:px-0 lg:pb-5 dark:bg-monetra-darkBg"
      >
        {/* Unified Sleek Composer Container */}
        <form
          onSubmit={handleFormSubmit}
          className="overflow-hidden rounded-[24px] border border-monetra-lightBorder bg-monetra-lightCard shadow-[0_4px_20px_rgba(0,0,0,0.05)] transition-colors focus-within:border-[#0F0F12]/40 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:shadow-[0_6px_24px_rgba(0,0,0,0.36)] dark:focus-within:border-[#FAFAFA]/40"
        >
          {/* Docked Reply Preview inside Unified Container */}
          {replyingTo && (
            <div className="animate-slide-up-fade flex items-center gap-2.5 border-b border-monetra-lightBorder bg-monetra-lightMuted/70 px-3.5 py-2 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted/70">
              <div className="min-w-0 flex-1 border-l-2 border-[#0F0F12] pl-2.5 dark:border-[#FAFAFA]">
                <div className="flex items-center gap-1.5 text-[11px] font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                  <Reply className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {replyingTo.role === "assistant"
                      ? "Membalas Monetra"
                      : "Membalas Anda"}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-1 text-xs leading-snug text-[#52525B] dark:text-[#A1A1AA]">
                  {replyingTo.contentPreview}
                </p>
              </div>
              <button
                type="button"
                onMouseDown={preventFocusSteal}
                onClick={onCancelReply}
                aria-label="Batalkan balasan"
                className="flex h-9 w-9 shrink-0 touch-manipulation select-none items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-black/5 hover:text-rose-600 dark:text-[#A1A1AA] dark:hover:bg-white/10 dark:hover:text-rose-400"
              >
                <X className="pointer-events-none h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          )}

          {/* Docked Receipt Attachment Preview inside Unified Container */}
          {pendingReceipt && (
            <div className="animate-slide-up-fade flex items-center gap-3 border-b border-monetra-lightBorder bg-monetra-lightMuted/70 px-3 py-2 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted/70">
              <img
                src={pendingReceipt.previewUrl}
                alt="Struk siap dikirim"
                width={48}
                height={48}
                className="h-12 w-12 shrink-0 rounded-xl object-cover"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                  Struk siap dibaca Monetra
                </p>
                <p className="text-[11px] font-medium tabular-nums text-[#63636E] dark:text-[#8A8A94]">
                  {pendingReceipt.width}×{pendingReceipt.height} ·{" "}
                  {Math.max(1, Math.round(pendingReceipt.blob.size / 1024))} KB
                </p>
              </div>
              <button
                type="button"
                onMouseDown={preventFocusSteal}
                onClick={onRemovePendingReceipt}
                aria-label="Hapus lampiran struk"
                className="flex h-9 w-9 shrink-0 touch-manipulation select-none items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-black/5 hover:text-rose-600 active:scale-[0.96] dark:text-[#A1A1AA] dark:hover:bg-white/10 dark:hover:text-rose-400"
              >
                <X className="pointer-events-none h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          )}

          {/* Slim Inline Shortcut Strip inside Unified Container */}
          {showQuickChips && (
            <div className="grid grid-cols-4 divide-x divide-monetra-lightBorder border-b border-monetra-lightBorder dark:divide-monetra-darkBorder dark:border-monetra-darkBorder">
              {QUICK_ACTIONS.map((action) => {
                const Icon = action.icon;
                return (
                  <button
                    key={action.text}
                    type="button"
                    disabled={isSending}
                    onMouseDown={preventFocusSteal}
                    onClick={() => onQuickAction(action.text)}
                    className="flex min-h-[34px] min-w-0 touch-manipulation select-none items-center justify-center gap-1.5 px-2 text-xs font-semibold text-[#52525B] transition-colors duration-150 hover:bg-monetra-lightMuted hover:text-[#0F0F12] active:bg-monetra-lightMuted disabled:opacity-50 dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted dark:hover:text-[#FAFAFA]"
                  >
                    <Icon
                      className="pointer-events-none h-3.5 w-3.5 shrink-0"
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

          {/* Main Input Row (44px Touch Standard) */}
          <div className="flex items-end gap-1.5 p-1.5">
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
              className="flex h-11 w-11 shrink-0 touch-manipulation select-none items-center justify-center rounded-full bg-monetra-lightMuted text-[#0F0F12] transition-colors duration-150 hover:bg-black/10 active:scale-95 disabled:opacity-50 dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:hover:bg-white/15"
            >
              {isCompressing ? (
                <Loader2
                  className="pointer-events-none h-5 w-5 animate-spin"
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
                className={`max-h-[108px] w-full resize-none bg-transparent text-[14.5px] leading-5 text-[#0F0F12] placeholder:text-[#63636E] !outline-none dark:text-[#FAFAFA] dark:placeholder:text-[#8A8A94] ${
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
                  ? "bg-[#0F0F12] text-white hover:bg-[#27272A] active:scale-95 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
                  : "bg-monetra-lightMuted text-[#63636E] dark:bg-monetra-darkMuted dark:text-[#8A8A94]"
              }`}
            >
              {isSending ? (
                <Loader2 className="pointer-events-none h-5 w-5 animate-spin" aria-hidden="true" />
              ) : (
                <SendHorizontal className="pointer-events-none h-5 w-5" aria-hidden="true" />
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Receipt Source Picker Sheet (Camera vs Gallery) */}
      {isReceiptPickerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 sm:items-center sm:p-4"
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
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15 sm:hidden dark:bg-white/20" />
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2
                  id="receipt-picker-title"
                  className="text-base font-extrabold tracking-tight text-[#0F0F12] dark:text-[#FAFAFA]"
                >
                  Kirim Foto Struk
                </h2>
                <p className="mt-0.5 text-xs text-[#63636E] dark:text-[#8A8A94]">
                  Pilih sumber foto untuk dibaca otomatis
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsReceiptPickerOpen(false)}
                aria-label="Tutup pilihan foto struk"
                className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-[#52525B] transition-colors hover:bg-black/10 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#A1A1AA] dark:hover:bg-white/10"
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
                className="flex min-h-[60px] w-full touch-manipulation items-center gap-3.5 rounded-2xl border border-[#0F0F12]/20 bg-monetra-lightMuted px-4 py-3 text-left transition-colors hover:border-[#0F0F12] active:scale-[0.98] dark:border-[#FAFAFA]/20 dark:bg-monetra-darkMuted dark:hover:border-[#FAFAFA]"
              >
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]">
                  <Camera className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                    Ambil Foto (Kamera)
                  </div>
                  <div className="text-xs text-[#52525B] dark:text-[#A1A1AA]">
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
                className="flex min-h-[60px] w-full touch-manipulation items-center gap-3.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-4 py-3 text-left transition-colors hover:bg-monetra-lightMuted active:scale-[0.98] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:hover:bg-monetra-darkMuted"
              >
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
                  <Image className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
                    Pilih dari Galeri
                  </div>
                  <div className="text-xs text-[#52525B] dark:text-[#A1A1AA]">
                    Pilih gambar struk yang sudah tersimpan
                  </div>
                </div>
              </button>
            </div>

            <p className="mt-3 text-center text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
              Monetra menyimpan hingga 30 foto struk terbaru dan membersihkan
              foto terlama otomatis.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
