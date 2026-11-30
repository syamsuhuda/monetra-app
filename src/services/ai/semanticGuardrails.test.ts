import { describe, expect, it, vi } from 'vitest';
import type { UserRecord, WalletRecord } from '../../types/domain';
import type { TransactionService } from '../transactionService';
import {
  validateAmountAgainstRawText,
  validateCategoryForType,
  validateTransactionDateWib,
  validateWalletSelection,
} from './semanticGuardrails';
import { executeAgentTool } from './toolExecutors';

const USER: UserRecord = {
  id: 'u-guard-1',
  phone_number: '628111111111',
  telegram_chat_id: 123,
  full_name: 'Guardrail User',
  default_wallet_id: 'w-cash',
  currency: 'IDR',
  timezone: 'Asia/Jakarta',
};

const WALLETS: WalletRecord[] = [
  {
    id: 'w-cash',
    user_id: USER.id,
    name: 'Cash',
    slug: 'cash',
    type: 'cash',
    initial_balance: 500_000,
    current_balance: 500_000,
    is_archived: false,
  },
  {
    id: 'w-bca',
    user_id: USER.id,
    name: 'BCA',
    slug: 'bca',
    type: 'bank',
    initial_balance: 2_000_000,
    current_balance: 2_000_000,
    is_archived: false,
  },
  {
    id: 'w-qris',
    user_id: USER.id,
    name: 'QRIS GoPay',
    slug: 'qris',
    type: 'ewallet',
    initial_balance: 350_000,
    current_balance: 350_000,
    is_archived: false,
  },
];

describe('Deterministic Semantic Guardrails (Anti-Hallucination)', () => {
  describe('1. Wallet Guardrail (Anti Wrong Wallet & Anti Silent Fallback)', () => {
    it('rejects WALLET_MISMATCH when user says "pakai QRIS" but LLM sends wallet "Cash" (DB untouched)', async () => {
      const check = validateWalletSelection({
        rawUserText: 'beli kopi 25rb pakai QRIS',
        llmWalletName: 'Cash',
        wallets: WALLETS,
        defaultWallet: WALLETS[0],
      });

      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe('WALLET_MISMATCH');
        expect(check.expectedWallet).toBe('QRIS GoPay');
        expect(check.llmWallet).toBe('Cash');
      }

      const recordTxSpy = vi.fn();
      const mockTxService = {
        resolveCategory: vi.fn(),
        recordTransaction: recordTxSpy,
      } as unknown as TransactionService;

      const outcome = await executeAgentTool({
        fnName: 'record_transactions',
        fnArgs: {
          transactions: [
            {
              type: 'expense',
              description: 'Kopi',
              amount: 25000,
              wallet_name: 'Cash',
              category: 'Makanan & Minuman',
            },
          ],
        },
        rawUserText: 'beli kopi 25rb pakai QRIS',
        user: USER,
        wallets: WALLETS,
        activeDraft: null,
        externalMessageId: 'web_guard_1',
        timeZone: 'Asia/Jakarta',
        txService: mockTxService,
      });

      expect(recordTxSpy).not.toHaveBeenCalled();
      expect(outcome.shortCircuit).toBeUndefined();
      expect(outcome.responsePayload).toMatchObject({
        ok: false,
        code: 'WALLET_MISMATCH',
        expectedWallet: 'QRIS GoPay',
        llmWallet: 'Cash',
      });
    });

    it('rejects UNKNOWN_WALLET with validWallets list instead of silent fallback to Cash', () => {
      const check = validateWalletSelection({
        rawUserText: 'beli kopi 25rb',
        llmWalletName: 'Dompet Ajaib',
        wallets: WALLETS,
        defaultWallet: WALLETS[0],
      });

      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe('UNKNOWN_WALLET');
        expect(check.validWallets).toEqual(['Cash', 'BCA', 'QRIS GoPay']);
      }
    });

    it('requires wallet clarification (WALLET_CLARIFICATION_REQUIRED) when >= 2 active wallets exist and no wallet is mentioned, while allowing single-wallet accounts directly', async () => {
      const checkMulti = validateWalletSelection({
        rawUserText: 'beli kopi 25rb',
        llmWalletName: 'Cash',
        wallets: WALLETS,
        defaultWallet: WALLETS[0],
      });

      expect(checkMulti.ok).toBe(false);
      if (!checkMulti.ok) {
        expect(checkMulti.code).toBe('WALLET_CLARIFICATION_REQUIRED');
        expect(checkMulti.validWallets).toEqual(['Cash', 'BCA', 'QRIS GoPay']);
      }

      const recordBlockedSpy = vi.fn();
      const blockedTxService = {
        getSupabaseClient: () => null,
        resolveCategory: vi.fn(),
        recordTransaction: recordBlockedSpy,
      } as unknown as TransactionService;

      const blockedOutcome = await executeAgentTool({
        fnName: 'record_transactions',
        fnArgs: {
          transactions: [
            {
              type: 'expense',
              description: 'Kopi',
              amount: 25000,
              wallet_name: 'Cash',
              category: 'Makanan & Minuman',
            },
          ],
        },
        rawUserText: 'beli kopi 25rb',
        user: USER,
        wallets: WALLETS,
        activeDraft: null,
        externalMessageId: 'web_guard_clarify',
        timeZone: 'Asia/Jakarta',
        txService: blockedTxService,
      });

      expect(recordBlockedSpy).not.toHaveBeenCalled();
      expect(blockedOutcome.mutated).toBeFalsy();
      expect(blockedOutcome.responsePayload).toMatchObject({
        ok: false,
        code: 'WALLET_CLARIFICATION_REQUIRED',
      });

      // Edge case: user only has 1 active wallet -> allowed directly without redundant prompt
      const singleWallet = [WALLETS[0]];
      const checkSingle = validateWalletSelection({
        rawUserText: 'beli kopi 25rb',
        llmWalletName: '',
        wallets: singleWallet,
        defaultWallet: singleWallet[0],
      });
      expect(checkSingle.ok).toBe(true);
      if (checkSingle.ok) {
        expect(checkSingle.wallet.name).toBe('Cash');
        expect(checkSingle.usedDefaultWallet).toBe(false);
      }

      const mockTxService = {
        getSupabaseClient: () => null,
        resolveCategory: vi.fn().mockResolvedValue({
          id: 'cat-food',
          name: 'Makanan & Minuman',
          slug: 'makanan-minuman',
          type: 'expense',
          icon: '🍔',
          color: '#10b981',
        }),
        recordTransaction: vi.fn().mockResolvedValue({
          duplicate: false,
          transaction_id: '11111111-1111-4111-8111-111111111111',
          wallet_name: 'Cash',
          wallet_balance: 475_000,
          total_balance: 475_000,
          transaction_date: '2026-11-24T05:00:00.000Z',
        }),
      } as unknown as TransactionService;

      const singleOutcome = await executeAgentTool({
        fnName: 'record_transactions',
        fnArgs: {
          transactions: [
            {
              type: 'expense',
              description: 'Kopi',
              amount: 25000,
              wallet_name: 'Cash',
              category: 'Makanan & Minuman',
            },
          ],
        },
        rawUserText: 'beli kopi 25rb',
        user: USER,
        wallets: singleWallet,
        activeDraft: null,
        externalMessageId: 'web_guard_single',
        timeZone: 'Asia/Jakarta',
        txService: mockTxService,
      });

      expect(singleOutcome.shortCircuit?.txMeta).toMatchObject({
        transactionId: '11111111-1111-4111-8111-111111111111',
        walletName: 'Cash',
        usedDefaultWallet: false,
      });
    });
  });

  describe('2. Category <-> Transaction Type Consistency Guardrail', () => {
    it('rejects CATEGORY_TYPE_MISMATCH when type is income with expense category "Makanan & Minum"', () => {
      const check = validateCategoryForType('income', 'Makanan & Minuman');
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe('CATEGORY_TYPE_MISMATCH');
        expect(check.allowedCategories).toContain('Gaji');
        expect(check.allowedCategories).not.toContain('Makanan & Minuman');
      }

      const checkAlias = validateCategoryForType('income', 'Makan & Minum');
      expect(checkAlias.ok).toBe(false);
      if (!checkAlias.ok) {
        expect(checkAlias.code).toBe('CATEGORY_TYPE_MISMATCH');
      }
    });

    it('rejects income-only category on expense and allows valid canonical categories', () => {
      const badExp = validateCategoryForType('expense', 'Gaji');
      expect(badExp.ok).toBe(false);
      if (!badExp.ok) {
        expect(badExp.code).toBe('CATEGORY_TYPE_MISMATCH');
      }

      const okExp = validateCategoryForType('expense', 'Makanan & Minuman');
      expect(okExp).toEqual({ ok: true, category: 'Makanan & Minuman' });

      const okInc = validateCategoryForType('income', 'Freelance');
      expect(okInc).toEqual({ ok: true, category: 'Freelance' });
    });
  });

  describe('3. Amount Scale & Raw-Text Cross-Check Guardrail', () => {
    it('rejects 10x (250000) and 0.1x (2500) hallucinations against "kopi 25rb"', () => {
      const tenX = validateAmountAgainstRawText('kopi 25rb', 250_000);
      expect(tenX.ok).toBe(false);
      if (!tenX.ok) {
        expect(tenX.code).toBe('AMOUNT_MISMATCH');
        expect(tenX.extractedNumbers).toContain(25_000);
      }

      const tenthX = validateAmountAgainstRawText('kopi 25rb', 2_500);
      expect(tenthX.ok).toBe(false);
      if (!tenthX.ok) {
        expect(tenthX.code).toBe('AMOUNT_MISMATCH');
      }

      const exact = validateAmountAgainstRawText('kopi 25rb', 25_000);
      expect(exact).toEqual({ ok: true });
    });

    it('allows valid multiplication "2 kopi @ 25rb" -> 50000 and bypasses false positives when hasReplyOrReceiptContext is true', () => {
      expect(validateAmountAgainstRawText('2 kopi @ 25rb', 50_000)).toEqual({
        ok: true,
      });

      // Literal Rupiah check: "kopi 25" without rb/k must NOT silently allow 25000
      const literalHallucination = validateAmountAgainstRawText('kopi 25', 25_000);
      expect(literalHallucination.ok).toBe(false);

      // Reply / receipt context bypasses raw text number check
      expect(
        validateAmountAgainstRawText('catatkan struk yang tadi pakai BCA', 78_500, {
          hasReplyOrReceiptContext: true,
        })
      ).toEqual({ ok: true });
    });

    it('accepts Indonesian comma decimals ("parfum 1,5 juta" -> 1.500.000, "beli mouse 2,5 juta" -> 2.500.000) and rejects 10x hallucination (15.000.000)', () => {
      expect(validateAmountAgainstRawText('parfum 1,5 juta', 1_500_000)).toEqual({
        ok: true,
      });
      expect(validateAmountAgainstRawText('beli mouse 2,5 juta', 2_500_000)).toEqual({
        ok: true,
      });
      expect(validateAmountAgainstRawText('parkir 1,5k', 1_500)).toEqual({
        ok: true,
      });

      const hallucinated = validateAmountAgainstRawText('parfum 1,5 juta', 15_000_000);
      expect(hallucinated.ok).toBe(false);
      if (!hallucinated.ok) {
        expect(hallucinated.code).toBe('AMOUNT_MISMATCH');
      }

      const batchRaw =
        'saya belanja tv 2 juta, makanan ramen 350k, parfum 1,5 juta, beli mouse 2,5 juta, chagee 50k';
      for (const expectedAmt of [2_000_000, 350_000, 1_500_000, 2_500_000, 50_000]) {
        expect(validateAmountAgainstRawText(batchRaw, expectedAmt)).toEqual({
          ok: true,
        });
      }
    });
  });

  describe('4. WIB Date & Year Hallucination Guardrail', () => {
    // 2026-11-24 12:00 WIB
    const REF_NOW = new Date('2026-11-24T05:00:00.000Z');

    it('rejects DATE_YEAR_HALLUCINATION when LLM sends 2024-05-01 without year mentioned by user', () => {
      const res = validateTransactionDateWib({
        rawUserText: 'beli kopi 25rb kemarin',
        dateIso: '2024-05-01T12:00:00+07:00',
        now: REF_NOW,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('DATE_YEAR_HALLUCINATION');
        expect(res.todayWib).toBe('2026-11-24');
      }
    });

    it('allows explicit past year when user writes "transaksi 12 Jan 2025"', () => {
      const res = validateTransactionDateWib({
        rawUserText: 'transaksi 12 Jan 2025 beli buku 100rb',
        dateIso: '2025-01-12T12:00:00+07:00',
        now: REF_NOW,
      });
      expect(res).toEqual({ ok: true, dateIso: '2025-01-12T12:00:00+07:00' });
    });

    it('rejects FUTURE_DATE_NOT_ALLOWED when date is > todayWib + 1 without future schedule intent', () => {
      const res = validateTransactionDateWib({
        rawUserText: 'beli kopi 25rb',
        dateIso: '2026-12-15T12:00:00+07:00',
        now: REF_NOW,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('FUTURE_DATE_NOT_ALLOWED');
      }
    });
  });
});
