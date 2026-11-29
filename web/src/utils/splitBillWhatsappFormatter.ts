import type {
  DebtItem,
  PaymentAccount,
  SplitBillSharePayload,
} from "../types/chat";

export interface SplitBillWhatsAppOptions {
  detailLevel: "detailed" | "compact";
  includeHostShare: boolean;
  selectedAccountIds: string[];
  accounts: PaymentAccount[];
  tone: "casual" | "formal";
  customNote?: string;
}

export interface DebtReminderWhatsAppOptions {
  selectedAccountIds: string[];
  accounts: PaymentAccount[];
  tone: "casual" | "formal";
  customNote?: string;
}

export function formatWhatsappRupiah(amount: number): string {
  const rounded = Math.round(Number.isFinite(amount) ? amount : 0);
  const absFormatted = Math.abs(rounded).toLocaleString("id-ID");
  return rounded < 0 ? `-Rp${absFormatted}` : `Rp${absFormatted}`;
}

export function formatIndonesianWibDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    weekday: "long",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(d);
}

function cleanAccountNumber(raw: string): string {
  return raw.replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

export function hasDetailedSplitBreakdown(
  payload: SplitBillSharePayload,
): boolean {
  return payload.participants.some(
    (p) =>
      (Array.isArray(p.items) && p.items.length > 0) ||
      (p.extraShare ?? 0) > 0 ||
      (p.discountShare ?? 0) > 0,
  );
}

function buildPaymentAccountsBlock(
  selectedAccountIds: string[],
  accounts: PaymentAccount[],
): string[] {
  if (selectedAccountIds.length === 0 || accounts.length === 0) return [];
  const selectedSet = new Set(selectedAccountIds);
  const picked = accounts.filter((a) => selectedSet.has(a.id));
  if (picked.length === 0) return [];

  return [
    "💳 *Transfer ke:*",
    ...picked.map(
      (a) =>
        `• ${a.label.trim()} — ${cleanAccountNumber(a.accountNumber)} a.n. ${a.accountName.trim()}`,
    ),
  ];
}

export function formatSplitBillForWhatsApp(
  payload: SplitBillSharePayload,
  options: SplitBillWhatsAppOptions,
): string {
  const canDetail = hasDetailedSplitBreakdown(payload);
  const effectiveDetail =
    options.detailLevel === "detailed" && canDetail ? "detailed" : "compact";

  const dateLabel = formatIndonesianWibDate(payload.dateIso);
  const hostParticipants = payload.participants.filter((p) => p.isHost);
  const friendParticipants = payload.participants.filter((p) => !p.isHost);
  const friendsTotal = friendParticipants.reduce(
    (sum, p) => sum + Math.round(p.totalAmount),
    0,
  );

  const visibleParticipants = options.includeHostShare
    ? [...friendParticipants, ...hostParticipants]
    : friendParticipants;

  const lines: string[] = [`🧾 *Split Bill — ${payload.title.trim()}*`];
  if (dateLabel) {
    lines.push(`📅 ${dateLabel}`);
  }
  if (payload.splitMode === "equal" && payload.participants.length > 1) {
    lines.push(`_(Bagi rata ${payload.participants.length} orang)_`);
  }

  lines.push("");

  if (effectiveDetail === "detailed") {
    lines.push("*Rincian per Orang:*");
    for (const p of visibleParticipants) {
      if (p.isHost) {
        lines.push(
          `• *${p.name}* _(Talangan / Lunas)_ — ${formatWhatsappRupiah(p.totalAmount)}`,
        );
      } else {
        lines.push(`• *${p.name}* — *${formatWhatsappRupiah(p.totalAmount)}*`);
      }

      if (p.items && p.items.length > 0) {
        for (const it of p.items) {
          const qtyPrefix =
            it.qty !== undefined && it.qty !== 1 ? `${it.qty}x ` : "";
          const amtPart =
            it.amount > 0 ? ` (${formatWhatsappRupiah(it.amount)})` : "";
          lines.push(`  - ${qtyPrefix}${it.name}${amtPart}`);
        }
      }

      if ((p.extraShare ?? 0) > 0) {
        lines.push(
          `  - Pajak & servis: ${formatWhatsappRupiah(p.extraShare ?? 0)}`,
        );
      }
      if ((p.discountShare ?? 0) > 0) {
        lines.push(
          `  - Diskon: -${formatWhatsappRupiah(p.discountShare ?? 0)}`,
        );
      }
    }
  } else {
    for (const p of visibleParticipants) {
      if (p.isHost) {
        lines.push(
          `• *${p.name}* _(Talangan / Lunas)_ — ${formatWhatsappRupiah(p.totalAmount)}`,
        );
      } else {
        lines.push(`• *${p.name}* — *${formatWhatsappRupiah(p.totalAmount)}*`);
      }
    }
  }

  lines.push("", "────────────────");
  if (effectiveDetail === "detailed") {
    lines.push(`💰 *Total Struk:* ${formatWhatsappRupiah(payload.grandTotal)}`);
    if (friendsTotal > 0 && friendsTotal < payload.grandTotal) {
      lines.push(
        `📌 *Total Patungan Teman:* ${formatWhatsappRupiah(friendsTotal)}`,
      );
    }
  } else {
    lines.push(`💰 *Total:* ${formatWhatsappRupiah(payload.grandTotal)}`);
    if (
      !options.includeHostShare &&
      friendsTotal > 0 &&
      friendsTotal < payload.grandTotal
    ) {
      lines.push(
        `📌 *Total Patungan Teman:* ${formatWhatsappRupiah(friendsTotal)}`,
      );
    }
  }

  const paymentLines = buildPaymentAccountsBlock(
    options.selectedAccountIds,
    options.accounts,
  );
  if (paymentLines.length > 0) {
    lines.push("", ...paymentLines);
  }

  const customNote = options.customNote?.trim();
  if (customNote) {
    lines.push("", customNote);
  }

  const closing =
    options.tone === "formal"
      ? "Terima kasih banyak atas konfirmasinya. 🙏"
      : effectiveDetail === "detailed"
        ? "Makasih ya teman-teman! 🙏"
        : "Makasih ya! 🙏";

  lines.push("", closing);
  return lines.join("\n");
}

export function formatSingleDebtReminderForWhatsApp(
  debt: DebtItem,
  options: DebtReminderWhatsAppOptions,
): string {
  const dateLabel = formatIndonesianWibDate(debt.createdAt);
  const isFormal = options.tone === "formal";

  const lines: string[] = [
    isFormal
      ? `Halo *${debt.counterpartyName}*, izin mengingatkan terkait catatan pinjaman/talangan ya:`
      : `Halo *${debt.counterpartyName}*, izin mengingatkan soal patungan/pinjaman kemarin ya 🙏`,
    "",
    `💰 *Nominal Sisa:* *${formatWhatsappRupiah(debt.remainingAmount)}*`,
  ];

  if (debt.paidAmount > 0 && debt.totalAmount > debt.remainingAmount) {
    lines.push(
      `📌 *Sudah dibayar:* ${formatWhatsappRupiah(debt.paidAmount)} dari ${formatWhatsappRupiah(debt.totalAmount)}`,
    );
  }
  if (debt.note?.trim()) {
    lines.push(`📝 *Keterangan:* ${debt.note.trim()}`);
  }
  if (dateLabel) {
    lines.push(`📅 *Tanggal Catatan:* ${dateLabel}`);
  }
  if (debt.dueDate) {
    lines.push(`⏰ *Jatuh Tempo:* ${debt.dueDate}`);
  }

  const paymentLines = buildPaymentAccountsBlock(
    options.selectedAccountIds,
    options.accounts,
  );
  if (paymentLines.length > 0) {
    lines.push("", ...paymentLines);
  }

  const customNote = options.customNote?.trim();
  if (customNote) {
    lines.push("", customNote);
  }

  lines.push(
    "",
    isFormal
      ? "Jika sudah ditransfer, mohon kabari agar bisa langsung dicatat. Terima kasih."
      : "Boleh kabari kalau sudah transfer ya, makasih banyak! 🙏",
  );

  return lines.join("\n");
}

export function buildWhatsAppShareUrl(rawText: string): string {
  return `https://wa.me/?text=${encodeURIComponent(rawText)}`;
}
