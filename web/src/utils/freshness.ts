import type { WalletFreshnessStatus } from "../types/chat";

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

function toWibYmd(ms: number): string {
  const wib = new Date(ms + WIB_OFFSET_MS);
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, "0")}-${String(
    wib.getUTCDate(),
  ).padStart(2, "0")}`;
}

function parseYmdMs(ymd: string): number {
  const [y, m, d] = ymd.split("-").map((v) => Number.parseInt(v, 10));
  return Date.UTC(y, m - 1, d);
}

export interface WalletFreshnessMeta {
  status: WalletFreshnessStatus;
  daysSince: number | null;
  label: string;
}

export function computeWalletFreshness(
  lastReconciledAt: string | null | undefined,
  nowMs: number = Date.now(),
): WalletFreshnessMeta {
  if (!lastReconciledAt) {
    return { status: "never", daysSince: null, label: "Belum dicek" };
  }
  const recMs = Date.parse(lastReconciledAt);
  if (Number.isNaN(recMs)) {
    return { status: "never", daysSince: null, label: "Belum dicek" };
  }

  const todayYmd = toWibYmd(nowMs);
  const recYmd = toWibYmd(recMs);
  const daysSince = Math.max(
    0,
    Math.floor((parseYmdMs(todayYmd) - parseYmdMs(recYmd)) / (24 * 60 * 60 * 1000)),
  );

  if (daysSince === 0) {
    return { status: "fresh", daysSince: 0, label: "Cocok hari ini" };
  }
  if (daysSince <= 3) {
    return { status: "fresh", daysSince, label: `Cocok ${daysSince} hr lalu` };
  }
  if (daysSince <= 7) {
    return { status: "aging", daysSince, label: `Cek ${daysSince} hr lalu` };
  }
  return { status: "stale", daysSince, label: "Perlu cek (>7 hr)" };
}
