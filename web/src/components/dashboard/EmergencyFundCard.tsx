import { useEffect, useState } from "react";
import { Check, Loader2, ShieldCheck, SlidersHorizontal, Wallet } from "lucide-react";
import {
  ApiError,
  toFriendlyErrorMessage,
  updateEmergencyFundTarget,
} from "../../lib/api";
import { formatRupiah } from "../../lib/currency";
import type { DashboardEmergencyFundSummary } from "../../types/chat";

export interface EmergencyFundCardProps {
  token: string;
  emergencyFund: DashboardEmergencyFundSummary;
  isBalanceHidden: boolean;
  onUnauthorized: () => void;
  onOpenWalletManager: () => void;
  onTargetUpdated: () => void;
}

const TARGET_PRESETS = [3, 6, 12] as const;

function formatRunwayId(months: number): string {
  return months.toLocaleString("id-ID", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

function getBaselineLabel(ef: DashboardEmergencyFundSummary): string {
  switch (ef.baselineSource) {
    case "historical_avg":
      return `Rata-rata ${ef.baselineMonthsCount} bulan terakhir`;
    case "monthly_budget":
      return "Acuan total anggaran bulanan";
    case "current_month":
      return "Acuan pengeluaran bulan berjalan";
    default:
      return "Belum ada catatan pengeluaran";
  }
}

export function EmergencyFundCard({
  token,
  emergencyFund,
  isBalanceHidden,
  onUnauthorized,
  onOpenWalletManager,
  onTargetUpdated,
}: EmergencyFundCardProps) {
  const [isEditingTarget, setIsEditingTarget] = useState(false);
  const [targetInput, setTargetInput] = useState(
    String(emergencyFund.targetMonths),
  );
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!isEditingTarget) {
      setTargetInput(String(emergencyFund.targetMonths));
    }
  }, [emergencyFund.targetMonths, isEditingTarget]);

  const mask = (value: string) => (isBalanceHidden ? "•••••••" : value);

  const handleSaveTarget = async (nextMonths: number) => {
    if (isSaving) return;
    if (!Number.isInteger(nextMonths) || nextMonths < 1 || nextMonths > 60) {
      setSaveError("Target harus angka antara 1 sampai 60 bulan.");
      return;
    }
    setIsSaving(true);
    setSaveError(null);
    try {
      await updateEmergencyFundTarget(token, nextMonths, onUnauthorized);
      setIsEditingTarget(false);
      onTargetUpdated();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setSaveError(
        toFriendlyErrorMessage(err, "Gagal menyimpan target dana darurat."),
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleSubmitCustomTarget = () => {
    const trimmed = targetInput.trim();
    if (!/^\d+$/.test(trimmed)) {
      setSaveError("Target harus angka bulat antara 1 sampai 60 bulan.");
      return;
    }
    void handleSaveTarget(Number.parseInt(trimmed, 10));
  };

  if (emergencyFund.emergencyWalletCount === 0) {
    return (
      <section
        data-testid="emergency-fund-card"
        aria-label="Dana Darurat dan Ketahanan"
        className="min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        <div className="flex items-center gap-2">
          <ShieldCheck
            className="h-4 w-4 shrink-0 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
            aria-hidden="true"
          />
          <h2 className="text-xs font-bold text-slate-700 dark:text-slate-200">
            Dana Darurat &amp; Ketahanan
          </h2>
        </div>

        <p className="mt-2.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
          Belum ada dompet yang ditandai sebagai Dana Darurat. Tandai rekening
          tabungan khusus agar saldo harianmu tetap rapi dan ketahanan bulanan
          otomatis terhitung.
        </p>

        <button
          type="button"
          onClick={onOpenWalletManager}
          className="mt-3.5 inline-flex min-h-[44px] touch-manipulation items-center gap-1.5 rounded-2xl bg-monetra-cobaltSoft px-3.5 py-2 text-xs font-bold text-monetra-cobaltStrong transition-colors hover:bg-blue-100 active:scale-95 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
        >
          <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Atur di Kelola Dompet</span>
        </button>
      </section>
    );
  }

  const isTargetReached =
    emergencyFund.runwayMonths !== null && emergencyFund.shortfallAmount === 0;

  return (
    <section
      data-testid="emergency-fund-card"
      aria-label="Dana Darurat dan Ketahanan"
      className="min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldCheck
            className="h-4 w-4 shrink-0 text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText"
            aria-hidden="true"
          />
          <h2 className="truncate text-xs font-bold text-slate-700 dark:text-slate-200">
            Dana Darurat &amp; Ketahanan
          </h2>
        </div>

        <button
          type="button"
          onClick={() => {
            setTargetInput(String(emergencyFund.targetMonths));
            setSaveError(null);
            setIsEditingTarget((v) => !v);
          }}
          className="inline-flex min-h-[34px] shrink-0 touch-manipulation items-center gap-1.5 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-1 text-[11px] font-bold text-slate-700 transition-colors hover:bg-slate-200/60 active:scale-95 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
          <span>Target {emergencyFund.targetMonths} bln</span>
        </button>
      </div>

      {/* Main Runway Headline */}
      <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <div
          data-testid="emergency-fund-runway-value"
          className="text-2xl font-extrabold tracking-tight tabular-nums text-slate-900 dark:text-slate-50"
        >
          {emergencyFund.runwayMonths !== null
            ? isBalanceHidden
              ? "••• bulan"
              : `${formatRunwayId(emergencyFund.runwayMonths)} bulan`
            : "Belum terhitung"}
        </div>
        <span className="shrink-0 text-xs font-bold tabular-nums text-monetra-cobaltStrong dark:text-monetra-cobaltDarkText">
          {emergencyFund.runwayMonths !== null
            ? isBalanceHidden
              ? "••% dari target"
              : `${emergencyFund.progressPercent}% dari target`
            : "Butuh data pengeluaran"}
        </span>
      </div>

      {/* Progress Bar */}
      <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-monetra-darkMuted">
        <div
          data-testid="emergency-fund-progress-bar"
          className={`h-full rounded-full transition-all duration-300 ${
            isTargetReached
              ? "bg-emerald-500"
              : emergencyFund.progressPercent >= 50
                ? "bg-monetra-cobalt dark:bg-monetra-cobaltDark"
                : "bg-amber-500"
          }`}
          style={{ width: `${Math.min(100, Math.max(0, emergencyFund.progressPercent))}%` }}
        />
      </div>

      {/* Inline Target Editor */}
      {isEditingTarget && (
        <div className="mt-3.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
          <div className="text-xs font-bold text-slate-800 dark:text-slate-100">
            Ubah Target Ketahanan (Bulan)
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {TARGET_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                disabled={isSaving}
                onClick={() => {
                  setTargetInput(String(preset));
                  void handleSaveTarget(preset);
                }}
                className={`min-h-[36px] touch-manipulation rounded-xl px-3 py-1.5 text-xs font-bold transition-colors ${
                  emergencyFund.targetMonths === preset
                    ? "bg-monetra-cobalt text-white dark:bg-monetra-cobaltDark"
                    : "border border-monetra-lightBorder bg-monetra-lightCard text-slate-700 hover:bg-slate-100 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-200 dark:hover:bg-slate-800"
                }`}
              >
                {preset} bulan
              </button>
            ))}
            <div className="ml-auto flex items-center gap-1.5">
              <input
                type="number"
                min={1}
                max={60}
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                aria-label="Target bulan custom"
                className="h-9 w-16 rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-2.5 py-1 text-xs font-bold tabular-nums text-slate-900 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-slate-100"
              />
              <button
                type="button"
                disabled={isSaving}
                onClick={handleSubmitCustomTarget}
                className="inline-flex min-h-[36px] touch-manipulation items-center gap-1 rounded-xl bg-monetra-cobalt px-3 py-1.5 text-xs font-bold text-white transition-colors hover:bg-monetra-cobaltStrong disabled:opacity-60 dark:bg-monetra-cobaltDark dark:hover:bg-blue-600"
              >
                {isSaving ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="h-3 w-3" aria-hidden="true" />
                )}
                <span>Simpan</span>
              </button>
            </div>
          </div>
          {saveError && (
            <p className="mt-2 text-xs font-medium text-rose-700 dark:text-rose-400">
              {saveError}
            </p>
          )}
        </div>
      )}

      {/* Breakdown Details */}
      <div className="mt-3.5 space-y-2 rounded-2xl border border-monetra-lightBorder/80 bg-monetra-lightMuted p-3.5 text-[11px] dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-slate-600 dark:text-slate-400">
            Total dana darurat ({emergencyFund.emergencyWalletNames.join(", ")})
          </span>
          <span className="shrink-0 font-bold tabular-nums text-slate-900 dark:text-slate-50">
            {mask(formatRupiah(emergencyFund.emergencyFundBalance))}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-slate-600 dark:text-slate-400">
            {getBaselineLabel(emergencyFund)}
          </span>
          <span className="shrink-0 font-bold tabular-nums text-slate-900 dark:text-slate-50">
            {emergencyFund.monthlyExpenseBaseline > 0
              ? mask(`${formatRupiah(emergencyFund.monthlyExpenseBaseline)}/bln`)
              : "-"}
          </span>
        </div>

        {emergencyFund.runwayMonths !== null && (
          <div className="flex items-center justify-between gap-2 border-t border-monetra-lightBorder pt-2.5 dark:border-monetra-darkBorder">
            {isTargetReached ? (
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                Target {emergencyFund.targetMonths} bulan sudah tercapai.
              </span>
            ) : (
              <>
                <span className="font-medium text-slate-600 dark:text-slate-400">
                  Kekurangan menuju target {emergencyFund.targetMonths} bulan
                </span>
                <span className="shrink-0 font-bold tabular-nums text-amber-800 dark:text-amber-300">
                  {mask(formatRupiah(emergencyFund.shortfallAmount))}
                </span>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
