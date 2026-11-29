import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentAccount, SplitBillSharePayload } from "../../types/chat";
import { SplitBillShareSheet } from "./SplitBillShareSheet";

const apiMocks = vi.hoisted(() => ({
  fetchPaymentAccounts: vi.fn(),
}));

vi.mock("../../lib/api", () => ({
  fetchPaymentAccounts: apiMocks.fetchPaymentAccounts,
}));

const SAMPLE_ACCOUNTS: PaymentAccount[] = [
  {
    id: "acc-bca",
    label: "BCA",
    accountNumber: "1234567890",
    accountName: "Syamsu",
    isDefault: true,
  },
  {
    id: "acc-gopay",
    label: "GoPay",
    accountNumber: "08123456789",
    accountName: "Syamsu",
    isDefault: false,
  },
];

const DETAILED_PAYLOAD: SplitBillSharePayload = {
  title: "Sushi Tei",
  dateIso: "2026-04-12",
  splitMode: "itemized",
  grandTotal: 220000,
  subtotal: 200000,
  taxAmount: 20000,
  hostName: "Saya",
  participants: [
    {
      name: "Saya",
      isHost: true,
      items: [{ name: "Salmon Sashimi", qty: 1, amount: 100000 }],
      subtotal: 100000,
      extraShare: 10000,
      totalAmount: 110000,
    },
    {
      name: "Budi",
      isHost: false,
      items: [{ name: "Chicken Katsu", qty: 1, amount: 100000 }],
      subtotal: 100000,
      extraShare: 10000,
      totalAmount: 110000,
    },
  ],
};

describe("SplitBillShareSheet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.fetchPaymentAccounts.mockResolvedValue(SAMPLE_ACCOUNTS);
  });

  it("loads default payment account and updates live WhatsApp preview when toggling detail, tone, host share, and account chips", async () => {
    render(
      <SplitBillShareSheet
        isOpen={true}
        target={{ kind: "split_bill", payload: DETAILED_PAYLOAD }}
        token="jwt-token"
        onUnauthorized={vi.fn()}
        onClose={vi.fn()}
        manageHistory={false}
      />,
    );

    // Default payment account (BCA) auto-selected and shown in preview
    expect(await screen.findByText(/1234567890/)).toBeInTheDocument();
    // Detailed mode shows individual items by default
    expect(screen.getByText(/Chicken Katsu/)).toBeInTheDocument();
    // Host share included by default
    expect(screen.getByText(/Salmon Sashimi/)).toBeInTheDocument();

    // Switch to Ringkas -> hides itemized breakdown
    fireEvent.click(screen.getByRole("button", { name: "Ringkas" }));
    expect(screen.queryByText(/Chicken Katsu/)).not.toBeInTheDocument();

    // Switch back to Rinci and uncheck host share -> hides host section
    fireEvent.click(screen.getByRole("button", { name: "Rinci" }));
    expect(screen.getByText(/Salmon Sashimi/)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Sertakan bagian saya (Host)"));
    expect(screen.queryByText(/Salmon Sashimi/)).not.toBeInTheDocument();

    // Toggle GoPay account ON -> its number appears in preview
    fireEvent.click(screen.getByRole("button", { name: "GoPay" }));
    expect(screen.getByText(/08123456789/)).toBeInTheDocument();

    // Switch tone to Netral
    fireEvent.click(screen.getByRole("button", { name: "Netral" }));
    expect(
      screen.getByText(/Terima kasih banyak atas konfirmasinya\./),
    ).toBeInTheDocument();
  });

  it("copies formatted WhatsApp markdown to clipboard and shows Tersalin! + toast feedback", async () => {
    const writeTextSpy = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);

    render(
      <SplitBillShareSheet
        isOpen={true}
        target={{ kind: "split_bill", payload: DETAILED_PAYLOAD }}
        token="jwt-token"
        onUnauthorized={vi.fn()}
        onClose={vi.fn()}
        manageHistory={false}
      />,
    );

    await screen.findByText(/1234567890/);

    fireEvent.click(screen.getByRole("button", { name: "Salin Teks" }));

    await waitFor(() => {
      expect(writeTextSpy).toHaveBeenCalledTimes(1);
    });
    const copiedText = writeTextSpy.mock.calls[0][0];
    expect(copiedText).toContain("*Split Bill — Sushi Tei*");
    expect(copiedText).toContain("Budi");
    expect(copiedText).toContain("BCA — 1234567890 a.n. Syamsu");

    expect(
      await screen.findByRole("button", { name: "Tersalin!" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Tagihan siap ditempel ke WhatsApp"),
    ).toBeInTheDocument();
  });

  it("opens wa.me share URL with encoded message when clicking Kirim ke WhatsApp", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    render(
      <SplitBillShareSheet
        isOpen={true}
        target={{ kind: "split_bill", payload: DETAILED_PAYLOAD }}
        token="jwt-token"
        onUnauthorized={vi.fn()}
        onClose={vi.fn()}
        manageHistory={false}
      />,
    );

    await screen.findByText(/1234567890/);

    fireEvent.click(screen.getByRole("button", { name: "Kirim ke WhatsApp" }));

    expect(openSpy).toHaveBeenCalledTimes(1);
    const [url, target, features] = openSpy.mock.calls[0];
    expect(String(url)).toMatch(/^https:\/\/wa\.me\/\?text=/);
    expect(decodeURIComponent(String(url))).toContain(
      "*Split Bill — Sushi Tei*",
    );
    expect(target).toBe("_blank");
    expect(features).toBe("noopener,noreferrer");
  });

  it("shows empty accounts guidance and triggers onOpenPaymentSettings from + Tambah Rekening", async () => {
    apiMocks.fetchPaymentAccounts.mockResolvedValue([]);
    const onClose = vi.fn();
    const onOpenPaymentSettings = vi.fn();

    render(
      <SplitBillShareSheet
        isOpen={true}
        target={{ kind: "split_bill", payload: DETAILED_PAYLOAD }}
        token="jwt-token"
        onUnauthorized={vi.fn()}
        onClose={onClose}
        onOpenPaymentSettings={onOpenPaymentSettings}
        manageHistory={false}
      />,
    );

    const addBtn = await screen.findByRole("button", {
      name: "+ Tambah Rekening",
    });
    expect(screen.getByText(/Belum ada rekening tersimpan/)).toBeInTheDocument();

    fireEvent.click(addBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenPaymentSettings).toHaveBeenCalledTimes(1);
  });
});
