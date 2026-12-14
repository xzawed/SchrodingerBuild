/*
 * Repo apply command format (M7). The container no longer writes the host clone: the engine writes
 * ciphertext to `/outbox/<entry id>` and asks the UI extension to apply ops to the clone. Validators never
 * throw: they return `undefined` for anything that is not exactly the documented shape, read own fields
 * only, copy what they accept and drop unknown fields.
 *
 * Direction and content: `RepoApplyArgs` goes container (workspace extension) -> host (UI extension) and
 * carries ENCRYPTED repo-relative paths, outbox entry ids (32 lowercase hex) and file header nonces (24
 * lowercase hex). `RepoApplyResult` goes back and carries result kinds and prune level counts only.
 * Plaintext paths and file contents never cross this boundary.
 *
 * Two layers: `parseRepoApplyArgs` checks the shape (a shape problem means the whole call is `invalid`);
 * `isWellFormedOp` checks each op's path and entry id (a bad one makes only that op `rejected`).
 */

/** Command the UI extension (host) exposes to the workspace extension (container). */
export const UI_REPO = {
  apply: 'sbuild.ui.repo.apply', // (RepoApplyArgs) => RepoApplyResult
} as const;

export const MAX_REPO_OPS = 256;

export type RepoExpect = { kind: 'absent' } | { kind: 'nonce'; nonce: string };

export type RepoOp =
  | { op: 'put'; path: string; entry: string; expect: RepoExpect }
  | { op: 'remove'; path: string; expect: { kind: 'nonce'; nonce: string } }
  | { op: 'mkdir'; path: string }
  | { op: 'prune'; path: string };

export interface RepoApplyArgs {
  ops: RepoOp[];
}

/** `levels` appears only on the `ok` of a `prune`: how many empty folders it removed, 0 or more. */
export type RepoOpResult =
  | { kind: 'ok'; levels?: number }
  | { kind: 'changed' }
  | { kind: 'rejected' }
  | { kind: 'failed' }
  | { kind: 'no-session' };

export type RepoApplyResult = { results: RepoOpResult[] } | { invalid: true };

const MAX_PATH_CHARS = 4096;
const MAX_ENTRY_CHARS = 64;
const BASE32 = /^[a-z2-7]+$/;
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
/** An encrypted name is base32 (no padding) of a 16-byte IV plus 1 to 143 name bytes (`@sbuild/crypto` names). */
const MIN_NAME_BYTES = 17;
const MAX_NAME_BYTES = 159;
const ENTRY_ID = /^[0-9a-f]{32}$/;
const NONCE_HEX = /^[0-9a-f]{24}$/;

/** Canonical lowercase base32 of 17 to 159 bytes: a length that whole bytes can produce and zero padding bits. */
export function isEncryptedName(value: unknown): value is string {
  if (typeof value !== 'string' || !BASE32.test(value)) return false;
  const remainder = value.length % 8;
  if (remainder === 1 || remainder === 3 || remainder === 6) return false;
  const bytes = Math.floor((value.length * 5) / 8);
  if (bytes < MIN_NAME_BYTES || bytes > MAX_NAME_BYTES) return false;
  const padBits = value.length * 5 - bytes * 8;
  return (BASE32_ALPHABET.indexOf(value[value.length - 1]) & ((1 << padBits) - 1)) === 0;
}

/** Repo-relative, `/`-separated, every segment an encrypted name. */
export function isEncryptedRepoPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_PATH_CHARS) return false;
  return value.split('/').every(isEncryptedName);
}

export function isEntryId(value: unknown): value is string {
  return typeof value === 'string' && ENTRY_ID.test(value);
}

export function isNonceHex(value: unknown): value is string {
  return typeof value === 'string' && NONCE_HEX.test(value);
}

/** Own data field only: inherited fields do not count. */
const field = (o: Record<string, unknown>, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length >= 1 && v.length <= max;

function parseNonceExpect(raw: unknown): { kind: 'nonce'; nonce: string } | undefined {
  if (!isRecord(raw) || field(raw, 'kind') !== 'nonce') return undefined;
  const nonce = field(raw, 'nonce');
  return isNonceHex(nonce) ? { kind: 'nonce', nonce } : undefined;
}

function parseExpect(raw: unknown): RepoExpect | undefined {
  if (isRecord(raw) && field(raw, 'kind') === 'absent') return { kind: 'absent' };
  return parseNonceExpect(raw);
}

function parseOp(raw: unknown): RepoOp | undefined {
  if (!isRecord(raw)) return undefined;
  const path = field(raw, 'path');
  if (!isText(path, MAX_PATH_CHARS)) return undefined;
  switch (field(raw, 'op')) {
    case 'put': {
      const entry = field(raw, 'entry');
      const expect = parseExpect(field(raw, 'expect'));
      if (!isText(entry, MAX_ENTRY_CHARS) || expect === undefined) return undefined;
      return { op: 'put', path, entry, expect };
    }
    case 'remove': {
      const expect = parseNonceExpect(field(raw, 'expect'));
      return expect === undefined ? undefined : { op: 'remove', path, expect };
    }
    case 'mkdir':
      return { op: 'mkdir', path };
    case 'prune':
      return { op: 'prune', path };
    default:
      return undefined;
  }
}

function parseArgs(raw: unknown): RepoApplyArgs | undefined {
  if (!isRecord(raw)) return undefined;
  const list = field(raw, 'ops');
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_REPO_OPS) return undefined;
  const entries = new Set<string>();
  const ops: RepoOp[] = [];
  for (const item of list) {
    const op = parseOp(item);
    if (op === undefined) return undefined;
    if (op.op === 'put') {
      if (entries.has(op.entry)) return undefined;
      entries.add(op.entry);
    }
    ops.push(op);
  }
  return { ops };
}

/** Shape only (see the file comment). Never throws: a hostile getter or proxy yields `undefined`. */
export function parseRepoApplyArgs(raw: unknown): RepoApplyArgs | undefined {
  try {
    return parseArgs(raw);
  } catch {
    return undefined;
  }
}

/** The per-op check: an encrypted path and, for `put`, an outbox entry id. */
export function isWellFormedOp(op: RepoOp): boolean {
  if (!isEncryptedRepoPath(op.path)) return false;
  return op.op !== 'put' || isEntryId(op.entry);
}

const RESULT_KINDS = ['ok', 'changed', 'rejected', 'failed', 'no-session'] as const;

function parseOpResult(raw: unknown): RepoOpResult | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = field(raw, 'kind');
  if (typeof kind !== 'string' || !(RESULT_KINDS as readonly string[]).includes(kind)) return undefined;
  const levels = field(raw, 'levels');
  if (levels === undefined) return { kind } as RepoOpResult;
  if (kind !== 'ok' || typeof levels !== 'number' || !Number.isSafeInteger(levels) || levels < 0) return undefined;
  return { kind: 'ok', levels };
}

function parseResult(raw: unknown, count: number): RepoApplyResult | undefined {
  if (!isRecord(raw)) return undefined;
  if (field(raw, 'invalid') === true) return { invalid: true };
  const list = field(raw, 'results');
  if (!Array.isArray(list) || list.length !== count) return undefined;
  const results: RepoOpResult[] = [];
  for (const item of list) {
    const result = parseOpResult(item);
    if (result === undefined) return undefined;
    results.push(result);
  }
  return { results };
}

/** The host's answer for a call of `count` ops. Never throws. */
export function parseRepoApplyResult(raw: unknown, count: number): RepoApplyResult | undefined {
  try {
    return parseResult(raw, count);
  } catch {
    return undefined;
  }
}
