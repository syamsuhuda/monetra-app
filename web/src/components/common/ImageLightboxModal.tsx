import { useCallback, useEffect, useRef, useState } from "react";
import { X, ZoomIn, ZoomOut } from "lucide-react";

interface ImageLightboxModalProps {
  imageUrl: string | null;
  onClose: () => void;
  /**
   * When true (default), this modal pushes its own Browser History API state and locks
   * body scroll so the mobile Back button closes the image. Pass false when a parent
   * overlay coordinator already manages a shared single-slot History API entry.
   */
  manageHistory?: boolean;
}

export function ImageLightboxModal({
  imageUrl,
  onClose,
  manageHistory = true,
}: ImageLightboxModalProps) {
  const [isZoomed, setIsZoomed] = useState(false);
  const historyPushedRef = useRef(false);

  useEffect(() => {
    setIsZoomed(false);
  }, [imageUrl]);

  const handleCloseFromUi = useCallback(() => {
    if (manageHistory && historyPushedRef.current) {
      historyPushedRef.current = false;
      window.history.back();
    }
    onClose();
  }, [manageHistory, onClose]);

  useEffect(() => {
    if (!imageUrl || !manageHistory) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    if (!historyPushedRef.current) {
      const nextState = {
        ...(typeof window.history.state === "object" &&
        window.history.state !== null
          ? window.history.state
          : {}),
        monetraLightbox: true,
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
  }, [handleCloseFromUi, imageUrl, manageHistory, onClose]);

  if (!imageUrl) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Pratinjau foto ukuran penuh"
      className="fixed inset-0 z-50 flex flex-col bg-slate-950/95"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          handleCloseFromUi();
        }
      }}
    >
      <div className="flex shrink-0 items-center justify-end gap-2 p-4">
        <button
          type="button"
          onClick={() => setIsZoomed((z) => !z)}
          aria-label={isZoomed ? "Perkecil foto" : "Perbesar foto"}
          className="flex h-11 w-11 touch-manipulation items-center justify-center rounded-2xl border border-white/15 bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
        >
          {isZoomed ? (
            <ZoomOut className="h-5 w-5" aria-hidden="true" />
          ) : (
            <ZoomIn className="h-5 w-5" aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          onClick={handleCloseFromUi}
          aria-label="Tutup pratinjau foto"
          className="flex h-11 w-11 touch-manipulation items-center justify-center rounded-2xl border border-white/15 bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>

      <div
        className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4"
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            handleCloseFromUi();
          }
        }}
      >
        <img
          src={imageUrl}
          alt="Foto struk ukuran penuh"
          onClick={() => setIsZoomed((z) => !z)}
          className={`cursor-zoom-in rounded-3xl object-contain transition-transform duration-200 ${
            isZoomed
              ? "max-h-none max-w-none scale-150 cursor-zoom-out"
              : "max-h-full max-w-full"
          }`}
        />
      </div>
    </div>
  );
}
