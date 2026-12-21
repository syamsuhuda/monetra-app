import { formatDateTimeWIB, formatDateWIB, formatRupiah } from './formatter';
import type {
  CategoryRecord,
  PeriodSummaryRpcResult,
  ReconcileBalanceRpcResult,
  RecordTransactionRpcResult,
  TransferRpcResult,
  UndoTransactionRpcResult,
  WalletRecord,
} from '../types/domain';

export function formatRecordReply(params: {
  type: 'expense' | 'income';
  description: string;
  amount: number;
  category: CategoryRecord;
  rpcResult: RecordTransactionRpcResult;
  timeZone: string;
  occurredAt?: Date;
  isBackdated?: boolean;
}): string {
  const {
    type,
    description,
    amount,
    category,
    rpcResult,
    timeZone,
    occurredAt,
    isBackdated,
  } = params;
  const isExpense = type === 'expense';
  const sign = isExpense ? '-' : '+';
  const title = isExpense ? '💸 **Pengeluaran Tercatat**' : '💰 **Pemasukan Tercatat**';
  const balanceLabel = isExpense ? 'Sisa saldo' : 'Saldo terbaru';
  const timeText = isBackdated && occurredAt
    ? `${formatDateWIB(occurredAt, timeZone)} (Tanggal sebelumnya)`
    : formatDateTimeWIB(occurredAt ?? new Date(), timeZone);

  return [
    title,
    '',
    `• Keterangan: **${description}**`,
    `• Nominal: **${sign}${formatRupiah(amount)}**`,
    `• Kategori: ${category.icon} ${category.name}`,
    `• Dompet: ${rpcResult.wallet_name ?? '-'}`,
    `• ${balanceLabel}: **${formatRupiah(rpcResult.wallet_balance ?? 0)}**`,
    `• Total saldo dompet: **${formatRupiah(rpcResult.total_balance ?? 0)}**`,
    `• Waktu: ${timeText}`,
  ].join('\n');
}

export function formatReconcileReply(result: ReconcileBalanceRpcResult): string {
  if (!result.changed) {
    return [
      `✅ **Saldo ${result.wallet_name ?? '-'} Sudah Sesuai**`,
      '',
      `• Saldo saat ini: **${formatRupiah(result.new_balance ?? 0)}**`,
      `• Total saldo dompet: **${formatRupiah(result.total_balance ?? 0)}**`,
    ].join('\n');
  }

  const diff = result.diff ?? 0;
  const diffLabel = `${diff >= 0 ? '+' : '-'}${formatRupiah(Math.abs(diff))}`;
  return [
    `⚖️ **Penyesuaian Saldo ${result.wallet_name ?? '-'}**`,
    '',
    `• Saldo sebelumnya: ${formatRupiah(result.previous_balance ?? 0)}`,
    `• Saldo baru: **${formatRupiah(result.new_balance ?? 0)}**`,
    `• Selisih: **${diffLabel}**`,
    `• Total saldo dompet: **${formatRupiah(result.total_balance ?? 0)}**`,
    '',
    `_Penyesuaian ini tidak dihitung sebagai pemasukan atau pengeluaran bulanan._`,
  ].join('\n');
}

export function formatTransferReply(
  result: TransferRpcResult,
  timeZone: string,
  occurredAt: Date = new Date()
): string {
  const lines = [
    '🔄 **Transfer Antar-Dompet Berhasil**',
    '',
    `• Dari: ${result.from_wallet_name ?? '-'} (sisa **${formatRupiah(result.from_wallet_balance ?? 0)}**)`,
    `• Ke: ${result.to_wallet_name ?? '-'} (saldo **${formatRupiah(result.to_wallet_balance ?? 0)}**)`,
    `• Nominal: **${formatRupiah(result.amount ?? 0)}**`,
  ];

  if ((result.admin_fee ?? 0) > 0) {
    lines.push(`• Biaya admin: **${formatRupiah(result.admin_fee ?? 0)}**`);
  }

  lines.push(
    `• Total saldo dompet: **${formatRupiah(result.total_balance ?? 0)}**`,
    `• Waktu: ${formatDateTimeWIB(occurredAt, timeZone)}`
  );

  return lines.join('\n');
}

export function formatWalletNotFoundReply(
  walletQuery: string,
  availableWallets: WalletRecord[]
): string {
  const list =
    availableWallets.length > 0
      ? availableWallets.map((w) => w.name).join(', ')
      : 'Belum ada dompet aktif';
  return `⚠️ Dompet **${walletQuery}** belum ditemukan.\n\n**Dompet aktif:**\n${list}`;
}

export function formatUndoReply(result: UndoTransactionRpcResult): string {
  if (!result.undone) {
    return `ℹ️ ${result.message ?? 'Belum ada transaksi yang dapat dibatalkan.'}`;
  }

  const label = result.type === 'income' ? 'Pemasukan' : 'Pengeluaran';
  return [
    '↩️ **Transaksi Terakhir Dibatalkan**',
    '',
    `• ${label}: ${result.description ?? '-'} (${formatRupiah(result.amount ?? 0)})`,
    `• Saldo ${result.wallet_name ?? '-'}: **${formatRupiah(result.wallet_balance ?? 0)}**`,
    `• Total saldo dompet: **${formatRupiah(result.total_balance ?? 0)}**`,
  ].join('\n');
}

export function formatBalanceReply(wallets: WalletRecord[]): string {
  if (wallets.length === 0) {
    return '👛 Belum ada dompet aktif terdaftar.';
  }

  const totalBalance = wallets.reduce((sum, w) => sum + w.current_balance, 0);
  const lines = wallets.map(
    (w) => `• ${w.name}: **${formatRupiah(w.current_balance)}**`
  );

  return [
    '👛 **Saldo Dompet Saat Ini**',
    '',
    ...lines,
    '',
    `Total saldo dompet: **${formatRupiah(totalBalance)}**`,
  ].join('\n');
}

export function formatSummaryReply(
  period: 'today' | 'month',
  summary: PeriodSummaryRpcResult
): string {
  const title = period === 'month' ? 'Bulan Ini' : 'Hari Ini';
  const lines = [
    `📊 **Ringkasan Keuangan ${title}**`,
    '',
    `• Pemasukan: **${formatRupiah(summary.total_income)}**`,
    `• Pengeluaran: **${formatRupiah(summary.total_expense)}**`,
    `• Selisih: **${formatRupiah(summary.net_cashflow)}**`,
    `• Jumlah catatan: ${summary.tx_count}`,
  ];

  if (summary.recent_transactions.length > 0) {
    lines.push('', '**5 Catatan Terakhir:**');
    for (const tx of summary.recent_transactions) {
      const sign = tx.type === 'income' ? '+' : '-';
      lines.push(
        `• ${tx.category_icon} ${tx.description}: ${sign}${formatRupiah(tx.amount)} (${tx.wallet_name})`
      );
    }
  }

  return lines.join('\n');
}

export function formatHelpReply(): string {
  return [
    '🤖 **Panduan Singkat Monetra**',
    '',
    '**💸 Catat Pemasukan & Pengeluaran**',
    '• `kopi 18k bca` atau `+gaji 5jt bca`',
    '• `tadi ngopi 25k spay sama isi bensin 50k bca`',
    '• `tf bca gopay 200k` atau `kemarin bensin 50k bca`',
    '',
    '**🧾 Foto Struk & Split Bill**',
    '• Kirim foto struk dengan caption `split bill` atau pilih **Split Bill**',
    '• Contoh: `saya item 1 dan 2, sisanya Budi` atau `bagi rata 3 orang`',
    '',
    '**🤝 Utang, Piutang & Talangan**',
    '• `pinjaman` atau `/piutang` untuk cek daftar tagihan',
    '• `lunas andi bca` atau `nalangin parkir hakim 10k pakai tunai`',
    '',
    '**📊 Saldo, Ringkasan & Tanya Catatan**',
    '• `saldo`, `ringkasan`, `hari ini`, atau `/setsaldo bca 1.5jt`',
    '• _"bulan ini pengeluaran paling besar di kategori apa?"_',
    '',
    '**⚙️ Perintah Lain**',
    '• `undo` • `/reset` • `bantuan`',
  ].join('\n');
}

export function formatParseErrorReply(): string {
  return [
    '🤔 Pesan belum bisa dipahami untuk dicatat.',
    '',
    'Contoh yang bisa langsung dicoba: `Kopi 18k` atau `+Gaji 5jt bca`.',
    'Ketik **help** untuk melihat panduan singkat.',
  ].join('\n');
}

export function formatUnsupportedMessageReply(): string {
  return 'ℹ️ Saat ini Monetra mendukung pencatatan transaksi lewat pesan teks atau foto struk. Ketik **help** untuk panduan singkat.';
}
