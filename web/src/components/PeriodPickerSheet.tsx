import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, X } from "lucide-react";

interface PeriodPickerSheetProps {
  isOpen: boolean;
  mode: "month" | "calendar";
  selectedMonth: string; // YYYY-MM
  selectedDate?: string | null; // YYYY-MM-DD
  activeDaysInMonth?: number[];
  onLoadActiveDays?: (month: string) => Promise<number[]>;
  onSelectMonth: (month: string) => void;
  onSelectDate?: (date: string) => void;
  onClose: () => void;
}

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

const MONTHS_SHORT = [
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
];

const MONTHS_FULL = [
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
];

const WEEKDAYS_MON_FIRST = ["Sen", "Sel", "Rab", "Kam", "Jum", "Sab", "Min"];

function getNowWib(): { month: string; date: string; year: number } {
  const wib = new Date(Date.now() + WIB_OFFSET_MS);
  const year = wib.getUTCFullYear();
  const m = String(wib.getUTCMonth() + 1).padStart(2, "0");
  const d = String(wib.getUTCDate()).padStart(2, "0");
  return { month: `${year}-${m}`, date: `${year}-${m}-${d}`, year };
}

function shiftMonth(month: string, delta: number): string {
  const [yStr, mStr] = month.split("-");
  const d = new Date(
    Date.UTC(Number.parseInt(yStr, 10), Number.parseInt(mStr, 10) - 1 + delta, 1),
  );
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function PeriodPickerSheet({
  isOpen,
  mode,
  selectedMonth,
  selectedDate,
  activeDaysInMonth = [],
  onLoadActiveDays,
  onSelectMonth,
  onSelectDate,
  onClose,
}: PeriodPickerSheetProps) {
  const nowWib = useMemo(() => getNowWib(), []);
  const [view, setView] = useState<"calendar" | "months">(
    mode === "calendar" ? "calendar" : "months",
  );
  const [viewMonth, setViewMonth] = useState<string>(selectedMonth);
  const [viewYear, setViewYear] = useState<number>(() =>
    Number.parseInt(selectedMonth.split("-")[0], 10),
  );
  const [activeDays, setActiveDays] = useState<number[]>(activeDaysInMonth);

  useEffect(() => {
    if (!isOpen) return;
    setView(mode === "calendar" ? "calendar" : "months");
    const baseMonth = selectedDate ? selectedDate.slice(0, 7) : selectedMonth;
    setViewMonth(baseMonth);
    setViewYear(Number.parseInt(baseMonth.split("-")[0], 10));
    setActiveDays(activeDaysInMonth);
  }, [isOpen, mode, selectedMonth, selectedDate, activeDaysInMonth]);

  useEffect(() => {
    if (!isOpen || mode !== "calendar" || view !== "calendar") return;
    if (viewMonth === selectedMonth) {
      setActiveDays(activeDaysInMonth);
      return;
    }
    if (!onLoadActiveDays) {
      setActiveDays([]);
      return;
    }
    let cancelled = false;
    void onLoadActiveDays(viewMonth)
      .then((days) => {
        if (!cancelled) setActiveDays(days);
      })
      .catch(() => {
        if (!cancelled) setActiveDays([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, mode, view, viewMonth, selectedMonth, activeDaysInMonth, onLoadActiveDays]);

  if (!isOpen) return null;

  const activeDaySet = new Set(activeDays);
  const [vmYearStr, vmMonthStr] = viewMonth.split("-");
  const vmYear = Number.parseInt(vmYearStr, 10);
  const vmMonthIdx = Number.parseInt(vmMonthStr, 10) - 1;
  const monthFullLabel = `${MONTHS_FULL[vmMonthIdx] ?? vmMonthStr} ${vmYear}`;

  const daysInMonth = new Date(Date.UTC(vmYear, vmMonthIdx + 1, 0)).getUTCDate();
  const firstDayUtc = new Date(Date.UTC(vmYear, vmMonthIdx, 1)).getUTCDay();
  const leadingEmpty = (firstDayUtc + 6) % 7; // Monday = 0

  const canNextMonth = viewMonth < nowWib.month;
  const canNextYear = viewYear < nowWib.year;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 backdrop-blur-[1px] sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Pilih periode"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="safe-pb w-full max-w-[440px] rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        {/* Top Row */}
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-900 dark:text-slate-50">
            {view === "calendar" ? "Pilih Tanggal atau Bulan" : "Pilih Bulan & Tahun"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup"
            className="flex h-8 w-8 items-center justify-center rounded-full text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {view === "months" ? (
          <div className="mt-4">
            {/* Year Selector */}
            <div className="flex items-center justify-between rounded-2xl bg-[#F7F9FC] px-3 py-2 dark:bg-[#0B1120]">
              <button
                type="button"
                aria-label="Tahun sebelumnya"
                onClick={() => setViewYear((y) => y - 1)}
                className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-xl text-slate-600 hover:bg-white active:scale-95 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <span className="text-sm font-extrabold tabular-nums text-slate-900 dark:text-slate-50">
                {viewYear}
              </span>
              <button
                type="button"
                aria-label="Tahun berikutnya"
                disabled={!canNextYear}
                onClick={() => {
                  if (canNextYear) setViewYear((y) => y + 1);
                }}
                className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-xl text-slate-600 hover:bg-white active:scale-95 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* 3x4 Month Grid */}
            <div className="mt-3 grid grid-cols-3 gap-2">
              {MONTHS_SHORT.map((label, idx) => {
                const candidate = `${viewYear}-${String(idx + 1).padStart(2, "0")}`;
                const isFuture = candidate > nowWib.month;
                const isSelected = candidate === selectedMonth;
                const isCurrent = candidate === nowWib.month;

                return (
                  <button
                    key={candidate}
                    type="button"
                    disabled={isFuture}
                    onClick={() => {
                      if (mode === "calendar") {
                        setViewMonth(candidate);
                        setView("calendar");
                      } else {
                        onSelectMonth(candidate);
                        onClose();
                      }
                    }}
                    className={`touch-manipulation rounded-2xl py-2.5 text-xs font-bold transition-colors ${
                      isSelected
                        ? "bg-emerald-600 text-white shadow-sm dark:bg-emerald-500 dark:text-slate-950"
                        : isCurrent
                          ? "border border-emerald-500/60 bg-emerald-50/60 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                          : "border border-monetra-lightBorder bg-[#F7F9FC] text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-35 dark:border-monetra-darkBorder dark:bg-[#0B1120] dark:text-slate-200 dark:hover:bg-slate-800"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            <div className="mt-4 flex items-center gap-2">
              {mode === "calendar" && (
                <button
                  type="button"
                  onClick={() => setView("calendar")}
                  className="flex-1 rounded-2xl border border-monetra-lightBorder py-2.5 text-xs font-bold text-slate-700 dark:border-monetra-darkBorder dark:text-slate-200"
                >
                  Kembali ke Kalender
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  onSelectMonth(nowWib.month);
                  onClose();
                }}
                className="flex-1 rounded-2xl bg-emerald-50 py-2.5 text-xs font-bold text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300"
              >
                Bulan Ini
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-4">
            {/* Calendar Month Header */}
            <div className="flex items-center justify-between rounded-2xl bg-[#F7F9FC] px-2 py-1.5 dark:bg-[#0B1120]">
              <button
                type="button"
                aria-label="Bulan sebelumnya"
                onClick={() => setViewMonth((m) => shiftMonth(m, -1))}
                className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-xl text-slate-600 hover:bg-white active:scale-95 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => {
                  setViewYear(vmYear);
                  setView("months");
                }}
                className="inline-flex touch-manipulation items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-extrabold text-slate-900 hover:bg-white dark:text-slate-50 dark:hover:bg-slate-800"
              >
                <span>{monthFullLabel}</span>
                <ChevronDown className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
              </button>

              <button
                type="button"
                aria-label="Bulan berikutnya"
                disabled={!canNextMonth}
                onClick={() => {
                  if (canNextMonth) setViewMonth((m) => shiftMonth(m, 1));
                }}
                className="flex h-8 w-8 touch-manipulation items-center justify-center rounded-xl text-slate-600 hover:bg-white active:scale-95 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Weekday Header */}
            <div className="mt-3 grid grid-cols-7 text-center text-[11px] font-bold text-slate-400">
              {WEEKDAYS_MON_FIRST.map((wd) => (
                <div key={wd} className="py-1">
                  {wd}
                </div>
              ))}
            </div>

            {/* Day Grid */}
            <div className="grid grid-cols-7 gap-1">
              {Array.from({ length: leadingEmpty }).map((_, idx) => (
                <div key={`empty-${idx}`} className="h-10" />
              ))}
              {Array.from({ length: daysInMonth }).map((_, idx) => {
                const dayNum = idx + 1;
                const dateStr = `${viewMonth}-${String(dayNum).padStart(2, "0")}`;
                const isFuture = dateStr > nowWib.date;
                const isSelected = selectedDate === dateStr;
                const isToday = dateStr === nowWib.date;
                const hasTx = activeDaySet.has(dayNum);

                return (
                  <button
                    key={dateStr}
                    type="button"
                    disabled={isFuture}
                    onClick={() => {
                      onSelectDate?.(dateStr);
                      onClose();
                    }}
                    className={`relative flex h-10 touch-manipulation flex-col items-center justify-center rounded-xl text-xs font-semibold tabular-nums transition-colors ${
                      isSelected
                        ? "bg-emerald-600 font-bold text-white dark:bg-emerald-500 dark:text-slate-950"
                        : isToday
                          ? "border border-emerald-500/60 bg-emerald-50/50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                          : "text-slate-800 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30 dark:text-slate-100 dark:hover:bg-slate-800"
                    }`}
                  >
                    <span>{dayNum}</span>
                    {hasTx && (
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 h-1 w-1 rounded-full ${
                          isSelected ? "bg-white dark:bg-slate-950" : "bg-emerald-500"
                        }`}
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {/* Bottom Actions */}
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  onSelectMonth(viewMonth);
                  onClose();
                }}
                className="flex-1 rounded-2xl bg-monetra-emerald py-2.5 text-xs font-bold text-white shadow-sm shadow-emerald-500/20 active:scale-[0.98] dark:bg-monetra-emeraldDark"
              >
                Seluruh Bulan {MONTHS_FULL[vmMonthIdx] ?? vmMonthStr}
              </button>
              <button
                type="button"
                onClick={() => {
                  onSelectDate?.(nowWib.date);
                  onClose();
                }}
                className="rounded-2xl border border-monetra-lightBorder px-3.5 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:border-monetra-darkBorder dark:text-slate-200 dark:hover:bg-slate-800"
              >
                Hari Ini
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
