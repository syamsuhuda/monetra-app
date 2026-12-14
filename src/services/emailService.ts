import type { Env } from '../types/env';

const DEFAULT_EMAIL_FROM = 'Monetra <onboarding@resend.dev>';

const RESEND_FETCH_TIMEOUT_MS = 15_000;

export type VerificationEmailPurpose =
  | 'reset_pin'
  | 'change_pin'
  | 'change_email_old'
  | 'change_email_new';

export async function sendPinOtpEmail(
  env: Env,
  params: {
    toEmail: string;
    otp: string;
    purpose: VerificationEmailPurpose;
    expiresMinutes?: number;
  }
): Promise<void> {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('RESEND_API_KEY belum dikonfigurasi di server.');
  }

  const from = env.EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
  const expiresMinutes = params.expiresMinutes ?? 10;
  const actionTitle =
    params.purpose === 'reset_pin'
      ? 'Reset PIN Monetra'
      : params.purpose === 'change_pin'
        ? 'Ganti PIN Monetra'
        : params.purpose === 'change_email_old'
          ? 'Verifikasi Email Lama Monetra'
          : 'Konfirmasi Email Baru Monetra';

  const html = `
<!DOCTYPE html>
<html lang="id">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background-color:#F7F9FC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:440px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:20px;padding:28px;">
    <div style="display:inline-block;padding:6px 12px;border-radius:999px;background:#ECFDF5;color:#059669;font-size:12px;font-weight:700;">
      Monetra Security
    </div>
    <h1 style="margin:16px 0 8px;font-size:20px;font-weight:700;color:#0F172A;">${actionTitle}</h1>
    <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#475569;">
      Gunakan kode verifikasi 6 angka di bawah ini untuk melanjutkan. Kode berlaku selama <strong>${expiresMinutes} menit</strong>.
    </p>
    <div style="margin:20px 0;padding:18px;border-radius:16px;background:#ECFDF5;border:1px solid #A7F3D0;text-align:center;">
      <span style="font-size:32px;font-weight:800;letter-spacing:8px;color:#047857;font-variant-numeric:tabular-nums;">${params.otp}</span>
    </div>
    <p style="margin:16px 0 0;font-size:12px;line-height:1.5;color:#64748B;">
      Jangan bagikan kode ini kepada siapa pun. Jika Bos tidak merasa meminta kode ini, abaikan saja email ini.
    </p>
  </div>
</body>
</html>`.trim();

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [params.toEmail],
      subject: `${params.otp} — Kode ${actionTitle}`,
      html,
    }),
    signal: AbortSignal.timeout(RESEND_FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error('[email] Resend API error:', res.status, errText);
    throw new Error('Gagal mengirim email kode verifikasi.');
  }
}

/**
 * Reusable Resend HTML email sender for real-time security alerts (PIN lockout / hard-lockout / recovery).
 * Throws only on transport failure so callers (such as securityAlertService) can handle it fail-safely.
 */
export async function sendSecurityAlertEmail(
  env: Pick<Env, 'RESEND_API_KEY' | 'EMAIL_FROM'>,
  params: {
    toEmail: string;
    subject: string;
    html: string;
  }
): Promise<void> {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('RESEND_API_KEY belum dikonfigurasi di server.');
  }

  const from = env.EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [params.toEmail],
      subject: params.subject,
      html: params.html,
    }),
    signal: AbortSignal.timeout(RESEND_FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    console.error('[email] Security alert Resend HTTP error:', res.status);
    throw new Error(`Resend security alert HTTP ${res.status}`);
  }
}
