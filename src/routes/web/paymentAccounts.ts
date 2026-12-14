import { Hono } from 'hono';
import {
  UpdatePaymentAccountsSchema,
  computePaymentAccountsHash,
  getPaymentAccounts,
  savePaymentAccounts,
} from '../../services/paymentAccountService';
import type { Env } from '../../types/env';
import { parseJsonBody, resolveWebContext } from './helpers';

export const webPaymentAccountRoutes = new Hono<{ Bindings: Env }>();

/**
 * GET /api/v1/web/payment-accounts
 * Lists up to 5 saved bank / e-wallet accounts for WhatsApp billing footers.
 */
webPaymentAccountRoutes.get('/payment-accounts', async (c) => {
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const accounts = await getPaymentAccounts(supabase, user.id);
  const accountsHash = await computePaymentAccountsHash(accounts);
  return c.json({ accounts, accountsHash }, 200);
});

/**
 * PUT /api/v1/web/payment-accounts
 * Replaces the user's saved bank / e-wallet accounts (max 5, max 1 default).
 */
webPaymentAccountRoutes.put('/payment-accounts', async (c) => {
  const parsed = await parseJsonBody(
    c,
    UpdatePaymentAccountsSchema,
    'Data rekening pembayaran tidak valid.'
  );
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  if (parsed.data.expectedAccountsHash) {
    const currentAccounts = await getPaymentAccounts(supabase, user.id);
    const currentHash = await computePaymentAccountsHash(currentAccounts);
    if (currentHash !== parsed.data.expectedAccountsHash) {
      return c.json(
        {
          error:
            'Daftar rekening pembayaran baru saja diubah dari perangkat lain. Muat ulang lalu simpan lagi ya.',
          code: 'CONFLICT_STALE_DATA',
        },
        409
      );
    }
  }

  const accounts = await savePaymentAccounts(
    supabase,
    user.id,
    parsed.data.accounts
  );
  const accountsHash = await computePaymentAccountsHash(accounts);
  return c.json({ accounts, accountsHash }, 200);
});
