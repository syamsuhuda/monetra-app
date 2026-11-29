interface MonetraLogoProps {
  size?: number;
  className?: string;
}

export function MonetraLogo({ size = 48, className = "" }: MonetraLogoProps) {
  return (
    <img
      src="/logo.png"
      alt="Monetra"
      width={size}
      height={size}
      style={{ width: size, height: size }}
      className={`shrink-0 rounded-[26%] object-cover select-none ${className}`}
      draggable={false}
    />
  );
}

interface MonetraAvatarProps {
  size?: number;
  className?: string;
}

/**
 * Compact Monetra bot profile avatar using the exact same official icon asset
 * (`/logo.png`) as the top app header for visual consistency.
 */
export function MonetraAvatar({
  size = 28,
  className = "",
}: MonetraAvatarProps) {
  return (
    <div
      style={{ width: size, height: size }}
      className={`shrink-0 overflow-hidden rounded-full border border-emerald-400/25 bg-emerald-500/10 shadow-sm ring-1 ring-black/5 dark:border-emerald-400/25 dark:ring-white/5 ${className}`}
    >
      <img
        src="/logo.png"
        alt="Monetra"
        width={size}
        height={size}
        className="h-full w-full select-none object-cover"
        draggable={false}
      />
    </div>
  );
}
