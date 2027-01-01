import { randomBytes } from 'node:crypto';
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
});
