import { useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Scale,
  XCircle,
} from "lucide-react";
import {
  ApiError,
  submitReconciliation,
  toFriendlyErrorMessage,
} from "../../lib/api";
import { formatRupiah } from "../../lib/currency";
import type {
  ReconciliationPreviewPayload,
  ReconciliationResolutionType,
} from "../../types/chat";
import { generateIdempotencyKey } from "../../utils/idempotency";

export interface ChatReconciliationCardProps {
  preview: ReconciliationPreviewPayload;
  token: string;
  onUnauthorized: () => void;
  onReconciled: () => void;
}

export function ChatReconciliationCard({
  preview,
  token,
  onUnauthorized,
  onReconciled,
}: ChatReconciliationCardProps) {
  const [status, setStatus] = useState<"pending" | "confirmed" | "cancelled">(
    "pending",
  );
  const [confirmedText, setConfirmedText] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showRecent, setShowRecent] = useState<boolean>(false);
  const idempKeyRef = useRef<string>(generateIdempotencyKey());
  const lastResolutionTypeRef = useRef<ReconciliationResolutionType | null>(null);
  const isSubmittingRef = useRef<boolean>(false);

  const handleConfirm = async (resolutionType: ReconciliationResolutionType) => {
    if (isSubmittingRef.current || isSubmitting || status !== "pending") return;
    if (
      lastResolutionTypeRef.current !== null &&
      lastResolutionTypeRef.current !== resolutionType
    ) {
      idempKeyRef.current = generateIdempotencyKey();
    }
    lastResolutionTypeRef.current = resolutionType;

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await submitReconciliation(
        token,
        {
          accountId: preview.accountId,
          actualBalance: preview.actualBalance,
          resolutionType,
          note: preview.note ?? null,
          idempotencyKey: idempKeyRef.current,
          expectedRecordedBalance: preview.recordedBalance,
        },
        onUnauthorized,
      );
      setStatus("confirmed");
      setConfirmedText(
        res.delta === 0
          ? `Saldo ${preview.accountName} ditandai sudah cocok (${formatRupiah(res.actualBalance)}).`
          : `Saldo ${preview.accountName} berhasil dicocokkan menjadi ${formatRupiah(res.actualBalance)}.`,
      );
      onReconciled();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      if (
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.code !== "REQUEST_IN_PROGRESS"
      ) {
        idempKeyRef.current = generateIdempotencyKey();
      }
      if (
        err instanceof ApiError &&
        (err.code === "STALE_WALLET_BALANCE" ||
          ([400, 404, 409, 422].includes(err.status) &&
            err.code !== "REQUEST_IN_PROGRESS" &&
            err.code !== "DUPLICATE_TRANSACTION_DETECTED"))
      ) {
        onReconciled();
      }
      setErrorMsg(
        toFriendlyErrorMessage(err, "Gagal menyimpan rekonsiliasi saldo."),
      );
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const signedDelta =
    preview.delta === 0
      ? "Rp0 (Cocok!)"
      : preview.delta > 0
        ? `+${formatRupiah(preview.delta)}`
        : `-${formatRupiah(Math.abs(preview.delta))}`;

  if (status === "confirmed") {
    return (
      <div
        data-testid="chat-reconcile-confirmed"
        className="mt-2 ml-9 flex max-w-[90%] items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-semibold text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-200"
      >
        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{confirmedText}</span>
      </div>
    );
  }

  if (status === "cancelled") {
    return (
      <div
        data-testid="chat-reconcile-cancelled"
        className="mt-2 ml-9 flex max-w-[90%] items-center gap-2 rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400"
      >
        <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>Rekonsiliasi saldo {preview.accountName} dibatalkan.</span>
      </div>
    );
  }

  return (
    <div
      data-testid="chat-reconcile-card"
      className="mt-2 ml-9 w-full max-w-[calc(100%-2.5rem)] rounded-2xl border border-monetra-lightBorder bg-monetra-lightCard p-3.5 shadow-sm dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
    >
      {/* Header */}
      <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-slate-100">
        <Scale
          className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
          aria-hidden="true"
        />
        <span>Konfirmasi Cocokkan Saldo · {preview.accountName}</span>
      </div>

      {/* Balance Comparison */}
      <div className="mt-2.5 space-y-1 rounded-xl bg-[#F7F9FC] p-2.5 text-xs tabular-nums dark:bg-[#0B1120]">
        <div className="flex items-center justify-between">
          <span className="text-slate-500 dark:text-slate-400">
            Saldo Monetra
          </span>
          <span className="font-semibold text-slate-700 dark:text-slate-200">
            {formatRupiah(preview.recordedBalance)}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-slate-500 dark:text-slate-400">Saldo Nyata</span>
          <span className="font-extrabold text-slate-900 dark:text-slate-50">
            {formatRupiah(preview.actualBalance)}
          </span>
        </div>
        <div className="flex items-center justify-between border-t border-slate-200/80 pt-1 dark:border-slate-800">
          <span className="text-slate-500 dark:text-slate-400">Selisih</span>
          <span
            className={`font-extrabold ${
              preview.delta === 0
                ? "text-emerald-600 dark:text-emerald-400"
                : preview.delta > 0
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-rose-600 dark:text-rose-400"
            }`}
          >
            {signedDelta}
          </span>
        </div>
      </div>

      {/* Collapsible Recent Transactions */}
      {preview.recentTransactions.length > 0 && (
        <div className="mt-2 rounded-xl border border-monetra-lightBorder bg-[#F7F9FC] dark:border-monetra-darkBorder dark:bg-[#0B1120]">
          <button
            type="button"
            onClick={() => setShowRecent((v) => !v)}
            className="flex w-full items-center justify-between px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300"
          >
            <span>
              {preview.recentTransactions.length} mutasi terakhir sejak cek
            </span>
            {showRecent ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>
          {showRecent && (
            <div className="space-y-1 border-t border-monetra-lightBorder px-2.5 py-2 text-[11px] dark:border-monetra-darkBorder">
              {preview.recentTransactions.map((tx) => {
                const signedDelta =
                  typeof tx.signedDelta === "number"
                    ? tx.signedDelta
                    : tx.type === "income"
                      ? tx.amount
                      : -tx.amount;
                const isPositive = signedDelta >= 0;
                return (
                  <div
                    key={tx.id}
                    className="flex items-center justify-between gap-2"
                  >
                    <span className="truncate text-slate-700 dark:text-slate-200">
                      {tx.description}
                    </span>
                    <span
                      className={`shrink-0 font-bold tabular-nums ${
                        isPositive
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-rose-600 dark:text-rose-400"
                      }`}
                    >
                      {isPositive ? "+" : "-"}
                      {formatRupiah(Math.abs(signedDelta))}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {errorMsg && (
        <div className="mt-2 flex items-center gap-1.5 rounded-xl bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Action Buttons */}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {preview.delta === 0 ? (
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => void handleConfirm("matched")}
            className="inline-flex flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-xl bg-monetra-emerald px-3 py-2 text-xs font-bold text-white shadow-sm active:scale-[0.98] disabled:opacity-60 dark:bg-monetra-emeraldDark"
          >
            {isSubmitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            <span>Tandai Sudah Cocok</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void handleConfirm("adjustment")}
              className="inline-flex flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-xl bg-monetra-emerald px-3 py-2 text-xs font-bold text-white shadow-sm active:scale-[0.98] disabled:opacity-60 dark:bg-monetra-emeraldDark"
            >
              {isSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>Sesuaikan Saldo (Adjustment)</span>
            </button>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void handleConfirm("recorded_mutation")}
              className="inline-flex touch-manipulation items-center justify-center rounded-xl border border-emerald-500/50 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-100 active:scale-[0.98] disabled:opacity-60 dark:border-emerald-500/40 dark:bg-emerald-950/60 dark:text-emerald-200"
            >
              Catat sebagai Mutasi
            </button>
          </>
        )}

        <button
          type="button"
          disabled={isSubmitting}
          onClick={() => setStatus("cancelled")}
          className="inline-flex touch-manipulation items-center justify-center rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50 active:scale-[0.98] disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
        >
          Batal
        </button>
      </div>
    </div>
  );
}
