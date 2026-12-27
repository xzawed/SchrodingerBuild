import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { verifyPassword } from '../src/auth/password.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService } from '../src/keys/key-service.js';
import { EmailTakenError, normalizeEmail, UserNotFoundError, UserService } from '../src/users/user-service.js';
import { createTestDb, writerOf } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const rootA = { id: 'root-a', key: randomBytes(32) };
const provider = new EnvKeyProvider(rootA);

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
    expect(devSummary).toEqual({
      id: dev.id,
      email: 'dev@x.com',
      role: 'developer',
      disabledAt: expect.any(String),
      state: 'disabled',
      lockedAt: null,
    });
    expect(new Date(devSummary.disabledAt!).toISOString()).toBe(devSummary.disabledAt);
    expect(await users.get(admin.id)).toEqual({
      id: admin.id,
      email: 'admin@x.com',
      role: 'admin',
      disabledAt: null,
      state: 'active',
      lockedAt: null,
    });

    expect((await users.list()).map((u) => u.email)).toEqual(['dev@x.com', 'admin@x.com']);
    await expect(users.get(randomUUID())).rejects.toThrow(UserNotFoundError);
  });

  test('verifySealedSecrets and resealSecrets skip NULL totp secrets', async () => {
    const pending = await users.create({ email: 'pending@x.com', password: 'long enough password', role: 'developer' });
    const sealed = await users.create({ email: 'dev@x.com', password: 'long enough password', role: 'developer' });
    await db.pool.query('UPDATE users SET totp_secret_enc = NULL WHERE id = $1', [pending.id]);

    await expect(users.verifySealedSecrets()).resolves.toBeUndefined();

    const audit = new AuditService(db.pool);
    const rotatedKeys = new KeyService(db.pool, new EnvKeyProvider({ id: 'root-b', key: randomBytes(32) }, rootA), audit);
    const rotated = new UserService(db.pool, rotatedKeys, audit);
    await expect(rotated.verifySealedSecrets()).resolves.toBeUndefined();
    expect(await rotated.resealSecrets()).toBe(1);
    expect(await rotated.resealSecrets()).toBe(0);

    const { rows } = await db.pool.query<{ id: string; totp_secret_enc: Buffer | null }>(
      'SELECT id, totp_secret_enc FROM users',
    );
    expect(rows.find((r) => r.id === pending.id)!.totp_secret_enc).toBeNull();
    const resealed = rows.find((r) => r.id === sealed.id)!.totp_secret_enc!;
    expect(resealed.subarray(1, 1 + 'root-b'.length).toString('utf8')).toBe('root-b');
  });

  test('resealSecrets records its row in the transaction that reseals', async () => {
    await users.create({ email: 'dev@x.com', password: 'long enough password', role: 'developer' });
    const audit = new AuditService(db.pool);
    const rotatedKeys = new KeyService(db.pool, new EnvKeyProvider({ id: 'root-b', key: randomBytes(32) }, rootA), audit);
    const rotated = new UserService(db.pool, rotatedKeys, audit);
    const actor = { userId: randomUUID(), ip: '203.0.113.5', client: 'cli' };
    const sealed = async () => (await db.pool.query('SELECT totp_secret_enc FROM users')).rows[0].totp_secret_enc as Buffer;
    const before = await sealed();

    await db.pool.query('ALTER TABLE audit_log RENAME TO audit_log_moved');
    await expect(rotated.resealSecrets(actor)).rejects.toThrow();
    expect((await sealed()).equals(before)).toBe(true);

    await db.pool.query('ALTER TABLE audit_log_moved RENAME TO audit_log');
    expect(await rotated.resealSecrets(actor)).toBe(1);
    const { rows } = await db.pool.query(`SELECT user_id, ip, detail FROM audit_log WHERE action = 'root_key.rewrap'`);
    expect(rows).toEqual([{ user_id: actor.userId, ip: actor.ip, detail: { resealed: 1 } }]);
    expect(await writerOf(db.pool, `audit_log WHERE action = 'root_key.rewrap'`)).toBe(await writerOf(db.pool, 'users'));
  });

  test('list reports pending, locked, disabled and active states', async () => {
    const create = (email: string) => users.create({ email, password: 'long enough password', role: 'developer' });
    const active = await create('active@x.com');
    const pendingTotp = await create('pending-totp@x.com');
    const pendingPassword = await create('pending-password@x.com');
    const locked = await create('locked@x.com');
    const windowExpired = await create('window-expired@x.com');
    const inWindow = await create('in-window@x.com');
    const disabled = await create('disabled@x.com');
    const disabledPending = await create('disabled-pending@x.com');
    const pendingLocked = await create('pending-locked@x.com');

    const set = (id: string, assignments: string) => db.pool.query(`UPDATE users SET ${assignments} WHERE id = $1`, [id]);
    await set(pendingTotp.id, 'totp_secret_enc = NULL');
    await set(pendingPassword.id, 'password_hash = NULL');
    await set(locked.id, `locked_at = now() - interval '5 minutes'`);
    await set(windowExpired.id, `locked_at = now() - interval '1 hour', unlock_until = now() - interval '1 minute'`);
    await set(inWindow.id, `locked_at = now() - interval '1 hour', unlock_until = now() + interval '10 minutes'`);
    await set(disabled.id, `disabled_at = now(), locked_at = now()`);
    await set(disabledPending.id, 'disabled_at = now(), totp_secret_enc = NULL');
    await set(pendingLocked.id, 'totp_secret_enc = NULL, locked_at = now()');

    const list = await users.list();
    const byId = new Map(list.map((u) => [u.id, u]));
    expect(list.map((u) => [u.email, u.state])).toEqual([
      ['active@x.com', 'active'],
      ['pending-totp@x.com', 'pending'],
      ['pending-password@x.com', 'pending'],
      ['locked@x.com', 'locked'],
      ['window-expired@x.com', 'locked'],
      ['in-window@x.com', 'active'],
      ['disabled@x.com', 'disabled'],
      ['disabled-pending@x.com', 'disabled'],
      ['pending-locked@x.com', 'pending'],
    ]);

    const { rows } = await db.pool.query<{ id: string; locked_at: Date | null }>('SELECT id, locked_at FROM users');
    for (const r of rows) {
      expect(byId.get(r.id)!.lockedAt, r.id).toBe(r.locked_at ? r.locked_at.toISOString() : null);
    }
    expect(byId.get(active.id)!.lockedAt).toBeNull();
    expect(byId.get(locked.id)!.lockedAt).toEqual(expect.any(String));
    expect(await users.get(windowExpired.id)).toEqual(byId.get(windowExpired.id));
    expect(await users.get(inWindow.id)).toEqual(byId.get(inWindow.id));
  });
});
