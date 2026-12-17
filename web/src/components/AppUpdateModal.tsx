import { useEffect, useRef } from "react";
import { Loader2, RefreshCw } from "lucide-react";

export interface AppUpdateModalProps {
  isOpen: boolean;
  isUpdating: boolean;
  onUpdate: () => void;
  onLater: () => void;
}

export function AppUpdateModal({
  isOpen,
  isUpdating,
  onUpdate,
  onLater,
}: AppUpdateModalProps) {
  const primaryButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    primaryButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isUpdating) {
        onLater();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, isUpdating, onLater]);

  if (!isOpen) return null;

  return (
    <div
      className="animate-menu-fade-in fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isUpdating) {
          onLater();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-update-modal-title"
        aria-describedby="app-update-modal-desc"
        className="animate-menu-pop-in w-full max-w-[360px] rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        <div className="flex items-start gap-3.5">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]">
            {isUpdating ? (
              <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-5 w-5" aria-hidden="true" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h2
              id="app-update-modal-title"
              className="text-base font-bold tracking-tight text-zinc-950 dark:text-zinc-50"
            >
              Versi Baru Tersedia
            </h2>
            <p
              id="app-update-modal-desc"
              className="mt-1 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300"
            >
              Muat ulang aplikasi untuk memakai versi terbaru.
            </p>
          </div>
        </div>

        <div className="mt-5 flex items-center gap-2.5">
          <button
            type="button"
            disabled={isUpdating}
            onClick={onLater}
            className="flex min-h-[44px] flex-1 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-4 text-sm font-bold text-zinc-700 transition-colors hover:bg-zinc-200/80 active:scale-[0.98] disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            Nanti
          </button>
          <button
            ref={primaryButtonRef}
            type="button"
            disabled={isUpdating}
            onClick={onUpdate}
            className="flex min-h-[44px] flex-1 touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#0F0F12] px-4 text-sm font-bold text-white transition-opacity hover:opacity-90 active:scale-[0.98] disabled:opacity-75 dark:bg-[#FAFAFA] dark:text-[#09090B]"
          >
            {isUpdating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>Memperbarui...</span>
              </>
            ) : (
              <span>Perbarui</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
