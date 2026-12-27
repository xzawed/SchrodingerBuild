// Dev harness JSONL records. Dev build only; no vscode.
// Defence in depth: the harness only logs counts, hashes, names and codes, and this filter drops
// anything shaped like a path, an e-mail address, free text or a token.
// `path` is the exception: a redacted relative hit location. SAFE_STRING would drop every one of them.

export const REDACTED = '[redacted]';

const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SAFE_STRING = /^[A-Za-z0-9._:+-]{0,80}$/;
const TOKEN_LIKE = /^[A-Za-z0-9_-]{32,}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
// `?` is the scan's one-character mask, so a redacted location may contain it. A segment may mix safe
// runs with `<category>` placeholders (`pre<canary>post.txt`). One character at a time: a run inside the repeated group
// could be split in exponentially many ways. TOKEN_LIKE does not apply: a segment can be a long hash.
const LOCATION_SEGMENT = /^(?:[A-Za-z0-9._ ()@+?-]|<[a-zA-Z]+>)+$/;
const MAX_LOCATION_PATH = 240;

function isLocationPath(value: string): boolean {
  if (value.length === 0 || value.length > MAX_LOCATION_PATH || value.startsWith('/') || value.includes('\\') || value.includes(':')) {
    return false;
  }
  return value.split('/').every((seg) => seg !== '.' && seg !== '..' && LOCATION_SEGMENT.test(seg));
}

/** Keys whose string values must be SHA-256 hex digests. */
const HASH_KEYS: ReadonlySet<string> = new Set(['sha256', 'hashes', 'combined', 'bufferSha256', 'diskSha256', 'digest']);
const MAX_DEPTH = 5;
const MAX_ITEMS = 10_000;

function redactValue(value: unknown, key: string, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (HASH_KEYS.has(key)) return SHA256_HEX.test(value) ? value : REDACTED;
    if (key === 'path') return isLocationPath(value) ? value : REDACTED;
    return SAFE_STRING.test(value) && !TOKEN_LIKE.test(value) ? value : REDACTED;
  }
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((v) => redactValue(v, key, depth + 1));
  if (typeof value === 'object') return redactObject(value as Record<string, unknown>, depth + 1);
  return REDACTED;
}

function redactObject(record: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let dropped = 0;
  for (const [k, v] of Object.entries(record)) {
    if (v === undefined) continue;
    if (!SAFE_KEY.test(k)) {
      dropped += 1;
      continue;
    }
    out[k] = redactValue(v, k, depth);
  }
  if (dropped > 0) out.droppedKeys = dropped;
  return out;
}

export function redactRecord(record: Record<string, unknown>): Record<string, unknown> {
  return redactObject(record, 0);
}

/** A finished step's record. The step's own fields win: a result field of the same name never replaces them. */
export function stepRecord(
  own: { index: number; step: string; durationMs: number; messages: readonly string[] },
  result: Record<string, unknown>,
): Record<string, unknown> {
  const fields = { type: 'step', ...own };
  return { ...fields, ...result, ...fields };
}

/** One JSONL line: `ts` (ISO time) first, then the redacted record. */
export function formatLogLine(record: Record<string, unknown>, now: Date = new Date()): string {
  return `${JSON.stringify(redactRecord({ ts: now.toISOString(), ...record }))}\n`;
}
