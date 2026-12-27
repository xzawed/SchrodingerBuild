import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { EnvKeyProvider, deriveSubkey } from '../src/keys/key-provider.js';

const tmp = mkdtempSync(join(tmpdir(), 'sbuild-root-key-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const b64 = (buf: Buffer): string => buf.toString('base64');

describe('EnvKeyProvider.fromEnv', () => {
  test('reads ROOT_KEY as base64', () => {
    const key = randomBytes(32);
    const provider = EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'r1', ROOT_KEY: b64(key) });
    expect(provider.current().id).toBe('r1');
    expect(provider.current().key.equals(key)).toBe(true);
  });

  test('reads ROOT_KEY_FILE contents as base64', () => {
    const key = randomBytes(32);
    const file = join(tmp, 'root.key');
    writeFileSync(file, `${b64(key)}\n`);
    const provider = EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'r1', ROOT_KEY_FILE: file });
    expect(provider.current().key.equals(key)).toBe(true);
  });

  test('fromEnv rejects both ROOT_KEY and ROOT_KEY_FILE / neither / wrong length', () => {
    const file = join(tmp, 'both.key');
    writeFileSync(file, b64(randomBytes(32)));
    expect(() =>
      EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'r1', ROOT_KEY: b64(randomBytes(32)), ROOT_KEY_FILE: file }),
    ).toThrow(/exactly one of ROOT_KEY or ROOT_KEY_FILE/);
    expect(() => EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'r1' })).toThrow(/exactly one of ROOT_KEY or ROOT_KEY_FILE/);
    expect(() => EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'r1', ROOT_KEY: b64(randomBytes(16)) })).toThrow(
      /ROOT_KEY must be base64 of 32 bytes/,
    );
    const shortFile = join(tmp, 'short.key');
    writeFileSync(shortFile, b64(randomBytes(31)));
    expect(() => EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'r1', ROOT_KEY_FILE: shortFile })).toThrow(
      /ROOT_KEY_FILE must be base64 of 32 bytes/,
    );
    expect(() => EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'r1', ROOT_KEY: 'not base64!!' })).toThrow(
      /ROOT_KEY must be base64 of 32 bytes/,
    );
  });

  test('requires ROOT_KEY_ID', () => {
    expect(() => EnvKeyProvider.fromEnv({ ROOT_KEY: b64(randomBytes(32)) })).toThrow(/ROOT_KEY_ID is required/);
  });

  test('error messages never contain key material', () => {
    const shortKey = b64(randomBytes(16));
    try {
      EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'r1', ROOT_KEY: shortKey });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain(shortKey);
    }
  });

  test('byId finds previous root key', () => {
    const current = randomBytes(32);
    const previous = randomBytes(32);
    const provider = EnvKeyProvider.fromEnv({
      ROOT_KEY_ID: 'r2',
      ROOT_KEY: b64(current),
      ROOT_KEY_PREVIOUS_ID: 'r1',
      ROOT_KEY_PREVIOUS: b64(previous),
    });
    expect(provider.byId('r2')?.key.equals(current)).toBe(true);
    expect(provider.byId('r1')?.key.equals(previous)).toBe(true);
    expect(provider.byId('r0')).toBeUndefined();
  });

  test('reads ROOT_KEY_PREVIOUS_FILE contents as base64', () => {
    const previous = randomBytes(32);
    const file = join(tmp, 'previous.key');
    writeFileSync(file, `${b64(previous)}\n`);
    const env = { ROOT_KEY_ID: 'r2', ROOT_KEY: b64(randomBytes(32)), ROOT_KEY_PREVIOUS_ID: 'r1', ROOT_KEY_PREVIOUS_FILE: file };
    expect(EnvKeyProvider.fromEnv(env).byId('r1')?.key.equals(previous)).toBe(true);

    expect(() => EnvKeyProvider.fromEnv({ ...env, ROOT_KEY_PREVIOUS: b64(previous) })).toThrow(
      /set only one of ROOT_KEY_PREVIOUS or ROOT_KEY_PREVIOUS_FILE/,
    );
    const { ROOT_KEY_PREVIOUS_ID: _, ...withoutId } = env;
    expect(() => EnvKeyProvider.fromEnv(withoutId)).toThrow(/must be set together/);
    writeFileSync(file, b64(randomBytes(31)));
    expect(() => EnvKeyProvider.fromEnv(env)).toThrow(/ROOT_KEY_PREVIOUS_FILE must be base64 of 32 bytes/);
  });

  test('rejects the same key as current and previous root key', () => {
    const key = b64(randomBytes(32));
    const env = { ROOT_KEY_ID: 'r2', ROOT_KEY: key, ROOT_KEY_PREVIOUS_ID: 'r1', ROOT_KEY_PREVIOUS: key };
    try {
      EnvKeyProvider.fromEnv(env);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe(
        'ROOT_KEY (or ROOT_KEY_FILE) and ROOT_KEY_PREVIOUS (or ROOT_KEY_PREVIOUS_FILE) hold the same key; the first must be the new one',
      );
    }
  });

  test('rejects incomplete or conflicting previous root key settings', () => {
    const base = { ROOT_KEY_ID: 'r2', ROOT_KEY: b64(randomBytes(32)) };
    expect(() => EnvKeyProvider.fromEnv({ ...base, ROOT_KEY_PREVIOUS_ID: 'r1' })).toThrow(
      /ROOT_KEY_PREVIOUS_ID and ROOT_KEY_PREVIOUS \(or ROOT_KEY_PREVIOUS_FILE\) must be set together/,
    );
    expect(() => EnvKeyProvider.fromEnv({ ...base, ROOT_KEY_PREVIOUS: b64(randomBytes(32)) })).toThrow(
      /ROOT_KEY_PREVIOUS_ID and ROOT_KEY_PREVIOUS \(or ROOT_KEY_PREVIOUS_FILE\) must be set together/,
    );
    expect(() =>
      EnvKeyProvider.fromEnv({ ...base, ROOT_KEY_PREVIOUS_ID: 'r1', ROOT_KEY_PREVIOUS: b64(randomBytes(8)) }),
    ).toThrow(/ROOT_KEY_PREVIOUS must be base64 of 32 bytes/);
    expect(() =>
      EnvKeyProvider.fromEnv({ ...base, ROOT_KEY_PREVIOUS_ID: 'r2', ROOT_KEY_PREVIOUS: b64(randomBytes(32)) }),
    ).toThrow(/must differ/);
  });

  test('rejects root key ids longer than 255 bytes', () => {
    expect(() => EnvKeyProvider.fromEnv({ ROOT_KEY_ID: 'x'.repeat(256), ROOT_KEY: b64(randomBytes(32)) })).toThrow(
      /1-255 bytes/,
    );
  });
});

describe('deriveSubkey', () => {
  test('is a deterministic 32-byte key separated by purpose and root key', () => {
    const root = { id: 'r1', key: randomBytes(32) };
    const other = { id: 'r2', key: randomBytes(32) };
    const a = deriveSubkey(root, 'jwt');
    expect(a).toHaveLength(32);
    expect(deriveSubkey(root, 'jwt').equals(a)).toBe(true);
    expect(deriveSubkey(root, 'other').equals(a)).toBe(false);
    expect(deriveSubkey(other, 'jwt').equals(a)).toBe(false);
    expect(a.equals(root.key)).toBe(false);
  });
});
