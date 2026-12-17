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
        className="flex h-full min-w-0 flex-col justify-between rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck
              className="h-4 w-4 shrink-0 text-[#52525B] dark:text-[#A1A1AA]"
              aria-hidden="true"
            />
            <h2 className="text-xs font-bold text-[#52525B] dark:text-[#A1A1AA]">
              Dana Darurat &amp; Ketahanan
            </h2>
          </div>

          <p className="mt-3 text-xs leading-relaxed text-[#63636E] dark:text-[#8A8A94]">
            Belum ada dompet yang ditandai sebagai Dana Darurat. Tandai rekening
            tabungan khusus agar saldo harianmu tetap rapi dan ketahanan bulanan
            otomatis terhitung.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenWalletManager}
          className="mt-4 inline-flex min-h-[44px] w-fit touch-manipulation items-center gap-2 rounded-full bg-[#0F0F12] px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-95 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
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
      className="flex h-full min-w-0 flex-col justify-between rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheck
              className="h-4 w-4 shrink-0 text-[#52525B] dark:text-[#A1A1AA]"
              aria-hidden="true"
            />
            <h2 className="truncate text-xs font-bold text-[#52525B] dark:text-[#A1A1AA]">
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
            className="inline-flex min-h-[34px] shrink-0 touch-manipulation items-center gap-1.5 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted px-3 py-1 text-[11px] font-bold text-[#0F0F12] transition-colors hover:bg-black/[0.06] active:scale-95 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:hover:bg-white/[0.1]"
          >
            <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
            <span>Target {emergencyFund.targetMonths} bln</span>
          </button>
        </div>

        {/* Main Runway Headline */}
        <div className="mt-3.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <div
            data-testid="emergency-fund-runway-value"
            className="text-2xl font-extrabold tracking-tight tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]"
          >
            {emergencyFund.runwayMonths !== null
              ? isBalanceHidden
                ? "••• bulan"
                : `${formatRunwayId(emergencyFund.runwayMonths)} bulan`
              : "Belum terhitung"}
          </div>
          <span className="shrink-0 text-xs font-bold tabular-nums text-[#52525B] dark:text-[#A1A1AA]">
            {emergencyFund.runwayMonths !== null
              ? isBalanceHidden
                ? "••% dari target"
                : `${emergencyFund.progressPercent}% dari target`
              : "Butuh data pengeluaran"}
          </span>
        </div>

        {/* Progress Bar */}
        <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-monetra-lightMuted dark:bg-monetra-darkMuted">
          <div
            data-testid="emergency-fund-progress-bar"
            className={`h-full rounded-full transition-all duration-300 ${
              isTargetReached
                ? "bg-emerald-500"
                : emergencyFund.progressPercent >= 50
                  ? "bg-[#0F0F12] dark:bg-[#FAFAFA]"
                  : "bg-amber-500"
            }`}
            style={{
              width: `${Math.min(100, Math.max(0, emergencyFund.progressPercent))}%`,
            }}
          />
        </div>

        {/* Inline Target Editor */}
        {isEditingTarget && (
          <div className="mt-3.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
            <div className="text-xs font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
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
                  className={`min-h-[36px] touch-manipulation rounded-full px-3 py-1.5 text-xs font-bold transition-colors ${
                    emergencyFund.targetMonths === preset
                      ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                      : "border border-monetra-lightBorder bg-monetra-lightCard text-[#0F0F12] hover:bg-black/[0.04] dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:hover:bg-white/[0.08]"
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
                  className="h-9 w-16 rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-2.5 py-1 text-xs font-bold tabular-nums text-[#0F0F12] focus:border-[#0F0F12] focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-[#FAFAFA] dark:focus:border-[#FAFAFA]"
                />
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={handleSubmitCustomTarget}
                  className="inline-flex min-h-[36px] touch-manipulation items-center gap-1 rounded-xl bg-[#0F0F12] px-3 py-1.5 text-xs font-bold text-white transition-colors hover:bg-[#27272A] disabled:opacity-50 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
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
      </div>

      {/* Hairline-divided breakdown */}
      <div className="mt-4 space-y-2 border-t border-monetra-lightBorder pt-3.5 text-[11px] dark:border-monetra-darkBorder">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate font-medium text-[#63636E] dark:text-[#8A8A94]">
            Total dana darurat ({emergencyFund.emergencyWalletNames.join(", ")})
          </span>
          <span className="shrink-0 font-bold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
            {mask(formatRupiah(emergencyFund.emergencyFundBalance))}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-[#63636E] dark:text-[#8A8A94]">
            {getBaselineLabel(emergencyFund)}
          </span>
          <span className="shrink-0 font-bold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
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
                <span className="font-medium text-[#63636E] dark:text-[#8A8A94]">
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
