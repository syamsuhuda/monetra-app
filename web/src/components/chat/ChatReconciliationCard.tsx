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
        className="mt-2 ml-9 flex max-w-[90%] items-center gap-2 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2 text-xs font-medium text-slate-600 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-400"
      >
        <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>Rekonsiliasi saldo {preview.accountName} dibatalkan.</span>
      </div>
    );
  }

  return (
    <div
      data-testid="chat-reconcile-card"
      className="mt-2 ml-9 w-full max-w-[calc(100%-2.5rem)] rounded-3xl border border-monetra-lightBorder bg-monetra-lightCard p-4 dark:border-monetra-darkBorder dark:bg-monetra-darkCard"
    >
      {/* Header */}
      <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-slate-100">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-monetra-cobaltSoft text-monetra-cobaltStrong dark:bg-blue-950/60 dark:text-monetra-cobaltDarkText">
          <Scale className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span>Konfirmasi Cocokkan Saldo · {preview.accountName}</span>
      </div>

      {/* Balance Comparison */}
      <div className="mt-3 space-y-1.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted p-3 text-xs tabular-nums dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
        <div className="flex items-center justify-between">
          <span className="font-medium text-slate-600 dark:text-slate-400">
            Saldo Monetra
          </span>
          <span className="font-semibold text-slate-800 dark:text-slate-200">
            {formatRupiah(preview.recordedBalance)}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="font-medium text-slate-600 dark:text-slate-400">
            Saldo Nyata
          </span>
          <span className="font-extrabold text-slate-900 dark:text-slate-50">
            {formatRupiah(preview.actualBalance)}
          </span>
        </div>
        <div className="flex items-center justify-between border-t border-monetra-lightBorder pt-1.5 dark:border-monetra-darkBorder">
          <span className="font-semibold text-slate-600 dark:text-slate-400">
            Selisih
          </span>
          <span
            className={`font-extrabold ${
              preview.delta === 0
                ? "text-emerald-700 dark:text-emerald-400"
                : preview.delta > 0
                  ? "text-emerald-700 dark:text-emerald-400"
                  : "text-rose-700 dark:text-rose-400"
            }`}
          >
            {signedDelta}
          </span>
        </div>
      </div>

      {/* Collapsible Recent Transactions */}
      {preview.recentTransactions.length > 0 && (
        <div className="mt-2.5 rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted dark:border-monetra-darkBorder dark:bg-monetra-darkMuted">
          <button
            type="button"
            onClick={() => setShowRecent((v) => !v)}
            className="flex min-h-[38px] w-full items-center justify-between px-3 py-2 text-[11px] font-semibold text-slate-700 dark:text-slate-300"
          >
            <span>
              {preview.recentTransactions.length} mutasi terakhir sejak cek
            </span>
            {showRecent ? (
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
          {showRecent && (
            <div className="space-y-1.5 border-t border-monetra-lightBorder px-3 py-2.5 text-[11px] dark:border-monetra-darkBorder">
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
                          ? "text-emerald-700 dark:text-emerald-400"
                          : "text-rose-700 dark:text-rose-400"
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
        <div className="mt-2.5 flex items-center gap-1.5 rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Action Buttons */}
      <div className="mt-3 flex flex-wrap gap-2">
        {preview.delta === 0 ? (
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => void handleConfirm("matched")}
            className="inline-flex min-h-[40px] flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-2xl bg-monetra-cobalt px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-60 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
          >
            {isSubmitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>Tandai Sudah Cocok</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void handleConfirm("adjustment")}
              className="inline-flex min-h-[40px] flex-1 touch-manipulation items-center justify-center gap-1.5 rounded-2xl bg-monetra-cobalt px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-monetra-cobaltStrong active:scale-[0.98] disabled:opacity-60 dark:bg-monetra-cobaltStrong dark:hover:bg-monetra-cobalt"
            >
              {isSubmitting && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              )}
              <span>Sesuaikan Saldo (Adjustment)</span>
            </button>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void handleConfirm("recorded_mutation")}
              className="inline-flex min-h-[40px] touch-manipulation items-center justify-center rounded-2xl border border-monetra-cobalt/35 bg-monetra-cobaltSoft px-3.5 py-2 text-xs font-bold text-monetra-cobaltStrong transition-colors hover:bg-blue-100 active:scale-[0.98] disabled:opacity-60 dark:border-monetra-cobaltDark/40 dark:bg-blue-950/60 dark:text-blue-200 dark:hover:bg-blue-900/60"
            >
              Catat sebagai Mutasi
            </button>
          </>
        )}

        <button
          type="button"
          disabled={isSubmitting}
          onClick={() => setStatus("cancelled")}
          className="inline-flex min-h-[40px] touch-manipulation items-center justify-center rounded-2xl border border-monetra-lightBorder bg-monetra-lightMuted px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200/70 active:scale-[0.98] disabled:opacity-60 dark:border-monetra-darkBorder dark:bg-monetra-darkMuted dark:text-slate-300 dark:hover:bg-slate-800"
        >
          Batal
        </button>
      </div>
    </div>
  );
}
