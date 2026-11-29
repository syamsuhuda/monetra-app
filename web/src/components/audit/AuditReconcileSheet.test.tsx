import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../lib/api";
import type {
  LedgerHealthResponse,
  ReconciliationOverviewResponse,
} from "../../types/chat";
import { AuditReconcileSheet } from "./AuditReconcileSheet";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>(
    "../../lib/api",
  );
  return {
    ...actual,
    fetchReconciliationOverview: vi.fn(),
    submitReconciliation: vi.fn(),
    fetchReconciliationHistory: vi.fn(),
    fetchLedgerHealth: vi.fn(),
    repairLedgerBalanceCache: vi.fn(),
  };
});

const OVERVIEW_MOCK: ReconciliationOverviewResponse = {
  wallets: [
    {
      accountId: "w-bca",
      accountName: "BCA",
      walletType: "bank",
      balance: 2_000_000,
      lastReconciledAt: null,
      freshnessStatus: "never",
      daysSinceReconciled: null,
      transactionsSinceCheckpointCount: 2,
      recentTransactionsSinceCheckpoint: [
        {
          id: "tx-1",
          type: "expense",
          amount: 50_000,
          description: "Kopi Kenangan",
          categoryName: "Makanan & Minuman",
          transactionDate: "2026-11-24T03:00:00.000Z",
        },
      ],
    },
  ],
  categories: {
    expense: [
      { id: "cat-makan", name: "Makanan & Minuman", slug: "makanan", type: "expense" },
      { id: "cat-lain", name: "Lainnya", slug: "lainnya", type: "expense" },
    ],
    income: [
      { id: "cat-bonus", name: "Bonus", slug: "bonus", type: "income" },
    ],
  },
};

const DRIFTED_HEALTH_MOCK: LedgerHealthResponse = {
  isAllHealthy: false,
  totalDriftCount: 1,
  accounts: [
    {
      accountId: "w-bca",
      accountName: "BCA",
      storedBalance: 2_000_000,
      computedBalance: 1_950_000,
      drift: 50_000,
      isHealthy: false,
    },
  ],
  flaggedTransactions: [
    {
      transactionId: "tx-dup-1",
      accountId: "w-bca",
      accountName: "BCA",
      type: "expense",
      amount: 55_000,
      description: "Kopi Kenangan",
      categoryName: "Makanan & Minuman",
      transactionDate: "2026-11-24T03:00:00.000Z",
      flagCode: "POTENTIAL_DUPLICATE",
      flagReason: "Nominal & dompet identik tercatat 2x di hari yang sama",
      severity: "high",
    },
  ],
};

describe("AuditReconcileSheet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.fetchReconciliationOverview).mockResolvedValue(OVERVIEW_MOCK);
    vi.mocked(api.fetchReconciliationHistory).mockResolvedValue([]);
    vi.mocked(api.fetchLedgerHealth).mockResolvedValue({
      isAllHealthy: true,
      totalDriftCount: 0,
      accounts: [
        {
          accountId: "w-bca",
          accountName: "BCA",
          storedBalance: 2_000_000,
          computedBalance: 2_000_000,
          drift: 0,
          isHealthy: true,
        },
      ],
      flaggedTransactions: [],
    });
  });

  it("computes live delta, submits 'Sudah Cocok' at delta=0, and reveals category select in recorded_mutation mode when delta!=0", async () => {
    const onDataChanged = vi.fn();
    vi.mocked(api.submitReconciliation).mockImplementation(
      async (_token, payload) => ({
        reconciliationId: "rec-1",
        accountId: payload.accountId,
        accountName: "BCA",
        recordedBalance: 2_000_000,
        actualBalance: payload.actualBalance,
        delta: payload.actualBalance - 2_000_000,
        resolutionType: payload.resolutionType,
        transactionId: payload.resolutionType === "matched" ? null : "tx-new",
        reconciledAt: "2026-11-24T04:00:00.000Z",
        idempotentReplay: false,
      }),
    );

    const user = userEvent.setup();

    render(
      <AuditReconcileSheet
        isOpen
        token="test-token"
        onUnauthorized={vi.fn()}
        onClose={vi.fn()}
        onDataChanged={onDataChanged}
      />,
    );

    const input = await screen.findByLabelText("Saldo Nyata (m-banking / fisik)");

    // 1. Exact match -> delta=0 -> "Sudah Cocok"
    await user.type(input, "2000000");
    expect(screen.getByTestId("live-delta-w-bca")).toHaveTextContent(
      "Rp0 · Cocok!",
    );
    await user.click(screen.getByRole("button", { name: "Sudah Cocok" }));
    await waitFor(() => {
      expect(api.submitReconciliation).toHaveBeenCalledWith(
        "test-token",
        expect.objectContaining({
          accountId: "w-bca",
          actualBalance: 2_000_000,
          resolutionType: "matched",
          idempotencyKey: expect.any(String),
        }),
        expect.any(Function),
      );
    });

    // 2. Non-zero delta -> default adjustment vs recorded_mutation with category select
    await user.type(input, "1850000");
    expect(screen.getByTestId("live-delta-w-bca")).toHaveTextContent(
      "-Rp150.000",
    );

    // Switch to recorded_mutation -> category dropdown appears
    await user.click(screen.getByText("Catat sebagai Pengeluaran Nyata"));
    const catSelect = screen.getByLabelText("Kategori Pengeluaran");
    await user.selectOptions(catSelect, "cat-makan");

    await user.click(
      screen.getByRole("button", { name: "Simpan sebagai Mutasi" }),
    );
    await waitFor(() => {
      expect(api.submitReconciliation).toHaveBeenLastCalledWith(
        "test-token",
        expect.objectContaining({
          accountId: "w-bca",
          actualBalance: 1_850_000,
          resolutionType: "recorded_mutation",
          categoryId: "cat-makan",
        }),
        expect.any(Function),
      );
    });
    expect(onDataChanged).toHaveBeenCalledTimes(2);
  });

  it("renders Ledger Health drifted account with Sinkronkan Saldo button and Flagged Audit Queue items", async () => {
    vi.mocked(api.fetchLedgerHealth).mockResolvedValue(DRIFTED_HEALTH_MOCK);
    vi.mocked(api.repairLedgerBalanceCache).mockResolvedValue({
      reconciliationId: "rec-repair-1",
      accountId: "w-bca",
      accountName: "BCA",
      previousBalance: 2_000_000,
      repairedBalance: 1_950_000,
      driftResolved: 50_000,
      repairedAt: "2026-11-24T04:10:00.000Z",
    });

    const user = userEvent.setup();
    const onDataChanged = vi.fn();

    render(
      <AuditReconcileSheet
        isOpen
        initialTab="health"
        token="test-token"
        onUnauthorized={vi.fn()}
        onClose={vi.fn()}
        onDataChanged={onDataChanged}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("Terdeteksi 1 dompet dengan selisih cache internal"),
      ).toBeInTheDocument();
    });

    // Flagged transaction queue rendered with reason badge
    expect(screen.getByText("Potensi Ganda")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Nominal & dompet identik tercatat 2x di hari yang sama",
      ),
    ).toBeInTheDocument();

    // Clicking "Sinkronkan Saldo" calls repairLedgerBalanceCache
    await user.click(screen.getByRole("button", { name: "Sinkronkan Saldo" }));
    await waitFor(() => {
      expect(api.repairLedgerBalanceCache).toHaveBeenCalledWith(
        "test-token",
        "w-bca",
        expect.any(Function),
      );
    });
    expect(onDataChanged).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Antrean Perlu Dicek")).toBeInTheDocument();
  });
});
