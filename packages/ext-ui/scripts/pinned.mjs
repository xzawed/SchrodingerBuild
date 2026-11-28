// Third-party files bundled into sbuild-ui, pinned by size and SHA-256 (pinned-resources.json). The URL is only
// where to get the file; the hash is the pin. A file named by the resource's env variable (offline builds) or one
// already in the cache is used first.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function verifyPinned(bytes, pin) {
  if (bytes.length !== pin.size) throw new Error(`pinned resource size is ${bytes.length}, expected ${pin.size}`);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== pin.sha256) throw new Error(`pinned resource SHA-256 is ${sha256}, expected ${pin.sha256}`);
}

/** Bytes of one pinned resource, verified. Downloads into `cacheDir` only when no local copy exists. */
export async function pinnedBytes(name, pin, cacheDir) {
  const fromEnv = pin.env !== undefined ? process.env[pin.env] : undefined;
  const cached = join(cacheDir, `${pin.version}-${name}`);
  let bytes;
  if (fromEnv) {
    bytes = readFileSync(fromEnv);
  } else if (existsSync(cached)) {
    bytes = readFileSync(cached);
  } else {
    const res = await fetch(pin.url);
    if (!res.ok) throw new Error(`downloading ${name} failed: HTTP ${res.status}`);
    bytes = Buffer.from(await res.arrayBuffer());
    verifyPinned(bytes, pin);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cached, bytes);
  }
  verifyPinned(bytes, pin);
  return bytes;
}
