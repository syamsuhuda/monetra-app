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
  const title = isExpense ? '💸 Uang Keluar Tercatat' : '💰 Uang Masuk Tercatat';
  const timeText = isBackdated && occurredAt
    ? `${formatDateWIB(occurredAt, timeZone)} (Tanggal Lampau)`
    : formatDateTimeWIB(occurredAt ?? new Date(), timeZone);

  return [
    title,
    `• Item: *${description}*`,
    `• Nominal: *${sign}${formatRupiah(amount)}*`,
    `• Kategori: ${category.icon} ${category.name}`,
    `• Dompet: ${rpcResult.wallet_name ?? '-'} (Sisa: *${formatRupiah(rpcResult.wallet_balance ?? 0)}*)`,
    `• Total Uang di Dompet: *${formatRupiah(rpcResult.total_balance ?? 0)}*`,
    `• Waktu: ${timeText}`,
  ].join('\n');
}

export function formatReconcileReply(result: ReconcileBalanceRpcResult): string {
  if (!result.changed) {
    return [
      `✅ *Saldo ${result.wallet_name ?? '-'} Sudah Sesuai*`,
      `• Saldo saat ini: *${formatRupiah(result.new_balance ?? 0)}*`,
      `• Total Uang di Dompet: *${formatRupiah(result.total_balance ?? 0)}*`,
    ].join('\n');
  }

  const diff = result.diff ?? 0;
  const diffLabel = `${diff >= 0 ? '+' : '-'}${formatRupiah(Math.abs(diff))}`;
  return [
    `⚖️ *Penyesuaian Saldo ${result.wallet_name ?? '-'}*`,
    `• Saldo Sebelumnya: ${formatRupiah(result.previous_balance ?? 0)}`,
    `• Saldo Baru: *${formatRupiah(result.new_balance ?? 0)}*`,
    `• Selisih Penyesuaian: *${diffLabel}*`,
    `• Total Uang di Dompet: *${formatRupiah(result.total_balance ?? 0)}*`,
    `ℹ️ _Penyesuaian saldo ini tidak dihitung sebagai uang masuk/keluar bulanan._`,
  ].join('\n');
}

export function formatTransferReply(
  result: TransferRpcResult,
  timeZone: string,
  occurredAt: Date = new Date()
): string {
  const lines = [
    '🔄 *Transfer Antar-Dompet Berhasil*',
    `• Dari: ${result.from_wallet_name ?? '-'} (Sisa: *${formatRupiah(result.from_wallet_balance ?? 0)}*)`,
    `• Ke: ${result.to_wallet_name ?? '-'} (Saldo: *${formatRupiah(result.to_wallet_balance ?? 0)}*)`,
    `• Nominal: *${formatRupiah(result.amount ?? 0)}*`,
  ];

  if ((result.admin_fee ?? 0) > 0) {
    lines.push(`• Biaya Admin: *${formatRupiah(result.admin_fee ?? 0)}*`);
  }

  lines.push(
    `• Total Uang di Dompet: *${formatRupiah(result.total_balance ?? 0)}*`,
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
      ? availableWallets.map((w) => `\`@${w.slug}\` (${w.name})`).join(', ')
      : 'Belum ada dompet aktif';
  return `⚠️ Dompet *@${walletQuery}* tidak ditemukan.\nDompet tersedia: ${list}`;
}

export function formatUndoReply(result: UndoTransactionRpcResult): string {
  if (!result.undone) {
    return `ℹ️ ${result.message ?? 'Belum ada transaksi yang dapat dibatalkan.'}`;
  }

  const label = result.type === 'income' ? 'Pemasukan' : 'Pengeluaran';
  return [
    '↩️ *Transaksi Terakhir Dibatalkan*',
    `• ${label}: ${result.description ?? '-'} (${formatRupiah(result.amount ?? 0)})`,
    `• Saldo ${result.wallet_name ?? '-'}: *${formatRupiah(result.wallet_balance ?? 0)}*`,
    `• Total Uang di Dompet: *${formatRupiah(result.total_balance ?? 0)}*`,
  ].join('\n');
}

export function formatBalanceReply(wallets: WalletRecord[]): string {
  if (wallets.length === 0) {
    return '👛 Belum ada dompet aktif terdaftar.';
  }

  const totalBalance = wallets.reduce((sum, w) => sum + w.current_balance, 0);
  const lines = wallets.map(
    (w) => `• ${w.name} (\`@${w.slug}\`): *${formatRupiah(w.current_balance)}*`
  );

  return [
    '👛 *Isi Dompet Bos*',
    ...lines,
    '──────────────',
    `Total Uang di Dompet: *${formatRupiah(totalBalance)}*`,
  ].join('\n');
}

export function formatSummaryReply(
  period: 'today' | 'month',
  summary: PeriodSummaryRpcResult
): string {
  const title = period === 'month' ? 'Bulan Ini' : 'Hari Ini';
  const netLabel = period === 'month' ? 'Selisih Bulan Ini' : 'Selisih Hari Ini';
  const lines = [
    `📊 *Ringkasan Keuangan ${title} (WIB)*`,
    `• Uang Masuk: *${formatRupiah(summary.total_income)}*`,
    `• Uang Keluar: *${formatRupiah(summary.total_expense)}*`,
    `• ${netLabel}: *${formatRupiah(summary.net_cashflow)}*`,
    `• Jumlah Catatan: ${summary.tx_count}`,
  ];

  if (summary.recent_transactions.length > 0) {
    lines.push('', '*5 Catatan Terakhir:*');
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
    '🤖 *Panduan Cepat Monetra, Bos!*',
    '',
    '*💸 Catat Uang Masuk & Keluar*',
    '• `kopi 18k bca` • `+gaji 5jt bca`',
    '• `tadi ngopi 25k spay sama isi bensin 50k bca`',
    '• `tf bca gopay 200k` • `kemarin bensin 50k bca`',
    '',
    '*🧾 Foto Struk & Split Bill*',
    '• Kirim foto struk + klik `✂️ Split Bill`',
    '• Contoh: `saya 1 pie dibagi 2 dengan hakim, sisanya bagi rata`',
    '',
    '*🤝 Pinjaman & Talangan*',
    '• `pinjaman` / `/piutang` • `lunas andi bca`',
    '• `barusan nalangin parkir hakim 10k pakai tunai`',
    '',
    '*📊 Saldo, Ringkasan & Tanya AI*',
    '• `saldo` • `ringkasan` • `hari ini` • `/setsaldo bca 1.5jt`',
    '• _"bulan ini paling boros di kategori apa?"_',
    '',
    '*⚙️ Lainnya*',
    '• `undo` • `/reset` • `bantuan`',
  ].join('\n');
}

export function formatParseErrorReply(): string {
  return [
    '🤔 Maaf Bos, format pesan belum dikenali.',
    'Contoh: `Kopi 18k` atau `+Gaji 5jt bca`.',
    'Ketik *help* untuk panduan cepat.',
  ].join('\n');
}

export function formatUnsupportedMessageReply(): string {
  return 'ℹ️ Saat ini hanya mendukung pencatatan transaksi via teks, Bos. Ketik *help* untuk panduan.';
}
