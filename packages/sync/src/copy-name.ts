import { MAX_NAME_BYTES } from '@sbuild/crypto';

export type CopyKind = 'conflict' | 'draft';

const DRAFT_COPY = /^(.+)\.sbuild-draft-\d{8}T\d{6}Z(?:-\d+)?$/;
const CONFLICT_COPY = /^(.+)\.sbuild-conflict-\d{8}T\d{6}Z(?:-\d+)?$/;

/** 20261103T010203Z (seconds, UTC). */
export function copyStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[-:]/g, '');
}

function truncateUtf8(text: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

/** `<parent>/<name>.sbuild-<kind>-<stamp>[-n]`, with the name cut (on a character boundary) to fit MAX_NAME_BYTES. */
export async function freeCopyName(
  plainRel: string,
  kind: CopyKind,
  now: Date,
  exists: (plainRel: string) => Promise<boolean>,
): Promise<string> {
  const slash = plainRel.lastIndexOf('/');
  const parent = slash < 0 ? '' : plainRel.slice(0, slash + 1);
  const name = plainRel.slice(slash + 1);
  const stamp = copyStamp(now);
  for (let n = 1; ; n++) {
    const suffix = `.sbuild-${kind}-${stamp}${n === 1 ? '' : `-${n}`}`;
    const candidate = parent + truncateUtf8(name, MAX_NAME_BYTES - Buffer.byteLength(suffix)) + suffix;
    if (!(await exists(candidate))) return candidate;
  }
}

/** Whether `copy` is a name `freeCopyName` gives a draft copy of `name` at some time. Both are last path segments. */
export function isDraftCopyName(copy: string, name: string): boolean {
  const kept = DRAFT_COPY.exec(copy)?.[1];
  if (kept === undefined) return false;
  return kept === truncateUtf8(name, MAX_NAME_BYTES - Buffer.byteLength(copy.slice(kept.length)));
}

/**
 * The original path of `<original>.sbuild-draft-<YYYYMMDDTHHMMSSZ>[-n]`, otherwise undefined. One level only: the
 * original of a copy's copy is the first copy.
 */
export function draftCopyOriginal(plainRel: string): string | undefined {
  const slash = plainRel.lastIndexOf('/');
  const match = DRAFT_COPY.exec(plainRel.slice(slash + 1));
  return match === null ? undefined : plainRel.slice(0, slash + 1) + match[1];
}

/**
 * Where an entry was before a folder above it was moved away as a conflict copy: its path with every
 * `.sbuild-conflict-<stamp>[-n]` taken off the folder names. Undefined when no folder above it has such a name; the
 * entry's own name does not count.
 */
export function conflictFolderOriginal(plainRel: string): string | undefined {
  if (!plainRel.includes('.sbuild-conflict-')) return undefined;
  const segments = plainRel.split('/');
  let found = false;
  for (let i = 0; i < segments.length - 1; i++) {
    for (let match = CONFLICT_COPY.exec(segments[i]); match !== null; match = CONFLICT_COPY.exec(segments[i])) {
      segments[i] = match[1];
      found = true;
    }
  }
  return found ? segments.join('/') : undefined;
}
