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
    <header className="flex flex-none shrink-0 items-center justify-between border-b border-monetra-lightBorder bg-monetra-lightCard px-4 py-3 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
      <div className="flex min-w-0 items-center gap-3">
        <MonetraLogo size={36} />
        <div className="min-w-0">
          <h1 className="truncate text-[16px] font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
            Monetra
          </h1>
          <p className="truncate text-xs font-medium text-slate-500 dark:text-slate-400">
            Asisten catatan keuangan
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onBellClick}
          title="Pengingat Pinjaman"
          aria-label="Pengingat Pinjaman"
          className="relative flex h-11 w-11 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-slate-700 transition-colors duration-150 hover:border-monetra-cobalt/40 hover:bg-monetra-cobaltSoft hover:text-monetra-cobaltStrong active:scale-[0.96] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200 dark:hover:border-monetra-cobaltDark/50 dark:hover:bg-blue-950/50 dark:hover:text-monetra-cobaltDarkText"
        >
          <Bell className="h-[18px] w-[18px]" aria-hidden="true" />
          {urgentDebtCount > 0 && (
            <span
              aria-label={`${urgentDebtCount} pinjaman perlu perhatian`}
              className="absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-bold tabular-nums text-white ring-2 ring-white dark:ring-monetra-darkCard"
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
          className="relative flex h-11 w-11 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-slate-700 transition-colors duration-150 hover:border-monetra-cobalt/40 hover:bg-monetra-cobaltSoft hover:text-monetra-cobaltStrong active:scale-[0.96] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200 dark:hover:border-monetra-cobaltDark/50 dark:hover:bg-blue-950/50 dark:hover:text-monetra-cobaltDarkText"
        >
          <Settings className="h-[18px] w-[18px]" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
