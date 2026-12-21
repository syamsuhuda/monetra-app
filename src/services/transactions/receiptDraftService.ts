import type { SupabaseClient } from '@supabase/supabase-js';
import {
  WalletArchivedError,
  formatInsufficientBalanceText,
  isWalletArchivedError,
  parseInsufficientBalanceError,
} from '../../lib/insufficientBalance';
import type {
  ConfirmPendingReceiptRpcResult,
  ConfirmSplitSelfResult,
  ConfirmSplitTalanganResult,
  PendingReceiptItem,
  PendingReceiptRecord,
  QuickTalanganRpcResult,
  ReceivableRecord,
  SettleReceivableResult,
} from '../../types/domain';
import type { SplitBillResult } from '../splitBillService';
import type { SplitDraftState } from '../splitBillSession';

export class ReceiptDraftService {
  constructor(private readonly supabase: SupabaseClient) {}

  async findPendingReceiptByExternalId(
    userId: string,
    externalMessageId: string
  ): Promise<PendingReceiptRecord | null> {
    const { data, error } = await this.supabase
      .from('pending_receipts')
      .select('*')
      .eq('user_id', userId)
      .eq('external_message_id', externalMessageId)
      .maybeSingle();

    if (error || !data) return null;
    return data as PendingReceiptRecord;
  }

  async createPendingReceipt(input: {
    userId: string;
    externalMessageId: string;
    merchant: string;
    description: string;
    amount: number;
    subtotal?: number | null;
    extraAmount?: number | null;
    type?: 'expense' | 'income';
    categoryId: string | null;
    walletId: string | null;
    occurredAt: string;
    items: PendingReceiptItem[];
    paymentHint?: string | null;
    status?: PendingReceiptRecord['status'];
    splitJson?: SplitBillResult | SplitDraftState | null;
  }): Promise<PendingReceiptRecord> {
    // Idempotency check scoped to user_id if Telegram/WA retried the same photo update
    const { data: existing } = await this.supabase
      .from('pending_receipts')
      .select('*')
      .eq('user_id', input.userId)
      .eq('external_message_id', input.externalMessageId)
      .maybeSingle();

    if (existing) {
      return existing as PendingReceiptRecord;
    }

    const { data, error } = await this.supabase
      .from('pending_receipts')
      .insert({
        user_id: input.userId,
        external_message_id: input.externalMessageId,
        merchant: input.merchant,
        description: input.description,
        amount: input.amount,
        subtotal: input.subtotal ?? null,
        extra_amount: input.extraAmount ?? 0,
        type: input.type ?? 'expense',
        category_id: input.categoryId,
        wallet_id: input.walletId,
        occurred_at: input.occurredAt,
        items_json: input.items,
        payment_hint: input.paymentHint ?? null,
        status: input.status ?? 'pending',
        split_json: input.splitJson ?? null,
      })
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Supabase createPendingReceipt failed: ${error?.code ?? 'ERR'}`
      );
    }

    return data as PendingReceiptRecord;
  }

  async getPendingReceipt(
    userId: string,
    draftId: string
  ): Promise<PendingReceiptRecord | null> {
    const { data, error } = await this.supabase
      .from('pending_receipts')
      .select('*')
      .eq('id', draftId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error || !data) return null;
    return data as PendingReceiptRecord;
  }

  async findPendingReceiptIdByPrefix(
    userId: string,
    prefix8Hex: string
  ): Promise<string | null> {
    const normalized = prefix8Hex.toLowerCase();
    if (!/^[0-9a-f]{8}$/.test(normalized)) return null;

    const { data, error } = await this.supabase
      .from('pending_receipts')
      .select('id')
      .eq('user_id', userId)
      .in('status', ['pending', 'split_ready'])
      .order('created_at', { ascending: false })
      .limit(50);

    if (error || !data) return null;

    const match = (data as { id: string }[]).find((row) =>
      row.id.toLowerCase().startsWith(normalized)
    );
    return match?.id ?? null;
  }

  async updatePendingReceiptCategory(
    userId: string,
    draftId: string,
    categoryId: string
  ): Promise<PendingReceiptRecord | null> {
    const { data, error } = await this.supabase
      .from('pending_receipts')
      .update({ category_id: categoryId, updated_at: new Date().toISOString() })
      .eq('id', draftId)
      .eq('user_id', userId)
      .in('status', ['pending', 'split_ready'])
      .select('*')
      .maybeSingle();

    if (error || !data) return null;
    return data as PendingReceiptRecord;
  }

  async updatePendingReceiptWallet(
    userId: string,
    draftId: string,
    walletId: string
  ): Promise<PendingReceiptRecord | null> {
    const { data, error } = await this.supabase
      .from('pending_receipts')
      .update({ wallet_id: walletId, updated_at: new Date().toISOString() })
      .eq('id', draftId)
      .eq('user_id', userId)
      .in('status', ['pending', 'split_ready'])
      .select('*')
      .maybeSingle();

    if (error || !data) return null;
    return data as PendingReceiptRecord;
  }

  async getAwaitingSplitReceipt(
    userId: string
  ): Promise<PendingReceiptRecord | null> {
    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data, error } = await this.supabase
      .from('pending_receipts')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'awaiting_split')
      .gte('updated_at', fifteenMinutesAgo)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) return null;
    return data as PendingReceiptRecord;
  }

  async updatePendingReceiptStatus(
    userId: string,
    draftId: string,
    status: PendingReceiptRecord['status'],
    splitJson?: SplitBillResult | SplitDraftState | null
  ): Promise<PendingReceiptRecord | null> {
    const updatePayload: Record<string, unknown> = {
      status,
      updated_at: new Date().toISOString(),
    };
    if (splitJson !== undefined) {
      updatePayload.split_json = splitJson;
    }

    const { data, error } = await this.supabase
      .from('pending_receipts')
      .update(updatePayload)
      .eq('id', draftId)
      .eq('user_id', userId)
      .in('status', ['pending', 'awaiting_split', 'split_ready'])
      .select('*')
      .maybeSingle();

    if (error || !data) return null;
    return data as PendingReceiptRecord;
  }

  async confirmSplitSelfOnly(
    userId: string,
    draftId: string
  ): Promise<ConfirmSplitSelfResult> {
    const { data, error } = await this.supabase.rpc(
      'confirm_split_self_only',
      {
        p_user_id: userId,
        p_draft_id: draftId,
      }
    );

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'split_bill');
      if (insufficient) {
        return {
          confirmed: false,
          code: 'INSUFFICIENT_BALANCE',
          wallet_name: insufficient.details.walletName,
          current_balance: insufficient.details.currentBalance,
          required_amount: insufficient.details.requiredAmount,
          shortfall: insufficient.details.shortfall,
          message: formatInsufficientBalanceText(insufficient.details, 'plain'),
        };
      }
      if (isWalletArchivedError(error)) {
        return {
          confirmed: false,
          code: 'WALLET_ARCHIVED',
          message: new WalletArchivedError().message,
        };
      }
      throw new Error(
        `Supabase confirm_split_self_only failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as ConfirmSplitSelfResult;
  }

  async confirmSplitTalangan(
    userId: string,
    draftId: string
  ): Promise<ConfirmSplitTalanganResult> {
    const { data, error } = await this.supabase.rpc(
      'confirm_split_talangan',
      {
        p_user_id: userId,
        p_draft_id: draftId,
      }
    );

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'split_bill');
      if (insufficient) {
        return {
          confirmed: false,
          code: 'INSUFFICIENT_BALANCE',
          wallet_name: insufficient.details.walletName,
          current_balance: insufficient.details.currentBalance,
          required_amount: insufficient.details.requiredAmount,
          shortfall: insufficient.details.shortfall,
          message: formatInsufficientBalanceText(insufficient.details, 'plain'),
        };
      }
      if (isWalletArchivedError(error)) {
        return {
          confirmed: false,
          code: 'WALLET_ARCHIVED',
          message: new WalletArchivedError().message,
        };
      }
      throw new Error(
        `Supabase confirm_split_talangan failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as ConfirmSplitTalanganResult;
  }

  async listUnpaidReceivables(userId: string): Promise<ReceivableRecord[]> {
    const { data, error } = await this.supabase
      .from('receivables')
      .select('*')
      .eq('user_id', userId)
      .in('status', ['unpaid', 'partial'])
      .order('occurred_at', { ascending: true });

    if (error) {
      throw new Error(`Supabase listUnpaidReceivables failed: ${error.code ?? 'ERR'}`);
    }

    return (data ?? []) as ReceivableRecord[];
  }

  async findReceivableIdByPrefix(
    userId: string,
    prefix8Hex: string
  ): Promise<string | null> {
    const normalized = prefix8Hex.toLowerCase();
    if (!/^[0-9a-f]{8}$/.test(normalized)) return null;

    const { data, error } = await this.supabase
      .from('receivables')
      .select('id')
      .eq('user_id', userId)
      .in('status', ['unpaid', 'partial'])
      .limit(50);

    if (error || !data) return null;
    const match = (data as { id: string }[]).find((r) =>
      r.id.toLowerCase().startsWith(normalized)
    );
    return match?.id ?? null;
  }

  async settleReceivable(params: {
    userId: string;
    debtorQuery?: string | null;
    receivableId?: string | null;
    amount?: number | null;
    walletId?: string | null;
    externalMessageId?: string | null;
  }): Promise<SettleReceivableResult> {
    const { data, error } = await this.supabase.rpc('settle_receivable', {
      p_user_id: params.userId,
      p_debtor_query: params.debtorQuery ?? null,
      p_receivable_id: params.receivableId ?? null,
      p_amount: params.amount ?? null,
      p_wallet_id: params.walletId ?? null,
      p_external_message_id: params.externalMessageId ?? null,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'debt_payment');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      throw new Error(
        `Supabase settle_receivable failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as SettleReceivableResult;
  }

  async cancelPendingReceipt(
    userId: string,
    draftId: string
  ): Promise<boolean> {
    const { data, error } = await this.supabase
      .from('pending_receipts')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', draftId)
      .eq('user_id', userId)
      .in('status', ['pending', 'awaiting_split', 'split_ready'])
      .select('id')
      .maybeSingle();

    return !error && Boolean(data);
  }

  async confirmPendingReceipt(
    userId: string,
    draftId: string
  ): Promise<ConfirmPendingReceiptRpcResult> {
    const { data, error } = await this.supabase.rpc(
      'confirm_pending_receipt',
      {
        p_user_id: userId,
        p_draft_id: draftId,
      }
    );

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'receipt');
      if (insufficient) {
        return {
          confirmed: false,
          code: 'INSUFFICIENT_BALANCE',
          wallet_name: insufficient.details.walletName,
          current_balance: insufficient.details.currentBalance,
          required_amount: insufficient.details.requiredAmount,
          shortfall: insufficient.details.shortfall,
          message: formatInsufficientBalanceText(insufficient.details, 'plain'),
        };
      }
      if (isWalletArchivedError(error)) {
        return {
          confirmed: false,
          code: 'WALLET_ARCHIVED',
          message: new WalletArchivedError().message,
        };
      }
      throw new Error(
        `Supabase confirm_pending_receipt failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as ConfirmPendingReceiptRpcResult;
  }

  async getActiveReceiptDraft(
    userId: string
  ): Promise<PendingReceiptRecord | null> {
    if (typeof this.supabase?.from !== 'function') return null;

    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const { data, error } = await this.supabase
      .from('pending_receipts')
      .select('*')
      .eq('user_id', userId)
      .in('status', ['pending', 'awaiting_split', 'split_ready'])
      .gte('updated_at', thirtyMinutesAgo)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) return null;
    return data as PendingReceiptRecord;
  }

  async recordQuickTalangan(params: {
    userId: string;
    walletId: string;
    debtorName: string;
    amount: number;
    description: string;
    source?: 'whatsapp' | 'telegram' | 'web' | 'mobile';
    externalMessageId?: string | null;
    transactionDate?: string | null;
  }): Promise<QuickTalanganRpcResult> {
    const { data, error } = await this.supabase.rpc('record_quick_talangan', {
      p_user_id: params.userId,
      p_wallet_id: params.walletId,
      p_debtor_name: params.debtorName,
      p_amount: params.amount,
      p_description: params.description,
      p_source: params.source ?? 'telegram',
      p_external_message_id: params.externalMessageId ?? null,
      p_transaction_date: params.transactionDate ?? null,
    });

    if (error) {
      const insufficient = parseInsufficientBalanceError(error, 'outflow');
      if (insufficient) throw insufficient;
      if (isWalletArchivedError(error)) throw new WalletArchivedError();
      throw new Error(
        `Supabase record_quick_talangan failed: ${error.code ?? 'ERR'}`
      );
    }

    return data as QuickTalanganRpcResult;
  }
}
