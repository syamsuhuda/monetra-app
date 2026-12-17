import { AlertTriangle, CalendarDays, Gauge } from "lucide-react";
import { formatRupiah } from "../../lib/currency";
import type { DashboardSafeToSpendSummary } from "../../types/chat";

export interface SafeToSpendCardProps {
  safeToSpend: DashboardSafeToSpendSummary;
  isBalanceHidden: boolean;
  embedded?: boolean;
}

export function SafeToSpendCard({
  safeToSpend,
  isBalanceHidden,
  embedded = false,
}: SafeToSpendCardProps) {
  const containerClass = embedded
    ? "flex h-full min-w-0 flex-col justify-between p-4 sm:p-5"
    : "flex h-full min-w-0 flex-col justify-between rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard";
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
        className={containerClass}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Gauge
              className="h-4 w-4 shrink-0 text-[#52525B] dark:text-[#A1A1AA]"
              aria-hidden="true"
            />
            <h2 className="text-xs font-bold text-[#52525B] dark:text-[#A1A1AA]">
              Aman Belanja Hari Ini
            </h2>
          </div>
          <span className="rounded-full bg-monetra-lightMuted px-2.5 py-0.5 text-[11px] font-semibold text-[#52525B] dark:bg-monetra-darkMuted dark:text-[#A1A1AA]">
            Bulan lain
          </span>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-[#63636E] dark:text-[#8A8A94]">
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
      className={containerClass}
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Gauge
              className="h-4 w-4 shrink-0 text-[#52525B] dark:text-[#A1A1AA]"
              aria-hidden="true"
            />
            <h2 className="truncate text-xs font-bold text-[#52525B] dark:text-[#A1A1AA]">
              Aman Belanja Hari Ini
            </h2>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-monetra-lightMuted px-2.5 py-1 text-[11px] font-bold text-[#0F0F12] dark:bg-monetra-darkMuted dark:text-[#FAFAFA]">
            <CalendarDays className="h-3 w-3" aria-hidden="true" />
            <span>Sisa {safeToSpend.remainingDaysInMonth} hari</span>
          </span>
        </div>

        <div className="mt-3.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <div
            data-testid="safe-to-spend-daily-value"
            className={`text-2xl font-extrabold tracking-tight tabular-nums sm:text-[26px] ${
              safeToSpend.isOverCommitted
                ? "text-amber-700 dark:text-amber-300"
                : "text-[#0F0F12] dark:text-[#FAFAFA]"
            }`}
          >
            {mask(`${formatRupiah(safeToSpend.safeToSpendPerDay)}/hari`)}
          </div>
          <span className="shrink-0 text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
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
              Sisa saldo atau anggaran bulan ini belum cukup menutup tagihan
              rutin yang tersisa. Sebaiknya tunda belanja tambahan dulu.
            </span>
          </div>
        )}
      </div>

      {/* Hairline-divided metadata (no heavy nested inner box) */}
      <div className="mt-4 space-y-2.5 border-t border-monetra-lightBorder pt-3.5 text-xs dark:border-monetra-darkBorder">
        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
              Saldo dompet harian
            </div>
            <div className="mt-0.5 truncate font-bold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
              {mask(formatRupiah(safeToSpend.operationalBalance))}
            </div>
          </div>

          {safeToSpend.remainingBudget !== null ? (
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
                Sisa anggaran bulan ini
              </div>
              <div className="mt-0.5 truncate font-bold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
                {mask(formatRupiah(safeToSpend.remainingBudget))}
              </div>
            </div>
          ) : (
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-[#63636E] dark:text-[#8A8A94]">
                Dana bebas tersisa
              </div>
              <div className="mt-0.5 truncate font-bold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
                {mask(formatRupiah(safeToSpend.availableFreePool))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-monetra-lightBorder pt-2.5 text-[11px] dark:border-monetra-darkBorder">
          <span className="font-medium text-[#63636E] dark:text-[#8A8A94]">
            Tagihan rutin tersisa bulan ini
            {safeToSpend.committedBillsCount > 0
              ? ` (${safeToSpend.committedBillsCount})`
              : ""}
          </span>
          <span className="shrink-0 font-bold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
            {safeToSpend.committedBillsRemaining > 0
              ? mask(`-${formatRupiah(safeToSpend.committedBillsRemaining)}`)
              : mask("Rp0")}
          </span>
        </div>
      </div>
    </section>
  );
}
