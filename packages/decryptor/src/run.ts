import { lstat, realpath } from 'node:fs/promises';
import { sep } from 'node:path';
import { zeroize } from '@sbuild/crypto';
import { ApiError, NetworkError, ServerClient } from '@sbuild/edit-client';
import { decryptTree } from './tree.js';

export interface DecryptRun {
  ok: boolean;
  summary: string;
}

function nested(a: string, b: string): boolean {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

/** Redeems `token`, writes the plaintext tree, then zeroes the keys. The summary has counts only. */
export async function runDecryptor(input: {
  server: string;
  cipherRoot: string;
  plainRoot: string;
  token: string;
  fetch?: typeof fetch;
}): Promise<DecryptRun> {
  let cipherReal: string;
  let plainReal: string;
  try {
    const cipherStat = await lstat(input.cipherRoot);
    const plainStat = await lstat(input.plainRoot);
    if (!cipherStat.isDirectory() || !plainStat.isDirectory()) {
      return { ok: false, summary: 'decryptor: cipher and plain roots must be directories' };
    }
    cipherReal = await realpath(input.cipherRoot);
    plainReal = await realpath(input.plainRoot);
  } catch {
    return { ok: false, summary: 'decryptor: cipher or plain root is missing' };
  }
  if (nested(cipherReal, plainReal)) {
    return { ok: false, summary: 'decryptor: cipher and plain roots must be separate directories' };
  }

  const client = new ServerClient(input.server, input.fetch === undefined ? {} : { fetch: input.fetch });
  let redeemed;
  try {
    redeemed = await client.redeemBuildToken(input.token);
  } catch (err) {
    if (err instanceof ApiError) return { ok: false, summary: `decryptor: redeem ${err.status} ${err.code}` };
    if (err instanceof NetworkError) return { ok: false, summary: 'decryptor: redeem unreachable' };
    if (err instanceof RangeError) return { ok: false, summary: 'decryptor: build token length' };
    throw err;
  }

  try {
    const counts = await decryptTree({
      cipherRoot: cipherReal,
      plainRoot: plainReal,
      projectId: redeemed.projectId,
      nameKey: redeemed.nameKey,
      keys: redeemed.keys,
    });
    const reasons = Object.entries(counts.reasons)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([reason, n]) => `${reason}=${n}`)
      .join(' ');
    const summary = `decryptor: files=${counts.files} directories=${counts.directories} skipped=${counts.skipped} failed=${counts.failed}${reasons === '' ? '' : ` ${reasons}`}`;
    return { ok: counts.failed === 0, summary };
  } finally {
    zeroize(redeemed.nameKey);
    for (const key of redeemed.keys) zeroize(key.key);
  }
}
