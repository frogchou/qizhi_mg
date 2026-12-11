import { domainToASCII } from 'node:url';

/** Accept a single bare mailbox and preserve its potentially case-sensitive local part. */
export function mailboxAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 320 || /[\x00-\x1f\x7f]/.test(value)) return;
  const at = value.lastIndexOf('@');
  if (at <= 0) return;
  const local = value.slice(0, at);
  const host = value.slice(at + 1);
  if (!/^[\p{L}\p{N}\p{M}.\-]+$/u.test(host)) return;
  const domain = domainToASCII(host).toLowerCase();
  if (!domain || domain.length > 253 ||
      !domain.split('.').every(label => /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(label))) return;
  const atom = /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_\x60{|}~.-]+$/u;
  const quoted = /^"(?:[^"\\\x00-\x1f\x7f]|\\[\x20-\x7e])*"$/u;
  const bytes = Buffer.byteLength(local);
  if (bytes > 64 || bytes + 1 + domain.length > 254 ||
      !(quoted.test(local) || (atom.test(local) && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..')))) return;
  return local + '@' + domain;
}
