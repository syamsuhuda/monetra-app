import type { ReactNode } from "react";
import { ArrowLeft, type LucideIcon } from "lucide-react";

interface TabHeaderProps {
  title: string;
  icon: LucideIcon;
  showActiveDot?: boolean;
  sticky?: boolean;
  rightSlot?: ReactNode;
  bottomSlot?: ReactNode;
  backButton?: {
    label: string;
    onClick: () => void;
  };
}

export function TabHeader({
  title,
  icon: Icon,
  showActiveDot = false,
  sticky = false,
  rightSlot,
  bottomSlot,
  backButton,
}: TabHeaderProps) {
  return (
    <header
      className={`shrink-0 border-b border-emerald-950/[0.06] bg-gradient-to-b from-emerald-500/[0.07] via-[#F7F9FC]/95 to-[#F7F9FC] px-4 pb-3 pt-3.5 dark:border-emerald-300/[0.08] dark:from-emerald-400/[0.08] dark:via-[#0B1120]/95 dark:to-[#0B1120] ${
        sticky ? "sticky top-0 z-10 backdrop-blur-md" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          {backButton ? (
            <button
              type="button"
              aria-label={backButton.label}
              onClick={backButton.onClick}
              className="flex h-9 w-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-xl border border-emerald-500/20 bg-white/90 text-slate-700 transition-colors hover:bg-emerald-50 active:scale-95 dark:border-emerald-400/20 dark:bg-slate-900/90 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : (
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-emerald-500/20 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/20 dark:bg-emerald-500/15 dark:text-emerald-300">
              <Icon className="h-[18px] w-[18px]" strokeWidth={2.2} aria-hidden="true" />
            </div>
          )}

          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-lg font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
              {title}
            </h1>
            {showActiveDot && (
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-emerald-500 ring-2 ring-emerald-500/25 dark:bg-emerald-400 dark:ring-emerald-400/25"
              />
            )}
          </div>
        </div>

        {rightSlot && <div className="shrink-0">{rightSlot}</div>}
      </div>

      {bottomSlot}
    </header>
  );
}
