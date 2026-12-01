import { formatRupiah } from './formatter';

export type InsufficientBalanceOperation =
  | 'outflow'
  | 'reversal'
  | 'batch'
  | 'transfer'
  | 'debt'
  | 'debt_payment'
  | 'edit'
  | 'reconcile'
  | 'split_bill'
  | 'receipt';

export interface InsufficientBalanceDetails {
  walletName: string;
  currentBalance: number;
  requiredAmount: number;
  shortfall: number;
  operation?: InsufficientBalanceOperation;
}

export interface InsufficientBalanceHttpPayload {
  ok: false;
  code: 'INSUFFICIENT_BALANCE';
  error: string;
  details: InsufficientBalanceDetails;
}

export class InsufficientBalanceError extends Error {
  readonly code = 'INSUFFICIENT_BALANCE' as const;
  readonly status = 422 as const;
  readonly details: InsufficientBalanceDetails;

  constructor(details: InsufficientBalanceDetails, message?: string) {
    const normalized: InsufficientBalanceDetails = {
      walletName: details.walletName || 'Dompet',
      currentBalance: Math.max(0, Math.round(details.currentBalance)),
      requiredAmount: Math.max(0, Math.round(details.requiredAmount)),
      shortfall: Math.max(0, Math.round(details.shortfall)),
      ...(details.operation ? { operation: details.operation } : {}),
    };
    super(message || formatInsufficientBalanceText(normalized, 'plain'));
    this.name = 'InsufficientBalanceError';
    this.details = normalized;
  }
}

export class NegativeTargetBalanceError extends Error {
  readonly code = 'NEGATIVE_TARGET_BALANCE' as const;
  readonly status = 400 as const;

  constructor(
    message = 'Saldo target tidak boleh negatif. Saldo dompet minimal Rp0.'
  ) {
    super(message);
    this.name = 'NegativeTargetBalanceError';
  }
}

export class WalletArchivedError extends Error {
  readonly code = 'WALLET_ARCHIVED' as const;
  readonly status = 400 as const;

  constructor(
    message = 'Dompet sudah diarsipkan sehingga transaksinya tidak dapat diubah atau dihapus.'
  ) {
    super(message);
    this.name = 'WalletArchivedError';
  }
}

function escapeHtmlBasic(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Formats an informative, non-hallucinatory rejection message when a mutation
 * would cause a wallet's balance to drop below Rp0.
 */
export function formatInsufficientBalanceText(
  details: InsufficientBalanceDetails,
  style: 'markdown' | 'whatsapp' | 'html' | 'plain' = 'markdown'
): string {
  const walletLabel =
    style === 'html'
      ? `<b>${escapeHtmlBasic(details.walletName)}</b>`
      : style === 'whatsapp'
        ? `*${details.walletName}*`
        : style === 'markdown'
          ? `**${details.walletName}**`
          : details.walletName;

  const currentStr = formatRupiah(details.currentBalance);
  const requiredStr = formatRupiah(details.requiredAmount);
  const shortfallStr = formatRupiah(details.shortfall);

  if (details.operation === 'reversal') {
    return (
      `Perubahan/pembatalan dibatalkan karena akan membuat saldo dompet ${walletLabel} menjadi minus ` +
      `(saldo saat ini ${currentStr}, pengurangan ${requiredStr}). ` +
      `Hapus atau pindahkan pengeluaran terkait terlebih dahulu.`
    );
  }

  return (
    `Transaksi dibatalkan — saldo dompet ${walletLabel} tidak mencukupi.\n` +
    `• Saldo saat ini: ${currentStr}\n` +
    `• Dibutuhkan: ${requiredStr} (kurang ${shortfallStr})\n` +
    `Silakan gunakan dompet lain yang saldonya cukup, catat pemasukan/top-up terlebih dahulu, atau catat sebagai utang jika dibayar secara kredit.`
  );
}

/**
 * Builds the canonical HTTP 422 JSON payload for Web API routes.
 */
export function toInsufficientBalanceHttpPayload(
  err: InsufficientBalanceError
): InsufficientBalanceHttpPayload {
  return {
    ok: false,
    code: 'INSUFFICIENT_BALANCE',
    error: err.message,
    details: err.details,
  };
}

/**
 * Extracts raw error message text from Supabase / Error / unknown objects.
 */
export function extractErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === 'string') return rec.message;
    if (typeof rec.error === 'string') return rec.error;
  }
  return '';
}

/**
 * Parses Postgres/RPC errors formatted as:
 * `INSUFFICIENT_BALANCE|wallet=<name>|current=<int>|required=<int>|shortfall=<int>[|op=<operation>]`
 * or `wallets_current_balance_non_negative` constraint failures into `InsufficientBalanceError`.
 */
export function parseInsufficientBalanceError(
  err: unknown,
  fallbackOperation?: InsufficientBalanceOperation
): InsufficientBalanceError | null {
  if (err instanceof InsufficientBalanceError) {
    if (fallbackOperation && !err.details.operation) {
      return new InsufficientBalanceError({
        ...err.details,
        operation: fallbackOperation,
      });
    }
    return err;
  }

  const msg = extractErrorMessage(err);
  if (!msg) return null;

  const markerMatch = msg.match(
    /INSUFFICIENT_BALANCE\|wallet=([^|\r\n]+)\|current=(-?\d+)\|required=(-?\d+)\|shortfall=(-?\d+)(?:\|op=([a-z_]+))?/i
  );
  if (markerMatch) {
    const walletName = markerMatch[1].trim() || 'Dompet';
    const currentBalance = Number(markerMatch[2]);
    const requiredAmount = Number(markerMatch[3]);
    const shortfall = Number(markerMatch[4]);
    const parsedOp = markerMatch[5] as InsufficientBalanceOperation | undefined;
    const operation = parsedOp || fallbackOperation;

    return new InsufficientBalanceError({
      walletName,
      currentBalance: Number.isFinite(currentBalance) ? currentBalance : 0,
      requiredAmount: Number.isFinite(requiredAmount) ? requiredAmount : 0,
      shortfall: Number.isFinite(shortfall)
        ? shortfall
        : Math.max(0, requiredAmount - currentBalance),
      ...(operation ? { operation } : {}),
    });
  }

  if (
    msg.includes('wallets_current_balance_non_negative') ||
    /violates check constraint.*current_balance/i.test(msg)
  ) {
    return new InsufficientBalanceError({
      walletName: 'Dompet',
      currentBalance: 0,
      requiredAmount: 0,
      shortfall: 0,
      ...(fallbackOperation ? { operation: fallbackOperation } : {}),
    });
  }

  return null;
}

export function isNegativeTargetBalanceError(err: unknown): boolean {
  if (err instanceof NegativeTargetBalanceError) return true;
  const msg = extractErrorMessage(err);
  return (
    msg.includes('NEGATIVE_TARGET_BALANCE') ||
    msg.includes('NEGATIVE_WALLET_BALANCE')
  );
}

export function isWalletArchivedError(err: unknown): boolean {
  if (err instanceof WalletArchivedError) return true;
  const msg = extractErrorMessage(err);
  return (
    msg.includes('WALLET_ARCHIVED') ||
    /wallet\s+not\s+found\s+or\s+archived/i.test(msg)
  );
}
