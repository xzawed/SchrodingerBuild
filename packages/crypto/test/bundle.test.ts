import { hkdfSync, randomBytes } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { generateKey } from '../src/aead.js';
import {
  BUNDLE_CHUNK_SIZE,
  BUNDLE_FORMAT_VERSION,
  BUNDLE_HEADER_LENGTH,
  BUNDLE_MAGIC,
  BundleOpener,
  BundleSealer,
  type BundleHeader,
  deriveArtifactKey,
  encodeBundleHeader,
  parseBundleHeader,
} from '../src/bundle.js';
import { DecryptionError, type DecryptionErrorCode } from '../src/errors.js';
import { decryptFile, encryptFile, isEncrypted } from '../src/file-format.js';

const CHUNK = BUNDLE_CHUNK_SIZE;
const TAG = 16;

// Every buffer bundle.ts zeroizes, copied just before it is filled with zeros.
const zeroized = vi.hoisted(() => [] as Buffer[]);
vi.mock('../src/aead.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/aead.js')>();
  return {
    ...actual,
    zeroize: (buf: Buffer) => {
      zeroized.push(Buffer.from(buf));
      actual.zeroize(buf);
    },
  };
});

/** The bundle key, computed here without bundle.ts. */
function bundleKeyOf(artifactKey: Buffer, bundleId: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', artifactKey, bundleId, Buffer.from('sbuild bundle v1'), 32));
}

// Computed once, outside bundle.ts: the artifact key with Python's standard library (RFC 5869),
// the bundle with a one-off Node script calling hkdfSync and createCipheriv directly.
const GOLDEN_ARTIFACT_KEY_HEX = '216f7cdbd1df3374b18d1788af743b1f5586780d635c341b594a2abe4d001e77';
const GOLDEN_BUNDLE_HEX =
  '53424e4401000000000000400080000000000000010000000322222222222222222222222222222222' +
  '549941b39602a68f3675e0f0e4ebebdd94cbf85957f27e00dfc3cf10ba8761998644e07d';

const projectId = '00000000-0000-4000-8000-000000000001';
const otherProjectId = '00000000-0000-4000-8000-000000000002';

type Lookup = (projectId: string, dekVersion: number) => Uint8Array | undefined;

function headerFor(over: Partial<BundleHeader> = {}): BundleHeader {
  return { projectId, dekVersion: 3, bundleId: randomBytes(16), ...over };
}

/** [header, ...chunks]; the plaintext is fed in the given piece sizes, then the rest. */
function seal(artifactKey: Buffer, plaintext: Buffer, header = headerFor(), pieces: number[] = []): Buffer[] {
  const s = new BundleSealer({ artifactKey, header });
  const out: Buffer[] = [s.header];
  let off = 0;
  for (const n of pieces) {
    out.push(...s.update(plaintext.subarray(off, off + n)));
    off = Math.min(plaintext.length, off + n);
  }
  out.push(...s.update(plaintext.subarray(off)));
  out.push(...s.final());
  return out;
}

function open(data: Buffer, getArtifactKey: Lookup, piece = 1_000): Buffer {
  const o = new BundleOpener({ getArtifactKey });
  const out: Buffer[] = [];
  for (let off = 0; off < data.length; off += piece) out.push(...o.push(data.subarray(off, off + piece)));
  out.push(...o.end());
  return Buffer.concat(out);
}

function expectCode(fn: () => unknown, code: DecryptionErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DecryptionError);
  expect((caught as DecryptionError).code).toBe(code);
}

test('deriveArtifactKey is HKDF-SHA256 over the DEK with info "sbuild artifact v1" and an empty salt', () => {
  expect(deriveArtifactKey(Buffer.alloc(32, 0x11)).toString('hex')).toBe(GOLDEN_ARTIFACT_KEY_HEX);
});

test('a sealed bundle matches the golden bytes', () => {
  const artifactKey = Buffer.from(GOLDEN_ARTIFACT_KEY_HEX, 'hex');
  const s = new BundleSealer({ artifactKey, header: { projectId, dekVersion: 3, bundleId: Buffer.alloc(16, 0x22) } });
  const pt = Buffer.from('sbuild bundle golden', 'utf8');

  expect(Buffer.concat([s.header, ...s.update(pt), ...s.final()]).toString('hex')).toBe(GOLDEN_BUNDLE_HEX);
  // The artifact key belongs to the caller: sealing must not zero it.
  expect(artifactKey.toString('hex')).toBe(GOLDEN_ARTIFACT_KEY_HEX);
});

test.each([1, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK, 2 * CHUNK + 5])(
  'round trips %i bytes fed in uneven pieces',
  (size) => {
    const key = generateKey();
    const pt = randomBytes(size);
    const data = Buffer.concat(seal(key, pt, headerFor(), [7, 65_537]));

    expect(data.length).toBe(BUNDLE_HEADER_LENGTH + size + Math.ceil(size / CHUNK) * TAG);
    expect(open(data, (p, v) => (p === projectId && v === 3 ? key : undefined)).equals(pt)).toBe(true);
  },
);

test('a single-chunk bundle yields all of its plaintext from end()', () => {
  const key = generateKey();
  const pt = randomBytes(1_000);
  const data = Buffer.concat(seal(key, pt));
  const o = new BundleOpener({ getArtifactKey: () => key });

  expect(Buffer.concat(o.push(data))).toHaveLength(0);
  expect(Buffer.concat(o.end()).equals(pt)).toBe(true);
});

test('sealing an empty payload throws', () => {
  const s = new BundleSealer({ artifactKey: generateKey(), header: headerFor() });
  expect(s.update(Buffer.alloc(0))).toEqual([]);
  expect(() => s.final()).toThrow(Error);
});

test('a bundle cut at a chunk boundary is TAMPERED', () => {
  const key = generateKey();
  const [header, ...chunks] = seal(key, randomBytes(2 * CHUNK + 5));
  expect(chunks).toHaveLength(3);

  expectCode(() => open(Buffer.concat([header!, ...chunks.slice(0, 2)]), () => key), 'TAMPERED');
  expectCode(() => open(header!, () => key), 'TAMPERED');
});

test('bytes appended after the final chunk are TAMPERED', () => {
  const key = generateKey();
  for (const size of [CHUNK, 100]) {
    const data = Buffer.concat(seal(key, randomBytes(size)));
    expectCode(() => open(Buffer.concat([data, Buffer.from([0])]), () => key), 'TAMPERED');
  }
});

test('swapped chunks are TAMPERED', () => {
  const key = generateKey();
  const [header, a, b, c] = seal(key, randomBytes(2 * CHUNK + 5));
  expectCode(() => open(Buffer.concat([header!, b!, a!, c!]), () => key), 'TAMPERED');
});

test('a changed bundle id is TAMPERED and an unknown key version is UNKNOWN_KEY', () => {
  const key = generateKey();
  const data = Buffer.concat(seal(key, randomBytes(100)));
  const tampered = Buffer.from(data);
  tampered[BUNDLE_HEADER_LENGTH - 1]! ^= 0x01;

  expectCode(() => open(tampered, () => key), 'TAMPERED');
  expectCode(() => open(data, (_p, v) => (v === 4 ? key : undefined)), 'UNKNOWN_KEY');
});

test('a bundle of another project is UNKNOWN_KEY when the lookup is keyed by project and TAMPERED when it is not', () => {
  const theirKey = generateKey();
  const ourKey = generateKey();
  const data = Buffer.concat(seal(theirKey, randomBytes(100), headerFor({ projectId: otherProjectId })));

  expectCode(() => open(data, (p, v) => (p === projectId && v === 3 ? ourKey : undefined)), 'UNKNOWN_KEY');
  expectCode(() => open(data, () => ourKey), 'TAMPERED');
});

test('a DEK does not open a bundle and an artifact key does not open a v1 file', () => {
  const dek = generateKey();
  const artifactKey = deriveArtifactKey(dek);
  const bundle = Buffer.concat(seal(artifactKey, randomBytes(100)));
  expectCode(() => open(bundle, () => dek), 'TAMPERED');

  const relPath = 'src/main.rs';
  const file = encryptFile({ key: dek, projectId, dekVersion: 3, relPath, plaintext: Buffer.from('fn main() {}') });
  expectCode(() => decryptFile({ data: file, relPath, getKey: () => artifactKey }), 'TAMPERED');
});

test('parseBundleHeader rejects short input and a wrong magic as MALFORMED and version 2 as UNSUPPORTED_VERSION', () => {
  const h = headerFor();
  const header = encodeBundleHeader(h);
  expect(header).toHaveLength(BUNDLE_HEADER_LENGTH);
  expect(header.subarray(0, 4).equals(BUNDLE_MAGIC)).toBe(true);
  expect(header[4]).toBe(BUNDLE_FORMAT_VERSION);
  expect(parseBundleHeader(header)).toEqual(h);

  expectCode(() => parseBundleHeader(header.subarray(0, BUNDLE_HEADER_LENGTH - 1)), 'MALFORMED');
  const badMagic = Buffer.from(header);
  badMagic[0] = 0x58;
  expectCode(() => parseBundleHeader(badMagic), 'MALFORMED');
  const v2 = Buffer.from(header);
  v2[4] = 2;
  expectCode(() => parseBundleHeader(v2), 'UNSUPPORTED_VERSION');

  // The opener reports the same codes and exposes the header once it has 41 bytes.
  expectCode(() => open(v2, () => generateKey()), 'UNSUPPORTED_VERSION');
  expectCode(() => open(header.subarray(0, 10), () => generateKey()), 'MALFORMED');
  const o = new BundleOpener({ getArtifactKey: () => generateKey() });
  o.push(header.subarray(0, 20));
  expect(o.header).toBeUndefined();
  o.push(header.subarray(20));
  expect(o.header).toEqual(h);
});

test('the bundle key is zeroized after final(), after end() and on every failure, the artifact key never', () => {
  const key = generateKey();
  const header = headerFor();
  const bundleKey = bundleKeyOf(key, header.bundleId);
  const zeroizedNow = (fn: () => unknown): boolean => {
    zeroized.length = 0;
    try {
      fn();
    } catch {
      // the failure paths are what is being checked
    }
    return zeroized.some((b) => b.equals(bundleKey));
  };
  let data = Buffer.alloc(0);

  expect(zeroizedNow(() => (data = Buffer.concat(seal(key, randomBytes(2 * CHUNK + 5), header))))).toBe(true);
  expect(zeroizedNow(() => new BundleSealer({ artifactKey: key, header }).final())).toBe(true); // empty payload
  expect(zeroizedNow(() => open(data, () => key))).toBe(true);
  const badFirst = Buffer.from(data);
  badFirst[BUNDLE_HEADER_LENGTH]! ^= 0x01; // fails inside push()
  expect(zeroizedNow(() => open(badFirst, () => key))).toBe(true);
  const badLast = Buffer.from(data);
  badLast[badLast.length - 1]! ^= 0x01; // fails inside end()
  expect(zeroizedNow(() => open(badLast, () => key))).toBe(true);
  expect(zeroized.some((b) => b.equals(key))).toBe(false);
});

test('the sealer zeroes the plaintext pieces it joins into a chunk, not only the chunk', () => {
  // The queue joins its pieces with a total length; the cipher's own joins pass none.
  const concat = vi.spyOn(Buffer, 'concat');
  try {
    const s = new BundleSealer({ artifactKey: generateKey(), header: headerFor() });
    s.update(Buffer.alloc(CHUNK, 1));
    s.update(Buffer.alloc(10, 2));
    const joined = concat.mock.calls.filter((call) => call[1] !== undefined).flatMap((call) => [...call[0]]);
    s.final();

    expect(joined).toHaveLength(2);
    for (const piece of joined) expect(Buffer.from(piece).every((b) => b === 0)).toBe(true);
  } finally {
    concat.mockRestore();
  }
});

test('a chunk whose sealing throws is zeroed all the same', () => {
  const s = new BundleSealer({ artifactKey: generateKey(), header: headerFor() });
  const from = vi.spyOn(Buffer, 'from');
  // One piece cut once: the cipher's join is the first Buffer.concat on this path.
  const concat = vi.spyOn(Buffer, 'concat').mockImplementationOnce(() => {
    throw new RangeError('Array buffer allocation failed');
  });
  try {
    expect(() => s.update(Buffer.alloc(CHUNK + 10, 3))).toThrow(RangeError);
    // The queue's own copy of the input: the chunk was cut from it.
    const copy = from.mock.results.map((r) => r.value as unknown).find((b): b is Buffer => Buffer.isBuffer(b) && b.length === CHUNK + 10);

    expect(copy).toBeDefined();
    expect(copy!.every((b) => b === 0)).toBe(true);
  } finally {
    from.mockRestore();
    concat.mockRestore();
  }
});

test('a sealer and an opener refuse to be used after they finish', () => {
  const key = generateKey();
  const s = new BundleSealer({ artifactKey: key, header: headerFor() });
  const data = Buffer.concat([s.header, ...s.update(randomBytes(10)), ...s.final()]);
  expect(() => s.final()).toThrow('finished');
  expect(() => s.update(randomBytes(1))).toThrow('finished');

  const o = new BundleOpener({ getArtifactKey: () => key });
  o.push(data);
  o.end();
  expect(() => o.push(Buffer.alloc(1))).toThrow('finished');
  expect(() => o.end()).toThrow('finished');

  const failed = new BundleOpener({ getArtifactKey: () => undefined });
  expectCode(() => failed.push(data), 'UNKNOWN_KEY');
  expect(() => failed.push(data)).toThrow('finished');
});

test('isEncrypted is false for a bundle', () => {
  expect(isEncrypted(Buffer.concat(seal(generateKey(), randomBytes(100))))).toBe(false);
});

test('input checks follow encryptFile: TypeError for ids and keys, RangeError for the key version', () => {
  expect(() => encodeBundleHeader(headerFor({ projectId: 'ABCDEF00-0000-4000-8000-000000000001' }))).toThrow(TypeError);
  expect(() => encodeBundleHeader(headerFor({ dekVersion: 2 ** 32 }))).toThrow(RangeError);
  expect(() => encodeBundleHeader(headerFor({ dekVersion: -1 }))).toThrow(RangeError);
  expect(() => encodeBundleHeader(headerFor({ bundleId: Buffer.alloc(15) }))).toThrow(TypeError);
  expect(() => new BundleSealer({ artifactKey: Buffer.alloc(31), header: headerFor() })).toThrow(TypeError);
  expect(() => deriveArtifactKey(Buffer.alloc(31))).toThrow(TypeError);

  // A lookup that returns a key of the wrong length is a TypeError, as in decryptFile.
  const data = Buffer.concat(seal(generateKey(), randomBytes(10)));
  expect(() => open(data, () => Buffer.alloc(31))).toThrow(TypeError);
});
