import { randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Config } from '../src/config.js';
import { withTx } from '../src/db/pool.js';
import { createDeps, type AppDeps } from '../src/deps.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { MemoryNotifier } from '../src/mail/notifier.js';
import { testConfig } from './helpers/app.js';
import { createTestDb } from './helpers/db.js';

const rootA = { id: 'root-a', key: randomBytes(32) };
const rootB = { id: 'root-b', key: randomBytes(32) };

describe('createDeps', () => {
  let drop: () => Promise<void>;
  let config: Config;
  let opened: AppDeps[];

  beforeEach(async () => {
    opened = [];
    const db = await createTestDb({ migrate: false });
    drop = db.drop;
    config = testConfig(db.url);
  });

  afterEach(async () => {
    for (const deps of opened) await deps.pool.end();
    await drop();
  });

  async function open(keys: EnvKeyProvider): Promise<AppDeps> {
    const deps = await createDeps(config, keys, { notifier: new MemoryNotifier() });
    opened.push(deps);
    return deps;
  }

  test('creates missing project name keys on startup', async () => {
    const a = await open(new EnvKeyProvider(rootA));
    const projectId = await a.projectService.create('engine');
    const nameKey = await a.keyService.getNameKey(projectId);
    await a.pool.query('DELETE FROM project_name_keys WHERE project_id = $1', [projectId]);
    await expect(a.keyService.getNameKey(projectId)).rejects.toMatchObject({ name: 'KeyNotFoundError' });

    const restarted = await open(new EnvKeyProvider(rootA));
    const created = await restarted.keyService.getNameKey(projectId);
    expect(created).toHaveLength(32);
    expect(created.equals(nameKey)).toBe(false);
  });

  test('a migration may take longer than a statement of a request', async () => {
    const { pool } = await open(new EnvKeyProvider(rootA));
    // Every start reads this table first.
    const holder = await pool.connect();
    await holder.query('BEGIN; LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE');
    const released = setTimeout(2000).then(async () => {
      await holder.query('COMMIT');
      holder.release();
    });

    const deps = await createDeps(config, new EnvKeyProvider(rootA), {
      notifier: new MemoryNotifier(),
      databaseLimits: { queryMs: 1500 },
    });
    opened.push(deps);
    await released;
    await expect(deps.pool.query('SELECT pg_sleep(10)')).rejects.toThrow('Query read timeout');
  }, 15_000);

  test('the clean-up it creates follows AUDIT_RETENTION_DAYS', async () => {
    const { pool, cleanup } = await open(new EnvKeyProvider(rootA));
    await pool.query(`INSERT INTO audit_log (at, action, result) VALUES (now() - interval '91 days', 'test.old', 'ok')`);
    const old = async () => (await pool.query(`SELECT 1 FROM audit_log WHERE action = 'test.old'`)).rowCount;
    expect(await cleanup.run()).not.toHaveProperty('audit_log');
    expect(await old()).toBe(1);

    config = { ...config, auditRetentionDays: 90 };
    const keeping = await open(new EnvKeyProvider(rootA));
    expect(await keeping.cleanup.run()).toMatchObject({ audit_log: 1 });
    expect(await old()).toBe(0);
  });

  test('fails fast when a TOTP secret is sealed under a root key the provider cannot open', async () => {
    const a = await open(new EnvKeyProvider(rootA));
    await a.userService.create({ email: 'dev@x.com', password: 'long enough password', role: 'developer' });
    const rotated = await open(new EnvKeyProvider(rootB, rootA));
    expect(await rotated.keyService.rewrapMasterKeysWithCurrentRoot()).toBe(1);

    const err: unknown = await createDeps(config, new EnvKeyProvider(rootB), { notifier: new MemoryNotifier() }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('UnknownRootKeyError');
    expect((err as Error).message).toContain(rootA.id);
    expect((err as Error).message).not.toContain(rootA.key.toString('base64'));

    await expect(open(new EnvKeyProvider(rootB, rootA))).resolves.toBeDefined();
  });

  test('fails fast when a pending TOTP secret is sealed under a root key the provider cannot open', async () => {
    const a = await open(new EnvKeyProvider(rootA));
    const { id: userId } = await a.userService.create({ email: 'dev@x.com', password: 'long enough password', role: 'developer' });
    const { url } = await withTx(a.pool, (c) => a.links.issue(c, userId, 'totp_reset', {}));
    const linkId = (await a.links.findActive(url.slice(url.lastIndexOf('/') + 1)))!.id;
    await withTx(a.pool, (c) => a.links.setPendingTotp(c, linkId, 'JBSWY3DPEHPK3PXP'));
    const rotated = await open(new EnvKeyProvider(rootB, rootA));
    expect(await rotated.keyService.rewrapMasterKeysWithCurrentRoot()).toBe(1);
    expect(await rotated.userService.resealSecrets()).toBe(1);

    const err: unknown = await createDeps(config, new EnvKeyProvider(rootB), { notifier: new MemoryNotifier() }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('UnknownRootKeyError');
    expect((err as Error).message).toContain(rootA.id);

    expect(await rotated.links.resealSecrets()).toBe(1);
    await expect(open(new EnvKeyProvider(rootB))).resolves.toBeDefined();
  });

  const newUser = (deps: AppDeps, email: string) =>
    deps.userService.create({ email, password: 'long enough password', role: 'developer' });

  async function expectWrongKey(keys: EnvKeyProvider, rootKeyId: string, variables: string): Promise<void> {
    const err: unknown = await createDeps(config, keys, { notifier: new MemoryNotifier() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('RootKeyMismatchError');
    expect((err as Error).message).toBe(
      `no secret sealed with root key ${rootKeyId} opens with the key given for that id; check ${variables}`,
    );
  }

  test('fails fast when the previous root key has the right id and the wrong bytes', async () => {
    const a = await open(new EnvKeyProvider(rootA));
    const { id: userId } = await newUser(a, 'dev@x.com');
    await newUser(a, 'dev2@x.com');
    const { url } = await withTx(a.pool, (c) => a.links.issue(c, userId, 'totp_reset', {}));
    const linkId = (await a.links.findActive(url.slice(url.lastIndexOf('/') + 1)))!.id;
    await withTx(a.pool, (c) => a.links.setPendingTotp(c, linkId, 'JBSWY3DPEHPK3PXP'));
    const rotated = await open(new EnvKeyProvider(rootB, rootA));
    expect(await rotated.keyService.rewrapMasterKeysWithCurrentRoot()).toBe(1);

    const wrongA = { id: rootA.id, key: randomBytes(32) };
    const variables = 'ROOT_KEY_PREVIOUS or ROOT_KEY_PREVIOUS_FILE';
    await expectWrongKey(new EnvKeyProvider(rootB, wrongA), rootA.id, variables);
    // With the OTP secrets resealed only the pending one is left under the previous key.
    expect(await rotated.userService.resealSecrets()).toBe(2);
    await expectWrongKey(new EnvKeyProvider(rootB, wrongA), rootA.id, variables);
    await expect(open(new EnvKeyProvider(rootB, rootA))).resolves.toBeDefined();
  });

  test('fails fast when the current root key has the wrong bytes and the master key is still under the previous one', async () => {
    await open(new EnvKeyProvider(rootA));
    await newUser(await open(new EnvKeyProvider(rootB, rootA)), 'dev@x.com');
    await expectWrongKey(new EnvKeyProvider({ id: rootB.id, key: randomBytes(32) }, rootA), rootB.id, 'ROOT_KEY or ROOT_KEY_FILE');
    await expect(open(new EnvKeyProvider(rootB, rootA))).resolves.toBeDefined();
  });

  // Flips the last byte; a second time puts it back.
  const damage = 'UPDATE users SET totp_secret_enc = set_byte(totp_secret_enc, length(totp_secret_enc) - 1, get_byte(totp_secret_enc, length(totp_secret_enc) - 1) # 1) WHERE id = $1';
  const damagePending = 'UPDATE account_links SET pending_totp_secret_enc = set_byte(pending_totp_secret_enc, length(pending_totp_secret_enc) - 1, get_byte(pending_totp_secret_enc, length(pending_totp_secret_enc) - 1) # 1) WHERE id = $1';

  test('a damaged secret does not stop the start when another value shows that the root key is right', async () => {
    const a = await open(new EnvKeyProvider(rootA));
    const ids = [(await newUser(a, 'dev@x.com')).id, (await newUser(a, 'dev2@x.com')).id];

    const rotated = await open(new EnvKeyProvider(rootB, rootA));
    expect(await rotated.keyService.rewrapMasterKeysWithCurrentRoot()).toBe(1);
    for (const id of ids) {
      await a.pool.query(damage, [id]);
      await expect(open(new EnvKeyProvider(rootB, rootA)), 'the other secret opens').resolves.toBeDefined();
      await a.pool.query(damage, [id]);
    }

    // Under the key that the master key opens with, every secret can be damaged: a reset repairs an account,
    // and that takes a server that starts.
    const { id } = await newUser(rotated, 'dev3@x.com');
    await a.pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
    await a.pool.query(damage, [id]);
    await expect(open(new EnvKeyProvider(rootB)), 'the master key opens').resolves.toBeDefined();
  });

  test('OTP secrets and pending ones prove a root key for each other', async () => {
    const a = await open(new EnvKeyProvider(rootA));
    const { id: userId } = await newUser(a, 'dev@x.com');
    const { url } = await withTx(a.pool, (c) => a.links.issue(c, userId, 'totp_reset', {}));
    const linkId = (await a.links.findActive(url.slice(url.lastIndexOf('/') + 1)))!.id;
    await withTx(a.pool, (c) => a.links.setPendingTotp(c, linkId, 'JBSWY3DPEHPK3PXP'));
    const rotated = await open(new EnvKeyProvider(rootB, rootA));
    expect(await rotated.keyService.rewrapMasterKeysWithCurrentRoot()).toBe(1);

    await a.pool.query(damage, [userId]);
    await expect(open(new EnvKeyProvider(rootB, rootA)), 'the pending secret opens').resolves.toBeDefined();
    await a.pool.query(damagePending, [linkId]);
    await expectWrongKey(new EnvKeyProvider(rootB, rootA), rootA.id, 'ROOT_KEY_PREVIOUS or ROOT_KEY_PREVIOUS_FILE');
    await a.pool.query(damage, [userId]);
    await expect(open(new EnvKeyProvider(rootB, rootA)), 'the OTP secret opens').resolves.toBeDefined();
  });

  test('a value too damaged to name its root key counts neither for nor against a key', async () => {
    const a = await open(new EnvKeyProvider(rootA));
    const { id: userId } = await newUser(a, 'dev@x.com');
    await newUser(a, 'dev2@x.com');
    const { url } = await withTx(a.pool, (c) => a.links.issue(c, userId, 'totp_reset', {}));
    const linkId = (await a.links.findActive(url.slice(url.lastIndexOf('/') + 1)))!.id;
    const sealed = a.keyService.sealSecret('any', Buffer.alloc(20));
    const damaged = {
      empty: Buffer.alloc(0),
      zeros: Buffer.alloc(sealed.length),
      'cut inside the id': sealed.subarray(0, 4),
      'length byte 0xff': Buffer.from(sealed).fill(0xff, 0, 1),
    };
    for (const [name, value] of Object.entries(damaged)) {
      await a.pool.query('UPDATE users SET totp_secret_enc = $2 WHERE id = $1', [userId, value]);
      await expect(open(new EnvKeyProvider(rootA)), `users: ${name}`).resolves.toBeDefined();
      await a.pool.query('UPDATE users SET totp_secret_enc = NULL WHERE id = $1', [userId]);
      await a.pool.query('UPDATE account_links SET pending_totp_secret_enc = $2 WHERE id = $1', [linkId, value]);
      await expect(open(new EnvKeyProvider(rootA)), `account_links: ${name}`).resolves.toBeDefined();
    }

    // Beside it, the intact secret still tells a wrong previous key from the right one.
    const rotated = await open(new EnvKeyProvider(rootB, rootA));
    expect(await rotated.keyService.rewrapMasterKeysWithCurrentRoot()).toBe(1);
    await a.pool.query('UPDATE users SET totp_secret_enc = $2 WHERE id = $1', [userId, damaged.empty]);
    const wrongA = { id: rootA.id, key: randomBytes(32) };
    await expectWrongKey(new EnvKeyProvider(rootB, wrongA), rootA.id, 'ROOT_KEY_PREVIOUS or ROOT_KEY_PREVIOUS_FILE');
    await expect(open(new EnvKeyProvider(rootB, rootA))).resolves.toBeDefined();
  });

  test('when every secret under the previous key is damaged, clearing them is what lets the server start', async () => {
    const a = await open(new EnvKeyProvider(rootA));
    const { id } = await newUser(a, 'dev@x.com');
    const rotated = await open(new EnvKeyProvider(rootB, rootA));
    expect(await rotated.keyService.rewrapMasterKeysWithCurrentRoot()).toBe(1);
    await a.pool.query(damage, [id]);
    await expect(rotated.userService.resealSecrets()).rejects.toMatchObject({ name: 'DecryptionError' });

    await expectWrongKey(new EnvKeyProvider(rootB, rootA), rootA.id, 'ROOT_KEY_PREVIOUS or ROOT_KEY_PREVIOUS_FILE');
    await a.pool.query('UPDATE users SET totp_secret_enc = NULL WHERE id = $1', [id]);
    await expect(open(new EnvKeyProvider(rootB, rootA))).resolves.toBeDefined();
    await expect(open(new EnvKeyProvider(rootB))).resolves.toBeDefined();
  });
});
