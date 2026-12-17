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
  controlledMode?: DonutMode;
  onModeChange?: (mode: DonutMode) => void;
  hideModeToggle?: boolean;
}

const SLICE_PALETTE = [
  "#71717A", // Graphite Zinc
  "#10B981", // Calm Emerald
  "#F59E0B", // Warm Amber
  "#F43F5E", // Muted Rose
  "#8B5CF6", // Soft Violet
] as const;

const OTHERS_COLOR = "#A1A1AA"; // Mist Zinc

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
    <div className="rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard px-3.5 py-2 text-xs shadow-lg dark:border-monetra-darkBorder dark:bg-monetra-darkCard">
      <div className="flex items-center gap-1.5 font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: slice.color }}
        />
        <span>{slice.name}</span>
      </div>
      <div className="mt-1 tabular-nums text-[#52525B] dark:text-[#A1A1AA]">
        <span className="font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
          {isBalanceHidden ? "•••••••" : formatRupiah(slice.amount)}
        </span>{" "}
        <span>({formatPercentId(slice.percent)})</span>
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
  controlledMode,
  onModeChange,
  hideModeToggle = false,
}: BreakdownDonutChartProps) {
  const [internalMode, setInternalMode] = useState<DonutMode>("expense");
  const mode = controlledMode ?? internalMode;
  const setMode = (nextMode: DonutMode) => {
    setInternalMode(nextMode);
    onModeChange?.(nextMode);
  };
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
          ? "flex h-full min-w-0 flex-col"
          : "flex h-full min-w-0 flex-col rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-5 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
      }
    >
      {/* Header + Mode Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
          {mode === "expense" ? "Proporsi Pengeluaran" : "Distribusi Dompet"}
        </h2>

        {!hideModeToggle && (
          <div
            role="group"
            aria-label="Mode grafik lingkaran"
            className="inline-flex shrink-0 rounded-full border border-monetra-lightBorder bg-monetra-lightMuted p-1 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted"
          >
            <button
              type="button"
              aria-pressed={mode === "expense"}
              onClick={() => {
                setMode("expense");
                setSelectedId(null);
              }}
              className={`min-h-[32px] touch-manipulation rounded-full px-3 py-1 text-[11px] font-bold transition-colors ${
                mode === "expense"
                  ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                  : "text-[#52525B] hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:text-[#FAFAFA]"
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
              className={`min-h-[32px] touch-manipulation rounded-full px-3 py-1 text-[11px] font-bold transition-colors ${
                mode === "wallet"
                  ? "bg-[#0F0F12] text-white dark:bg-[#FAFAFA] dark:text-[#09090B]"
                  : "text-[#52525B] hover:text-[#0F0F12] dark:text-[#A1A1AA] dark:hover:text-[#FAFAFA]"
              }`}
            >
              Saldo Dompet
            </button>
          </div>
        )}
      </div>

      {/* Body */}
      <div className="mt-4 min-w-0 flex-1 w-full">
        {isLoading && slices.length === 0 ? (
          <div
            data-testid="donut-chart-skeleton"
            className="h-[220px] w-full animate-pulse rounded-2xl bg-monetra-lightMuted dark:bg-monetra-darkMuted"
          />
        ) : slices.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-monetra-lightBorder bg-monetra-lightMuted px-4 py-7 text-center dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
            <PieChartIcon
              className="h-6 w-6 text-[#63636E] dark:text-[#8A8A94]"
              aria-hidden="true"
            />
            <p className="mt-2 text-xs font-medium text-[#52525B] dark:text-[#A1A1AA]">
              {mode === "expense"
                ? `Belum ada pengeluaran tercatat${monthLabel ? ` di ${monthLabel}` : ""}.`
                : "Belum ada dompet dengan saldo positif."}
            </p>
            {mode === "expense" && onGoToChatWithPrompt && (
              <button
                type="button"
                onClick={() => onGoToChatWithPrompt("Kopi 20rb")}
                className="mt-3 inline-flex min-h-[40px] touch-manipulation items-center rounded-full bg-[#0F0F12] px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-[#27272A] active:scale-95 dark:bg-[#FAFAFA] dark:text-[#09090B] dark:hover:bg-[#E4E4E7]"
              >
                Catat di Chat
              </button>
            )}
          </div>
        ) : (
          <div
            className={`flex min-w-0 flex-col gap-3.5 transition-opacity duration-200 ${
              isLoading ? "opacity-60" : "opacity-100"
            }`}
          >
            {/* Donut Visual with Center Summary */}
            <div
              className="relative mx-auto w-full max-w-[220px]"
              style={{ height: 184 }}
            >
              <ResponsiveContainer
                width="100%"
                height="100%"
                minWidth={0}
                initialDimension={{ width: 220, height: 184 }}
              >
                <PieChart>
                  <Pie
                    data={slices}
                    dataKey="amount"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={58}
                    outerRadius={80}
                    paddingAngle={2.5}
                    cornerRadius={5}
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
                          fillOpacity={isDimmed ? 0.28 : 1}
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
                <span className="max-w-[104px] truncate text-[11px] font-semibold text-[#63636E] dark:text-[#8A8A94]">
                  {activeSlice
                    ? activeSlice.name
                    : mode === "expense"
                      ? "Total Keluar"
                      : "Saldo Positif"}
                </span>
                <span className="mt-0.5 max-w-[114px] truncate text-xs font-extrabold tabular-nums text-[#0F0F12] dark:text-[#FAFAFA]">
                  {mask(
                    formatRupiah(activeSlice ? activeSlice.amount : totalValue),
                  )}
                </span>
                {activeSlice && (
                  <span className="text-[11px] font-bold tabular-nums text-[#52525B] dark:text-[#A1A1AA]">
                    {formatPercentId(activeSlice.percent)}
                  </span>
                )}
              </div>
            </div>

            {/* Interactive Legend */}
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
                    className={`flex min-h-[40px] w-full min-w-0 touch-manipulation items-center justify-between gap-2 rounded-2xl border px-3.5 py-2 text-left text-xs transition-colors ${
                      isSelected
                        ? "border-[#0F0F12] bg-monetra-lightMuted dark:border-[#FAFAFA] dark:bg-monetra-darkMuted"
                        : "border-transparent bg-monetra-lightMuted/70 hover:bg-monetra-lightMuted dark:bg-monetra-darkMuted/70 dark:hover:bg-monetra-darkMuted"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: slice.color }}
                        aria-hidden="true"
                      />
                      <span className="truncate font-semibold text-[#0F0F12] dark:text-[#FAFAFA]">
                        {slice.name}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 tabular-nums">
                      <span className="text-[11px] font-semibold text-[#63636E] dark:text-[#8A8A94]">
                        {formatPercentId(slice.percent)}
                      </span>
                      <span className="font-bold text-[#0F0F12] dark:text-[#FAFAFA]">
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
