import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { PaymentAccount } from '../types/domain';

export const MAX_PAYMENT_ACCOUNTS = 5;

const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g;

function sanitizeSingleLine(value: string): string {
  return value.replace(CONTROL_CHARS_REGEX, '').trim();
}

export const PaymentAccountInputSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  label: z
    .string()
    .transform(sanitizeSingleLine)
    .refine((v) => v.length >= 1 && v.length <= 40, {
      message: 'Nama bank/e-wallet wajib diisi (maks 40 karakter).',
    }),
  accountNumber: z
    .string()
    .transform(sanitizeSingleLine)
    .refine((v) => v.length >= 3 && v.length <= 40, {
      message: 'Nomor rekening / nomor e-wallet minimal 3 karakter.',
    }),
  accountName: z
    .string()
    .transform(sanitizeSingleLine)
    .refine((v) => v.length >= 1 && v.length <= 80, {
      message: 'Nama pemilik rekening wajib diisi (maks 80 karakter).',
    }),
  isDefault: z.boolean().optional().default(false),
});

export const UpdatePaymentAccountsSchema = z.object({
  accounts: z
    .array(PaymentAccountInputSchema)
    .max(MAX_PAYMENT_ACCOUNTS, `Maksimal ${MAX_PAYMENT_ACCOUNTS} rekening pembayaran.`),
  expectedAccountsHash: z.string().trim().min(1).max(128).optional(),
});

export async function computePaymentAccountsHash(
  accounts: PaymentAccount[]
): Promise<string> {
  const canonical = JSON.stringify(
    accounts.map((a) => ({
      id: a.id,
      label: a.label,
      accountNumber: a.accountNumber,
      accountName: a.accountName,
      isDefault: Boolean(a.isDefault),
    }))
  );
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonical)
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function normalizePaymentAccounts(raw: unknown): PaymentAccount[] {
  if (!Array.isArray(raw)) return [];

  const cleaned: PaymentAccount[] = [];
  let hasDefault = false;

  for (const entry of raw.slice(0, MAX_PAYMENT_ACCOUNTS)) {
    const parsed = PaymentAccountInputSchema.safeParse(entry);
    if (!parsed.success) continue;

    const isDefault = parsed.data.isDefault && !hasDefault;
    if (isDefault) hasDefault = true;

    cleaned.push({
      id: parsed.data.id || crypto.randomUUID(),
      label: parsed.data.label,
      accountNumber: parsed.data.accountNumber,
      accountName: parsed.data.accountName,
      isDefault,
    });
  }

  return cleaned;
}

export async function getPaymentAccounts(
  supabase: SupabaseClient,
  userId: string
): Promise<PaymentAccount[]> {
  const { data, error } = await supabase
    .from('users')
    .select('payment_accounts')
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Supabase getPaymentAccounts failed: ${error.code ?? 'ERR'}`);
  }

  return normalizePaymentAccounts(
    (data as { payment_accounts?: unknown } | null)?.payment_accounts
  );
}

export async function savePaymentAccounts(
  supabase: SupabaseClient,
  userId: string,
  accountsInput: Array<z.infer<typeof PaymentAccountInputSchema>>
): Promise<PaymentAccount[]> {
  let hasDefault = false;
  const normalized: PaymentAccount[] = accountsInput.map((acc) => {
    const isDefault = Boolean(acc.isDefault) && !hasDefault;
    if (isDefault) hasDefault = true;
    return {
      id: acc.id?.trim() || crypto.randomUUID(),
      label: acc.label,
      accountNumber: acc.accountNumber,
      accountName: acc.accountName,
      isDefault,
    };
  });

  const { data, error } = await supabase
    .from('users')
    .update({ payment_accounts: normalized })
    .eq('id', userId)
    .select('payment_accounts')
    .single();

  if (error) {
    throw new Error(`Supabase savePaymentAccounts failed: ${error.code ?? 'ERR'}`);
  }

  return normalizePaymentAccounts(
    (data as { payment_accounts?: unknown } | null)?.payment_accounts
  );
}
