import { useEffect, useRef, useState } from "react";
import { ImageOff, Loader2, RotateCw } from "lucide-react";

interface ChatImageThumbnailProps {
  src?: string | null;
  imagePruned?: boolean;
  isUser: boolean;
  onOpenFullscreen: (url: string) => void;
  onExpiredOrError?: () => void;
}

export function ChatImageThumbnail({
  src,
  imagePruned,
  isUser,
  onOpenFullscreen,
  onExpiredOrError,
}: ChatImageThumbnailProps) {
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const autoRefreshedRef = useRef(false);

  useEffect(() => {
    setStatus("loading");
  }, [src]);

  if (!src) {
    if (!imagePruned) return null;
    return (
      <div
        className={`mb-2 flex items-center gap-2 rounded-2xl border px-3 py-2 text-[11px] font-medium ${
          isUser
            ? "border-black/10 bg-black/5 text-[#52525B] dark:border-white/10 dark:bg-white/5 dark:text-[#A1A1AA]"
            : "border-monetra-lightBorder bg-monetra-lightCard text-[#52525B] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#A1A1AA]"
        }`}
      >
        <ImageOff
          className="h-3.5 w-3.5 shrink-0 opacity-85"
          aria-hidden="true"
        />
        <span>
          Foto struk dihapus otomatis untuk hemat penyimpanan. Detail catatan
          tetap tersimpan.
        </span>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div
        className={`mb-2 flex items-center justify-between gap-2 rounded-2xl border px-3 py-2 text-[11px] font-medium ${
          isUser
            ? "border-black/10 bg-black/5 text-[#0F0F12] dark:border-white/10 dark:bg-white/5 dark:text-[#FAFAFA]"
            : "border-monetra-lightBorder bg-monetra-lightCard text-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA]"
        }`}
      >
        <div className="flex items-center gap-2">
          <ImageOff
            className="h-3.5 w-3.5 shrink-0 opacity-85"
            aria-hidden="true"
          />
          <span>Foto struk gagal dimuat</span>
        </div>
        {onExpiredOrError && (
          <button
            type="button"
            onClick={() => {
              setStatus("loading");
              onExpiredOrError();
            }}
            className="inline-flex min-h-[28px] shrink-0 touch-manipulation items-center gap-1 rounded-lg border border-monetra-lightBorder bg-monetra-lightCard px-2.5 py-1 text-[11px] font-semibold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
          >
            <RotateCw className="h-3 w-3" aria-hidden="true" />
            <span>Muat ulang</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenFullscreen(src)}
      aria-label="Lihat foto struk ukuran penuh"
      className="relative mb-2 block w-full max-w-[260px] overflow-hidden rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard focus-visible:ring-2 focus-visible:ring-[#0F0F12] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:focus-visible:ring-[#FAFAFA]"
    >
      {status === "loading" && (
        <div
          aria-hidden="true"
          className="flex h-36 w-52 max-w-full animate-pulse items-center justify-center rounded-2xl bg-monetra-lightMuted text-[#63636E] dark:bg-monetra-darkMuted dark:text-[#8A8A94]"
        >
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      )}
      <img
        src={src}
        alt="Pratinjau foto struk"
        width={320}
        height={240}
        onLoad={() => setStatus("loaded")}
        onError={() => {
          if (
            !autoRefreshedRef.current &&
            !src.startsWith("blob:") &&
            onExpiredOrError
          ) {
            autoRefreshedRef.current = true;
            onExpiredOrError();
          }
          setStatus("error");
        }}
        className={`rounded-2xl object-cover transition-transform duration-150 hover:scale-[1.02] ${
          status === "loading"
            ? "pointer-events-none absolute inset-0 h-full w-full opacity-0"
            : "block max-h-52 w-full opacity-100"
        }`}
      />
    </button>
  );
}
