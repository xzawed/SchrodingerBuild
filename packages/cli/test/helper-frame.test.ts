import { randomBytes } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { HelperError } from '../src/helper/errors.js';
import { decodeFrame, encodeFrame, InputReader, REPORTS_NAME, zeroFrameKeys, type BuildFrame, type TestFrame, type UnsealFrame } from '../src/helper/frame.js';
import { OUTPUT_NAME, PROJECT, RUN } from './helper-fixtures.js';

function buildFrame(): BuildFrame {
  return {
    mode: 'build',
    projectId: PROJECT,
    activeVersion: 2,
    pingDeadlineSec: 60,
    deks: [
      { version: 1, key: randomBytes(32) },
      { version: 2, key: randomBytes(32) },
    ],
    nameKey: randomBytes(32),
    seal: {
      target: 'api',
      dir: 'services/api',
      artifacts: ['target/release/api', 'static/**'],
      run: RUN,
      source: { commit: 'c'.repeat(40), dirty: true },
      outputName: OUTPUT_NAME,
    },
  };
}

function unsealFrame(): UnsealFrame {
  return {
    mode: 'unseal',
    projectId: PROJECT,
    pingDeadlineSec: 60,
    artifactKeys: [
      { version: 2, key: randomBytes(32) },
      { version: 3, key: randomBytes(32) },
    ],
    bundleName: OUTPUT_NAME,
  };
}

function testFrame(owner?: { uid: number; gid: number }): TestFrame {
  return {
    mode: 'test',
    projectId: PROJECT,
    pingDeadlineSec: 60,
    deks: [
      { version: 1, key: randomBytes(32) },
      { version: 2, key: randomBytes(32) },
    ],
    nameKey: randomBytes(32),
    test: { dir: 'services/api', reports: ['target/reports/*.xml', 'coverage'] },
    ...(owner === undefined ? {} : { owner }),
  };
}

const keysOf = (f: BuildFrame | UnsealFrame | TestFrame) =>
  f.mode === 'unseal' ? f.artifactKeys.map((k) => k.key) : [...f.deks.map((d) => d.key), f.nameKey];

/** The wire form, built by hand: uint32 total ‖ uint32 JSON length ‖ JSON ‖ keys. */
function rawFrame(json: unknown, keys: Buffer[]): Buffer {
  const text = Buffer.from(JSON.stringify(json), 'utf8');
  const head = Buffer.alloc(8);
  head.writeUInt32BE(4 + text.length + 32 * keys.length, 0);
  head.writeUInt32BE(text.length, 4);
  return Buffer.concat([head, text, ...keys]);
}

/** The JSON part of what encodeFrame wrote. */
function jsonOf(encoded: Buffer): Record<string, unknown> {
  return JSON.parse(encoded.subarray(8, 8 + encoded.readUInt32BE(4)).toString('utf8')) as Record<string, unknown>;
}

describe('encodeFrame and decodeFrame', () => {
  test('a frame round trips and its JSON part holds no key bytes', () => {
    for (const frame of [buildFrame(), unsealFrame(), testFrame(), testFrame({ uid: 1000, gid: 1000 })]) {
      const encoded = encodeFrame(frame);
      expect(encoded.readUInt32BE(0)).toBe(encoded.length - 4);
      expect(decodeFrame(encoded)).toEqual(frame);

      const jsonLength = encoded.readUInt32BE(4);
      const text = encoded.subarray(8, 8 + jsonLength).toString('utf8');
      expect(text).not.toMatch(/"key"/);
      const keys = keysOf(frame);
      for (const key of keys) {
        for (const form of [key.toString('hex'), key.toString('base64'), key.toString('base64url')]) {
          expect(text).not.toContain(form);
        }
      }
      // The keys are the raw bytes after the JSON part, in order, and nothing else is.
      expect(encoded.subarray(8 + jsonLength)).toEqual(Buffer.concat(keys));
    }
  });

  test('the decoded keys are copies, so zeroing the input leaves them intact', () => {
    const frame = buildFrame();
    const encoded = encodeFrame(frame);

    const decoded = decodeFrame(encoded) as BuildFrame;
    encoded.fill(0);

    expect(decoded.nameKey).toEqual(frame.nameKey);
    expect(decoded.deks).toEqual(frame.deks);
  });

  test('a truncated frame is rejected', () => {
    const encoded = encodeFrame(buildFrame());
    for (const n of [0, 3, 4, 7, 8, 20, encoded.length - 32, encoded.length - 1]) {
      expect(() => decodeFrame(encoded.subarray(0, n)), String(n)).toThrow(HelperError);
    }
    expect(() => decodeFrame(Buffer.concat([encoded, Buffer.from([0])]))).toThrow(HelperError);
    // A JSON part that lists one key fewer than the bytes carry, and one more.
    const json = jsonOf(encoded);
    expect(() => decodeFrame(rawFrame({ ...json, deks: [2] }, keysOf(buildFrame())))).toThrow(HelperError);
    expect(() => decodeFrame(rawFrame({ ...json, deks: [1, 2, 3] }, keysOf(buildFrame())))).toThrow(HelperError);
  });

  test('a frame that would name a path outside its folder, or breaks a field rule, is rejected', () => {
    const build = jsonOf(encodeFrame(buildFrame()));
    const seal = build.seal as Record<string, unknown>;
    const buildKeys = keysOf(buildFrame());
    const badBuild: Record<string, unknown>[] = [
      { ...build, seal: { ...seal, outputName: '../x.sbx' } },
      { ...build, seal: { ...seal, outputName: 'a/b.sbx' } },
      { ...build, seal: { ...seal, outputName: '.sbx' } },
      { ...build, seal: { ...seal, outputName: 'x.sbx.partial' } },
      { ...build, seal: { ...seal, dir: '../up' } },
      { ...build, seal: { ...seal, dir: '/abs' } },
      { ...build, seal: { ...seal, dir: 'foo/../../etc' } },
      { ...build, seal: { ...seal, artifacts: ['out/../../etc/passwd'] } },
      { ...build, seal: { ...seal, artifacts: [] } },
      { ...build, seal: { ...seal, artifacts: ['../src'] } },
      { ...build, seal: { ...seal, target: '-api' } },
      { ...build, seal: { ...seal, run: { ...RUN, dockerfile: 'x'.repeat(64 * 1024 + 1) } } },
      { ...build, seal: { ...seal, run: { ...RUN, writable: ['/app/x'] } } },
      { ...build, seal: { ...seal, run: { ...RUN, env: { SBUILD_X: '1' } } } },
      { ...build, seal: { ...seal, source: { commit: 'c', dirty: 'no' } } },
      { ...build, seal: { ...seal, extra: 1 } },
      { ...build, activeVersion: 3 },
      { ...build, deks: [2, 2] },
      { ...build, pingDeadlineSec: 0 },
      { ...build, pingDeadlineSec: 'soon' },
      { ...build, projectId: PROJECT.toUpperCase() },
      { ...build, mode: 'deploy' },
      { ...build, extra: true },
    ];
    for (const json of badBuild) {
      expect(() => decodeFrame(rawFrame(json, buildKeys)), JSON.stringify(json).slice(0, 120)).toThrow(HelperError);
    }
    const unseal = jsonOf(encodeFrame(unsealFrame()));
    const unsealKeys = keysOf(unsealFrame());
    const badUnseal: Record<string, unknown>[] = [
      { ...unseal, bundleName: '../../etc/passwd' },
      { ...unseal, bundleName: 'sub/x.sbx' },
      { ...unseal, artifactKeys: [] },
    ];
    for (const json of badUnseal) {
      const keys = (json.artifactKeys as unknown[]).length === 0 ? [] : unsealKeys;
      expect(() => decodeFrame(rawFrame(json, keys)), JSON.stringify(json)).toThrow(HelperError);
    }
    // encodeFrame holds the CLI to the same rules.
    const frame = buildFrame();
    frame.seal.outputName = '../x.sbx';
    expect(() => encodeFrame(frame)).toThrow(HelperError);
  });

  test('a test frame has the keys of a build frame, a test section and an optional owner', () => {
    const frame = testFrame({ uid: 0, gid: 2147483647 });
    const json = jsonOf(encodeFrame(frame));
    expect(Object.keys(json).sort()).toEqual(['deks', 'mode', 'owner', 'pingDeadlineSec', 'projectId', 'test']);
    expect(json.deks).toEqual([1, 2]);
    expect(Object.keys(jsonOf(encodeFrame(testFrame())))).not.toContain('owner');
    // No reports is a test that only prints.
    const none = testFrame();
    none.test.reports = [];
    expect(decodeFrame(encodeFrame(none))).toEqual(none);
  });

  test('a test frame refuses a bad reports glob, a bad dir, a seal section, a wrong key count and a bad owner', () => {
    const json = jsonOf(encodeFrame(testFrame()));
    const test = json.test as Record<string, unknown>;
    const keys = keysOf(testFrame());
    const bad: Record<string, unknown>[] = [
      { ...json, test: { ...test, reports: ['../x'] } },
      { ...json, test: { ...test, reports: ['/abs'] } },
      { ...json, test: { ...test, reports: [7] } },
      { ...json, test: { ...test, reports: Array.from({ length: 65 }, (_, i) => `r${i}`) } },
      { ...json, test: { ...test, dir: '/a' } },
      { ...json, test: { ...test, dir: '../up' } },
      { ...json, test: { ...test, extra: 1 } },
      { ...json, test: { dir: '' } },
      { ...json, seal: jsonOf(encodeFrame(buildFrame())).seal },
      { ...json, activeVersion: 1 },
      { ...json, owner: { uid: -1, gid: 0 } },
      { ...json, owner: { uid: 1.5, gid: 0 } },
      { ...json, owner: { uid: 0, gid: 2147483648 } },
      { ...json, owner: { uid: 0 } },
      { ...json, owner: { uid: 0, gid: 0, name: 'root' } },
      { ...json, owner: null },
      { ...json, deks: [] },
    ];
    for (const j of bad) {
      expect(() => decodeFrame(rawFrame(j, keys)), JSON.stringify(j).slice(0, 120)).toThrow(HelperError);
    }
    // The name key is the last key: without it the count is one short.
    expect(() => decodeFrame(rawFrame(json, keys.slice(0, -1)))).toThrow(HelperError);
    expect(() => decodeFrame(rawFrame(json, [...keys, randomBytes(32)]))).toThrow(HelperError);
    const frame = testFrame({ uid: -5, gid: 0 });
    expect(() => encodeFrame(frame)).toThrow(HelperError);
  });

  test("zeroFrameKeys zeroes a test frame's deks and name key", () => {
    const frame = testFrame();
    zeroFrameKeys(frame);
    for (const key of keysOf(frame)) expect(key.every((b) => b === 0)).toBe(true);
  });

  test('REPORTS_NAME takes <UTC>-<8 hex> only', () => {
    expect(REPORTS_NAME.test('20261217T143000Z-0123abcd')).toBe(true);
    for (const name of ['20261217T143000Z-0123ABCD', '20261217T143000Z-0123abc', '../x', '20261217T143000Z-0123abcd.reports', '20261217T143000Z-0123abcd\n', '20261217T143000Z-0123abcd\r', '20261217T143000Z-0123abcd\u2028', '2026-12-17T14:30:00Z-0123abcd', '']) {
      expect(REPORTS_NAME.test(name), JSON.stringify(name)).toBe(false);
    }
  });
});

describe('InputReader', () => {
  test('keys containing 0x0A and 0x0D round trip and are not read as command lines', () => {
    const frame = buildFrame();
    frame.deks[0]!.key.fill(0x0a);
    frame.deks[1]!.key = Buffer.from(Array.from({ length: 32 }, (_, i) => (i % 2 === 0 ? 0x0d : 0x0a)));
    frame.nameKey.fill(0x0d);
    const frameLength = encodeFrame(frame).length;

    // One byte at a time, then everything in one chunk.
    for (const pieces of [1, Infinity]) {
      const bytes = Buffer.concat([encodeFrame(frame), Buffer.from('ping\r\n\nabort\n')]);
      const reader = new InputReader();
      const events = [];
      for (let i = 0; i < bytes.length; i += pieces === 1 ? 1 : bytes.length) {
        events.push(...reader.push(bytes.subarray(i, pieces === 1 ? i + 1 : bytes.length)));
      }
      expect(events.map((e) => e.kind)).toEqual(['frame', 'command', 'command']);
      expect(events[0]).toEqual({ kind: 'frame', frame });
      expect(events.slice(1)).toEqual([
        { kind: 'command', line: 'ping' },
        { kind: 'command', line: 'abort' },
      ]);
      // The reader zeroes the stdin bytes that carried the frame.
      expect(bytes.subarray(0, frameLength).every((b) => b === 0)).toBe(true);
    }
  });

  test('a frame length over the limit is refused before the rest arrives, and the bytes are zeroed', () => {
    const reader = new InputReader();
    const head = Buffer.alloc(4);
    head.writeUInt32BE(64 * 1024 * 1024, 0);

    expect(() => reader.push(head)).toThrow(HelperError);
    expect(head.every((b) => b === 0)).toBe(true);
  });

  test('wipe zeroes the stdin chunks of a frame that never completed', () => {
    const reader = new InputReader();
    const encoded = encodeFrame(buildFrame());
    const first = Buffer.from(encoded.subarray(0, encoded.length - 40));
    reader.push(first);

    reader.wipe();

    expect(first.every((b) => b === 0)).toBe(true);
  });

  test('a frame followed by an overlong line in the same chunk zeroes the key copies it decoded', () => {
    const frame = buildFrame();
    const bytes = Buffer.concat([encodeFrame(frame), Buffer.from('x'.repeat(5000))]);
    const from = vi.spyOn(Buffer, 'from');
    try {
      expect(() => new InputReader().push(bytes)).toThrow(HelperError);
      const copies = from.mock.results.map((r) => r.value as Buffer).filter((b) => Buffer.isBuffer(b) && b.length === 32);
      // Two DEKs and the name key were copied out of the frame, and each copy is zero now.
      expect(copies).toHaveLength(3);
      expect(copies.every((b) => b.every((x) => x === 0))).toBe(true);
    } finally {
      from.mockRestore();
    }
  });

  test('an overlong command line is refused', () => {
    const reader = new InputReader();
    reader.push(encodeFrame(unsealFrame()));

    expect(() => reader.push(Buffer.from('x'.repeat(5000)))).toThrow(HelperError);
  });
});
