import { useEffect, useMemo, useState } from "react";
import { PieChart as PieChartIcon } from "lucide-react";
import {
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
} from "recharts";
import { formatPercentId, formatRupiah } from "../../lib/currency";
import type { DashboardAnalyticsResponse } from "../../types/chat";

export type DonutMode = "expense" | "wallet";

export interface DonutSliceItem {
  id: string;
  name: string;
  amount: number;
  percent: number;
  color: string;
  transactionCount?: number;
}

export interface BreakdownDonutChartProps {
  expenseByCategory: DashboardAnalyticsResponse["expenseByCategory"];
  balanceByWallet: DashboardAnalyticsResponse["balanceByWallet"];
  monthLabel?: string;
  isLoading?: boolean;
  isBalanceHidden?: boolean;
  onGoToChatWithPrompt?: (prompt: string) => void;
  embedded?: boolean;
}

const SLICE_PALETTE = [
  "#10B981", // Emerald
  "#3B82F6", // Blue
  "#F59E0B", // Amber
  "#8B5CF6", // Violet
  "#F43F5E", // Rose
] as const;

const OTHERS_COLOR = "#64748B"; // Slate

/**
 * Deterministically groups items into at most Top 5 largest segments + 1 "Lainnya" segment.
 * Prevents duplicate "Lainnya" rows if "Lainnya" is already among the top items.
 */
export function groupTopFiveWithOthers(
  items: Array<{
    id: string;
    name: string;
    amount: number;
    percent: number;
    transactionCount?: number;
  }>,
  totalAmount: number,
): DonutSliceItem[] {
  const positive = items
    .filter((it) => it.amount > 0)
    .sort((a, b) => b.amount - a.amount);

  if (positive.length === 0) return [];

  if (positive.length <= 5) {
    return positive.map((item, idx) => ({
      ...item,
      color:
        item.name.toLowerCase() === "lainnya"
          ? OTHERS_COLOR
          : SLICE_PALETTE[idx % SLICE_PALETTE.length],
    }));
  }

  const topFive = positive.slice(0, 5);
  const rest = positive.slice(5);
  const restAmount = rest.reduce((s, r) => s + r.amount, 0);
  const restTxCount = rest.reduce((s, r) => s + (r.transactionCount ?? 0), 0);

  const existingOthersIdx = topFive.findIndex(
    (it) => it.name.trim().toLowerCase() === "lainnya",
  );

  const combinedTop = topFive.map((it) => ({ ...it }));
  if (existingOthersIdx >= 0) {
    const mergedAmount = combinedTop[existingOthersIdx].amount + restAmount;
    combinedTop[existingOthersIdx] = {
      ...combinedTop[existingOthersIdx],
      amount: mergedAmount,
      percent:
        totalAmount > 0
          ? Math.round((mergedAmount / totalAmount) * 1000) / 10
          : 0,
      transactionCount:
        (combinedTop[existingOthersIdx].transactionCount ?? 0) + restTxCount,
    };
    return combinedTop.map((item, idx) => ({
      ...item,
      color:
        idx === existingOthersIdx
          ? OTHERS_COLOR
          : SLICE_PALETTE[idx % SLICE_PALETTE.length],
    }));
  }

  const slices: DonutSliceItem[] = combinedTop.map((item, idx) => ({
    ...item,
    color: SLICE_PALETTE[idx % SLICE_PALETTE.length],
  }));

  slices.push({
    id: "__others__",
    name: "Lainnya",
    amount: restAmount,
    percent:
      totalAmount > 0 ? Math.round((restAmount / totalAmount) * 1000) / 10 : 0,
    color: OTHERS_COLOR,
    transactionCount: restTxCount > 0 ? restTxCount : undefined,
  });

  return slices;
}

function DonutTooltip({
  active,
  payload,
  isBalanceHidden,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DonutSliceItem }>;
  isBalanceHidden?: boolean;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const slice = payload[0]?.payload;
  if (!slice) return null;

  return (
    <div className="rounded-2xl border border-monetra-lightBorder bg-white/95 px-3 py-2 text-xs shadow-lg backdrop-blur-sm dark:border-monetra-darkBorder dark:bg-slate-900/95">
      <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-slate-100">
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: slice.color }}
        />
        <span>{slice.name}</span>
      </div>
      <div className="mt-1 tabular-nums text-slate-700 dark:text-slate-200">
        <span className="font-bold">
          {isBalanceHidden ? "•••••••" : formatRupiah(slice.amount)}
        </span>{" "}
        <span className="text-slate-400">({formatPercentId(slice.percent)})</span>
      </div>
    </div>
  );
}

export function BreakdownDonutChart({
  expenseByCategory,
  balanceByWallet,
  monthLabel,
  isLoading = false,
  isBalanceHidden = false,
  onGoToChatWithPrompt,
  embedded = false,
}: BreakdownDonutChartProps) {
  const [mode, setMode] = useState<DonutMode>("expense");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const slices = useMemo<DonutSliceItem[]>(() => {
    if (mode === "wallet") {
      return groupTopFiveWithOthers(
        balanceByWallet.items.map((w) => ({
          id: w.walletId,
          name: w.walletName,
          amount: w.balance,
          percent: w.percent,
        })),
        balanceByWallet.totalPositiveBalance,
      );
    }
    return groupTopFiveWithOthers(
      expenseByCategory.items.map((c) => ({
        id: c.categoryId,
        name: c.categoryName,
        amount: c.amount,
        percent: c.percent,
        transactionCount: c.transactionCount,
      })),
      expenseByCategory.totalExpense,
    );
  }, [mode, expenseByCategory, balanceByWallet]);

  // Reset active selection when mode or data slices change
  useEffect(() => {
    if (selectedId && !slices.some((s) => s.id === selectedId)) {
      setSelectedId(null);
    }
  }, [slices, selectedId]);

  const activeSlice = useMemo(
    () => slices.find((s) => s.id === selectedId) ?? null,
    [slices, selectedId],
  );

  const totalValue =
    mode === "wallet"
      ? balanceByWallet.totalPositiveBalance
      : expenseByCategory.totalExpense;

  const mask = (v: string) => (isBalanceHidden ? "•••••••" : v);

  return (
    <section
      aria-label="Grafik Proporsi Keuangan"
      className={
        embedded
          ? "min-w-0"
          : "min-w-0 rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 shadow-sm dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      }
    >
      {/* Header + Mode Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-slate-900 dark:text-slate-50">
          {mode === "expense" ? "Proporsi Pengeluaran" : "Distribusi Dompet"}
        </h2>

        <div
          role="group"
          aria-label="Mode grafik lingkaran"
          className="inline-flex shrink-0 rounded-xl border border-monetra-lightBorder bg-[#F7F9FC] p-0.5 dark:border-monetra-darkBorder dark:bg-[#0B1120]"
        >
          <button
            type="button"
            aria-pressed={mode === "expense"}
            onClick={() => {
              setMode("expense");
              setSelectedId(null);
            }}
            className={`touch-manipulation rounded-lg px-2.5 py-1 text-[11px] font-bold transition-colors ${
              mode === "expense"
                ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-50"
                : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
          >
            Pengeluaran
          </button>
          <button
            type="button"
            aria-pressed={mode === "wallet"}
            onClick={() => {
              setMode("wallet");
              setSelectedId(null);
            }}
            className={`touch-manipulation rounded-lg px-2.5 py-1 text-[11px] font-bold transition-colors ${
              mode === "wallet"
                ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-50"
                : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
          >
            Saldo Dompet
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="mt-3 min-w-0 w-full">
        {isLoading && slices.length === 0 ? (
          <div
            data-testid="donut-chart-skeleton"
            className="h-[220px] w-full animate-pulse rounded-2xl bg-slate-100 dark:bg-slate-800/60"
          />
        ) : slices.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-monetra-lightBorder bg-[#F7F9FC] px-4 py-6 text-center dark:border-monetra-darkBorder dark:bg-[#0B1120]">
            <PieChartIcon
              className="h-6 w-6 text-slate-400 dark:text-slate-500"
              aria-hidden="true"
            />
            <p className="mt-2 text-xs font-medium text-slate-500 dark:text-slate-400">
              {mode === "expense"
                ? `Belum ada pengeluaran tercatat${monthLabel ? ` di ${monthLabel}` : ""}.`
                : "Belum ada dompet dengan saldo positif."}
            </p>
            {mode === "expense" && onGoToChatWithPrompt && (
              <button
                type="button"
                onClick={() => onGoToChatWithPrompt("Kopi 20rb")}
                className="mt-3 inline-flex rounded-xl bg-monetra-emerald px-3.5 py-2 text-xs font-bold text-white dark:bg-monetra-emeraldDark"
              >
                Catat di Chat
              </button>
            )}
          </div>
        ) : (
          <div
            className={`flex min-w-0 flex-col gap-3 transition-opacity duration-200 ${
              isLoading ? "opacity-60" : "opacity-100"
            }`}
          >
            {/* Donut Visual with Center Summary */}
            <div
              className="relative mx-auto w-full max-w-[230px]"
              style={{ height: 190 }}
            >
              <ResponsiveContainer
                width="100%"
                height="100%"
                minWidth={0}
                initialDimension={{ width: 220, height: 190 }}
              >
                <PieChart>
                  <Pie
                    data={slices}
                    dataKey="amount"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={58}
                    outerRadius={82}
                    paddingAngle={2}
                    cornerRadius={4}
                    stroke="none"
                    onClick={(_data, idx) => {
                      const clicked = slices[idx];
                      if (!clicked) return;
                      setSelectedId((prev) =>
                        prev === clicked.id ? null : clicked.id,
                      );
                    }}
                  >
                    {slices.map((slice) => {
                      const isDimmed =
                        selectedId !== null && selectedId !== slice.id;
                      return (
                        <Cell
                          key={slice.id}
                          fill={slice.color}
                          fillOpacity={isDimmed ? 0.35 : 1}
                          className="cursor-pointer outline-none"
                        />
                      );
                    })}
                  </Pie>
                  <Tooltip
                    content={<DonutTooltip isBalanceHidden={isBalanceHidden} />}
                  />
                </PieChart>
              </ResponsiveContainer>

              {/* Center Metric Label */}
              <div
                data-testid="donut-center-label"
                className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-4 text-center"
              >
                <span className="max-w-[104px] truncate text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                  {activeSlice
                    ? activeSlice.name
                    : mode === "expense"
                      ? "Total Keluar"
                      : "Saldo Positif"}
                </span>
                <span className="mt-0.5 max-w-[112px] truncate text-xs font-extrabold tabular-nums text-slate-900 dark:text-slate-50">
                  {mask(
                    formatRupiah(activeSlice ? activeSlice.amount : totalValue),
                  )}
                </span>
                {activeSlice && (
                  <span className="text-[10px] font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatPercentId(activeSlice.percent)}
                  </span>
                )}
              </div>
            </div>

            {/* Interactive Mobile-Friendly Legend */}
            <div className="space-y-1.5" role="list" aria-label="Legenda proporsi">
              {slices.map((slice) => {
                const isSelected = selectedId === slice.id;
                return (
                  <button
                    key={slice.id}
                    type="button"
                    role="listitem"
                    aria-pressed={isSelected}
                    onClick={() =>
                      setSelectedId((prev) =>
                        prev === slice.id ? null : slice.id,
                      )
                    }
                    className={`flex w-full min-w-0 touch-manipulation items-center justify-between gap-2 rounded-2xl border px-3 py-2 text-left text-xs transition-colors ${
                      isSelected
                        ? "border-emerald-400 bg-emerald-50/70 dark:border-emerald-600 dark:bg-emerald-950/40"
                        : "border-transparent bg-[#F7F9FC] hover:bg-slate-100/80 dark:bg-[#0B1120] dark:hover:bg-slate-800/60"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: slice.color }}
                        aria-hidden="true"
                      />
                      <span className="truncate font-semibold text-slate-800 dark:text-slate-100">
                        {slice.name}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 tabular-nums">
                      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        {formatPercentId(slice.percent)}
                      </span>
                      <span className="font-bold text-slate-900 dark:text-slate-100">
                        {mask(formatRupiah(slice.amount))}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
