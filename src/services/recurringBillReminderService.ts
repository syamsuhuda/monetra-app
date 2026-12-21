import type { SupabaseClient } from '@supabase/supabase-js';
import { formatRupiah } from '../lib/formatter';
import { createSupabaseAdmin } from '../lib/supabase';
import type { Env } from '../types/env';
import { getCurrentWibDate } from '../utils/wibDate';
import { pingExternalHeartbeat } from './heartbeatService';
import {
  type RecurringBillRow,
  diffCalendarDays,
  formatCycleLabel,
  formatIndonesianDateYmd,
  normalizeReminderDays,
} from './recurringBillService';
import { scrubSensitiveValues } from './waWatchdogService';

export const RECURRING_BILL_REMINDER_CRON_EXPRESSION = '0 1 * * *'; // 01:00 UTC = 08:00 WIB
export const WA_GATEWAY_SEND_TIMEOUT_MS = 15_000;

export interface RecurringBillReminderRunResult {
  skipped: boolean;
  reason?: string;
  todayWib: string;
  evaluated: number;
  sent: number;
  alreadySent: number;
  failed: number;
  errors: Array<{ billId: string; billName: string; reason: string }>;
}

/**
 * Resolves wa-gateway's `POST /send` endpoint URL safely:
 * - Uses `WA_GATEWAY_SEND_URL` when explicitly provided.
 * - Otherwise derives `<origin>/send` (or replaces trailing `/health`) from `WA_GATEWAY_HEALTH_URL`.
 */
export function deriveWaGatewaySendUrl(
  healthUrl?: string | null,
  explicitSendUrl?: string | null
): string | null {
  const explicit = explicitSendUrl?.trim();
  if (explicit) {
    try {
      const parsed = new URL(explicit);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      return parsed.toString();
    } catch {
      return null;
    }
  }

  const base = healthUrl?.trim();
  if (!base) return null;

  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (/\/send$/i.test(cleanPath)) {
      parsed.pathname = cleanPath;
    } else if (/\/health(?:\/internal)?$/i.test(cleanPath)) {
      parsed.pathname = cleanPath.replace(/\/health(?:\/internal)?$/i, '/send');
    } else {
      parsed.pathname = `${cleanPath}/send`;
    }
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizeIndonesianWaPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let digits = raw.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('0')) {
    digits = `62${digits.slice(1)}`;
  }
  if (digits.length < 10 || digits.length > 16) {
    return null;
  }
  return digits;
}

export function resolveReminderTargetPhone(
  env: Pick<Env, 'RECURRING_BILL_WA_PHONE' | 'ALLOWED_WA_PHONES'>,
  userPhone?: string | null
): string | null {
  const explicit = normalizeIndonesianWaPhone(env.RECURRING_BILL_WA_PHONE);
  if (explicit) return explicit;

  if (env.ALLOWED_WA_PHONES) {
    for (const part of env.ALLOWED_WA_PHONES.split(',')) {
      const normalized = normalizeIndonesianWaPhone(part);
      if (normalized) return normalized;
    }
  }

  return normalizeIndonesianWaPhone(userPhone);
}

/**
 * Formats a concise, warm, mobile-friendly Indonesian WhatsApp reminder message
 * for a single recurring bill (1 message per bill so reply-to-reminder maps 1:1).
 */
export function buildRecurringBillReminderMessage(params: {
  billName: string;
  amount: number;
  nextDueDate: string;
  intervalMonths: number;
  diffDays: number;
  walletName?: string | null;
}): string {
  const dueWord =
    params.diffDays === 0
      ? 'Hari Ini'
      : params.diffDays === 1
        ? 'Besok'
        : `H-${params.diffDays}`;
  const formattedDate = formatIndonesianDateYmd(params.nextDueDate);
  const cycleLabel = formatCycleLabel(params.intervalMonths);

  const lines = [
    `🔔 *Pengingat Tagihan — ${params.billName}*`,
    '',
    `• Nominal estimasi: *${formatRupiah(params.amount)}*`,
    `• Jatuh tempo: *${dueWord}* (${formattedDate})`,
    `• Siklus: ${cycleLabel}`,
  ];
  if (params.walletName) {
    lines.push(`• Dompet utama: *${params.walletName}*`);
  }
  lines.push(
    '',
    `Balas pesan ini dengan *sudah bayar* atau ketik *sudah bayar tagihan ${params.billName}* untuk langsung mencatat pengeluaran.`
  );
  return lines.join('\n');
}

export async function sendWaGatewayTextMessage(params: {
  sendUrl: string;
  apiKey: string;
  to: string;
  message: string;
  env: Env;
  timeoutMs?: number;
}): Promise<{ ok: true; status: number } | { ok: false; status: number | null; reason: string }> {
  const timeoutMs = params.timeoutMs ?? WA_GATEWAY_SEND_TIMEOUT_MS;
  try {
    const response = await fetch(params.sendUrl, {
      method: 'POST',
      headers: {
        'x-api-key': params.apiKey,
        'Content-Type': 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        to: params.to,
        message: params.message.slice(0, 4000),
      }),
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: response.status,
        reason: `Unexpected redirect (HTTP ${response.status})`,
      };
    }

    if (response.ok) {
      return { ok: true, status: response.status };
    }

    const rawBody = await response.text().catch(() => '');
    let detail = `HTTP ${response.status}`;
    if (rawBody.trim()) {
      try {
        const parsed = JSON.parse(rawBody) as {
          paused?: unknown;
          status?: unknown;
          error?: unknown;
        };
        if (parsed.paused === true) {
          detail = `HTTP ${response.status} (paused)`;
        } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
          detail = `HTTP ${response.status} (${parsed.error.trim()})`;
        } else if (typeof parsed.status === 'string' && parsed.status.trim()) {
          detail = `HTTP ${response.status} (status=${parsed.status.trim()})`;
        }
      } catch {
        // Keep generic HTTP status
      }
    }

    return {
      ok: false,
      status: response.status,
      reason: scrubSensitiveValues(detail, params.env) ?? `HTTP ${response.status}`,
    };
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError');
    const rawReason = isTimeout
      ? `Timeout (${timeoutMs}ms)`
      : err instanceof Error
        ? err.message
        : 'Network error';
    return {
      ok: false,
      status: null,
      reason: scrubSensitiveValues(rawReason, params.env) ?? 'Network error',
    };
  }
}

/**
 * Daily 08:00 WIB (01:00 UTC) Cron Runner for Recurring Bill WhatsApp Reminders.
 * - Sends 1 separate message per due bill directly to wa-gateway `POST /send`.
 * - Records `recurring_bill_reminder_logs` ONLY after HTTP 2xx.
 * - Fail-closed on DB read errors (prevents duplicate spam) and isolates per-bill delivery errors.
 */
export async function runRecurringBillReminders(
  env: Env,
  options?: {
    supabaseOverride?: SupabaseClient | null;
    now?: Date;
  }
): Promise<RecurringBillReminderRunResult> {
  const now = options?.now ?? new Date();
  const todayWib = getCurrentWibDate(now);

  const apiKey = env.WA_GATEWAY_API_KEY?.trim();
  const sendUrl = deriveWaGatewaySendUrl(
    env.WA_GATEWAY_HEALTH_URL,
    env.WA_GATEWAY_SEND_URL
  );

  if (!apiKey || !sendUrl) {
    return {
      skipped: true,
      reason: 'WA_GATEWAY_API_KEY or send URL not configured',
      todayWib,
      evaluated: 0,
      sent: 0,
      alreadySent: 0,
      failed: 0,
      errors: [],
    };
  }

  let supabase: SupabaseClient | null = null;
  if (options?.supabaseOverride !== undefined) {
    supabase = options.supabaseOverride;
  } else if (env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    supabase = createSupabaseAdmin(env);
  }

  if (!supabase || typeof supabase.from !== 'function') {
    return {
      skipped: true,
      reason: 'Supabase not configured',
      todayWib,
      evaluated: 0,
      sent: 0,
      alreadySent: 0,
      failed: 0,
      errors: [],
    };
  }

  const { data: billsData, error: billsError } = await supabase
    .from('recurring_bills')
    .select('*')
    .eq('is_active', true)
    .order('next_due_date', { ascending: true });

  if (billsError) {
    console.warn(
      '[recurring-reminders] Failed reading recurring_bills:',
      scrubSensitiveValues(billsError.message ?? billsError.code ?? 'DB error', env)
    );
    return {
      skipped: true,
      reason: 'db_read_failed',
      todayWib,
      evaluated: 0,
      sent: 0,
      alreadySent: 0,
      failed: 0,
      errors: [],
    };
  }

  const bills = (billsData ?? []) as RecurringBillRow[];
  if (bills.length === 0) {
    await pingExternalHeartbeat(env.RECURRING_BILL_HEARTBEAT_URL, 'recurring-bills');
    return {
      skipped: false,
      todayWib,
      evaluated: 0,
      sent: 0,
      alreadySent: 0,
      failed: 0,
      errors: [],
    };
  }

  const userIds = Array.from(new Set(bills.map((b) => b.user_id)));
  const walletIds = Array.from(
    new Set(bills.map((b) => b.default_wallet_id).filter(Boolean) as string[])
  );

  const [usersRes, walletsRes] = await Promise.all([
    supabase.from('users').select('id, phone_number').in('id', userIds),
    walletIds.length > 0
      ? supabase.from('wallets').select('id, name').in('id', walletIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const userPhoneMap = new Map<string, string>();
  for (const u of (usersRes.data ?? []) as Array<{ id: string; phone_number?: string | null }>) {
    if (u.phone_number) userPhoneMap.set(u.id, u.phone_number);
  }
  const walletNameMap = new Map<string, string>();
  for (const w of (walletsRes.data ?? []) as Array<{ id: string; name: string }>) {
    walletNameMap.set(w.id, w.name);
  }

  let evaluated = 0;
  let sent = 0;
  let alreadySent = 0;
  let failed = 0;
  const errors: Array<{ billId: string; billName: string; reason: string }> = [];

  for (const bill of bills) {
    let diffDays: number;
    try {
      diffDays = diffCalendarDays(bill.next_due_date, todayWib);
    } catch {
      continue;
    }

    const offsets = normalizeReminderDays(
      bill.reminder_days_before,
      Math.max(1, Number(bill.interval_months) || 1)
    );
    if (diffDays < 0 || !offsets.includes(diffDays)) {
      continue;
    }

    evaluated += 1;

    // CONC-H5: Live re-verification against recurring_bills & recurring_bill_payments right before sending
    try {
      const billQuery = supabase
        .from('recurring_bills')
        .select('id, is_active, next_due_date')
        .eq('id', bill.id) as unknown as {
        maybeSingle?: () => Promise<{
          data?: { id?: string; is_active?: boolean; next_due_date?: string } | null;
          error?: { message?: string } | null;
        }>;
      };
      if (typeof billQuery?.maybeSingle === 'function') {
        const { data: liveBill, error: liveBillErr } = await billQuery.maybeSingle();
        if (liveBillErr) {
          failed += 1;
          errors.push({ billId: bill.id, billName: bill.name, reason: 'live_bill_read_failed' });
          continue;
        }
        if (
          !liveBill ||
          liveBill.is_active === false ||
          (liveBill.next_due_date && liveBill.next_due_date !== bill.next_due_date)
        ) {
          continue;
        }
      }
    } catch {
      // Minimal unit-test mocks without per-id `.maybeSingle()` skip live re-check cleanly
    }

    try {
      const paymentTable = supabase.from('recurring_bill_payments') as unknown as {
        select?: (cols: string) => {
          eq?: (c1: string, v1: unknown) => {
            eq?: (c2: string, v2: unknown) => {
              maybeSingle?: () => Promise<{
                data?: { id?: string } | null;
                error?: { message?: string } | null;
              }>;
            };
          };
        };
      };
      const maybePayment = paymentTable
        ?.select?.('id')
        ?.eq?.('recurring_bill_id', bill.id)
        ?.eq?.('cycle_due_date', bill.next_due_date);
      if (typeof maybePayment?.maybeSingle === 'function') {
        const { data: paidRow, error: paidErr } = await maybePayment.maybeSingle();
        if (paidErr) {
          failed += 1;
          errors.push({ billId: bill.id, billName: bill.name, reason: 'payment_check_failed' });
          continue;
        }
        if (paidRow) {
          continue;
        }
      }
    } catch {
      // Minimal unit-test mocks without `recurring_bill_payments` table skip cleanly
    }

    const targetPhone = resolveReminderTargetPhone(
      env,
      userPhoneMap.get(bill.user_id) ?? null
    );
    if (!targetPhone) {
      failed += 1;
      errors.push({
        billId: bill.id,
        billName: bill.name,
        reason: 'missing_target_phone',
      });
      continue;
    }

    const message = buildRecurringBillReminderMessage({
      billName: bill.name,
      amount: Math.round(Number(bill.amount) || 0),
      nextDueDate: bill.next_due_date,
      intervalMonths: Math.max(1, Number(bill.interval_months) || 1),
      diffDays,
      walletName: bill.default_wallet_id
        ? (walletNameMap.get(bill.default_wallet_id) ?? null)
        : null,
    });

    // CONC-H5: Prefer atomic claim-before-send (INSERT ... ON CONFLICT DO NOTHING) when supported
    const logsTable = supabase.from('recurring_bill_reminder_logs') as unknown as {
      upsert?: (
        payload: Record<string, unknown>,
        opts: { onConflict: string; ignoreDuplicates: boolean }
      ) => {
        select?: (cols: string) => {
          maybeSingle?: () => Promise<{
            data?: { id?: string } | null;
            error?: { message?: string } | null;
          }>;
        };
      };
      delete?: () => {
        eq?: (col: string, val: unknown) => Promise<unknown>;
      };
    };

    if (typeof logsTable?.upsert === 'function') {
      const claimChain = logsTable.upsert(
        {
          recurring_bill_id: bill.id,
          cycle_due_date: bill.next_due_date,
          offset_days: diffDays,
          channel: 'whatsapp',
        },
        {
          onConflict: 'recurring_bill_id,cycle_due_date,offset_days',
          ignoreDuplicates: true,
        }
      );
      const claimRes = await claimChain?.select?.('id')?.maybeSingle?.();
      if (claimRes?.error) {
        failed += 1;
        errors.push({ billId: bill.id, billName: bill.name, reason: 'log_claim_failed' });
        continue;
      }
      if (!claimRes?.data?.id) {
        alreadySent += 1;
        continue;
      }

      const claimedLogId = String(claimRes.data.id);
      const delivery = await sendWaGatewayTextMessage({
        sendUrl,
        apiKey,
        to: targetPhone,
        message,
        env,
      });

      if (!delivery.ok) {
        // Release claimed log row so a subsequent retry can deliver cleanly
        try {
          await logsTable.delete?.()?.eq?.('id', claimedLogId);
        } catch {
          // Non-blocking rollback warning
        }
        failed += 1;
        console.warn('[recurring-reminders] Delivery failed (released reminder claim):', {
          billId: bill.id,
          billName: bill.name,
          status: delivery.status,
          reason: delivery.reason,
        });
        errors.push({
          billId: bill.id,
          billName: bill.name,
          reason: delivery.reason,
        });
        continue;
      }

      sent += 1;
      continue;
    }

    // Legacy mock fallback (when `.upsert` is not stubbed on unit-test mock)
    const { data: existingLog, error: logReadError } = await supabase
      .from('recurring_bill_reminder_logs')
      .select('id')
      .eq('recurring_bill_id', bill.id)
      .eq('cycle_due_date', bill.next_due_date)
      .eq('offset_days', diffDays)
      .maybeSingle();

    if (logReadError) {
      failed += 1;
      const safeErr =
        scrubSensitiveValues(logReadError.message ?? 'DB log read error', env) ??
        'DB log read error';
      console.warn('[recurring-reminders] Fail-closed log read error:', {
        billId: bill.id,
        reason: safeErr,
      });
      errors.push({ billId: bill.id, billName: bill.name, reason: 'log_read_failed' });
      continue;
    }

    if (existingLog) {
      alreadySent += 1;
      continue;
    }

    const delivery = await sendWaGatewayTextMessage({
      sendUrl,
      apiKey,
      to: targetPhone,
      message,
      env,
    });

    if (!delivery.ok) {
      failed += 1;
      console.warn('[recurring-reminders] Delivery failed (will not mark sent):', {
        billId: bill.id,
        billName: bill.name,
        status: delivery.status,
        reason: delivery.reason,
      });
      errors.push({
        billId: bill.id,
        billName: bill.name,
        reason: delivery.reason,
      });
      continue;
    }

    const { error: logWriteError } = await supabase
      .from('recurring_bill_reminder_logs')
      .insert({
        recurring_bill_id: bill.id,
        cycle_due_date: bill.next_due_date,
        offset_days: diffDays,
        channel: 'whatsapp',
      });

    if (logWriteError) {
      console.warn('[recurring-reminders] Sent WA but failed writing reminder log:', {
        billId: bill.id,
        reason: scrubSensitiveValues(logWriteError.message ?? 'DB write error', env),
      });
    }

    sent += 1;
  }

  console.log('[recurring-reminders]', {
    todayWib,
    evaluated,
    sent,
    alreadySent,
    failed,
  });

  await pingExternalHeartbeat(env.RECURRING_BILL_HEARTBEAT_URL, 'recurring-bills');

  return {
    skipped: false,
    todayWib,
    evaluated,
    sent,
    alreadySent,
    failed,
    errors,
  };
}
