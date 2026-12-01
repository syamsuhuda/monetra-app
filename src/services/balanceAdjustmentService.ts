import type { SupabaseClient } from '@supabase/supabase-js';
import { formatRupiah } from '../lib/formatter';
import { NegativeTargetBalanceError } from '../lib/insufficientBalance';
import type { WalletRecord, WebChatButton } from '../types/domain';
import type { TelegramReplyMarkup } from '../types/telegram';
import { executeAccountReconciliation } from './reconciliationService';
import type { TransactionService } from './transactionService';

const BALANCE_ADJUSTMENT_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface BalanceAdjustmentChange {
  walletId: string;
  walletName: string;
  previousBalance: number;
  targetBalance: number;
  delta: number;
}

export interface PendingBalanceAdjustmentRecord {
  id: string;
  user_id: string;
  changes: BalanceAdjustmentChange[];
  reason: string | null;
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired';
  expires_at: string;
  created_at: string;
}

export type CreateBalanceAdjustmentResult =
  | {
      kind: 'unchanged';
      plainText: string;
      htmlText: string;
    }
  | {
      kind: 'pending';
      record: PendingBalanceAdjustmentRecord;
      plainText: string;
      htmlText: string;
      webButtons: WebChatButton[];
      telegramMarkup: TelegramReplyMarkup;
    };

export interface BalanceAdjustmentResolution {
  ok: boolean;
  status: 'confirmed' | 'cancelled' | 'expired' | 'already_processed' | 'not_found';
  plainText: string;
  htmlText: string;
}

const CONFIRM_TEXT_REGEX =
  /^(?:ya|iya|yes|y|ok|oke|okay|lanjut|setuju|gas|konfirmasi|confirm)$/i;

const CANCEL_TEXT_REGEX =
  /^(?:batal|tidak|gak\s+jadi|nggak\s+jadi|ga\s+jadi|cancel|no|jangan)$/i;

export function isConfirmBalanceReply(text: string): boolean {
  return CONFIRM_TEXT_REGEX.test(text.trim());
}

export function isCancelBalanceReply(text: string): boolean {
  return CANCEL_TEXT_REGEX.test(text.trim());
}

export function buildBalanceAdjustmentWebButtons(
  adjustmentId: string
): WebChatButton[] {
  return [
    {
      label: '✅ Ya, Ubah Saldo',
      action: 'confirm_balance_adjustment',
      payload: adjustmentId,
    },
    {
      label: '❌ Batal',
      action: 'cancel_balance_adjustment',
      payload: adjustmentId,
    },
  ];
}

export function buildTelegramBalanceAdjustmentKeyboard(
  adjustmentId: string
): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [
        { text: '✅ Ya, Ubah Saldo', callback_data: `bal_ok:${adjustmentId}` },
        { text: '❌ Batal', callback_data: `bal_no:${adjustmentId}` },
      ],
    ],
  };
}

function escapeHtmlBasic(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatSignedDelta(delta: number): string {
  if (delta > 0) return `+${formatRupiah(delta)}`;
  if (delta < 0) return `-${formatRupiah(Math.abs(delta))}`;
  return formatRupiah(0);
}

function buildPendingMessage(
  changes: BalanceAdjustmentChange[],
  reason: string | null
): { plainText: string; htmlText: string } {
  const plainLines: string[] = ['⚠️ **Konfirmasi Perubahan Saldo**', ''];
  const htmlLines: string[] = ['⚠️ <b>Konfirmasi Perubahan Saldo</b>', ''];

  if (changes.length === 1) {
    const ch = changes[0];
    plainLines.push(
      `• Dompet: ${ch.walletName}`,
      `• Saldo saat ini: ${formatRupiah(ch.previousBalance)}`,
      `• Saldo baru: **${formatRupiah(ch.targetBalance)}**`,
      `• Selisih: **${formatSignedDelta(ch.delta)}**`
    );
    htmlLines.push(
      `• Dompet: <b>${escapeHtmlBasic(ch.walletName)}</b>`,
      `• Saldo saat ini: ${escapeHtmlBasic(formatRupiah(ch.previousBalance))}`,
      `• Saldo baru: <b>${escapeHtmlBasic(formatRupiah(ch.targetBalance))}</b>`,
      `• Selisih: <code>${escapeHtmlBasic(formatSignedDelta(ch.delta))}</code>`
    );
  } else {
    for (const ch of changes) {
      plainLines.push(
        `• ${ch.walletName}: ${formatRupiah(ch.previousBalance)} → **${formatRupiah(ch.targetBalance)}** (${formatSignedDelta(ch.delta)})`
      );
      htmlLines.push(
        `• <b>${escapeHtmlBasic(ch.walletName)}</b>: ${escapeHtmlBasic(formatRupiah(ch.previousBalance))} → <b>${escapeHtmlBasic(formatRupiah(ch.targetBalance))}</b> (<code>${escapeHtmlBasic(formatSignedDelta(ch.delta))}</code>)`
      );
    }
  }

  if (reason) {
    plainLines.push(`• Alasan: ${reason}`);
    htmlLines.push(`• Alasan: <i>${escapeHtmlBasic(reason)}</i>`);
  }

  plainLines.push('', 'Apakah perubahan saldo ini sudah sesuai?');
  htmlLines.push('', 'Apakah perubahan saldo ini sudah sesuai?');

  return {
    plainText: plainLines.join('\n'),
    htmlText: htmlLines.join('\n'),
  };
}

export async function createPendingBalanceAdjustment(params: {
  supabase: SupabaseClient;
  userId: string;
  targets: Array<{ wallet: WalletRecord; targetBalance: number }>;
  reason?: string | null;
}): Promise<CreateBalanceAdjustmentResult> {
  const { supabase, userId, targets } = params;
  const cleanReason = params.reason?.trim() || null;

  const allChanges: BalanceAdjustmentChange[] = targets.map(
    ({ wallet, targetBalance }) => {
      if (!Number.isFinite(targetBalance) || Math.round(targetBalance) < 0) {
        throw new NegativeTargetBalanceError(
          `Saldo dompet ${wallet.name} tidak boleh negatif (diminta ${formatRupiah(targetBalance)}). Saldo dompet minimal Rp0.`
        );
      }
      const normalizedTarget = Math.round(targetBalance);
      const previousBalance = Math.round(Number(wallet.current_balance) || 0);
      return {
        walletId: wallet.id,
        walletName: wallet.name,
        previousBalance,
        targetBalance: normalizedTarget,
        delta: normalizedTarget - previousBalance,
      };
    }
  );

  const nonZeroChanges = allChanges.filter((ch) => ch.delta !== 0);
  if (nonZeroChanges.length === 0) {
    if (allChanges.length === 1) {
      const single = allChanges[0];
      const msg = `ℹ️ Saldo ${single.walletName} sudah sesuai sebesar ${formatRupiah(single.previousBalance)}.`;
      return {
        kind: 'unchanged',
        plainText: msg,
        htmlText: escapeHtmlBasic(msg),
      };
    }
    const msg = 'ℹ️ Semua saldo dompet tersebut sudah sesuai nominal target.';
    return {
      kind: 'unchanged',
      plainText: msg,
      htmlText: escapeHtmlBasic(msg),
    };
  }

  // Cancel previous active pending sessions for this user so they don't pile up
  const { error: cancelErr } = await supabase
    .from('pending_balance_adjustments')
    .update({ status: 'cancelled' })
    .eq('user_id', userId)
    .eq('status', 'pending');

  if (cancelErr) {
    throw new Error(
      `Supabase pending_balance_adjustments cancel previous failed: ${cancelErr.code ?? 'ERR'}`
    );
  }

  const expiresAt = new Date(
    Date.now() + BALANCE_ADJUSTMENT_TTL_MS
  ).toISOString();

  const { data: inserted, error: insertErr } = await supabase
    .from('pending_balance_adjustments')
    .insert({
      user_id: userId,
      changes: nonZeroChanges,
      reason: cleanReason,
      status: 'pending',
      expires_at: expiresAt,
    })
    .select('id, user_id, changes, reason, status, expires_at, created_at')
    .single();

  if (insertErr || !inserted) {
    throw new Error(
      `Supabase pending_balance_adjustments insert failed: ${insertErr?.code ?? 'ERR'}`
    );
  }

  const record = inserted as PendingBalanceAdjustmentRecord;
  const { plainText, htmlText } = buildPendingMessage(
    nonZeroChanges,
    cleanReason
  );

  return {
    kind: 'pending',
    record,
    plainText,
    htmlText,
    webButtons: buildBalanceAdjustmentWebButtons(record.id),
    telegramMarkup: buildTelegramBalanceAdjustmentKeyboard(record.id),
  };
}

export async function getActivePendingBalanceAdjustment(
  supabase: SupabaseClient,
  userId: string
): Promise<PendingBalanceAdjustmentRecord | null> {
  const { data, error } = await supabase
    .from('pending_balance_adjustments')
    .select('id, user_id, changes, reason, status, expires_at, created_at')
    .eq('user_id', userId)
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(
      `Supabase pending_balance_adjustments lookup failed: ${error.code ?? 'ERR'}`
    );
  }

  const row = data as PendingBalanceAdjustmentRecord | null;
  if (!row) return null;

  const expiresMs = Date.parse(row.expires_at);
  if (Number.isNaN(expiresMs) || expiresMs <= Date.now()) {
    return null;
  }

  return row;
}

export async function confirmBalanceAdjustment(params: {
  txService: TransactionService;
  userId: string;
  adjustmentId: string;
  externalMessageIdPrefix: string;
}): Promise<BalanceAdjustmentResolution> {
  const { txService, userId, adjustmentId, externalMessageIdPrefix } = params;
  const supabase = txService.getClient();

  const { data, error } = await supabase
    .from('pending_balance_adjustments')
    .select('id, user_id, changes, reason, status, expires_at, created_at')
    .eq('id', adjustmentId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(
      `Supabase pending_balance_adjustments get failed: ${error.code ?? 'ERR'}`
    );
  }

  const row = data as PendingBalanceAdjustmentRecord | null;
  if (!row) {
    const msg = '⚠️ Permintaan perubahan saldo tidak ditemukan, Bos.';
    return { ok: false, status: 'not_found', plainText: msg, htmlText: msg };
  }

  if (row.status !== 'pending') {
    const msg =
      row.status === 'confirmed'
        ? 'ℹ️ Perubahan saldo ini sudah diproses sebelumnya, Bos.'
        : row.status === 'cancelled'
          ? 'ℹ️ Permintaan perubahan saldo ini sudah dibatalkan, Bos.'
          : '⌛ Permintaan perubahan saldo sudah kedaluwarsa. Kirim ulang perintahnya ya, Bos.';
    return {
      ok: false,
      status: 'already_processed',
      plainText: msg,
      htmlText: escapeHtmlBasic(msg),
    };
  }

  const expiresMs = Date.parse(row.expires_at);
  if (Number.isNaN(expiresMs) || expiresMs <= Date.now()) {
    await supabase
      .from('pending_balance_adjustments')
      .update({ status: 'expired' })
      .eq('id', row.id)
      .eq('user_id', userId)
      .eq('status', 'pending');

    const msg =
      '⌛ Permintaan perubahan saldo sudah kedaluwarsa, Bos. Silakan kirim ulang perintahnya.';
    return {
      ok: false,
      status: 'expired',
      plainText: msg,
      htmlText: escapeHtmlBasic(msg),
    };
  }

  // Atomic claim from pending -> confirmed to guarantee single execution
  const { data: claimed, error: claimErr } = await supabase
    .from('pending_balance_adjustments')
    .update({ status: 'confirmed' })
    .eq('id', row.id)
    .eq('user_id', userId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle();

  if (claimErr) {
    throw new Error(
      `Supabase pending_balance_adjustments claim failed: ${claimErr.code ?? 'ERR'}`
    );
  }

  if (!claimed) {
    const msg = 'ℹ️ Permintaan perubahan saldo ini sudah diproses sebelumnya, Bos.';
    return {
      ok: false,
      status: 'already_processed',
      plainText: msg,
      htmlText: escapeHtmlBasic(msg),
    };
  }

  const changes = Array.isArray(row.changes) ? row.changes : [];
  const appliedLines: string[] = [];
  const appliedHtmlLines: string[] = [];

  for (let idx = 0; idx < changes.length; idx++) {
    const ch = changes[idx];
    const idempotencyKey =
      changes.length === 1
        ? `chat-reconcile:${row.id}`
        : `chat-reconcile:${row.id}:${idx}`;
    const recRes = await executeAccountReconciliation(supabase, userId, {
      accountId: ch.walletId,
      actualBalance: ch.targetBalance,
      resolutionType: 'adjustment',
      note: row.reason ?? `Rekonsiliasi saldo ${ch.walletName} (chat)`,
      idempotencyKey,
    });
    const updatedName = recRes.accountName || ch.walletName;
    const prevBalance =
      typeof recRes.recordedBalance === 'number'
        ? recRes.recordedBalance
        : ch.previousBalance;
    const updatedBalance = recRes.actualBalance ?? ch.targetBalance;
    const appliedDelta =
      typeof recRes.delta === 'number'
        ? recRes.delta
        : updatedBalance - prevBalance;
    appliedLines.push(
      `• ${updatedName}: ${formatRupiah(prevBalance)} → ${formatRupiah(updatedBalance)} (${formatSignedDelta(appliedDelta)})`
    );
    appliedHtmlLines.push(
      `• <b>${escapeHtmlBasic(updatedName)}</b>: ${escapeHtmlBasic(formatRupiah(prevBalance))} → <b>${escapeHtmlBasic(formatRupiah(updatedBalance))}</b> (<code>${escapeHtmlBasic(formatSignedDelta(appliedDelta))}</code>)`
    );
  }

  const wallets = await txService.getUserWallets(userId);
  const totalBalance = wallets.reduce(
    (sum, w) => sum + Number(w.current_balance || 0),
    0
  );

  const plainText = [
    '✅ **Saldo Berhasil Diperbarui**',
    '',
    ...appliedLines,
    '',
    `• Total saldo dompet: **${formatRupiah(totalBalance)}**`,
  ].join('\n');

  const htmlText = [
    '✅ <b>Saldo Berhasil Diperbarui</b>',
    '',
    ...appliedHtmlLines,
    '',
    `• Total saldo dompet: <b>${escapeHtmlBasic(formatRupiah(totalBalance))}</b>`,
  ].join('\n');

  return {
    ok: true,
    status: 'confirmed',
    plainText,
    htmlText,
  };
}

export async function cancelBalanceAdjustment(params: {
  supabase: SupabaseClient;
  userId: string;
  adjustmentId: string;
}): Promise<BalanceAdjustmentResolution> {
  const { supabase, userId, adjustmentId } = params;

  const { data, error } = await supabase
    .from('pending_balance_adjustments')
    .select('id, status')
    .eq('id', adjustmentId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(
      `Supabase pending_balance_adjustments get failed: ${error.code ?? 'ERR'}`
    );
  }

  const row = data as { id: string; status: string } | null;
  if (!row) {
    const msg = '⚠️ Permintaan perubahan saldo tidak ditemukan.';
    return { ok: false, status: 'not_found', plainText: msg, htmlText: msg };
  }

  if (row.status !== 'pending') {
    const msg =
      row.status === 'confirmed'
        ? 'ℹ️ Perubahan saldo sudah diproses sebelumnya.'
        : 'ℹ️ Permintaan perubahan saldo ini sudah dibatalkan.';
    return {
      ok: false,
      status: 'already_processed',
      plainText: msg,
      htmlText: escapeHtmlBasic(msg),
    };
  }

  const { error: cancelErr } = await supabase
    .from('pending_balance_adjustments')
    .update({ status: 'cancelled' })
    .eq('id', row.id)
    .eq('user_id', userId)
    .eq('status', 'pending');

  if (cancelErr) {
    throw new Error(
      `Supabase pending_balance_adjustments cancel failed: ${cancelErr.code ?? 'ERR'}`
    );
  }

  const msg = 'Perubahan saldo dibatalkan. Saldo dompet tetap sama.';
  return {
    ok: true,
    status: 'cancelled',
    plainText: msg,
    htmlText: escapeHtmlBasic(msg),
  };
}
