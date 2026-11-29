import { describe, expect, it } from "vitest";
import type {
  DebtItem,
  PaymentAccount,
  SplitBillSharePayload,
} from "../types/chat";
import {
  formatSingleDebtReminderForWhatsApp,
  formatSplitBillForWhatsApp,
} from "./splitBillWhatsappFormatter";

const ACCOUNTS: PaymentAccount[] = [
  {
    id: "acc-bca",
    label: "BCA",
    accountNumber: "1234567890",
    accountName: "Syamsu Huda",
    isDefault: true,
  },
  {
    id: "acc-gopay",
    label: "GoPay",
    accountNumber: "081234567890",
    accountName: "Syamsu Huda",
    isDefault: false,
  },
];

const SAMPLE_PAYLOAD: SplitBillSharePayload = {
  title: "Kopi Kenangan",
  dateIso: "2026-11-22T12:00:00.000Z",
  splitMode: "itemized",
  grandTotal: 115_000,
  taxAmount: 7_500,
  participants: [
    {
      name: "Andi",
      isHost: false,
      items: [
        { name: "Kopi Susu", amount: 24_000 },
        { name: "Croissant", amount: 20_000 },
      ],
      extraShare: 4_500,
      totalAmount: 48_500,
    },
    {
      name: "Budi",
      isHost: false,
      items: [{ name: "Matcha Latte", amount: 28_500 }],
      extraShare: 3_000,
      totalAmount: 31_500,
    },
    {
      name: "Saya",
      isHost: true,
      items: [{ name: "Americano", amount: 35_000 }],
      totalAmount: 35_000,
      isPaid: true,
    },
  ],
};

describe("splitBillWhatsappFormatter", () => {
  it("formats detailed casual WhatsApp message with itemized breakdown, host label, and selected accounts", () => {
    const text = formatSplitBillForWhatsApp(SAMPLE_PAYLOAD, {
      detailLevel: "detailed",
      includeHostShare: true,
      selectedAccountIds: ["acc-bca", "acc-gopay"],
      accounts: ACCOUNTS,
      tone: "casual",
    });

    expect(text).toContain("🧾 *Split Bill — Kopi Kenangan*");
    expect(text).toContain("*Rincian per Orang:*");
    expect(text).toContain("• *Andi* — *Rp48.500*");
    expect(text).toContain("  - Kopi Susu (Rp24.000)");
    expect(text).toContain("  - Pajak & servis: Rp4.500");
    expect(text).toContain("• *Saya* _(Talangan / Lunas)_ — Rp35.000");
    expect(text).toContain("💰 *Total Struk:* Rp115.000");
    expect(text).toContain("📌 *Total Patungan Teman:* Rp80.000");
    expect(text).toContain("💳 *Transfer ke:*");
    expect(text).toContain("• BCA — 1234567890 a.n. Syamsu Huda");
    expect(text).toContain("• GoPay — 081234567890 a.n. Syamsu Huda");
    expect(text).toContain("Makasih ya teman-teman! 🙏");
    expect(text).not.toContain("Pajak & servis: Rp0");
    expect(text).not.toContain("Diskon: -Rp0");
  });

  it("supports compact mode, formal tone, hiding host share, and omitting payment block when no account selected", () => {
    const text = formatSplitBillForWhatsApp(SAMPLE_PAYLOAD, {
      detailLevel: "compact",
      includeHostShare: false,
      selectedAccountIds: [],
      accounts: ACCOUNTS,
      tone: "formal",
    });

    expect(text).not.toContain("*Rincian per Orang:*");
    expect(text).not.toContain("Kopi Susu");
    expect(text).not.toContain("Saya");
    expect(text).not.toContain("💳 *Transfer ke:*");
    expect(text).toContain("• *Andi* — *Rp48.500*");
    expect(text).toContain("• *Budi* — *Rp31.500*");
    expect(text).toContain("Terima kasih banyak atas konfirmasinya. 🙏");
  });

  it("formats single receivable debt reminder cleanly with remaining amount and selected account", () => {
    const debt: DebtItem = {
      id: "debt-1",
      direction: "receivable",
      counterpartyName: "Hakim",
      totalAmount: 100_000,
      paidAmount: 25_000,
      remainingAmount: 75_000,
      dueDate: "2026-11-30",
      lastRemindedDate: null,
      note: "Talangan parkir & makan",
      status: "partial",
      createdAt: "2026-11-22T10:00:00.000Z",
      updatedAt: "2026-11-22T10:00:00.000Z",
      payments: [],
    };

    const text = formatSingleDebtReminderForWhatsApp(debt, {
      selectedAccountIds: ["acc-bca"],
      accounts: ACCOUNTS,
      tone: "casual",
    });

    expect(text).toContain("Halo *Hakim*");
    expect(text).toContain("💰 *Nominal Sisa:* *Rp75.000*");
    expect(text).toContain("📌 *Sudah dibayar:* Rp25.000 dari Rp100.000");
    expect(text).toContain("📝 *Keterangan:* Talangan parkir & makan");
    expect(text).toContain("• BCA — 1234567890 a.n. Syamsu Huda");
  });
});
