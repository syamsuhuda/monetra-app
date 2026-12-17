import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  FileSpreadsheet,
  FileText,
  Loader2,
  X,
} from "lucide-react";
import {
  ApiError,
  downloadCsvReport,
  fetchFinancialReportSnapshot,
  toFriendlyErrorMessage,
  triggerBlobDownload,
} from "../lib/api";

interface ExportCsvSheetProps {
  isOpen: boolean;
  onClose: () => void;
  token: string;
  onUnauthorized: () => void;
}

const MONTHS_SHORT_ID = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
] as const;

const MONTHS_FULL_ID = [
  "Januari",
  "Februari",
  "Maret",
  "April",
  "Mei",
  "Juni",
  "Juli",
  "Agustus",
  "September",
  "Oktober",
  "November",
  "Desember",
] as const;

type PeriodMode = "month" | "custom" | "all";

function getCurrentWibParts(): { year: number; month: number; ymd: string } {
  const wib = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const year = wib.getUTCFullYear();
  const month = wib.getUTCMonth() + 1;
  const day = wib.getUTCDate();
  return {
    year,
    month,
    ymd: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  };
}

export function ExportCsvSheet({
  isOpen,
  onClose,
  token,
  onUnauthorized,
}: ExportCsvSheetProps) {
  const currentWib = useMemo(() => getCurrentWibParts(), [isOpen]);

  const [periodMode, setPeriodMode] = useState<PeriodMode>("month");
  const [selectedYear, setSelectedYear] = useState<number>(currentWib.year);
  const [selectedMonth, setSelectedMonth] = useState<number>(currentWib.month);
  const [customFrom, setCustomFrom] = useState<string>(
    `${currentWib.year}-${String(currentWib.month).padStart(2, "0")}-01`,
  );
  const [customTo, setCustomTo] = useState<string>(currentWib.ymd);
  const [delimiter, setDelimiter] = useState<"comma" | "semicolon">("comma");
  const [activeAction, setActiveAction] = useState<"excel" | "csv" | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  const isBusy = activeAction !== null;

  useEffect(() => {
    if (isOpen) {
      const now = getCurrentWibParts();
      setSelectedYear(now.year);
      setSelectedMonth(now.month);
      setCustomFrom(`${now.year}-${String(now.month).padStart(2, "0")}-01`);
      setCustomTo(now.ymd);
      setFeedback(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isBusy) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, isBusy, onClose]);

  if (!isOpen) return null;

  const isFutureMonth = (y: number, m: number) =>
    y > currentWib.year || (y === currentWib.year && m > currentWib.month);

  const handleYearChange = (delta: number) => {
    const nextYear = Math.max(2000, Math.min(currentWib.year, selectedYear + delta));
    setSelectedYear(nextYear);
    if (nextYear === currentWib.year && selectedMonth > currentWib.month) {
      setSelectedMonth(currentWib.month);
    }
    setFeedback(null);
  };

  const monthString = `${selectedYear}-${String(selectedMonth).padStart(2, "0")}`;
  const periodHumanLabel =
    periodMode === "month"
      ? `${MONTHS_FULL_ID[selectedMonth - 1]} ${selectedYear}`
      : periodMode === "custom"
        ? `${customFrom} s.d. ${customTo}`
        : "Semua Waktu";

  const handleDownloadExcel = async () => {
    if (isBusy) return;
    if (periodMode === "custom") {
      if (!customFrom || !customTo) {
        setFeedback({
          kind: "error",
          text: "Pilih tanggal mulai dan tanggal akhir terlebih dahulu.",
        });
        return;
      }
      if (customFrom > customTo) {
        setFeedback({
          kind: "error",
          text: "Tanggal mulai tidak boleh lebih besar dari tanggal akhir.",
        });
        return;
      }
    }

    setActiveAction("excel");
    setFeedback(null);
    try {
      const periodParams =
        periodMode === "month"
          ? ({ mode: "month", month: monthString } as const)
          : periodMode === "custom"
            ? ({ mode: "custom", from: customFrom, to: customTo } as const)
            : ({ mode: "all" } as const);

      const [snapshot, builder] = await Promise.all([
        fetchFinancialReportSnapshot(token, periodParams, onUnauthorized),
        import("../lib/excelReportBuilder"),
      ]);

      const buffer = await builder.buildFinancialReportXlsxBuffer(snapshot);
      const fileName = builder.getExcelReportFileName(snapshot.metadata);
      const blob = new Blob([buffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      triggerBlobDownload(blob, fileName);

      setFeedback({
        kind: "success",
        text: `Laporan Excel (${periodHumanLabel}) siap! (${snapshot.summary.transactionCount} transaksi, 6 sheet)`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFeedback({
        kind: "error",
        text: toFriendlyErrorMessage(
          err,
          "Gagal menyiapkan laporan Excel. Periksa koneksi lalu coba lagi ya.",
        ),
      });
    } finally {
      setActiveAction(null);
    }
  };

  const handleDownloadCsv = async () => {
    if (isBusy) return;
    if (periodMode === "custom") {
      if (!customFrom || !customTo) {
        setFeedback({
          kind: "error",
          text: "Pilih tanggal mulai dan tanggal akhir terlebih dahulu.",
        });
        return;
      }
      if (customFrom > customTo) {
        setFeedback({
          kind: "error",
          text: "Tanggal mulai tidak boleh lebih besar dari tanggal akhir.",
        });
        return;
      }
    }
    setActiveAction("csv");
    setFeedback(null);
    try {
      const csvParams =
        periodMode === "month"
          ? { scope: "monthly" as const, period: monthString, delimiter }
          : periodMode === "custom"
            ? { scope: "custom" as const, from: customFrom, to: customTo, delimiter }
            : { scope: "all" as const, delimiter };

      const res = await downloadCsvReport(token, csvParams, onUnauthorized);
      const label =
        periodMode === "month"
          ? `${MONTHS_FULL_ID[selectedMonth - 1]} ${selectedYear}`
          : periodMode === "custom"
            ? `${customFrom} s.d. ${customTo}`
            : "Semua Riwayat";
      setFeedback({
        kind: "success",
        text:
          res.count > 0
            ? `CSV Transaksi (${label}) berhasil diunduh! (${res.count} catatan)`
            : `CSV Transaksi (${label}) berhasil diunduh! (Belum ada catatan pada periode ini)`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFeedback({
        kind: "error",
        text: toFriendlyErrorMessage(
          err,
          "Gagal mengunduh laporan CSV. Coba lagi ya.",
        ),
      });
    } finally {
      setActiveAction(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-csv-title"
        className="safe-pb animate-slide-up-fade max-h-[92dvh] w-full max-w-[440px] overflow-y-auto rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-zinc-300 sm:hidden dark:bg-zinc-700" />

        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]">
              <FileSpreadsheet className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="export-csv-title"
                className="text-base font-bold tracking-tight text-zinc-950 dark:text-zinc-50"
              >
                Unduh Laporan Keuangan
              </h2>
              <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                Laporan Excel 6 sheet atau CSV transaksi
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="Tutup unduh laporan"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted text-zinc-600 transition-colors hover:bg-zinc-200/70 active:scale-[0.96] disabled:opacity-40 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Period Mode Selector */}
        <div className="mt-4 grid grid-cols-3 gap-1 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
          {(
            [
              { id: "month", label: "Pilih Bulan" },
              { id: "custom", label: "Rentang Tgl" },
              { id: "all", label: "Semua Waktu" },
            ] as const
          ).map((item) => {
            const active = periodMode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                disabled={isBusy}
                onClick={() => {
                  setPeriodMode(item.id);
                  setFeedback(null);
                }}
                className={`min-h-[38px] touch-manipulation rounded-full px-2 text-xs font-bold transition-all ${
                  active
                    ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                    : "text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Period Detail Controls */}
        {periodMode === "month" && (
          <div className="mt-3 rounded-3xl border border-monetra-lightBorder bg-monetra-lightMuted p-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
            <div className="flex items-center justify-between">
              <button
                type="button"
                disabled={isBusy || selectedYear <= 2000}
                onClick={() => handleYearChange(-1)}
                aria-label="Tahun sebelumnya"
                className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl border border-monetra-lightBorder bg-monetra-lightCard text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-40 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <span className="text-sm font-bold tabular-nums text-zinc-950 dark:text-zinc-50">
                {selectedYear}
              </span>
              <button
                type="button"
                disabled={isBusy || selectedYear >= currentWib.year}
                onClick={() => handleYearChange(1)}
                aria-label="Tahun berikutnya"
                className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl border border-monetra-lightBorder bg-monetra-lightCard text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-40 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-3 grid grid-cols-4 gap-1.5">
              {MONTHS_SHORT_ID.map((label, idx) => {
                const mNum = idx + 1;
                const disabled = isFutureMonth(selectedYear, mNum) || isBusy;
                const active = selectedMonth === mNum;
                return (
                  <button
                    key={label}
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      setSelectedMonth(mNum);
                      setFeedback(null);
                    }}
                    className={`min-h-[40px] touch-manipulation rounded-xl text-xs font-bold transition-all ${
                      active
                        ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : disabled
                          ? "cursor-not-allowed text-zinc-300 dark:text-zinc-700"
                          : "border border-monetra-lightBorder bg-monetra-lightCard text-zinc-700 hover:border-zinc-900 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-200 dark:hover:border-zinc-200"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {periodMode === "custom" && (
          <div className="mt-3 grid grid-cols-1 gap-2.5 rounded-3xl border border-monetra-lightBorder bg-monetra-lightMuted p-3.5 sm:grid-cols-2 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
            <label className="block">
              <span className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                Dari Tanggal (WIB)
              </span>
              <input
                type="date"
                value={customFrom}
                max={currentWib.ymd}
                disabled={isBusy}
                onChange={(e) => {
                  setCustomFrom(e.target.value);
                  setFeedback(null);
                }}
                className="h-11 w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-2.5 text-xs font-semibold tabular-nums text-zinc-900 focus:border-[#0F0F12] focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-100 dark:focus:border-[#FAFAFA]"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                Sampai Tanggal (WIB)
              </span>
              <input
                type="date"
                value={customTo}
                max={currentWib.ymd}
                disabled={isBusy}
                onChange={(e) => {
                  setCustomTo(e.target.value);
                  setFeedback(null);
                }}
                className="h-11 w-full rounded-xl border border-monetra-lightBorder bg-monetra-lightCard px-2.5 text-xs font-semibold tabular-nums text-zinc-900 focus:border-[#0F0F12] focus:outline-none dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-100 dark:focus:border-[#FAFAFA]"
              />
            </label>
          </div>
        )}

        {periodMode === "all" && (
          <div className="mt-3 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-3 text-xs leading-relaxed text-zinc-700 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-zinc-300">
            Mencakup seluruh riwayat keuangan aktif dari transaksi pertama hingga hari ini (maks. 25.000 catatan).
          </div>
        )}

        {/* Feedback */}
        {feedback && (
          <div
            role="status"
            className={`mt-3 flex items-center gap-2 rounded-2xl border px-3.5 py-2.5 text-xs font-medium ${
              feedback.kind === "success"
                ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-200"
                : "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300"
            }`}
          >
            {feedback.kind === "success" && (
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}

        {/* Primary Action: Excel (.xlsx) */}
        <div className="mt-4">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleDownloadExcel()}
            className="flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#0F0F12] px-4 text-sm font-bold text-white transition-opacity hover:opacity-90 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#FAFAFA] dark:text-[#09090B]"
          >
            {activeAction === "excel" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>Menyiapkan laporan Excel...</span>
              </>
            ) : (
              <>
                <Download className="h-4 w-4" aria-hidden="true" />
                <span>Unduh Laporan Excel (.xlsx)</span>
              </>
            )}
          </button>
          <p className="mt-1.5 text-center text-[11px] text-zinc-500 dark:text-zinc-400">
            6 sheet rapi: Ringkasan, Dompet, Transaksi, Utang/Piutang, Anggaran &amp; Audit
          </p>
        </div>

        {/* Secondary Action: CSV Transaksi */}
        <div className="mt-4 rounded-3xl border border-monetra-lightBorder bg-monetra-lightMuted p-3.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold text-zinc-600 dark:text-zinc-300">
              Alternatif Ringan (CSV)
            </span>
            <div className="flex items-center gap-1 rounded-full border border-monetra-lightBorder bg-monetra-lightCard p-0.5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
              {(
                [
                  { id: "comma", label: "Koma (,)" },
                  { id: "semicolon", label: "Excel (;)" },
                ] as const
              ).map((opt) => {
                const active = delimiter === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={isBusy}
                    onClick={() => setDelimiter(opt.id)}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition-colors ${
                      active
                        ? "bg-[#0F0F12] text-white shadow-sm dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleDownloadCsv()}
            className="flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-4 text-xs font-bold text-zinc-800 transition-colors hover:bg-zinc-100 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-monetra-darkBorder dark:bg-monetra-darkCard dark:text-zinc-100 dark:hover:bg-zinc-800"
          >
            {activeAction === "csv" ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                <span>Menyiapkan CSV...</span>
              </>
            ) : (
              <>
                <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Unduh CSV Transaksi (.csv)</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
