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
        className={`mb-2 flex items-center gap-2 rounded-xl border px-3 py-2 text-[11px] font-medium ${
          isUser
            ? "border-white/25 bg-black/15 text-white"
            : "border-monetra-lightBorder bg-monetra-lightMuted text-slate-600 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300"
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
        className={`mb-2 flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11px] font-medium ${
          isUser
            ? "border-white/25 bg-black/15 text-white"
            : "border-monetra-lightBorder bg-monetra-lightMuted text-slate-700 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200"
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
            className={`inline-flex min-h-[28px] shrink-0 touch-manipulation items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
              isUser
                ? "bg-white/20 text-white hover:bg-white/30"
                : "border border-monetra-lightBorder bg-monetra-lightCard text-slate-700 hover:bg-slate-100 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200"
            }`}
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
      className="relative mb-2 block w-full overflow-hidden rounded-xl focus-visible:ring-2 focus-visible:ring-white/80"
    >
      {status === "loading" && (
        <div
          aria-hidden="true"
          className={`flex h-36 w-52 max-w-full animate-pulse items-center justify-center rounded-xl ${
            isUser
              ? "bg-white/15 text-white/80"
              : "bg-monetra-lightMuted text-slate-400 dark:bg-monetra-darkMuted dark:text-slate-400"
          }`}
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
        className={`rounded-xl object-cover transition-transform duration-150 hover:scale-[1.02] ${
          status === "loading"
            ? "pointer-events-none absolute inset-0 h-full w-full opacity-0"
            : "block max-h-48 w-full opacity-100"
        }`}
      />
    </button>
  );
}
