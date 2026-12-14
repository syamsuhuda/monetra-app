import { formatDateTimeWIB, formatDateWIB, formatRupiah } from '../lib/formatter';
import type {
  BotEvent,
  CategoryRecord,
  ConfirmSplitTalanganResult,
  PendingReceiptItem,
  ReceivableRecord,
  ReconcileBalanceRpcResult,
  SettleReceivableResult,
  UndoBatchRpcResult,
  UndoTransactionRpcResult,
  WalletRecord,
} from '../types/domain';
import type { Env } from '../types/env';
import type {
  TelegramInlineKeyboardButton,
  TelegramReplyMarkup,
} from '../types/telegram';
import type { SplitBillResult } from './splitBillService';

export type { TelegramInlineKeyboardButton, TelegramReplyMarkup };

export interface SendTelegramMessageOptions {
  reply_markup?: TelegramReplyMarkup;
  disable_web_page_preview?: boolean;
}

export type ParsedCallbackAction =
  | { action: 'undo_last' }
  | { action: 'undo_tx'; txId: string }
  | { action: 'edit_category'; txId: string }
  | { action: 'edit_wallet'; txId: string }
  | { action: 'edit_back'; txId: string }
  | { action: 'set_category'; txPrefix8: string; categoryId: string }
  | { action: 'set_wallet'; txPrefix8: string; walletId: string }
  | { action: 'undo_batch'; tgMessageId: string }
  | { action: 'receipt_confirm'; draftId: string }
  | { action: 'receipt_cancel'; draftId: string }
  | { action: 'receipt_edit_category'; draftId: string }
  | { action: 'receipt_edit_wallet'; draftId: string }
  | { action: 'receipt_edit_back'; draftId: string }
  | { action: 'receipt_set_category'; draftPrefix8: string; categoryId: string }
  | { action: 'receipt_set_wallet'; draftPrefix8: string; walletId: string }
  | { action: 'receipt_split_prompt'; draftId: string }
  | { action: 'receipt_split_self'; draftId: string }
  | { action: 'receipt_split_talangan'; draftId: string }
  | { action: 'receivable_pick_wallet'; rcvbId: string }
  | { action: 'receivable_settle_wallet'; rcvbPrefix8: string; walletId: string }
  | { action: 'balance_adj_confirm'; adjustmentId: string }
  | { action: 'balance_adj_cancel'; adjustmentId: string }
  | { action: 'debt_delete'; debtId: string }
  | { action: 'unknown' };

const CALLBACK_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseTelegramCallbackData(
  data: string | undefined
): ParsedCallbackAction {
  if (!data) return { action: 'unknown' };
  if (data === 'undo_last') return { action: 'undo_last' };

  const parts = data.split(':');
  if (parts[0] === 'undo' && parts.length === 2 && parts[1]) {
    return { action: 'undo_tx', txId: parts[1] };
  }
  if (parts[0] === 'ec' && parts.length === 2 && parts[1]) {
    return { action: 'edit_category', txId: parts[1] };
  }
  if (parts[0] === 'ew' && parts.length === 2 && parts[1]) {
    return { action: 'edit_wallet', txId: parts[1] };
  }
  if (parts[0] === 'eb' && parts.length === 2 && parts[1]) {
    return { action: 'edit_back', txId: parts[1] };
  }
  if (parts[0] === 'sc' && parts.length === 3 && parts[1] && parts[2]) {
    return { action: 'set_category', txPrefix8: parts[1], categoryId: parts[2] };
  }
  if (parts[0] === 'sw' && parts.length === 3 && parts[1] && parts[2]) {
    return { action: 'set_wallet', txPrefix8: parts[1], walletId: parts[2] };
  }
  if (parts[0] === 'ub' && parts.length === 2 && parts[1]) {
    return { action: 'undo_batch', tgMessageId: parts[1] };
  }
  if (parts[0] === 'rc' && parts.length === 2 && parts[1]) {
    return { action: 'receipt_confirm', draftId: parts[1] };
  }
  if (parts[0] === 'rx' && parts.length === 2 && parts[1]) {
    return { action: 'receipt_cancel', draftId: parts[1] };
  }
  if (parts[0] === 'rec' && parts.length === 2 && parts[1]) {
    return { action: 'receipt_edit_category', draftId: parts[1] };
  }
  if (parts[0] === 'rew' && parts.length === 2 && parts[1]) {
    return { action: 'receipt_edit_wallet', draftId: parts[1] };
  }
  if (parts[0] === 'reb' && parts.length === 2 && parts[1]) {
    return { action: 'receipt_edit_back', draftId: parts[1] };
  }
  if (parts[0] === 'rsc' && parts.length === 3 && parts[1] && parts[2]) {
    return { action: 'receipt_set_category', draftPrefix8: parts[1], categoryId: parts[2] };
  }
  if (parts[0] === 'rsw' && parts.length === 3 && parts[1] && parts[2]) {
    return { action: 'receipt_set_wallet', draftPrefix8: parts[1], walletId: parts[2] };
  }
  if (parts[0] === 'rsp' && parts.length === 2 && parts[1]) {
    return { action: 'receipt_split_prompt', draftId: parts[1] };
  }
  if (parts[0] === 'rss' && parts.length === 2 && parts[1]) {
    return { action: 'receipt_split_self', draftId: parts[1] };
  }
  if (parts[0] === 'rst' && parts.length === 2 && parts[1]) {
    return { action: 'receipt_split_talangan', draftId: parts[1] };
  }
  if (parts[0] === 'pl' && parts.length === 2 && parts[1]) {
    return { action: 'receivable_pick_wallet', rcvbId: parts[1] };
  }
  if (parts[0] === 'plw' && parts.length === 3 && parts[1] && parts[2]) {
    return {
      action: 'receivable_settle_wallet',
      rcvbPrefix8: parts[1],
      walletId: parts[2],
    };
  }
  if (parts[0] === 'bal_ok' && parts.length === 2 && parts[1]) {
    return { action: 'balance_adj_confirm', adjustmentId: parts[1] };
  }
  if (parts[0] === 'bal_no' && parts.length === 2 && parts[1]) {
    return { action: 'balance_adj_cancel', adjustmentId: parts[1] };
  }
  if (
    parts[0] === 'debt_del' &&
    parts.length === 2 &&
    parts[1] &&
    CALLBACK_UUID_REGEX.test(parts[1])
  ) {
    return { action: 'debt_delete', debtId: parts[1] };
  }

  return { action: 'unknown' };
}

/**
 * Escapes HTML special characters for Telegram `parse_mode: 'HTML'`
 * so Rupiah amounts, dots, minuses, or user descriptions never cause formatting errors.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildUndoInlineKeyboard(): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [{ text: '❌ Batalkan', callback_data: 'undo_last' }],
    ],
  };
}

export function buildTransactionQuickEditKeyboard(
  txId: string
): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [
        { text: '🏷️ Kategori', callback_data: `ec:${txId}` },
        { text: '💳 Dompet', callback_data: `ew:${txId}` },
      ],
      [{ text: '❌ Batalkan', callback_data: `undo:${txId}` }],
    ],
  };
}

export function buildReconcileUndoKeyboard(txId: string): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [{ text: '❌ Batalkan', callback_data: `undo:${txId}` }],
    ],
  };
}

export function buildBatchUndoKeyboard(
  tgMessageId: number | string
): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [
        {
          text: '❌ Batalkan Semua',
          callback_data: `ub:${tgMessageId}`,
        },
      ],
    ],
  };
}

export function buildCategoryPickerKeyboard(
  txId: string,
  categories: CategoryRecord[]
): TelegramReplyMarkup {
  const txPrefix8 = txId.slice(0, 8);
  const rows: TelegramInlineKeyboardButton[][] = [];

  for (let i = 0; i < categories.length; i += 2) {
    const row: TelegramInlineKeyboardButton[] = [];
    const first = categories[i];
    row.push({
      text: `${first.icon} ${first.name}`,
      callback_data: `sc:${txPrefix8}:${first.id}`,
    });
    const second = categories[i + 1];
    if (second) {
      row.push({
        text: `${second.icon} ${second.name}`,
        callback_data: `sc:${txPrefix8}:${second.id}`,
      });
    }
    rows.push(row);
  }

  rows.push([{ text: '⬅️ Kembali', callback_data: `eb:${txId}` }]);
  return { inline_keyboard: rows };
}

export function buildWalletPickerKeyboard(
  txId: string,
  wallets: WalletRecord[]
): TelegramReplyMarkup {
  const txPrefix8 = txId.slice(0, 8);
  const rows: TelegramInlineKeyboardButton[][] = [];

  for (let i = 0; i < wallets.length; i += 2) {
    const row: TelegramInlineKeyboardButton[] = [];
    const first = wallets[i];
    row.push({
      text: `💳 ${first.name}`,
      callback_data: `sw:${txPrefix8}:${first.id}`,
    });
    const second = wallets[i + 1];
    if (second) {
      row.push({
        text: `💳 ${second.name}`,
        callback_data: `sw:${txPrefix8}:${second.id}`,
      });
    }
    rows.push(row);
  }

  rows.push([{ text: '⬅️ Kembali', callback_data: `eb:${txId}` }]);
  return { inline_keyboard: rows };
}

export function buildReceiptPreviewKeyboard(
  draftId: string
): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [
        { text: '✅ Simpan', callback_data: `rc:${draftId}` },
        { text: '❌ Batal', callback_data: `rx:${draftId}` },
      ],
      [
        { text: '🏷️ Kategori', callback_data: `rec:${draftId}` },
        { text: '💳 Dompet', callback_data: `rew:${draftId}` },
      ],
      [{ text: '✂️ Split Bill', callback_data: `rsp:${draftId}` }],
    ],
  };
}

export function buildSplitPromptKeyboard(draftId: string): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [{ text: '⬅️ Kembali ke Preview', callback_data: `reb:${draftId}` }],
    ],
  };
}

export function buildSplitResultKeyboard(draftId: string): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [{ text: '✅ Simpan Porsi Saya', callback_data: `rss:${draftId}` }],
      [{ text: '💳 Bayar Semua (Talangi)', callback_data: `rst:${draftId}` }],
      [
        { text: '✏️ Ubah Pembagian', callback_data: `rsp:${draftId}` },
        { text: '💳 Dompet', callback_data: `rew:${draftId}` },
      ],
      [
        { text: '🏷️ Kategori', callback_data: `rec:${draftId}` },
        { text: '❌ Batal', callback_data: `rx:${draftId}` },
      ],
    ],
  };
}

export function buildReceivablesKeyboard(
  receivables: ReceivableRecord[]
): TelegramReplyMarkup {
  const rows: TelegramInlineKeyboardButton[][] = receivables
    .slice(0, 10)
    .map((r) => {
      const owed = Math.max(0, Number(r.total_amount) - Number(r.paid_amount));
      return [
        {
          text: `✅ Lunas: ${r.debtor_name} ${formatRupiah(owed)}`,
          callback_data: `pl:${r.id}`,
        },
      ];
    });

  return { inline_keyboard: rows };
}

export function buildReceivableWalletKeyboard(
  rcvbId: string,
  wallets: WalletRecord[]
): TelegramReplyMarkup {
  const prefix8 = rcvbId.slice(0, 8);
  const rows: TelegramInlineKeyboardButton[][] = [];

  for (let i = 0; i < wallets.length; i += 2) {
    const row: TelegramInlineKeyboardButton[] = [
      {
        text: `💳 ${wallets[i].name}`,
        callback_data: `plw:${prefix8}:${wallets[i].id}`,
      },
    ];
    if (wallets[i + 1]) {
      row.push({
        text: `💳 ${wallets[i + 1].name}`,
        callback_data: `plw:${prefix8}:${wallets[i + 1].id}`,
      });
    }
    rows.push(row);
  }

  return { inline_keyboard: rows };
}

export function buildReceiptCategoryPickerKeyboard(
  draftId: string,
  categories: CategoryRecord[]
): TelegramReplyMarkup {
  const draftPrefix8 = draftId.slice(0, 8);
  const rows: TelegramInlineKeyboardButton[][] = [];

  for (let i = 0; i < categories.length; i += 2) {
    const row: TelegramInlineKeyboardButton[] = [];
    const first = categories[i];
    row.push({
      text: `${first.icon} ${first.name}`,
      callback_data: `rsc:${draftPrefix8}:${first.id}`,
    });
    const second = categories[i + 1];
    if (second) {
      row.push({
        text: `${second.icon} ${second.name}`,
        callback_data: `rsc:${draftPrefix8}:${second.id}`,
      });
    }
    rows.push(row);
  }

  rows.push([{ text: '⬅️ Kembali', callback_data: `reb:${draftId}` }]);
  return { inline_keyboard: rows };
}

export function buildReceiptWalletPickerKeyboard(
  draftId: string,
  wallets: WalletRecord[]
): TelegramReplyMarkup {
  const draftPrefix8 = draftId.slice(0, 8);
  const rows: TelegramInlineKeyboardButton[][] = [];

  for (let i = 0; i < wallets.length; i += 2) {
    const row: TelegramInlineKeyboardButton[] = [];
    const first = wallets[i];
    row.push({
      text: `💳 ${first.name}`,
      callback_data: `rsw:${draftPrefix8}:${first.id}`,
    });
    const second = wallets[i + 1];
    if (second) {
      row.push({
        text: `💳 ${second.name}`,
        callback_data: `rsw:${draftPrefix8}:${second.id}`,
      });
    }
    rows.push(row);
  }

  rows.push([{ text: '⬅️ Kembali', callback_data: `reb:${draftId}` }]);
  return { inline_keyboard: rows };
}

const TELEGRAM_API_TIMEOUT_MS = 15_000;
const MAX_TELEGRAM_FILE_DOWNLOAD_BYTES = 4 * 1024 * 1024; // 4 MB

export async function sendTelegramMessage(
  env: Pick<Env, 'TELEGRAM_BOT_TOKEN'>,
  chatId: number | string,
  htmlText: string,
  options?: SendTelegramMessageOptions
): Promise<number | null> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  }

  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: options?.disable_web_page_preview ?? true,
      ...(options?.reply_markup ? { reply_markup: options.reply_markup } : {}),
    }),
    signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Telegram sendMessage HTTP ${response.status}`);
  }

  try {
    const data = (await response.json()) as {
      ok?: boolean;
      result?: { message_id?: number };
    };
    return data.result?.message_id ?? null;
  } catch {
    return null;
  }
}

export async function getFilePath(
  env: Pick<Env, 'TELEGRAM_BOT_TOKEN'>,
  fileId: string
): Promise<string> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  }

  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
  });
  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    console.error('[telegram] getFile failed:', {
      status: response.status,
      url: 'https://api.telegram.org/bot<REDACTED>/getFile',
      body: errBody,
    });
    throw new Error(`Telegram getFile HTTP ${response.status}`);
  }

  const body = (await response.json()) as {
    ok?: boolean;
    result?: { file_path?: string };
  };

  if (!body.ok || !body.result?.file_path) {
    throw new Error('Telegram getFile returned empty file_path');
  }

  return body.result.file_path;
}

export async function downloadFileAsBuffer(
  env: Pick<Env, 'TELEGRAM_BOT_TOKEN'>,
  filePath: string
): Promise<ArrayBuffer> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  }

  const url = `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
  });
  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    console.error('[telegram] file download failed:', {
      status: response.status,
      url: `https://api.telegram.org/file/bot<REDACTED>/${filePath}`,
      body: errBody,
    });
    throw new Error(`Telegram file download HTTP ${response.status}`);
  }

  const contentLength = response.headers?.get?.('content-length');
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > MAX_TELEGRAM_FILE_DOWNLOAD_BYTES) {
      throw new Error('Telegram file exceeds 4 MB limit');
    }
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_TELEGRAM_FILE_DOWNLOAD_BYTES) {
    throw new Error('Telegram file exceeds 4 MB limit');
  }

  return buffer;
}

export async function editTelegramMessageText(
  env: Pick<Env, 'TELEGRAM_BOT_TOKEN'>,
  chatId: number | string,
  messageId: number,
  htmlText: string,
  options?: SendTelegramMessageOptions
): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  }

  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: options?.disable_web_page_preview ?? true,
      ...(options?.reply_markup ? { reply_markup: options.reply_markup } : {}),
    }),
    signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Telegram editMessageText HTTP ${response.status}`);
  }
}

export async function answerCallbackQuery(
  env: Pick<Env, 'TELEGRAM_BOT_TOKEN'>,
  callbackQueryId: string,
  text?: string
): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  }

  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    }),
    signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Telegram answerCallbackQuery HTTP ${response.status}`);
  }
}

export function formatReceiptPreviewHtml(params: {
  merchant: string;
  items: PendingReceiptItem[];
  amount: number;
  subtotal?: number | null;
  extraAmount?: number | null;
  occurredAt: string | Date;
  categoryIcon: string;
  categoryName: string;
  walletName: string;
  timeZone: string;
  lowConfidence?: boolean;
}): string {
  const lines: string[] = [
    '🧾 <b>Ringkasan Struk (Belum Disimpan)</b>',
    '',
    `• Tempat: <b>${escapeHtml(params.merchant)}</b>`,
    `• Tanggal: ${escapeHtml(formatDateWIB(params.occurredAt, params.timeZone))}`,
    `• Kategori: ${escapeHtml(params.categoryIcon)} ${escapeHtml(params.categoryName)}`,
    `• Dompet: ${escapeHtml(params.walletName)}`,
  ];

  if (params.items.length > 0) {
    lines.push('', '<b>Daftar Item:</b>');
    const shown = params.items.slice(0, 8);
    shown.forEach((item, idx) => {
      lines.push(
        `${idx + 1}. ${item.qty}x ${escapeHtml(item.name)} — ${escapeHtml(formatRupiah(item.subtotal))}`
      );
    });
    if (params.items.length > 8) {
      lines.push(`<i>...dan ${params.items.length - 8} item lainnya</i>`);
    }
  }

  const totalLines: string[] = [];
  if (params.subtotal && params.subtotal > 0 && params.subtotal !== params.amount) {
    const extra = params.extraAmount ?? params.amount - params.subtotal;
    totalLines.push(`• Subtotal: ${escapeHtml(formatRupiah(params.subtotal))}`);
    if (extra !== 0) {
      const sign = extra >= 0 ? '+' : '-';
      totalLines.push(
        `• Pajak/Layanan/Diskon: ${sign}${escapeHtml(formatRupiah(Math.abs(extra)))}`
      );
    }
  }
  totalLines.push(
    `<b>Total Bayar: ${escapeHtml(formatRupiah(params.amount))}</b>`
  );
  lines.push('', ...totalLines);

  if (params.lowConfidence) {
    lines.push(
      '',
      '⚠️ <i>Foto struk agak buram — mohon cek lagi daftar item, total, dan dompetnya sebelum disimpan.</i>'
    );
  }

  return lines.join('\n');
}

export function formatSplitPromptHtml(
  merchant: string,
  items: PendingReceiptItem[],
  grandTotal: number
): string {
  const lines = [
    `✂️ <b>Split Bill — ${escapeHtml(merchant)}</b>`,
    `Total: <b>${escapeHtml(formatRupiah(grandTotal))}</b>`,
    '',
    '<b>Daftar Item:</b>',
    ...items.map(
      (it, idx) =>
        `${idx + 1}. ${it.qty}x ${escapeHtml(it.name)} — ${escapeHtml(formatRupiah(it.subtotal))}`
    ),
    '',
    '<b>Balas pesan ini dengan pembagiannya, contoh:</b>',
    '• <code>saya 4 egg tart 1 container, andi sisanya</code>',
    '• <code>saya item 1, budi item 2, patungan item 3</code>',
    '• <code>bagi rata 3</code>',
    '',
    '<i>Ketik <b>batal</b> jika ingin membatalkan.</i>',
  ];
  return lines.join('\n');
}

export function formatSplitResultHtml(params: {
  merchant: string;
  occurredAt: string | Date;
  walletName: string;
  categoryIcon: string;
  categoryName: string;
  split: SplitBillResult;
  timeZone: string;
}): string {
  const { split } = params;
  const lines: string[] = [
    `✂️ <b>Hasil Split Bill — ${escapeHtml(params.merchant)}</b>`,
    '',
    `• Tanggal: ${escapeHtml(formatDateWIB(params.occurredAt, params.timeZone))}`,
    `• Dompet: ${escapeHtml(params.walletName)}`,
    `• Kategori: ${escapeHtml(params.categoryIcon)} ${escapeHtml(params.categoryName)}`,
    `• Total: <b>${escapeHtml(formatRupiah(split.grand_total))}</b>`,
    '',
    '<b>Rincian Per Orang:</b>',
  ];

  for (const p of split.people) {
    const extraNote =
      p.extra_share !== 0
        ? ` (${escapeHtml(formatRupiah(p.items_subtotal))} ${p.extra_share >= 0 ? '+' : '-'}${escapeHtml(formatRupiah(Math.abs(p.extra_share)))} pajak/diskon)`
        : '';
    lines.push(
      `• <b>${escapeHtml(p.name)}</b>: <b>${escapeHtml(formatRupiah(p.final_amount))}</b>${extraNote}`
    );
    lines.push(`  <i>${escapeHtml(p.items_summary)}</i>`);
  }

  if (split.unassigned_items.length > 0) {
    lines.push(
      '',
      `⚠️ <i>Item belum terbagi: ${escapeHtml(split.unassigned_items.join(', '))}</i>`
    );
  }

  lines.push('', '<b>Teks Siap Kirim:</b>', `<pre>${escapeHtml(split.share_text)}</pre>`);
  return lines.join('\n');
}

export function formatTalanganConfirmedHtml(
  res: ConfirmSplitTalanganResult
): string {
  const lines = [
    `💳 <b>Split Bill &amp; Talangan Tercatat — ${escapeHtml(res.merchant ?? '-')}</b>`,
    '',
    `• Total terpotong dari ${escapeHtml(res.wallet_name ?? '-')}: <b>-${escapeHtml(formatRupiah(res.grand_total ?? 0))}</b>`,
    `• Bagian saya (pengeluaran): <b>${escapeHtml(formatRupiah(res.my_amount ?? 0))}</b>`,
    `• Talangan teman (${res.receivables_count ?? 0} tagihan — ${escapeHtml(res.friend_names ?? '-')}): <b>${escapeHtml(formatRupiah(res.others_total ?? 0))}</b>`,
    `• Sisa saldo ${escapeHtml(res.wallet_name ?? '-')}: <b>${escapeHtml(formatRupiah(res.wallet_balance ?? 0))}</b>`,
    `• Total saldo dompet: <b>${escapeHtml(formatRupiah(res.total_balance ?? 0))}</b>`,
    '',
    '<i>ℹ️ Dana talangan tidak dihitung sebagai pengeluaran pribadi. Ketik <b>/piutang</b> untuk mencatat saat teman sudah mengganti.</i>',
  ];
  return lines.join('\n');
}

export function formatReceivablesListHtml(
  receivables: ReceivableRecord[],
  timeZone: string
): string {
  if (receivables.length === 0) {
    return '✅ <b>Semua tagihan talangan sudah lunas.</b>';
  }

  let grandTotal = 0;
  const lines = ['📒 <b>Daftar Talangan &amp; Tagihan Aktif</b>', ''];

  for (const r of receivables) {
    const owed = Math.max(0, Number(r.total_amount) - Number(r.paid_amount));
    grandTotal += owed;
    lines.push(
      `• <b>${escapeHtml(r.debtor_name)}</b> — <b>${escapeHtml(formatRupiah(owed))}</b>`
    );
    lines.push(
      `  ${escapeHtml(r.merchant)} (${escapeHtml(formatDateWIB(r.occurred_at, timeZone))})${r.items_summary ? ` — <i>${escapeHtml(r.items_summary)}</i>` : ''}`
    );
  }

  lines.push(
    '',
    `Total belum kembali: <b>${escapeHtml(formatRupiah(grandTotal))}</b>`,
    '',
    '<i>Ketik <code>lunas nama</code> atau klik tombol di bawah saat teman sudah transfer.</i>'
  );
  return lines.join('\n');
}

export function formatSettleReceivableHtml(
  res: SettleReceivableResult
): string {
  if (!res.settled) {
    return `ℹ️ ${escapeHtml(res.message ?? 'Tidak ada tagihan aktif yang cocok.')}`;
  }

  const lines = [
    '✅ <b>Pelunasan Tagihan Tercatat</b>',
    '',
    `• Dari: <b>${escapeHtml(res.debtor_name ?? '-')}</b>`,
    `• Nominal diterima: <b>+${escapeHtml(formatRupiah(res.paid_amount ?? 0))}</b>`,
    `• Masuk ke dompet: ${escapeHtml(res.wallet_name ?? '-')} (saldo <b>${escapeHtml(formatRupiah(res.wallet_balance ?? 0))}</b>)`,
    `• Total saldo dompet: <b>${escapeHtml(formatRupiah(res.total_balance ?? 0))}</b>`,
  ];

  if ((res.remaining_debt ?? 0) > 0) {
    lines.push(
      `• Sisa tagihan ${escapeHtml(res.debtor_name ?? '-')}: <b>${escapeHtml(formatRupiah(res.remaining_debt ?? 0))}</b>`
    );
  } else {
    lines.push(`• Status: <b>Lunas sepenuhnya</b> 🎉`);
  }

  lines.push('', '<i>ℹ️ Pelunasan talangan tidak dihitung sebagai pemasukan bulanan.</i>');
  return lines.join('\n');
}

export function formatTelegramTransactionCard(params: {
  txType: 'expense' | 'income';
  description: string;
  amount: number;
  categoryIcon: string;
  categoryName: string;
  walletName: string;
  walletBalance: number;
  totalBalance: number;
  occurredAt: Date | string;
  timeZone: string;
  isBackdated?: boolean;
}): string {
  const isExpense = params.txType === 'expense';
  const sign = isExpense ? '-' : '+';
  const title = isExpense
    ? '💸 <b>Pengeluaran Tercatat</b>'
    : '💰 <b>Pemasukan Tercatat</b>';
  const balanceLabel = isExpense ? 'Sisa saldo' : 'Saldo terbaru';

  const timeText = params.isBackdated
    ? `${formatDateWIB(params.occurredAt, params.timeZone)} (Tanggal sebelumnya)`
    : formatDateTimeWIB(params.occurredAt, params.timeZone);

  return [
    title,
    '',
    `• Keterangan: <b>${escapeHtml(params.description)}</b>`,
    `• Nominal: <b>${sign}${escapeHtml(formatRupiah(params.amount))}</b>`,
    `• Kategori: ${escapeHtml(params.categoryIcon)} ${escapeHtml(params.categoryName)}`,
    `• Dompet: ${escapeHtml(params.walletName)}`,
    `• ${balanceLabel}: <b>${escapeHtml(formatRupiah(params.walletBalance))}</b>`,
    `• Total saldo dompet: <b>${escapeHtml(formatRupiah(params.totalBalance))}</b>`,
    `• Waktu: ${escapeHtml(timeText)}`,
  ].join('\n');
}

export function formatTelegramUndoReply(result: UndoTransactionRpcResult): string {
  if (!result.undone) {
    return `ℹ️ ${escapeHtml(result.message ?? 'Belum ada transaksi yang dapat dibatalkan.')}`;
  }

  const label =
    result.type === 'income'
      ? 'Pemasukan'
      : result.type === 'adjustment'
        ? 'Penyesuaian'
        : 'Pengeluaran';
  return [
    '↩️ <b>Transaksi Dibatalkan</b>',
    '',
    `• ${label}: ${escapeHtml(result.description ?? '-')} (${escapeHtml(formatRupiah(result.amount ?? 0))})`,
    `• Saldo ${escapeHtml(result.wallet_name ?? '-')}: <b>${escapeHtml(formatRupiah(result.wallet_balance ?? 0))}</b>`,
    `• Total saldo dompet: <b>${escapeHtml(formatRupiah(result.total_balance ?? 0))}</b>`,
  ].join('\n');
}

export function formatTelegramBatchUndoReply(
  result: UndoBatchRpcResult
): string {
  if (!result.undone) {
    return `ℹ️ ${escapeHtml(result.message ?? 'Catatan transaksi ini sudah dibatalkan atau tidak ditemukan.')}`;
  }

  return [
    `↩️ <b>${result.undone_count} Catatan Transaksi Dibatalkan</b>`,
    '',
    `• Total saldo dompet terbaru: <b>${escapeHtml(formatRupiah(result.total_balance ?? 0))}</b>`,
  ].join('\n');
}

export function formatTelegramReconcileReply(
  result: ReconcileBalanceRpcResult
): string {
  if (!result.changed) {
    return [
      `✅ <b>Saldo ${escapeHtml(result.wallet_name ?? '-')} Sudah Sesuai</b>`,
      '',
      `• Saldo saat ini: <b>${escapeHtml(formatRupiah(result.new_balance ?? 0))}</b>`,
      `• Total saldo dompet: <b>${escapeHtml(formatRupiah(result.total_balance ?? 0))}</b>`,
    ].join('\n');
  }

  const diff = result.diff ?? 0;
  const diffLabel = `${diff >= 0 ? '+' : '-'}${formatRupiah(Math.abs(diff))}`;
  return [
    `⚖️ <b>Penyesuaian Saldo ${escapeHtml(result.wallet_name ?? '-')}</b>`,
    '',
    `• Saldo sebelumnya: ${escapeHtml(formatRupiah(result.previous_balance ?? 0))}`,
    `• Saldo baru: <b>${escapeHtml(formatRupiah(result.new_balance ?? 0))}</b>`,
    `• Selisih: <b>${escapeHtml(diffLabel)}</b>`,
    `• Total saldo dompet: <b>${escapeHtml(formatRupiah(result.total_balance ?? 0))}</b>`,
    '',
    '<i>ℹ️ Penyesuaian ini tidak dihitung sebagai pemasukan atau pengeluaran bulanan.</i>',
  ].join('\n');
}

export function formatTelegramEventReply(
  event: BotEvent,
  timeZone: string
): string {
  switch (event.type) {
    case 'transaction_recorded':
      return formatTelegramTransactionCard({
        txType: event.txType,
        description: event.description,
        amount: event.amount,
        categoryIcon: event.category.icon,
        categoryName: event.category.name,
        walletName: event.walletName,
        walletBalance: event.walletBalance,
        totalBalance: event.totalBalance,
        occurredAt: event.occurredAt,
        timeZone,
        isBackdated: event.isBackdated,
      });

    case 'transfer_recorded': {
      const r = event.result;
      const timeText = event.isBackdated
        ? `${formatDateWIB(event.occurredAt, timeZone)} (Tanggal sebelumnya)`
        : formatDateTimeWIB(event.occurredAt, timeZone);

      const lines = [
        '🔄 <b>Transfer Antar-Dompet Berhasil</b>',
        '',
        `• Dari: ${escapeHtml(r.from_wallet_name ?? '-')} (sisa <b>${escapeHtml(formatRupiah(r.from_wallet_balance ?? 0))}</b>)`,
        `• Ke: ${escapeHtml(r.to_wallet_name ?? '-')} (saldo <b>${escapeHtml(formatRupiah(r.to_wallet_balance ?? 0))}</b>)`,
        `• Nominal: <b>${escapeHtml(formatRupiah(r.amount ?? 0))}</b>`,
      ];
      if ((r.admin_fee ?? 0) > 0) {
        lines.push(
          `• Biaya admin: <b>${escapeHtml(formatRupiah(r.admin_fee ?? 0))}</b>`
        );
      }
      lines.push(
        `• Total saldo dompet: <b>${escapeHtml(formatRupiah(r.total_balance ?? 0))}</b>`,
        `• Waktu: ${escapeHtml(timeText)}`
      );
      return lines.join('\n');
    }

    case 'reconcile_recorded':
      return formatTelegramReconcileReply(event.result);

    case 'batch_recorded': {
      const lines: string[] = [
        `📦 <b>${event.items.length} Catatan Tersimpan${event.errors.length > 0 ? ` (${event.errors.length} gagal)` : ''}</b>`,
        '',
      ];

      for (const item of event.items) {
        const dateNote =
          item.isBackdated && item.occurredAt
            ? ` [${escapeHtml(formatDateWIB(item.occurredAt, timeZone))}]`
            : '';
        lines.push(
          `${item.lineNumber}. ${escapeHtml(item.summaryText)}${dateNote}`
        );
      }

      if (event.errors.length > 0) {
        lines.push('', '⚠️ <b>Catatan Gagal:</b>');
        for (const err of event.errors) {
          lines.push(
            `• Baris ${err.lineNumber} (<code>${escapeHtml(err.rawLine)}</code>): ${escapeHtml(err.reason)}`
          );
        }
      }

      if (event.affectedWallets.length > 0) {
        lines.push('', '💳 <b>Saldo Dompet Terkait:</b>');
        for (const w of event.affectedWallets) {
          lines.push(
            `• ${escapeHtml(w.name)}: <b>${escapeHtml(formatRupiah(w.current_balance))}</b>`
          );
        }
        lines.push(
          `• Total saldo dompet: <b>${escapeHtml(formatRupiah(event.totalBalance))}</b>`
        );
      }

      return lines.join('\n');
    }

    case 'same_wallet_transfer':
      return '⚠️ Dompet asal dan tujuan transfer tidak boleh sama.';

    case 'wallet_not_found': {
      const list =
        event.availableWallets.length > 0
          ? event.availableWallets
              .map((w) => escapeHtml(w.name))
              .join(', ')
          : 'Belum ada dompet aktif';
      return `⚠️ Dompet <b>${escapeHtml(event.walletQuery)}</b> belum ditemukan.\n\n<b>Dompet aktif:</b>\n${list}`;
    }

    case 'no_active_wallet':
      return '⚠️ Anda belum memiliki dompet aktif. Silakan tambahkan dompet terlebih dahulu.';

    case 'undo':
      return formatTelegramUndoReply(event.result);

    case 'balance': {
      if (event.wallets.length === 0) {
        return '👛 Belum ada dompet aktif terdaftar.';
      }
      const total = event.wallets.reduce((sum, w) => sum + w.current_balance, 0);
      const lines = event.wallets.map(
        (w) =>
          `• ${escapeHtml(w.name)}: <b>${escapeHtml(formatRupiah(w.current_balance))}</b>`
      );
      return [
        '👛 <b>Saldo Dompet Saat Ini</b>',
        '',
        ...lines,
        '',
        `Total saldo dompet: <b>${escapeHtml(formatRupiah(total))}</b>`,
      ].join('\n');
    }

    case 'summary': {
      const title = event.period === 'month' ? 'Bulan Ini' : 'Hari Ini';
      const lines = [
        `📊 <b>Ringkasan Keuangan ${title}</b>`,
        '',
        `• Pemasukan: <b>${escapeHtml(formatRupiah(event.summary.total_income))}</b>`,
        `• Pengeluaran: <b>${escapeHtml(formatRupiah(event.summary.total_expense))}</b>`,
        `• Selisih: <b>${escapeHtml(formatRupiah(event.summary.net_cashflow))}</b>`,
        `• Jumlah catatan: ${event.summary.tx_count}`,
      ];

      if (event.summary.recent_transactions.length > 0) {
        lines.push('', '<b>5 Catatan Terakhir:</b>');
        for (const tx of event.summary.recent_transactions) {
          const sign = tx.type === 'income' ? '+' : '-';
          lines.push(
            `• ${escapeHtml(tx.category_icon)} ${escapeHtml(tx.description)}: ${sign}${escapeHtml(formatRupiah(tx.amount))} (${escapeHtml(tx.wallet_name)})`
          );
        }
      }

      return lines.join('\n');
    }

    case 'receivables_list':
      return formatReceivablesListHtml(event.receivables, timeZone);

    case 'receivable_settled':
      return formatSettleReceivableHtml(event.result);

    case 'split_ready':
      return formatSplitResultHtml({
        merchant: event.draft.merchant,
        occurredAt: event.draft.occurred_at,
        walletName: event.walletName,
        categoryIcon: event.categoryIcon,
        categoryName: event.categoryName,
        split: event.split,
        timeZone,
      });

    case 'split_cancelled':
      return '↩️ Pembagian struk dibatalkan. Struk kembali ke pratinjau awal (belum disimpan).';

    case 'split_error':
      return escapeHtml(event.message);

    case 'reset_history':
      return '🧹 Riwayat obrolan sudah dibersihkan. Ada yang bisa dibantu?';

    case 'agent_reply':
      return event.htmlText;

    case 'help':
      return [
        '🤖 <b>Panduan Singkat Monetra</b>',
        '',
        '<b>💸 Catat Pemasukan &amp; Pengeluaran</b>',
        '• <code>kopi 18k bca</code> atau <code>+gaji 5jt bca</code>',
        '• <code>tadi ngopi 25k spay sama isi bensin 50k bca</code>',
        '• <code>tf bca gopay 200k</code> atau <code>kemarin bensin 50k bca</code>',
        '',
        '<b>🧾 Foto Struk &amp; Split Bill</b>',
        '• Kirim foto struk, lalu pilih <code>✂️ Split Bill</code>',
        '• Contoh: <code>saya 1 pie dibagi 2 dengan hakim, sisanya bagi rata</code>',
        '',
        '<b>🤝 Utang, Piutang &amp; Talangan</b>',
        '• <code>pinjaman</code> atau <code>/piutang</code> untuk cek daftar tagihan',
        '• <code>lunas andi bca</code> atau <code>nalangin parkir hakim 10k pakai tunai</code>',
        '',
        '<b>📊 Saldo, Ringkasan &amp; Tanya Catatan</b>',
        '• <code>saldo</code>, <code>ringkasan</code>, <code>hari ini</code>, atau <code>/setsaldo bca 1.5jt</code>',
        '• <i>"bulan ini pengeluaran paling besar di kategori apa?"</i>',
        '',
        '<b>⚙️ Perintah Lain</b>',
        '• <code>undo</code> • <code>/reset</code> • <code>bantuan</code>',
      ].join('\n');

    case 'parse_error':
      return [
        '🤔 Pesan belum bisa dipahami untuk dicatat.',
        '',
        'Contoh yang bisa langsung dicoba: <code>Kopi 18k</code> atau <code>+Gaji 5jt bca</code>.',
        'Ketik <b>/help</b> untuk melihat panduan singkat.',
      ].join('\n');
  }
}

export function formatTelegramUnlinkedUserReply(chatId: number): string {
  return [
    '🔗 <b>Akun Telegram Belum Terhubung</b>',
    '',
    `Chat ID Anda: <code>${escapeHtml(String(chatId))}</code>`,
    '',
    'Silakan masukkan Chat ID di atas pada pengaturan akun Monetra atau hubungi admin.',
  ].join('\n');
}

export function formatTelegramUnsupportedReply(): string {
  return 'ℹ️ Saat ini Monetra mendukung pencatatan via pesan teks atau foto struk. Ketik <b>/help</b> untuk melihat panduan singkat.';
}
