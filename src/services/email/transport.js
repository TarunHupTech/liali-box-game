// Lazily-built Nodemailer SMTP transport. Timeouts are set so a hung provider
// can't block a request indefinitely (the theme sets no timeout but aims for a
// reply within ~10s).
import nodemailer from 'nodemailer';
import { config } from '../../config.js';

let transporter = null;

export function getTransport() {
  if (transporter) return transporter;
  const { smtp } = config.email;
  const opts = {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure, // true for 465, false for 587 (STARTTLS)
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
  };
  if (smtp.user) opts.auth = { user: smtp.user, pass: smtp.pass };
  transporter = nodemailer.createTransport(opts);
  return transporter;
}
