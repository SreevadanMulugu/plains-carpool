// Email delivery for sign-in codes, with several interchangeable providers so a
// deployment only needs ONE of these key sets (all have free tiers):
//   MAIL_PROVIDER=resend  RESEND_API_KEY   (+ optional RESEND_BASE_URL for a
//                                          Resend-compatible self-hosted worker)
//   MAIL_PROVIDER=brevo   BREVO_API_KEY
//   MAIL_PROVIDER=mailjet MAILJET_API_KEY + MAILJET_SECRET_KEY
// With no keys at all it logs the code (local dev / tests).
import { createHash } from 'node:crypto';

export function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}

export function hashEmailCode(email, code) {
  return createHash('sha256').update(`${email}:${code}`).digest('hex');
}

// "Depart <hi@example.com>" -> { name: 'Depart', email: 'hi@example.com' }
function parseFrom(raw) {
  const s = String(raw || '').trim() || 'Depart <onboarding@resend.dev>';
  const m = s.match(/^(.*?)\s*<([^>]+)>$/);
  if (m) return { name: m[1].replace(/^"|"$/g, '') || 'Depart', email: m[2].trim() };
  return { name: 'Depart', email: s };
}

function activeProvider() {
  const explicit = (process.env.MAIL_PROVIDER || '').toLowerCase();
  if (explicit) return explicit;
  if (process.env.RESEND_API_KEY) return 'resend';
  if (process.env.BREVO_API_KEY) return 'brevo';
  if (process.env.MAILJET_API_KEY && process.env.MAILJET_SECRET_KEY) return 'mailjet';
  return 'console';
}

export async function sendVerificationEmail(email, code) {
  const subject = 'Your Depart sign-in code';
  const text = `Your Depart code is ${code}. It expires in 10 minutes.\n\nIf you didn't ask for it, ignore this email.`;
  const from = parseFrom(process.env.MAIL_FROM);
  const provider = activeProvider();

  if (provider === 'console') {
    console.log(`[mail] no mail provider configured - verification code for ${email}: ${code}`);
    return { sent: false };
  }

  try {
    let res;
    if (provider === 'resend') {
      res = await fetch(`${process.env.RESEND_BASE_URL || 'https://api.resend.com'}/emails`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: `${from.name} <${from.email}>`, to: email, subject, text }),
      });
    } else if (provider === 'brevo') {
      res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: from, to: [{ email }], subject, textContent: text,
        }),
      });
    } else if (provider === 'mailjet') {
      res = await fetch('https://api.mailjet.com/v3.1/send', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${process.env.MAILJET_API_KEY}:${process.env.MAILJET_SECRET_KEY}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          Messages: [{ From: from, To: [{ Email: email }], Subject: subject, TextPart: text }],
        }),
      });
    } else {
      console.error(`[mail] unknown MAIL_PROVIDER "${provider}" - falling back to console`);
      console.log(`[mail] verification code for ${email}: ${code}`);
      return { sent: false };
    }
    if (!res.ok) {
      console.error(`[mail] ${provider} send failed`, res.status, await res.text().catch(() => ''));
      return { sent: false };
    }
    return { sent: true };
  } catch (err) {
    console.error(`[mail] ${provider} send error`, err?.message);
    return { sent: false };
  }
}
