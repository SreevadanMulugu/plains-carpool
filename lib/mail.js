// Email delivery for sign-in codes. Uses Resend's HTTP API (no SMTP, no extra
// dependency) when RESEND_API_KEY is set; otherwise it logs the code so local
// development and tests work without any mail provider. RESEND_BASE_URL points
// the same calls at a Resend-compatible service (e.g. a self-hosted Orangepost
// Worker on your own Cloudflare account).
import { createHash } from 'node:crypto';

export function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}

export function hashEmailCode(email, code) {
  return createHash('sha256').update(`${email}:${code}`).digest('hex');
}

export async function sendVerificationEmail(email, code) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.log(`[mail] no RESEND_API_KEY - verification code for ${email}: ${code}`);
    return { sent: false };
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.MAIL_FROM || 'Depart <onboarding@resend.dev>',
      to: email,
      subject: 'Your Depart sign-in code',
      text: `Your Depart code is ${code}. It expires in 10 minutes.\n\nIf you didn't ask for it, ignore this email.`,
    }),
  });
  if (!res.ok) console.error('[mail] send failed', res.status, await res.text().catch(() => ''));
  return { sent: res.ok };
}
