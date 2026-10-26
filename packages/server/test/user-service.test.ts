import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { verifyPassword } from '../src/auth/password.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService } from '../src/keys/key-service.js';
import { EmailTakenError, normalizeEmail, UserNotFoundError, UserService } from '../src/users/user-service.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const provider = new EnvKeyProvider({ id: 'root-a', key: randomBytes(32) });

describe('UserService', () => {
  let db: TestDb;
  let keys: KeyService;
  let users: UserService;

  beforeEach(async () => {
    db = await createTestDb();
    const audit = new AuditService(db.pool);
    keys = new KeyService(db.pool, provider, audit);
    users = new UserService(db.pool, keys, audit);
  });

  afterEach(async () => {
    await db.drop();
  });

  test('normalizeEmail trims and lowercases', () => {
    expect(normalizeEmail('  Dev@Example.COM\t')).toBe('dev@example.com');
  });

  test('create stores normalized email, scrypt hash and sealed totp secret bound to the user id', async () => {
    const { id, totpUri } = await users.create({ email: ' Dev@X.com ', password: 'long enough password', role: 'developer' });
    const uri = new URL(totpUri);
    expect(decodeURIComponent(uri.pathname)).toBe('/SchrodingerBuild:dev@x.com');
    const secret = uri.searchParams.get('secret')!;

    const { rows } = await db.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    expect(rows[0]).toMatchObject({ email: 'dev@x.com', role: 'developer', disabled_at: null, totp_last_step: '0' });
    expect(await verifyPassword('long enough password', rows[0].password_hash)).toBe(true);
    expect(keys.openSecret(`totp:${id}`, rows[0].totp_secret_enc).toString('utf8')).toBe(secret);
    expect(() => keys.openSecret(`totp:${randomUUID()}`, rows[0].totp_secret_enc)).toThrow();
  });

  test('create zeroizes the plaintext TOTP secret buffer after sealing', async () => {
    const seal = vi.spyOn(keys, 'sealSecret');
    await users.create({ email: 'dev@x.com', password: 'long enough password', role: 'developer' });
    expect(seal).toHaveBeenCalledTimes(1);
    const plaintext = seal.mock.calls[0]![1];
    expect(plaintext.length).toBeGreaterThan(0);
    expect(plaintext.every((b) => b === 0)).toBe(true);
  });

  test('create rejects a duplicate email after normalization', async () => {
    await users.create({ email: 'dev@x.com', password: 'long enough password', role: 'developer' });
    await expect(users.create({ email: 'DEV@x.com', password: 'long enough password', role: 'admin' })).rejects.toThrow(
      EmailTakenError,
    );
  });

  test('list, get and hasAdmin', async () => {
    expect(await users.hasAdmin()).toBe(false);
    expect(await users.list()).toEqual([]);

    const dev = await users.create({ email: 'dev@x.com', password: 'long enough password', role: 'developer' });
    expect(await users.hasAdmin()).toBe(false);
    const admin = await users.create({ email: 'admin@x.com', password: 'long enough password', role: 'admin' });
    expect(await users.hasAdmin()).toBe(true);

    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [dev.id]);
    const devSummary = await users.get(dev.id);
    expect(devSummary).toEqual({ id: dev.id, email: 'dev@x.com', role: 'developer', disabledAt: expect.any(String) });
    expect(new Date(devSummary.disabledAt!).toISOString()).toBe(devSummary.disabledAt);
    expect(await users.get(admin.id)).toEqual({ id: admin.id, email: 'admin@x.com', role: 'admin', disabledAt: null });

    expect((await users.list()).map((u) => u.email)).toEqual(['dev@x.com', 'admin@x.com']);
    await expect(users.get(randomUUID())).rejects.toThrow(UserNotFoundError);
  });
});
