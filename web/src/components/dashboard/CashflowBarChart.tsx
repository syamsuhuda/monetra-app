import { useMemo } from "react";
import { BarChart3 } from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatCompactIdrAxis, formatRupiah } from "../../lib/currency";
import type {
  DashboardCashflowTrendPoint,
  DashboardTrendMode,
} from "../../types/chat";

export interface CashflowBarChartProps {
  data: DashboardCashflowTrendPoint[];
  trendMode: DashboardTrendMode;
  onTrendModeChange: (mode: DashboardTrendMode) => void;
  isLoading?: boolean;
  isBalanceHidden?: boolean;
  embedded?: boolean;
}

interface CustomTooltipPayloadItem {
  dataKey?: string;
  value?: number;
  payload?: DashboardCashflowTrendPoint;
}

function CashflowTooltip({
  active,
  payload,
  isBalanceHidden,
}: {
  active?: boolean;
  payload?: CustomTooltipPayloadItem[];
  isBalanceHidden?: boolean;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const point = payload[0]?.payload;
  if (!point) return null;

  const mask = (v: string) => (isBalanceHidden ? "•••••••" : v);
  const netPrefix = point.net > 0 ? "+" : "";

  return (
    <div className="rounded-2xl border border-monetra-lightBorder bg-white/95 px-3 py-2.5 text-xs shadow-lg backdrop-blur-sm dark:border-monetra-darkBorder dark:bg-slate-900/95">
      <div className="mb-1.5 font-bold text-slate-900 dark:text-slate-100">
        {point.label}
      </div>
      <div className="space-y-1 tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
            Pemasukan
          </span>
          <span className="font-bold text-emerald-700 dark:text-emerald-400">
            {mask(formatRupiah(point.income))}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
            <span className="h-2 w-2 rounded-full bg-rose-500" />
            Pengeluaran
          </span>
          <span className="font-bold text-rose-600 dark:text-rose-400">
            {mask(formatRupiah(point.expense))}
          </span>
        </div>
        <div className="mt-1 flex items-center justify-between gap-4 border-t border-slate-100 pt-1 dark:border-slate-800">
          <span className="text-slate-500 dark:text-slate-400">Selisih</span>
          <span
            className={`font-bold ${
              point.net < 0
                ? "text-rose-600 dark:text-rose-400"
                : "text-emerald-700 dark:text-emerald-400"
            }`}
          >
            {isBalanceHidden
              ? "•••••••"
              : `${netPrefix}${formatRupiah(point.net)}`}
          </span>
        </div>
      </div>
    </div>
  );
}

function formatXAxisTick(label: string, trendMode: DashboardTrendMode): string {
  if (trendMode === "7d") {
    // "Sen, 18 Nov" -> "18 Nov" so 7 ticks stay crisp on 360px screens
    const parts = label.split(",");
    return (parts[1] ?? label).trim();
  }
  return label;
}

export function CashflowBarChart({
  data,
  trendMode,
  onTrendModeChange,
  isLoading = false,
  isBalanceHidden = false,
  embedded = false,
}: CashflowBarChartProps) {
  const hasAnyValue = useMemo(
    () => data.some((d) => d.income > 0 || d.expense > 0),
    [data],
  );

  return (
    <section
      aria-label="Grafik Arus Kas"
      className={
        embedded
          ? "min-w-0"
          : "min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 shadow-sm dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      }
    >
      {/* Header + Range Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-bold text-slate-900 dark:text-slate-50">
            Tren Arus Kas
          </h2>
          <div className="mt-1 flex items-center gap-3 text-[11px] font-medium text-slate-500 dark:text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-emerald-500" />
              Masuk
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-rose-500" />
              Keluar
            </span>
          </div>
        </div>

        <div
          role="group"
          aria-label="Rentang grafik arus kas"
          className="inline-flex shrink-0 rounded-xl border border-monetra-lightBorder bg-[#F7F9FC] p-0.5 dark:border-monetra-darkBorder dark:bg-[#0B1120]"
        >
          <button
            type="button"
            aria-pressed={trendMode === "6m"}
            onClick={() => onTrendModeChange("6m")}
            className={`touch-manipulation rounded-lg px-2.5 py-1 text-[11px] font-bold transition-colors ${
              trendMode === "6m"
                ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-50"
                : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
          >
            6 Bulan
          </button>
          <button
            type="button"
            aria-pressed={trendMode === "7d"}
            onClick={() => onTrendModeChange("7d")}
            className={`touch-manipulation rounded-lg px-2.5 py-1 text-[11px] font-bold transition-colors ${
              trendMode === "7d"
                ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-50"
                : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
          >
            7 Hari
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="mt-3 min-w-0 w-full">
        {isLoading && data.length === 0 ? (
          <div
            data-testid="cashflow-chart-skeleton"
            className="h-[212px] w-full animate-pulse rounded-2xl bg-slate-100 dark:bg-slate-800/60"
          />
        ) : !hasAnyValue ? (
          <div className="flex h-[180px] flex-col items-center justify-center rounded-2xl border border-dashed border-monetra-lightBorder bg-[#F7F9FC] px-4 text-center dark:border-monetra-darkBorder dark:bg-[#0B1120]">
            <BarChart3
              className="h-6 w-6 text-slate-400 dark:text-slate-500"
              aria-hidden="true"
            />
            <p className="mt-2 text-xs font-medium text-slate-500 dark:text-slate-400">
              Belum ada data arus kas pada periode ini
            </p>
          </div>
        ) : (
          <div
            className={`min-w-0 w-full overflow-hidden transition-opacity duration-200 ${
              isLoading ? "opacity-60" : "opacity-100"
            }`}
            style={{ height: 212 }}
          >
            <ResponsiveContainer
              width="100%"
              height="100%"
              minWidth={0}
              initialDimension={{ width: 320, height: 212 }}
            >
              <BarChart
                data={data}
                margin={{ top: 8, right: 6, left: -8, bottom: 0 }}
                barGap={3}
                barCategoryGap="24%"
              >
                <CartesianGrid
                  vertical={false}
                  strokeDasharray="3 3"
                  stroke="#94A3B8"
                  strokeOpacity={0.22}
                />
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
                  interval={0}
                  tickFormatter={(val) =>
                    formatXAxisTick(String(val ?? ""), trendMode)
                  }
                  tick={{ fill: "#64748B", fontSize: 10, fontWeight: 600 }}
                  dy={4}
                />
                <YAxis
                  width={48}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={(val) =>
                    isBalanceHidden ? "•" : formatCompactIdrAxis(Number(val ?? 0))
                  }
                  tick={{ fill: "#64748B", fontSize: 10, fontWeight: 600 }}
                />
                <Tooltip
                  cursor={{ fill: "#94A3B8", fillOpacity: 0.1 }}
                  content={<CashflowTooltip isBalanceHidden={isBalanceHidden} />}
                />
                <Bar
                  dataKey="income"
                  name="Pemasukan"
                  fill="#10B981"
                  radius={[5, 5, 0, 0]}
                  maxBarSize={18}
                />
                <Bar
                  dataKey="expense"
                  name="Pengeluaran"
                  fill="#F43F5E"
                  radius={[5, 5, 0, 0]}
                  maxBarSize={18}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </section>
  );
}
