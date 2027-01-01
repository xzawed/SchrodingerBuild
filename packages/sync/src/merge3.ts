import { diff3Merge } from 'node-diff3';
import { type Clock, lineDiffLimit, matchLines } from './line-diff.js';

/** `merge`: two sections per conflict. `diff3`: adds the base section. */
export type MergeStyle = 'merge' | 'diff3';

/** Per-side size limit. The merge runs synchronously in the extension host. */
export const MAX_MERGE_BYTES = 1024 * 1024;
/** Per-side line limit; the cost of the line diff grows with the line count. What a few repeated lines cost is bounded in time. */
export const MAX_MERGE_LINES = 50_000;
/** Names after the markers: ASCII, independent of the file encoding. */
export const MERGE_LABELS = { ours: 'HEAD', base: 'base', theirs: 'incoming' } as const;

export type Merge3Result =
  | { kind: 'merged'; text: Buffer; conflicts: number }
  | { kind: 'binary' }
  | { kind: 'too-large' }
  | { kind: 'too-complex' };

// The same window git uses to decide that a file is binary.
const BINARY_WINDOW = 8000;
// ignoreBOM keeps a leading BOM as U+FEFF in the first line instead of dropping it.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeText(data: Buffer): string | undefined {
  const end = Math.min(data.length, BINARY_WINDOW);
  if (data.subarray(0, end).includes(0)) return undefined;
  try {
    return decoder.decode(data);
  } catch {
    return undefined;
  }
}

/** True if the bytes are valid UTF-8 and have no NUL in the first 8000 bytes. */
export function isMergeableText(data: Buffer): boolean {
  return decodeText(data) !== undefined;
}

/** Splits after each `\n`, keeping the line end. The last line may have none. */
export function splitLines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (;;) {
    const i = text.indexOf('\n', start);
    if (i < 0) break;
    out.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/**
 * Three-way merge of UTF-8 text. Lines keep their own line ends; marker lines
 * use the line end of the first line of `ours`. A missing `base` is empty.
 * `too-complex`: too many lines, or the comparisons did not end within `LINE_DIFF_MAX_MS`.
 */
export function merge3(p: {
  base?: Buffer;
  ours: Buffer;
  theirs: Buffer;
  style: MergeStyle;
  now?: Clock;
}): Merge3Result {
  const base = p.base ?? Buffer.alloc(0);
  const sides = [base, p.ours, p.theirs];
  if (sides.some((b) => b.length > MAX_MERGE_BYTES)) return { kind: 'too-large' };
  const texts = sides.map(decodeText);
  if (texts.some((t) => t === undefined)) return { kind: 'binary' };
  const [baseLines, oursLines, theirsLines] = texts.map((t) => splitLines(t!)) as [
    string[],
    string[],
    string[],
  ];
  if ([baseLines, oursLines, theirsLines].some((l) => l.length > MAX_MERGE_LINES)) {
    return { kind: 'too-complex' };
  }
  // The library compares each side with the base and cannot be stopped. The same comparisons with a limit come first:
  // where they end in time, the library's do too. Usual texts pay some milliseconds for it.
  const late = lineDiffLimit(p.now);
  for (const side of [oursLines, theirsLines]) {
    if (matchLines(baseLines, side, late) === undefined) return { kind: 'too-complex' };
  }

  const eol = oursLines[0]?.endsWith('\r\n') ? '\r\n' : '\n';
  const section = (ls: string[]): string => {
    const s = ls.join('');
    return s.length > 0 && !s.endsWith('\n') ? s + eol : s;
  };
  const regions = diff3Merge<string>(oursLines, baseLines, theirsLines, {
    excludeFalseConflicts: true,
  });
  let conflicts = 0;
  let out = '';
  for (const r of regions) {
    if (r.ok) {
      out += r.ok.join('');
      continue;
    }
    conflicts++;
    out += `<<<<<<< ${MERGE_LABELS.ours}${eol}${section(r.conflict.a)}`;
    if (p.style === 'diff3') {
      out += `||||||| ${MERGE_LABELS.base}${eol}${section(r.conflict.o)}`;
    }
    out += `=======${eol}${section(r.conflict.b)}>>>>>>> ${MERGE_LABELS.theirs}${eol}`;
  }
  return { kind: 'merged', text: Buffer.from(out, 'utf8'), conflicts };
}
