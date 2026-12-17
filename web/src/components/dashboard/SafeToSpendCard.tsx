import { AlertTriangle, CalendarDays, Gauge } from "lucide-react";
import { formatRupiah } from "../../lib/currency";
import type { DashboardSafeToSpendSummary } from "../../types/chat";

export interface SafeToSpendCardProps {
  safeToSpend: DashboardSafeToSpendSummary;
  isBalanceHidden: boolean;
}

export function SafeToSpendCard({
  safeToSpend,
  isBalanceHidden,
}: SafeToSpendCardProps) {
  const mask = (value: string) => (isBalanceHidden ? "•••••••" : value);
  const basisLabel =
    safeToSpend.basis === "hybrid_budget"
      ? "Acuan anggaran & saldo harian"
      : "Acuan saldo dompet harian";

  if (!safeToSpend.isCurrentMonth || safeToSpend.safeToSpendPerDay === null) {
    return (
      <section
        data-testid="safe-to-spend-card"
        aria-label="Aman Belanja Hari Ini"
        className="min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Gauge
              className="h-4 w-4 shrink-0 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
              aria-hidden="true"
            />
            <h2 className="text-xs font-bold text-slate-700 dark:text-slate-200">
              Aman Belanja Hari Ini
            </h2>
          </div>
          <span className="rounded-full bg-monetra-lightMuted px-2.5 py-0.5 text-[11px] font-semibold text-slate-600 dark:bg-monetra-darkMuted dark:text-slate-300">
            Bulan lain
          </span>
        </div>
        <p className="mt-2.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
          Hitungan batas aman belanja harian hanya ditampilkan untuk bulan
          berjalan. Kembali ke bulan ini untuk melihat batas harianmu.
        </p>
      </section>
    );
  }

  return (
    <section
      data-testid="safe-to-spend-card"
      aria-label="Aman Belanja Hari Ini"
      className="min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Gauge
            className="h-4 w-4 shrink-0 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
            aria-hidden="true"
          />
          <h2 className="truncate text-xs font-bold text-slate-700 dark:text-slate-200">
            Aman Belanja Hari Ini
          </h2>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-monetra-cobaltSoft px-2.5 py-1 text-[11px] font-bold text-monetra-cobaltStrong dark:bg-blue-950/60 dark:text-blue-300">
          <CalendarDays className="h-3 w-3" aria-hidden="true" />
          <span>Sisa {safeToSpend.remainingDaysInMonth} hari</span>
        </span>
      </div>

      <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <div
          data-testid="safe-to-spend-daily-value"
          className={`text-2xl font-extrabold tracking-tight tabular-nums ${
            safeToSpend.isOverCommitted
              ? "text-amber-700 dark:text-amber-300"
              : "text-slate-900 dark:text-slate-50"
          }`}
        >
          {mask(`${formatRupiah(safeToSpend.safeToSpendPerDay)}/hari`)}
        </div>
        <span className="shrink-0 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
          {basisLabel}
        </span>
      </div>

      {safeToSpend.isOverCommitted && (
        <div
          data-testid="safe-to-spend-overcommitted-alert"
          role="status"
          className="mt-3 flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-medium text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/45 dark:text-amber-200"
        >
          <AlertTriangle
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300"
            aria-hidden="true"
          />
          <span>
            Sisa saldo atau anggaran bulan ini belum cukup menutup tagihan rutin
            yang tersisa. Sebaiknya tunda belanja tambahan dulu.
          </span>
        </div>
      )}

      <div className="mt-3.5 grid grid-cols-2 gap-2.5 rounded-2xl border border-monetra-lightBorder/80 bg-monetra-lightMuted p-3.5 text-xs dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
        <div className="min-w-0">
          <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
            Saldo dompet harian
          </div>
          <div className="mt-0.5 truncate font-bold tabular-nums text-slate-900 dark:text-slate-50">
            {mask(formatRupiah(safeToSpend.operationalBalance))}
          </div>
        </div>

        {safeToSpend.remainingBudget !== null ? (
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Sisa anggaran bulan ini
            </div>
            <div className="mt-0.5 truncate font-bold tabular-nums text-slate-900 dark:text-slate-50">
              {mask(formatRupiah(safeToSpend.remainingBudget))}
            </div>
          </div>
        ) : (
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Dana bebas tersisa
            </div>
            <div className="mt-0.5 truncate font-bold tabular-nums text-slate-900 dark:text-slate-50">
              {mask(formatRupiah(safeToSpend.availableFreePool))}
            </div>
          </div>
        )}

        <div className="col-span-2 flex items-center justify-between gap-2 border-t border-monetra-lightBorder pt-2.5 text-[11px] dark:border-monetra-darkBorder">
          <span className="font-medium text-slate-600 dark:text-slate-400">
            Tagihan rutin tersisa bulan ini
            {safeToSpend.committedBillsCount > 0
              ? ` (${safeToSpend.committedBillsCount})`
              : ""}
          </span>
          <span className="shrink-0 font-bold tabular-nums text-slate-900 dark:text-slate-50">
            {safeToSpend.committedBillsRemaining > 0
              ? mask(`-${formatRupiah(safeToSpend.committedBillsRemaining)}`)
              : mask("Rp0")}
          </span>
        </div>
      </div>
    </section>
  );
}
