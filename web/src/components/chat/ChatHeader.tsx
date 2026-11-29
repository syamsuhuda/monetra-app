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
    <header className="flex flex-none shrink-0 items-center justify-between border-b border-monetra-lightBorder bg-monetra-lightCard px-4 py-2.5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
      <div className="flex items-center gap-2.5">
        <MonetraLogo size={36} />
        <div>
          <div className="flex items-center gap-1.5">
            <h1 className="text-[15px] font-bold tracking-tight text-slate-900 dark:text-slate-50">
              Monetra
            </h1>
            <span
              className="h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-emerald-500/20"
              title="Online"
            />
          </div>
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Asisten keuangan Bos
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onBellClick}
          title="Pengingat Pinjaman"
          aria-label="Pengingat Pinjaman"
          className="relative flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl border border-slate-200/80 bg-slate-100/90 text-slate-700 transition-all duration-100 hover:border-emerald-400/70 hover:text-emerald-600 active:scale-[0.96] dark:border-slate-700/80 dark:bg-slate-800/90 dark:text-slate-200 dark:hover:border-emerald-500/70 dark:hover:text-emerald-400"
        >
          <Bell className="h-[18px] w-[18px]" aria-hidden="true" />
          {urgentDebtCount > 0 && (
            <span
              aria-label={`${urgentDebtCount} pinjaman perlu perhatian`}
              className="absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-600 px-1 text-[9px] font-bold text-white ring-2 ring-white dark:ring-slate-900"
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
          className="relative flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl border border-slate-200/80 bg-slate-100/90 text-slate-700 transition-all duration-100 hover:border-emerald-400/70 hover:text-emerald-600 active:scale-[0.96] dark:border-slate-700/80 dark:bg-slate-800/90 dark:text-slate-200 dark:hover:border-emerald-500/70 dark:hover:text-emerald-400"
        >
          <Settings className="h-[18px] w-[18px]" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
