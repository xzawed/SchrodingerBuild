import { normalizeRelPath } from '@sbuild/crypto';
import { TARGET_NAME } from '@sbuild/targets/rules';
import { HelperError, type HelperErrorCode } from './errors.js';
import { isRunManifest, type RunManifest } from './frame.js';

// The plaintext body of a sealed bundle (design 5.3):
//   uint32 BE manifest length ‖ manifest (JSON, UTF-8) ‖ the files' bytes, in manifest order

export interface ManifestFile {
  path: string;
  mode: 0o644 | 0o755;
  size: number;
}

export interface Manifest {
  v: 1;
  target: string;
  createdAt: string;
  source: { commit: string; dirty: boolean; buildImage: string };
  files: ManifestFile[];
  run: RunManifest;
}

/** [계획 결정] design chapter 10 left these limits to the plan. Both sides apply this one. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;
/**
 * The most files a bundle is sealed with. A list of so many fits MAX_MANIFEST_BYTES only with short paths, so either
 * limit can be hit first. The unsealing side has no such rule: a bundle sealed under another number still opens.
 */
export const MAX_FILES = 20_000;

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})?$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

type Json = Record<string, unknown>;

function hasKeys(v: unknown, keys: readonly string[]): v is Json {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

/** The list rules. The sealing side reports MANIFEST_INVALID, the unsealing side BAD_PAYLOAD. */
function checkManifest(m: unknown, code: HelperErrorCode): Manifest {
  const fail = () => new HelperError(code);
  if (!hasKeys(m, ['v', 'target', 'createdAt', 'source', 'files', 'run'])) throw fail();
  const { v, target, createdAt, source, files, run } = m;
  if (v !== 1 || typeof target !== 'string' || !TARGET_NAME.test(target)) throw fail();
  if (typeof createdAt !== 'string' || createdAt.length > 64 || Number.isNaN(Date.parse(createdAt))) throw fail();
  if (!hasKeys(source, ['commit', 'dirty', 'buildImage'])) throw fail();
  if (typeof source.commit !== 'string' || !COMMIT.test(source.commit) || typeof source.dirty !== 'boolean') throw fail();
  if (typeof source.buildImage !== 'string' || !IMAGE_ID.test(source.buildImage)) throw fail();
  if (!isRunManifest(run)) throw fail();
  if (!Array.isArray(files) || files.length === 0) throw fail();
  const paths = new Set<string>();
  for (const f of files) {
    if (!hasKeys(f, ['path', 'mode', 'size']) || typeof f.path !== 'string') throw fail();
    if ((f.mode !== 0o644 && f.mode !== 0o755) || !Number.isSafeInteger(f.size) || (f.size as number) < 0) throw fail();
    let normalized: string;
    try {
      normalized = normalizeRelPath(f.path);
    } catch {
      throw fail();
    }
    // Two names that are equal after NFC are one name; then the path itself must already be normal.
    if (paths.has(normalized) || normalized !== f.path) throw fail();
    paths.add(normalized);
  }
  // A file cannot also be a folder that holds another path.
  for (const path of paths) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      if (paths.has(path.slice(0, i))) throw fail();
    }
  }
  return m as unknown as Manifest;
}

/** uint32 BE length ‖ UTF-8 JSON, with the list rules applied first. */
export function encodePayloadHead(m: Manifest): Buffer {
  if (m.files.length > MAX_FILES) throw new HelperError('TOO_MANY_FILES');
  checkManifest(m, 'MANIFEST_INVALID');
  // Fixed key order, so the same manifest always seals to the same head.
  const text = Buffer.from(
    JSON.stringify({
      v: m.v,
      target: m.target,
      createdAt: m.createdAt,
      source: { commit: m.source.commit, dirty: m.source.dirty, buildImage: m.source.buildImage },
      files: m.files.map((f) => ({ path: f.path, mode: f.mode, size: f.size })),
      run: { dockerfile: m.run.dockerfile, command: m.run.command, ports: m.run.ports, env: m.run.env, writable: m.run.writable },
    }),
    'utf8',
  );
  if (text.length > MAX_MANIFEST_BYTES) throw new HelperError('LIST_TOO_BIG');
  const head = Buffer.alloc(4 + text.length);
  head.writeUInt32BE(text.length, 0);
  text.copy(head, 4);
  text.fill(0);
  return head;
}

export type PayloadEvent =
  | { kind: 'manifest'; manifest: Manifest }
  /** A view into the pushed buffer, valid until the caller reuses it. */
  | { kind: 'data'; index: number; bytes: Buffer }
  | { kind: 'fileEnd'; index: number };

/**
 * Reads the plaintext body in any pieces. The manifest comes first; then each file's bytes, and a
 * fileEnd for every file in order, empty files included. A byte past the last file, or an end
 * before it, is BAD_PAYLOAD: the sizes must add up to the body.
 */
export class PayloadReader {
  #state: 'length' | 'head' | 'files' | 'done' = 'length';
  #pieces: Buffer[] = [];
  #have = 0;
  #headLength = 0;
  #files: ManifestFile[] = [];
  #index = 0;
  #remaining = 0;

  push(data: Buffer): PayloadEvent[] {
    const events: PayloadEvent[] = [];
    let at = 0;
    while (at < data.length) {
      if (this.#state === 'length' || this.#state === 'head') {
        const need = this.#state === 'length' ? 4 : this.#headLength;
        // A copy: the caller may zero or reuse its buffer before the head is complete.
        const piece = data.subarray(at, at + (need - this.#have));
        this.#pieces.push(Buffer.from(piece));
        this.#have += piece.length;
        at += piece.length;
        if (this.#have < need) continue;
        const whole = Buffer.concat(this.#pieces);
        this.#pieces = [];
        this.#have = 0;
        if (this.#state === 'length') {
          this.#headLength = whole.readUInt32BE(0);
          if (this.#headLength === 0 || this.#headLength > MAX_MANIFEST_BYTES) throw new HelperError('BAD_PAYLOAD');
          this.#state = 'head';
        } else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(strictUtf8.decode(whole));
          } catch {
            throw new HelperError('BAD_PAYLOAD');
          } finally {
            whole.fill(0);
          }
          const manifest = checkManifest(parsed, 'BAD_PAYLOAD');
          events.push({ kind: 'manifest', manifest });
          this.#files = manifest.files;
          this.#index = 0;
          this.#nextFile(events);
        }
      } else if (this.#state === 'files') {
        const n = Math.min(this.#remaining, data.length - at);
        events.push({ kind: 'data', index: this.#index, bytes: data.subarray(at, at + n) });
        at += n;
        this.#remaining -= n;
        if (this.#remaining === 0) {
          events.push({ kind: 'fileEnd', index: this.#index });
          this.#index++;
          this.#nextFile(events);
        }
      } else {
        throw new HelperError('BAD_PAYLOAD');
      }
    }
    return events;
  }

  end(): void {
    if (this.#state !== 'done') throw new HelperError('BAD_PAYLOAD');
  }

  /** Moves to the next file with bytes, ending the empty ones on the way. */
  #nextFile(events: PayloadEvent[]): void {
    while (this.#index < this.#files.length && this.#files[this.#index]!.size === 0) {
      events.push({ kind: 'fileEnd', index: this.#index });
      this.#index++;
    }
    if (this.#index === this.#files.length) {
      this.#state = 'done';
    } else {
      this.#state = 'files';
      this.#remaining = this.#files[this.#index]!.size;
    }
  }
}
