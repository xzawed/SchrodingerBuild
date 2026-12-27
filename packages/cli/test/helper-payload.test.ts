import { randomBytes } from 'node:crypto';
import { BUNDLE_CHUNK_SIZE, BundleOpener, BundleSealer } from '@sbuild/crypto';
import { describe, expect, test } from 'vitest';
import { HelperError } from '../src/helper/errors.js';
import { encodePayloadHead, MAX_FILES, MAX_MANIFEST_BYTES, PayloadReader, type Manifest, type PayloadEvent } from '../src/helper/payload.js';
import { IMAGE_ID, PROJECT, RUN } from './helper-fixtures.js';

type Files = Manifest['files'];

function manifest(files: Files): Manifest {
  return {
    v: 1,
    target: 'api',
    createdAt: '2026-11-28T12:00:00.000Z',
    source: { commit: 'c'.repeat(40), dirty: false, buildImage: IMAGE_ID },
    files,
    run: RUN,
  };
}

/** A head written by hand, so the reader's checks are tested apart from encodePayloadHead's. */
function rawHead(json: unknown): Buffer {
  const text = Buffer.from(JSON.stringify(json), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.length, 0);
  return Buffer.concat([length, text]);
}

function readAll(pieces: Buffer[]): { events: PayloadEvent[] } {
  const reader = new PayloadReader();
  const events: PayloadEvent[] = [];
  for (const piece of pieces) events.push(...reader.push(piece));
  reader.end();
  return { events };
}

/** The bytes of each file, from the reader's events, after checking every index ends once and in order. */
function filesFrom(events: PayloadEvent[], count: number): Buffer[] {
  const parts: Buffer[][] = Array.from({ length: count }, () => []);
  const ended: number[] = [];
  for (const e of events) {
    if (e.kind === 'data') {
      expect(ended).not.toContain(e.index);
      parts[e.index]!.push(Buffer.from(e.bytes));
    } else if (e.kind === 'fileEnd') {
      ended.push(e.index);
    }
  }
  expect(ended).toEqual(Array.from({ length: count }, (_, i) => i));
  return parts.map((p) => Buffer.concat(p));
}

function chop(data: Buffer, size: number): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < data.length; i += size) out.push(data.subarray(i, i + size));
  return out;
}

describe('payload', () => {
  test('a manifest longer than one chunk and an exact multiple of the chunk size round trip', () => {
    // 20000 files, most of them empty. The head ends past the first chunk, and the body is exactly three chunks.
    const big = randomBytes(BUNDLE_CHUNK_SIZE);
    const files: Files = Array.from({ length: 20000 }, (_, i) => ({ path: `d${i % 50}/f-${i}.bin`, mode: 0o644 as const, size: 0 }));
    files[7] = { path: 'bin/app', mode: 0o755, size: big.length };
    const targetJson = BUNDLE_CHUNK_SIZE - 1;
    const tail = BUNDLE_CHUNK_SIZE * 3 - 4 - targetJson - big.length;
    files[19999] = { path: 'pad/x', mode: 0o644, size: tail };
    // Lengthen one path until the JSON part is exactly targetJson bytes.
    for (let pad = 1; ; ) {
      files[0] = { path: `pad/${'p'.repeat(pad)}`, mode: 0o644, size: 0 };
      const length = encodePayloadHead(manifest(files)).length - 4;
      if (length === targetJson) break;
      pad += targetJson - length;
    }
    const m = manifest(files);
    const last = randomBytes(tail);
    const plaintext = Buffer.concat([encodePayloadHead(m), big, last]);
    expect(4 + targetJson).toBeGreaterThan(BUNDLE_CHUNK_SIZE);
    expect(plaintext.length).toBe(3 * BUNDLE_CHUNK_SIZE);

    const artifactKey = randomBytes(32);
    const sealer = new BundleSealer({ artifactKey, header: { projectId: PROJECT, dekVersion: 1, bundleId: randomBytes(16) } });
    const sealed = Buffer.concat([sealer.header, ...chop(plaintext, 300_001).flatMap((p) => sealer.update(p)), ...sealer.final()]);
    const opener = new BundleOpener({ getArtifactKey: () => artifactKey });
    const opened = [...chop(sealed, 777_777).flatMap((p) => opener.push(p)), ...opener.end()];
    const { events } = readAll(opened);

    expect(events[0]).toEqual({ kind: 'manifest', manifest: m });
    const bytes = filesFrom(events, files.length);
    expect(bytes[7]!.equals(big)).toBe(true);
    expect(bytes[19999]!.equals(last)).toBe(true);
    expect(bytes.filter((b) => b.length === 0)).toHaveLength(files.length - 2);
  });

  test('Korean artifact names round trip and NFC duplicates are rejected', () => {
    const files: Files = [
      { path: '결과/실행파일', mode: 0o755, size: 3 },
      { path: '한글.txt', mode: 0o644, size: 2 },
    ];
    const m = manifest(files);

    const { events } = readAll([encodePayloadHead(m), Buffer.from('abc'), Buffer.from('de')]);

    expect(events[0]).toEqual({ kind: 'manifest', manifest: m });
    expect(filesFrom(events, 2).map((b) => b.toString())).toEqual(['abc', 'de']);
    const nfd = '한글.txt'.normalize('NFD');
    expect(nfd).not.toBe('한글.txt');
    for (const paths of [
      ['한글.txt', nfd],
      [nfd, '한글.txt'],
      [nfd],
    ]) {
      const dup = manifest(paths.map((path) => ({ path, mode: 0o644, size: 0 })));
      expect(() => encodePayloadHead(dup), JSON.stringify(paths)).toThrow(HelperError);
      expect(() => new PayloadReader().push(rawHead(dup)), JSON.stringify(paths)).toThrow(HelperError);
    }
  });

  test('rejects a file that is a parent of another path, a bad mode and a size mismatch', () => {
    const bad: Files[] = [
      [
        { path: 'out', mode: 0o644, size: 0 },
        { path: 'out/a', mode: 0o644, size: 0 },
      ],
      [
        { path: 'out/a/b', mode: 0o644, size: 0 },
        { path: 'out/a', mode: 0o644, size: 0 },
      ],
      [{ path: 'x', mode: 0o600 as never, size: 0 }],
      [{ path: 'x', mode: 0o644, size: -1 }],
      [{ path: 'x', mode: 0o644, size: 1.5 }],
      [{ path: '../x', mode: 0o644, size: 0 }],
      [{ path: 'a//b', mode: 0o644, size: 0 }],
      [],
    ];
    for (const files of bad) {
      expect(() => encodePayloadHead(manifest(files)), JSON.stringify(files)).toThrow(HelperError);
      expect(() => new PayloadReader().push(rawHead(manifest(files))), JSON.stringify(files)).toThrow(HelperError);
    }
    const head = encodePayloadHead(manifest([{ path: 'x', mode: 0o644, size: 10 }]));
    // Short: end() sees the missing byte.
    const short = new PayloadReader();
    short.push(Buffer.concat([head, Buffer.alloc(9)]));
    expect(() => short.end()).toThrow(HelperError);
    // Long: the byte after the last file is refused as it arrives.
    expect(() => new PayloadReader().push(Buffer.concat([head, Buffer.alloc(11)]))).toThrow(HelperError);
    // No head at all.
    expect(() => new PayloadReader().end()).toThrow(HelperError);
  });

  test('too many files and too long a list are told apart, and the list has room for the most files', () => {
    const code = (files: Files): unknown => {
      try {
        encodePayloadHead(manifest(files));
        return 'sealed';
      } catch (err) {
        return (err as HelperError).code;
      }
    };
    const named = (count: number, prefix: string): Files => Array.from({ length: count }, (_, i) => ({ path: `${prefix}${i}`, mode: 0o644, size: 1234 }));
    expect(code(named(MAX_FILES, 'out/f'))).toBe('sealed');
    expect(code(named(MAX_FILES + 1, 'out/f'))).toBe('TOO_MANY_FILES');
    expect(code(named(MAX_FILES, 'n'.repeat(30)))).toBe('LIST_TOO_BIG');
    // Any other broken rule is neither limit.
    expect(code([{ path: 'a//b', mode: 0o644, size: 0 }])).toBe('MANIFEST_INVALID');
  });

  test('a bundle that lists more files than are sealed today still opens', () => {
    const many: Files = Array.from({ length: MAX_FILES + 5_000 }, (_, i) => ({ path: i.toString(36), mode: 0o644, size: 0 }));
    const head = rawHead(manifest(many));
    expect(head.length - 4).toBeLessThanOrEqual(MAX_MANIFEST_BYTES);

    const { events } = readAll([head]);

    expect(events.filter((e) => e.kind === 'fileEnd')).toHaveLength(many.length);
  });

  test('a head over 1 MiB or an unknown field is refused', () => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(1024 * 1024 + 1, 0);
    expect(() => new PayloadReader().push(length)).toThrow(HelperError);
    for (const json of [
      { ...manifest([{ path: 'x', mode: 0o644, size: 0 }]), extra: 1 },
      manifest([{ path: 'x', mode: 0o644, size: 0, owner: 'root' } as never]),
      { ...manifest([{ path: 'x', mode: 0o644, size: 0 }]), v: 2 },
    ]) {
      expect(() => new PayloadReader().push(rawHead(json)), JSON.stringify(json).slice(0, 80)).toThrow(HelperError);
    }
  });
});
