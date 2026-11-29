import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import * as supabaseModule from '../lib/supabase';
import { signAuthToken } from '../services/authService';
import * as chatHistoryModule from '../services/chatHistoryService';
import { TransactionService } from '../services/transactionService';
import type { SplitBillSharePayload, UserRecord } from '../types/domain';
import type { Env } from '../types/env';

const makeDefaultSecuritySupabase = () => ({
  from: vi.fn((table: string) => {
    if (table === 'app_security_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    }
    return {};
  }),
});

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: vi.fn(() => makeDefaultSecuritySupabase()),
}));

const WEB_ENV: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  APP_ACCESS_PIN: '123456',
  APP_AUTH_SECRET: 'test-web-auth-secret-12345',
  APP_USER_ID: 'user-uuid-1',
  BOT_NAME: 'Monetra',
  USER_FULL_NAME: 'Syamsu Huda',
  USER_NICKNAME: 'Bos',
  AI_PROVIDER: 'google',
  AI_AGENT_MODEL: 'gemini-flash-lite-latest',
  AI_VISION_MODEL: 'gemini-flash-lite-latest',
  AI_FALLBACK_MODEL: 'gemini-flash-latest',
  DEFAULT_TIMEZONE: 'Asia/Jakarta',
  META_GRAPH_API_VERSION: 'v21.0',
};

const MOCK_USER: UserRecord = {
  id: 'user-uuid-1',
  phone_number: 'monetra-owner',
  full_name: 'Syamsu Huda',
  default_wallet_id: 'wallet-bca',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

async function makeToken(): Promise<string> {
  const { token } = await signAuthToken(WEB_ENV.APP_AUTH_SECRET!);
  return token;
}

describe('Payment Accounts API & Split Bill Payload Persistence', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires auth for GET/PUT /api/v1/web/payment-accounts', async () => {
    const app = createApp();
    const res = await app.request('/api/v1/web/payment-accounts', { method: 'GET' }, WEB_ENV);
    expect(res.status).toBe(401);
  });

  it('rejects > 5 accounts on PUT /api/v1/web/payment-accounts and enforces max 1 default', async () => {
    const app = createApp();
    const token = await makeToken();

    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const tooMany = Array.from({ length: 6 }, (_, i) => ({
      label: `Bank ${i + 1}`,
      accountNumber: `10000${i + 1}`,
      accountName: 'Syamsu',
      isDefault: i === 0,
    }));

    const badRes = await app.request(
      '/api/v1/web/payment-accounts',
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ accounts: tooMany }),
      },
      WEB_ENV
    );
    expect(badRes.status).toBe(400);

    let storedJson: unknown = [];
    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'app_security_settings') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          };
        }
        if (table !== 'users') throw new Error(`Unexpected table ${table}`);
        return {
          update: vi.fn((payload: { payment_accounts: unknown }) => {
            storedJson = payload.payment_accounts;
            return {
              eq: vi.fn(() => ({
                select: vi.fn(() => ({
                  single: vi.fn().mockResolvedValue({
                    data: { payment_accounts: storedJson },
                    error: null,
                  }),
                })),
              })),
            };
          }),
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { payment_accounts: storedJson },
                error: null,
              }),
            })),
          })),
        };
      }),
    };
    vi.mocked(supabaseModule.createSupabaseAdmin).mockReturnValue(mockSupabase as never);

    const putRes = await app.request(
      '/api/v1/web/payment-accounts',
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          accounts: [
            { label: '  BCA \n', accountNumber: ' 1234567890 ', accountName: ' Syamsu Huda ', isDefault: true },
            { label: 'GoPay', accountNumber: '081234567890', accountName: 'Syamsu Huda', isDefault: true },
          ],
        }),
      },
      WEB_ENV
    );
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      accounts: Array<{ label: string; accountNumber: string; isDefault: boolean }>;
    };
    expect(putBody.accounts).toHaveLength(2);
    expect(putBody.accounts[0].label).toBe('BCA');
    expect(putBody.accounts[0].accountNumber).toBe('1234567890');
    expect(putBody.accounts[0].isDefault).toBe(true);
    expect(putBody.accounts[1].isDefault).toBe(false);

    const getRes = await app.request(
      '/api/v1/web/payment-accounts',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { accounts: unknown[] };
    expect(getBody.accounts).toHaveLength(2);
  });

  it('returns persisted splitBillPayload from GET /api/v1/web/history cleanly', async () => {
    const app = createApp();
    const token = await makeToken();

    vi.spyOn(TransactionService.prototype, 'resolveCanonicalUser').mockResolvedValue(MOCK_USER);

    const sampleSplit: SplitBillSharePayload = {
      title: 'Sate Khas',
      dateIso: '2026-11-22T12:00:00.000Z',
      splitMode: 'equal',
      grandTotal: 150_000,
      participants: [
        { name: 'Andi', isHost: false, totalAmount: 50_000 },
        { name: 'Budi', isHost: false, totalAmount: 50_000 },
        { name: 'Saya', isHost: true, totalAmount: 50_000, isPaid: true },
      ],
    };

    vi.spyOn(chatHistoryModule, 'getWebChatHistory').mockResolvedValue([
      {
        id: '11111111-1111-4111-8111-111111111111',
        role: 'model',
        content: 'Hasil Split Bill — Sate Khas',
        created_at: '2026-11-22T12:00:05.000Z',
        split_bill_payload: sampleSplit,
      },
    ]);

    const res = await app.request(
      '/api/v1/web/history',
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      WEB_ENV
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ splitBillPayload?: SplitBillSharePayload }>;
    };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].splitBillPayload?.title).toBe('Sate Khas');
    expect(body.messages[0].splitBillPayload?.grandTotal).toBe(150_000);
    expect(body.messages[0].splitBillPayload?.participants).toHaveLength(3);
  });
});
