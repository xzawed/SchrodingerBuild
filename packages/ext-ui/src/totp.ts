// RFC 4226 / RFC 6238 (HMAC-SHA1) for the dev harness. Dev build only.
import { createHmac } from 'node:crypto';

export const TOTP_PERIOD_MS = 30_000;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32; case, spaces and `=` padding are ignored. */
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const v = BASE32.indexOf(ch);
    if (v < 0) throw new Error('invalid base32');
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (out.length === 0) throw new Error('empty base32');
  return Buffer.from(out);
}

export function hotp(key: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', key).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, '0');
}

export function totpStep(nowMs: number, periodMs = TOTP_PERIOD_MS): number {
  return Math.floor(nowMs / periodMs);
}

/**
 * The time step to use next: never one at or before `lastUsedStep` (the server rejects replays), and
 * not one about to end within `minRemainingMs`. `waitMs` is how long until that step begins.
 */
export function planTotpStep(
  nowMs: number,
  lastUsedStep: number | undefined,
  opts: { periodMs?: number; minRemainingMs?: number } = {},
): { step: number; waitMs: number } {
  const periodMs = opts.periodMs ?? TOTP_PERIOD_MS;
  const minRemainingMs = opts.minRemainingMs ?? 3_000;
  let step = totpStep(nowMs, periodMs);
  if ((step + 1) * periodMs - nowMs < minRemainingMs) step += 1;
  if (lastUsedStep !== undefined && step <= lastUsedStep) step = lastUsedStep + 1;
  return { step, waitMs: Math.max(0, step * periodMs - nowMs) };
}
