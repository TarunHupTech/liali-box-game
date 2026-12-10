// E-mail sending. Two messages:
//   - OTP code: carries the code only. NEVER the submitted name or any typed
//     text — send-otp needs no login, so anyone could make Liali's domain mail
//     an arbitrary address. (docs: "Generating and storing the code".)
//   - Confirmation: the winning code, its expiry, the e-mail to check out with,
//     and the redeem link (docs: verify step 12).
//
// mode=console (dev only) prints the message instead of sending, so the flow
// can be exercised without SMTP. A send failure throws; callers map that to
// email_send_failed.
import { config } from '../../config.js';
import { getTransport } from './transport.js';
import { logger } from '../../lib/logger.js';

function fromHeader() {
  return `"${config.email.fromName}" <${config.email.fromAddress}>`;
}

const EXPIRY_MIN = config.campaign.otpExpiryMinutes;

function otpTemplate(code) {
  const text = [
    'Your Liali Mystery Box code',
    '',
    code,
    '',
    `This code expires in ${EXPIRY_MIN} minutes.`,
    'Never share this code with anyone.',
    '',
    'Liali Jewellery',
  ].join('\n');

  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
    <p>Your Liali Mystery Box code</p>
    <p style="font-size:34px;font-weight:700;letter-spacing:6px;margin:16px 0">${code}</p>
    <p>This code expires in ${EXPIRY_MIN} minutes.</p>
    <p style="color:#b00">Never share this code with anyone.</p>
    <p style="margin-top:24px">Liali Jewellery</p>
  </body></html>`;

  return { text, html };
}

function confirmationTemplate({ code, expiresAt, redeemUrl, checkoutEmail }) {
  const when = new Date(expiresAt).toUTCString();
  const text = [
    "You're verified — here is your Liali Mystery Box prize code",
    '',
    code,
    '',
    `Redeem now: ${redeemUrl}`,
    `Check out with this email address: ${checkoutEmail}`,
    `Your code is valid until ${when}.`,
    '',
    'Liali Jewellery',
  ].join('\n');

  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
    <p>You're verified — here is your Liali Mystery Box prize code:</p>
    <p style="font-size:30px;font-weight:700;letter-spacing:4px;margin:16px 0">${code}</p>
    <p><a href="${redeemUrl}" style="background:#1a1a1a;color:#fff;padding:12px 20px;text-decoration:none;border-radius:4px;display:inline-block">Redeem now</a></p>
    <p>Check out with this email address: <strong>${checkoutEmail}</strong></p>
    <p>Your code is valid until ${when}.</p>
    <p style="margin-top:24px">Liali Jewellery</p>
  </body></html>`;

  return { text, html };
}

async function deliver(message, { kind, code }) {
  if (config.email.mode === 'console') {
    // Dev only (blocked in production by assertConfig).
    logger.warn({
      kind: 'email_console',
      email_kind: kind,
      to: message.to,
      subject: message.subject,
      dev_code: code, // printed ONLY in console mode for local testing
    });
    return { messageId: 'console' };
  }
  const info = await getTransport().sendMail(message);
  return { messageId: info.messageId };
}

export async function sendOtpEmail({ to, code }) {
  const { text, html } = otpTemplate(code);
  return deliver(
    { from: fromHeader(), to, subject: config.email.otpSubject, text, html },
    { kind: 'otp', code }
  );
}

export async function sendConfirmationEmail({ to, code, expiresAt, redeemUrl }) {
  const { text, html } = confirmationTemplate({ code, expiresAt, redeemUrl, checkoutEmail: to });
  return deliver(
    {
      from: fromHeader(),
      to,
      subject: 'Your Liali Mystery Box prize is ready',
      text,
      html,
    },
    { kind: 'confirmation', code }
  );
}
