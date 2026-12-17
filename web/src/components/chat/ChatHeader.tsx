import { Bell, Settings } from "lucide-react";
import { MonetraLogo } from "../MonetraLogo";

interface ChatHeaderProps {
  urgentDebtCount: number;
  onBellClick: () => void;
  onOpenSettings: () => void;
}

export function ChatHeader({
  urgentDebtCount,
  onBellClick,
  onOpenSettings,
}: ChatHeaderProps) {
  return (
    <header className="flex flex-none shrink-0 items-center justify-between border-b border-monetra-lightBorder bg-monetra-lightBg px-4 py-2.5 lg:hidden dark:border-monetra-darkBorder dark:bg-monetra-darkBg">
      <div className="flex min-w-0 items-center gap-2.5">
        <MonetraLogo size={30} />
        <div className="min-w-0">
          <h1 className="truncate text-[15px] font-extrabold tracking-tight text-[#0F0F12] dark:text-[#FAFAFA]">
            Monetra
          </h1>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onBellClick}
          title="Pengingat Pinjaman"
          aria-label="Pengingat Pinjaman"
          className="relative flex h-11 w-11 touch-manipulation items-center justify-center rounded-full border border-monetra-lightBorder bg-monetra-lightCard text-[#0F0F12] transition-colors duration-150 hover:bg-monetra-lightMuted active:scale-[0.96] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
        >
          <Bell className="h-[18px] w-[18px]" aria-hidden="true" />
          {urgentDebtCount > 0 && (
            <span
              aria-label={`${urgentDebtCount} pinjaman perlu perhatian`}
              className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-bold tabular-nums text-white ring-2 ring-monetra-lightBg dark:ring-monetra-darkBg"
            >
              {urgentDebtCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          title="Pengaturan & Akun"
          aria-label="Pengaturan & Akun"
          className="relative flex h-11 w-11 touch-manipulation items-center justify-center rounded-full border border-monetra-lightBorder bg-monetra-lightCard text-[#0F0F12] transition-colors duration-150 hover:bg-monetra-lightMuted active:scale-[0.96] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
        >
          <Settings className="h-[18px] w-[18px]" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
