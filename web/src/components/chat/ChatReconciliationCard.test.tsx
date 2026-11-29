import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../lib/api";
import type { ReconciliationPreviewPayload } from "../../types/chat";
import { ChatReconciliationCard } from "./ChatReconciliationCard";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>(
    "../../lib/api",
  );
  return {
    ...actual,
    submitReconciliation: vi.fn(),
  };
});

const PREVIEW: ReconciliationPreviewPayload = {
  accountId: "w-bca",
  accountName: "BCA",
  recordedBalance: 2_300_000,
  actualBalance: 2_450_000,
  delta: 150_000,
  lastReconciledAt: null,
  note: null,
  recentTransactions: [
    {
      id: "tx-1",
      type: "expense",
      amount: 50_000,
      description: "Kopi Susu",
      categoryName: "Makanan & Minuman",
      transactionDate: "2026-11-24T03:00:00.000Z",
    },
  ],
};

describe("ChatReconciliationCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders preview, confirms 1-tap adjustment via API with idempotencyKey, and updates to confirmed state", async () => {
    const onReconciled = vi.fn();
    vi.mocked(api.submitReconciliation).mockResolvedValue({
      reconciliationId: "rec-chat-1",
      accountId: "w-bca",
      accountName: "BCA",
      recordedBalance: 2_300_000,
      actualBalance: 2_450_000,
      delta: 150_000,
      resolutionType: "adjustment",
      transactionId: "tx-adj-1",
      reconciledAt: "2026-11-24T04:00:00.000Z",
      idempotentReplay: false,
    });

    const user = userEvent.setup();

    render(
      <ChatReconciliationCard
        preview={PREVIEW}
        token="test-token"
        onUnauthorized={vi.fn()}
        onReconciled={onReconciled}
      />,
    );

    expect(screen.getByText(/Konfirmasi Cocokkan Saldo · BCA/)).toBeInTheDocument();
    expect(screen.getByText("Rp2.300.000")).toBeInTheDocument();
    expect(screen.getByText("Rp2.450.000")).toBeInTheDocument();
    expect(screen.getByText("+Rp150.000")).toBeInTheDocument();

    // Toggle collapsible recent transactions
    await user.click(screen.getByText("1 mutasi terakhir sejak cek"));
    expect(screen.getByText("Kopi Susu")).toBeInTheDocument();

    // 1-tap Adjustment button
    await user.click(
      screen.getByRole("button", { name: "Sesuaikan Saldo (Adjustment)" }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("chat-reconcile-confirmed")).toHaveTextContent(
        "Saldo BCA berhasil dicocokkan menjadi Rp2.450.000.",
      );
    });
    expect(api.submitReconciliation).toHaveBeenCalledWith(
      "test-token",
      expect.objectContaining({
        accountId: "w-bca",
        actualBalance: 2_450_000,
        resolutionType: "adjustment",
        idempotencyKey: expect.any(String),
      }),
      expect.any(Function),
    );
    expect(onReconciled).toHaveBeenCalledTimes(1);
  });

  it("cancels cleanly without calling API when Batal is clicked", async () => {
    const user = userEvent.setup();

    render(
      <ChatReconciliationCard
        preview={PREVIEW}
        token="test-token"
        onUnauthorized={vi.fn()}
        onReconciled={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Batal" }));
    expect(screen.getByTestId("chat-reconcile-cancelled")).toHaveTextContent(
      "Rekonsiliasi saldo BCA dibatalkan.",
    );
    expect(api.submitReconciliation).not.toHaveBeenCalled();
  });
});
