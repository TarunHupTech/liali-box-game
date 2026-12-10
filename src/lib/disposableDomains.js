// Pinned disposable-domain blocklist, loaded once at boot. isDisposable()
// matches the exact domain and any parent domain (so sub.mailinator.com is
// caught by mailinator.com). One prize per e-mail is the real control; this
// just makes casual throwaway addresses harder. (docs: "One prize per email".)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIST_PATH = path.resolve(__dirname, '..', '..', 'data', 'disposable-domains.txt');

let domains = new Set();

export function loadDisposableDomains() {
  try {
    const raw = fs.readFileSync(LIST_PATH, 'utf8');
    domains = new Set(
      raw
        .split(/\r?\n/)
        .map((l) => l.trim().toLowerCase())
        .filter((l) => l && !l.startsWith('#'))
    );
  } catch {
    domains = new Set();
  }
  return domains.size;
}

export function isDisposable(normalizedEmail) {
  const at = String(normalizedEmail).lastIndexOf('@');
  if (at < 0) return false;
  const host = normalizedEmail.slice(at + 1).toLowerCase();
  const labels = host.split('.');
  // Check host and each parent domain: a.b.c.com -> a.b.c.com, b.c.com, c.com
  for (let i = 0; i < labels.length - 1; i++) {
    if (domains.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}
