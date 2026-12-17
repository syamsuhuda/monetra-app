import { useEffect, useState } from "react";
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
const EMPTY_ACTIVE_DAYS: number[] = [];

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
  activeDaysInMonth = EMPTY_ACTIVE_DAYS,
  onLoadActiveDays,
  onSelectMonth,
  onSelectDate,
  onClose,
}: PeriodPickerSheetProps) {
  const nowWib = getNowWib();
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
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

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
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Pilih periode"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="safe-pb animate-slide-up-fade w-full max-w-[440px] rounded-t-3xl border-t border-monetra-lightBorder bg-monetra-lightCard p-5 shadow-2xl sm:rounded-3xl sm:border dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15 sm:hidden dark:bg-white/20" />
        {/* Top Row */}
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold tracking-tight text-[#0F0F12] dark:text-[#FAFAFA]">
            {view === "calendar" ? "Pilih Tanggal atau Bulan" : "Pilih Bulan & Tahun"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup"
            className="flex h-11 w-11 touch-manipulation items-center justify-center rounded-full text-[#52525B] transition-colors hover:bg-monetra-lightMuted dark:text-[#A1A1AA] dark:hover:bg-monetra-darkMuted"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {view === "months" ? (
          <div className="mt-3.5">
            {/* Year Selector */}
            <div className="flex items-center justify-between rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-2.5 py-2 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
              <button
                type="button"
                aria-label="Tahun sebelumnya"
                onClick={() => setViewYear((y) => y - 1)}
                className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl text-[#0F0F12] transition-colors hover:bg-monetra-lightCard active:scale-95 dark:text-[#FAFAFA] dark:hover:bg-monetra-darkCard"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <span className="text-sm font-extrabold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
                {viewYear}
              </span>
              <button
                type="button"
                aria-label="Tahun berikutnya"
                disabled={!canNextYear}
                onClick={() => {
                  if (canNextYear) setViewYear((y) => y + 1);
                }}
                className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl text-[#0F0F12] transition-colors hover:bg-monetra-lightCard active:scale-95 disabled:opacity-30 dark:text-[#FAFAFA] dark:hover:bg-monetra-darkCard"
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
                    className={`min-h-[44px] touch-manipulation rounded-2xl py-2.5 text-xs font-bold transition-colors ${
                      isSelected
                        ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : isCurrent
                          ? "border border-[#0F0F12]/35 bg-monetra-lightMuted text-[#0F0F12] dark:border-[#FAFAFA]/35 dark:bg-monetra-darkMuted dark:text-[#FAFAFA]"
                          : "border border-monetra-lightBorder bg-monetra-lightMuted/60 text-[#0F0F12] hover:bg-monetra-lightMuted disabled:cursor-not-allowed disabled:opacity-35 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted/60 dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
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
                  className="min-h-[44px] flex-1 rounded-2xl border border-monetra-lightBorder py-2.5 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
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
                className="min-h-[44px] flex-1 rounded-2xl bg-monetra-lightMuted py-2.5 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-black/[0.08] dark:bg-monetra-darkMuted dark:text-[#FAFAFA] dark:hover:bg-white/[0.12]"
              >
                Bulan Ini
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-3.5">
            {/* Calendar Month Header */}
            <div className="flex items-center justify-between rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-2 py-1.5 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
              <button
                type="button"
                aria-label="Bulan sebelumnya"
                onClick={() => setViewMonth((m) => shiftMonth(m, -1))}
                className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl text-[#0F0F12] transition-colors hover:bg-monetra-lightCard active:scale-95 dark:text-[#FAFAFA] dark:hover:bg-monetra-darkCard"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => {
                  setViewYear(vmYear);
                  setView("months");
                }}
                className="inline-flex min-h-[40px] touch-manipulation items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-extrabold text-[#0F0F12] hover:bg-monetra-lightCard dark:text-[#FAFAFA] dark:hover:bg-monetra-darkCard"
              >
                <span>{monthFullLabel}</span>
                <ChevronDown className="h-3.5 w-3.5 text-[#63636E] dark:text-[#8A8A94]" aria-hidden="true" />
              </button>

              <button
                type="button"
                aria-label="Bulan berikutnya"
                disabled={!canNextMonth}
                onClick={() => {
                  if (canNextMonth) setViewMonth((m) => shiftMonth(m, 1));
                }}
                className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-xl text-[#0F0F12] transition-colors hover:bg-monetra-lightCard active:scale-95 disabled:opacity-30 dark:text-[#FAFAFA] dark:hover:bg-monetra-darkCard"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Weekday Header */}
            <div className="mt-3 grid grid-cols-7 text-center text-[11px] font-bold text-[#63636E] dark:text-[#8A8A94]">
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
                        ? "bg-[#0F0F12] font-bold text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                        : isToday
                          ? "border border-[#0F0F12]/40 bg-monetra-lightMuted text-[#0F0F12] dark:border-[#FAFAFA]/40 dark:bg-monetra-darkMuted dark:text-[#FAFAFA]"
                          : "text-[#0F0F12] hover:bg-monetra-lightMuted disabled:cursor-not-allowed disabled:opacity-30 dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
                    }`}
                  >
                    <span>{dayNum}</span>
                    {hasTx && (
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 h-1 w-1 rounded-full ${
                          isSelected
                            ? "bg-white dark:bg-[#09090B]"
                            : "bg-[#0F0F12] dark:bg-[#FAFAFA]"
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
                className="min-h-[44px] flex-1 rounded-2xl bg-[#0F0F12] py-2.5 text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-[0.98] dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
              >
                Seluruh Bulan {MONTHS_FULL[vmMonthIdx] ?? vmMonthStr}
              </button>
              <button
                type="button"
                onClick={() => {
                  onSelectDate?.(nowWib.date);
                  onClose();
                }}
                className="min-h-[44px] rounded-2xl border border-monetra-lightBorder px-3.5 py-2.5 text-xs font-bold text-[#0F0F12] transition-colors hover:bg-monetra-lightMuted dark:border-monetra-darkBorder dark:text-[#FAFAFA] dark:hover:bg-monetra-darkMuted"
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
