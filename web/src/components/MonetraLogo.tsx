interface MonetraLogoProps {
  size?: number;
  className?: string;
}

function MonetraGlyph({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect
        x="5.5"
        y="8.5"
        width="21"
        height="15"
        rx="4"
        stroke="currentColor"
        strokeWidth="2.2"
      />
      <path
        d="M5.5 13H26.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="21.5" cy="18.25" r="1.75" fill="currentColor" />
    </svg>
  );
}

export function MonetraLogo({ size = 48, className = "" }: MonetraLogoProps) {
  return (
    <div
      role="img"
      aria-label="Monetra"
      style={{ width: size, height: size }}
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-[26%] border border-black/10 bg-[#0F0F12] text-white dark:border-white/15 dark:bg-[#FAFAFA] dark:text-[#09090B] ${className}`}
    >
      <MonetraGlyph className="h-[62%] w-[62%]" />
    </div>
  );
}

interface MonetraAvatarProps {
  size?: number;
  className?: string;
}

export function MonetraAvatar({
  size = 28,
  className = "",
}: MonetraAvatarProps) {
  return (
    <div
      role="img"
      aria-label="Monetra"
      style={{ width: size, height: size }}
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-full border border-black/10 bg-[#0F0F12] text-white dark:border-white/15 dark:bg-[#FAFAFA] dark:text-[#09090B] ${className}`}
    >
      <MonetraGlyph className="h-[60%] w-[60%]" />
    </div>
  );
}
