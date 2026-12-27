import { randomBytes, randomUUID } from 'node:crypto';
import { DecryptionError } from '@sbuild/crypto';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { createPool, withTx } from '../src/db/pool.js';
import { EnvKeyProvider, type KeyProvider } from '../src/keys/key-provider.js';
import {
  KeyActiveError,
  KeyDestroyedError,
  KeyNotFoundError,
  KeyService,
  RekeyRequiredError,
  RootKeyMismatchError,
} from '../src/keys/key-service.js';
import { createTestDb, writerOf } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const DAY_MS = 24 * 60 * 60 * 1000;

const rootA = { id: 'root-a', key: randomBytes(32) };
const rootB = { id: 'root-b', key: randomBytes(32) };
const providerA = new EnvKeyProvider(rootA);

const keyService = (pool: pg.Pool, provider: KeyProvider): KeyService =>
  new KeyService(pool, provider, new AuditService(pool));

describe('KeyService', () => {
  let db: TestDb;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.drop();
  });

  async function insertProject(): Promise<string> {
    const id = randomUUID();
    await db.pool.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [id, `p-${id}`]);
    return id;
  }

  async function count(sql: string, params: unknown[] = []): Promise<number> {
    const { rows } = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params);
    return rows[0]!.n;
  }

  async function currentMaster(): Promise<{ id: string; root_key_id: string; created_at: Date }> {
    const { rows } = await db.pool.query('SELECT id, root_key_id, created_at FROM master_keys WHERE retired_at IS NULL');
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  test('verifyOrInit creates exactly one master key on empty db', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    await svc.verifyOrInit();
    expect(await count('master_keys')).toBe(1);
    expect((await currentMaster()).root_key_id).toBe(rootA.id);
  });

  test('concurrent verifyOrInit on separate pools creates exactly one master key', async () => {
    const pool2 = createPool(db.url);
    try {
      await Promise.all([db.pool.query('SELECT 1'), pool2.query('SELECT 1')]);
      await Promise.all([
        keyService(db.pool, providerA).verifyOrInit(),
        keyService(pool2, providerA).verifyOrInit(),
      ]);
    } finally {
      await pool2.end();
    }
    expect(await count('master_keys')).toBe(1);
  });

  test('verifyOrInit fails fast with wrong root key', async () => {
    await keyService(db.pool, providerA).verifyOrInit();
    const providerWithSameIdDifferentBytes = new EnvKeyProvider({ id: rootA.id, key: randomBytes(32) });
    await expect(keyService(db.pool, providerWithSameIdDifferentBytes).verifyOrInit()).rejects.toThrow(
      RootKeyMismatchError,
    );
    expect(await count('master_keys')).toBe(1);
  });

  test('verifyOrInit fails when current master was wrapped by unknown root key id', async () => {
    await keyService(db.pool, providerA).verifyOrInit();
    await expect(keyService(db.pool, new EnvKeyProvider(rootB)).verifyOrInit()).rejects.toThrow(
      RootKeyMismatchError,
    );
    expect(await count('master_keys')).toBe(1);
  });

  test('createProjectKey makes v1 active, then v2 active and v1 readonly', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await insertProject();

    expect(await svc.createProjectKey(projectId)).toBe(1);
    const v1 = await svc.getActiveProjectKey(projectId);
    expect(v1.version).toBe(1);
    expect(v1.status).toBe('active');
    expect(v1.key).toHaveLength(32);

    expect(await svc.createProjectKey(projectId)).toBe(2);
    const v2 = await svc.getActiveProjectKey(projectId);
    expect(v2.version).toBe(2);
    expect(v2.key.equals(v1.key)).toBe(false);

    const old = await svc.getProjectKey(projectId, 1);
    expect(old.status).toBe('readonly');
    expect(old.key.equals(v1.key)).toBe(true);

    const readable = await svc.getReadableProjectKeys(projectId);
    expect(readable.map((k) => [k.version, k.status])).toEqual([
      [1, 'readonly'],
      [2, 'active'],
    ]);
  });

  test('createProjectKey joins a caller-supplied transaction', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await insertProject();

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      expect(await svc.createProjectKey(projectId, client)).toBe(1);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(await count('data_keys')).toBe(0);
  });

  test('getProjectKey/getActiveProjectKey throw KeyNotFoundError for missing project or version', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await insertProject();

    await expect(svc.getActiveProjectKey(projectId)).rejects.toThrow(KeyNotFoundError);
    await expect(svc.getActiveProjectKey(randomUUID())).rejects.toThrow(KeyNotFoundError);
    await svc.createProjectKey(projectId);
    await expect(svc.getProjectKey(projectId, 2)).rejects.toThrow(KeyNotFoundError);
    await expect(svc.getProjectKey(randomUUID(), 1)).rejects.toThrow(KeyNotFoundError);
  });

  test('getProjectKey returns same bytes before and after rotateMasterKey', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await insertProject();
    await svc.createProjectKey(projectId);
    const before = await svc.getProjectKey(projectId, 1);
    const { rows: wrappedBefore } = await db.pool.query('SELECT wrapped FROM data_keys');

    await svc.rotateMasterKey();

    const after = await svc.getProjectKey(projectId, 1);
    expect(after.key.equals(before.key)).toBe(true);
    const { rows: wrappedAfter } = await db.pool.query('SELECT wrapped FROM data_keys');
    expect((wrappedAfter[0].wrapped as Buffer).equals(wrappedBefore[0].wrapped as Buffer)).toBe(false);
  });

  test('rotateMasterKey retires old master and nulls its wrapped column', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const oldMaster = await currentMaster();
    const p1 = await insertProject();
    const p2 = await insertProject();
    await svc.createProjectKey(p1);
    await svc.createProjectKey(p1);
    await svc.createProjectKey(p2);
    await svc.createProjectKey(p2);
    await svc.destroyProjectKey(p2, 1);

    const { masterKeyId, rewrapped } = await svc.rotateMasterKey();

    expect(rewrapped).toBe(3);
    expect((await currentMaster()).id).toBe(masterKeyId);
    const { rows } = await db.pool.query('SELECT retired_at, wrapped FROM master_keys WHERE id = $1', [oldMaster.id]);
    expect(rows[0].retired_at).toBeInstanceOf(Date);
    expect(rows[0].wrapped).toBeNull();
    expect(await count(`data_keys WHERE status <> 'destroyed' AND master_key_id <> $1`, [masterKeyId])).toBe(0);
    expect(await count(`data_keys WHERE status = 'destroyed' AND wrapped IS NULL`)).toBe(1);
    await expect(svc.getProjectKey(p1, 1)).resolves.toMatchObject({ version: 1, status: 'readonly' });
    await expect(svc.getActiveProjectKey(p2)).resolves.toMatchObject({ version: 2, status: 'active' });
  });

  test('concurrent rotations do not lose DEKs', async () => {
    const pool2 = createPool(db.url);
    try {
      const svcA = keyService(db.pool, providerA);
      const svcB = keyService(pool2, providerA);
      await svcA.verifyOrInit();
      const projects: string[] = [];
      const expected = new Map<string, Buffer>();
      for (let i = 0; i < 20; i++) {
        const projectId = await insertProject();
        projects.push(projectId);
        await svcA.createProjectKey(projectId);
        expected.set(projectId, (await svcA.getActiveProjectKey(projectId)).key);
      }
      await Promise.all([db.pool, pool2].flatMap((p) => [p.query('SELECT 1'), p.query('SELECT 1')]));

      await Promise.all([
        svcA.rotateMasterKey(),
        svcB.rotateMasterKey(),
        svcA.rotateMasterKey(),
        svcB.rotateMasterKey(),
      ]);

      expect(await count('master_keys')).toBe(5);
      const current = await currentMaster();
      expect(await count('data_keys WHERE master_key_id <> $1', [current.id])).toBe(0);
      for (const projectId of projects) {
        expect((await svcB.getProjectKey(projectId, 1)).key.equals(expected.get(projectId)!)).toBe(true);
      }
    } finally {
      await pool2.end();
    }
  });

  test('concurrent createProjectKey and rotateMasterKey do not strand the new DEK', async () => {
    const pool2 = createPool(db.url);
    try {
      const svcA = keyService(db.pool, providerA);
      const svcB = keyService(pool2, providerA);
      await svcA.verifyOrInit();
      const projects = [await insertProject(), await insertProject(), await insertProject()];
      await Promise.all([db.pool, pool2].flatMap((p) => [p.query('SELECT 1'), p.query('SELECT 1')]));

      await Promise.all([
        ...projects.map((p) => svcA.createProjectKey(p)),
        svcB.rotateMasterKey(),
        svcB.rotateMasterKey(),
      ]);

      const current = await currentMaster();
      expect(await count('data_keys WHERE master_key_id <> $1', [current.id])).toBe(0);
      for (const projectId of projects) {
        await expect(svcA.getActiveProjectKey(projectId)).resolves.toMatchObject({ version: 1 });
      }
    } finally {
      await pool2.end();
    }
  });

  test('rotateMasterKeyIfDue rotates only when older than maxAgeDays', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const first = await currentMaster();

    expect(await svc.rotateMasterKeyIfDue(7, new Date(first.created_at.getTime() + 6 * DAY_MS))).toBe(false);
    expect((await currentMaster()).id).toBe(first.id);

    expect(await svc.rotateMasterKeyIfDue(7, new Date(first.created_at.getTime() + 8 * DAY_MS))).toBe(true);
    const second = await currentMaster();
    expect(second.id).not.toBe(first.id);

    expect(await svc.rotateMasterKeyIfDue(7, new Date(second.created_at.getTime() + 1 * DAY_MS))).toBe(false);
    expect(await count('master_keys')).toBe(2);
  });

  async function masterAuditRows(): Promise<
    Array<{ user_id: string | null; action: string; result: string; ip: string | null; client: string | null; detail: Record<string, unknown> }>
  > {
    const { rows } = await db.pool.query(
      `SELECT user_id, action, result, ip, client, detail FROM audit_log WHERE action LIKE 'master_key.%' ORDER BY id`,
    );
    return rows;
  }

  test('verifyOrInit audits creating the first master key only', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    await svc.verifyOrInit();
    const master = await currentMaster();
    expect(await masterAuditRows()).toEqual([
      { user_id: null, action: 'master_key.create', result: 'ok', ip: null, client: null, detail: { masterKeyId: master.id } },
    ]);
  });

  test('rotateMasterKeyIfDue writes exactly one scheduler audit row without key material', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await insertProject();
    await svc.createProjectKey(projectId);
    const dek = (await svc.getActiveProjectKey(projectId)).key;
    const first = await currentMaster();

    expect(await svc.rotateMasterKeyIfDue(7, new Date(first.created_at.getTime() + 6 * DAY_MS))).toBe(false);
    expect(await svc.rotateMasterKeyIfDue(7, new Date(first.created_at.getTime() + 8 * DAY_MS))).toBe(true);
    const second = await currentMaster();

    const rotations = (await masterAuditRows()).filter((r) => r.action === 'master_key.rotate');
    expect(rotations).toEqual([
      {
        user_id: null,
        action: 'master_key.rotate',
        result: 'ok',
        ip: null,
        client: null,
        detail: { masterKeyId: second.id, rewrapped: 1, nameKeysRewrapped: 0, via: 'scheduler' },
      },
    ]);
    const { rows } = await db.pool.query<{ raw: string }>(`SELECT string_agg(detail::text, ' ') AS raw FROM audit_log`);
    expect(rows[0]!.raw).not.toContain(dek.toString('hex'));
    expect(rows[0]!.raw).not.toContain(dek.toString('base64'));
  });

  test('rotateMasterKey audits the actor in the rotation transaction', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const actor = { userId: randomUUID(), ip: '203.0.113.5', client: 'cli' };

    const { masterKeyId, rewrapped } = await svc.rotateMasterKey(actor);
    expect((await masterAuditRows()).filter((r) => r.action === 'master_key.rotate')).toEqual([
      {
        user_id: actor.userId,
        action: 'master_key.rotate',
        result: 'ok',
        ip: actor.ip,
        client: actor.client,
        detail: { masterKeyId, rewrapped, nameKeysRewrapped: 0, via: 'admin' },
      },
    ]);

    await db.pool.query('ALTER TABLE audit_log RENAME TO audit_log_moved');
    await expect(svc.rotateMasterKey(actor)).rejects.toThrow();
    expect((await currentMaster()).id).toBe(masterKeyId);
    expect(await count('master_keys')).toBe(2);
  });

  test('rewrapMasterKeysWithCurrentRoot moves masters from previous to current root id', async () => {
    const svcA = keyService(db.pool, providerA);
    await svcA.verifyOrInit();
    const projectId = await insertProject();
    await svcA.createProjectKey(projectId);
    const dek = (await svcA.getActiveProjectKey(projectId)).key;

    const providerB = new EnvKeyProvider(rootB, rootA);
    const svcB = keyService(db.pool, providerB);
    await svcB.verifyOrInit();
    expect(await svcB.rewrapMasterKeysWithCurrentRoot()).toBe(1);
    expect((await currentMaster()).root_key_id).toBe(rootB.id);
    expect(await svcB.rewrapMasterKeysWithCurrentRoot()).toBe(0);

    const svcOnlyB = keyService(db.pool, new EnvKeyProvider(rootB));
    await svcOnlyB.verifyOrInit();
    expect((await svcOnlyB.getActiveProjectKey(projectId)).key.equals(dek)).toBe(true);
    await expect(keyService(db.pool, providerA).verifyOrInit()).rejects.toThrow(RootKeyMismatchError);
  });

  test('destroyProjectKey refuses active version; destroyed version throws KeyDestroyedError on get', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await insertProject();
    await svc.createProjectKey(projectId);

    await expect(svc.destroyProjectKey(projectId, 1)).rejects.toThrow(/active/);
    await svc.createProjectKey(projectId);
    await svc.destroyProjectKey(projectId, 1);

    await expect(svc.getProjectKey(projectId, 1)).rejects.toThrow(KeyDestroyedError);
    const { rows } = await db.pool.query('SELECT status, wrapped FROM data_keys WHERE version = 1');
    expect(rows[0]).toEqual({ status: 'destroyed', wrapped: null });
    expect((await svc.getReadableProjectKeys(projectId)).map((k) => k.version)).toEqual([2]);
    await expect(svc.destroyProjectKey(projectId, 9)).rejects.toThrow(KeyNotFoundError);
  });

  const actor = { userId: randomUUID(), ip: '203.0.113.5', client: 'cli' };

  async function destroyRows(): Promise<Array<{ user_id: string; result: string; detail: Record<string, unknown> }>> {
    const { rows } = await db.pool.query(
      `SELECT user_id, project_id, ip, client, result, detail FROM audit_log WHERE action = 'dek.destroy' ORDER BY id`,
    );
    return rows;
  }

  // Version 1 is readonly, version 2 active; a rotation through ProjectService also sets the flag.
  async function rotatedProject(svc: KeyService, rekeyRequired: boolean): Promise<string> {
    const projectId = await insertProject();
    await svc.createProjectKey(projectId);
    await svc.createProjectKey(projectId);
    await db.pool.query('UPDATE projects SET rekey_required = $2 WHERE id = $1', [projectId, rekeyRequired]);
    return projectId;
  }

  const keyStatus = async (projectId: string, version: number): Promise<{ status: string; wrapped: boolean }> => {
    const { rows } = await db.pool.query<{ status: string; wrapped: boolean }>(
      'SELECT status, wrapped IS NOT NULL AS wrapped FROM data_keys WHERE project_id = $1 AND version = $2',
      [projectId, version],
    );
    return rows[0]!;
  };

  test('destroyProjectKey refuses while re-encryption is required, unless forced, and audits both', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await rotatedProject(svc, true);
    const base = { user_id: actor.userId, project_id: projectId, ip: actor.ip, client: actor.client };

    await expect(svc.destroyProjectKey(projectId, 1, actor)).rejects.toThrow(RekeyRequiredError);
    expect(await keyStatus(projectId, 1)).toEqual({ status: 'readonly', wrapped: true });
    await expect(svc.destroyProjectKey(projectId, 2, actor, { force: true })).rejects.toThrow(KeyActiveError);
    expect(await keyStatus(projectId, 2)).toEqual({ status: 'active', wrapped: true });

    await svc.destroyProjectKey(projectId, 1, actor, { force: true });
    expect(await keyStatus(projectId, 1)).toEqual({ status: 'destroyed', wrapped: false });
    // Already destroyed: nothing to refuse and nothing to record.
    await svc.destroyProjectKey(projectId, 1, actor);
    await svc.destroyProjectKey(projectId, 1, actor, { force: true });

    expect(await destroyRows()).toEqual([
      { ...base, result: 'denied', detail: { version: 1, reason: 'rekey_required' } },
      { ...base, result: 'denied', detail: { version: 2, reason: 'active' } },
      { ...base, result: 'ok', detail: { version: 1, forced: true } },
    ]);
  });

  test('destroyProjectKey needs no force once re-encryption is complete', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await rotatedProject(svc, false);
    await svc.createProjectKey(projectId);

    await svc.destroyProjectKey(projectId, 1, actor);
    await svc.destroyProjectKey(projectId, 2, actor, { force: true });
    // `forced` says that a refusal was overridden, not that the caller sent the flag.
    expect((await destroyRows()).map((r) => [r.result, r.detail])).toEqual([
      ['ok', { version: 1 }],
      ['ok', { version: 2 }],
    ]);
  });

  test('destroyProjectKey changes nothing when its audit row cannot be written, and writes both in one transaction', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await rotatedProject(svc, false);

    await db.pool.query('ALTER TABLE audit_log RENAME TO audit_log_moved');
    await expect(svc.destroyProjectKey(projectId, 1, actor)).rejects.toThrow();
    expect(await keyStatus(projectId, 1)).toEqual({ status: 'readonly', wrapped: true });

    await db.pool.query('ALTER TABLE audit_log_moved RENAME TO audit_log');
    await svc.destroyProjectKey(projectId, 1, actor);
    expect(await writerOf(db.pool, `audit_log WHERE action = 'dek.destroy'`)).toBe(
      await writerOf(db.pool, 'data_keys WHERE project_id = $1 AND version = 1', [projectId]),
    );
  });

  test('destroyProjectKey waits for a rekey completion in flight and then sees it', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await rotatedProject(svc, true);

    const completing = await db.pool.connect();
    try {
      await completing.query('BEGIN');
      await completing.query('SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE', [projectId]);
      await completing.query('UPDATE projects SET rekey_required = false WHERE id = $1', [projectId]);

      const destroying = svc.destroyProjectKey(projectId, 1, actor);
      destroying.catch(() => {});
      for (let i = 0; ; i++) {
        if ((await count(`pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
                            AND query LIKE '%FOR SHARE%'`)) > 0) break;
        if (i > 200) throw new Error('destroyProjectKey never waited on the projects row');
        await new Promise((r) => setTimeout(r, 10));
      }
      // The completion reads data_keys while the destroy holds that row: neither waits for the other.
      expect((await completing.query('SELECT status FROM data_keys WHERE project_id = $1', [projectId])).rowCount).toBe(2);
      await completing.query('COMMIT');
      await destroying;
    } finally {
      completing.release();
    }
    expect(await keyStatus(projectId, 1)).toEqual({ status: 'destroyed', wrapped: false });
    expect((await destroyRows()).map((r) => r.detail)).toEqual([{ version: 1 }]);
  });

  test('rewrapMasterKeysWithCurrentRoot records its row in its own transaction', async () => {
    const svcA = keyService(db.pool, providerA);
    await svcA.verifyOrInit();
    const svcB = keyService(db.pool, new EnvKeyProvider(rootB, rootA));

    await db.pool.query('ALTER TABLE audit_log RENAME TO audit_log_moved');
    await expect(svcB.rewrapMasterKeysWithCurrentRoot(actor)).rejects.toThrow();
    expect((await currentMaster()).root_key_id).toBe('root-a');

    await db.pool.query('ALTER TABLE audit_log_moved RENAME TO audit_log');
    expect(await svcB.rewrapMasterKeysWithCurrentRoot(actor)).toBe(1);
    expect((await currentMaster()).root_key_id).toBe('root-b');
    const { rows } = await db.pool.query(
      `SELECT user_id, result, ip, client, detail FROM audit_log WHERE action = 'root_key.rewrap'`,
    );
    expect(rows).toEqual([
      { user_id: actor.userId, result: 'ok', ip: actor.ip, client: actor.client, detail: { rewrapped: 1 } },
    ]);
    expect(await writerOf(db.pool, `audit_log WHERE action = 'root_key.rewrap'`)).toBe(
      await writerOf(db.pool, 'master_keys WHERE retired_at IS NULL'),
    );
  });

  async function nameKeyRows(): Promise<Array<{ project_id: string; master_key_id: string; wrapped: Buffer }>> {
    const { rows } = await db.pool.query('SELECT project_id, master_key_id, wrapped FROM project_name_keys');
    return rows;
  }

  test('createNameKey then getNameKey returns a stable 32-byte key', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await insertProject();

    await withTx(db.pool, (c) => svc.createNameKey(projectId, c));
    const first = await svc.getNameKey(projectId);
    expect(first).toHaveLength(32);
    const [row] = await nameKeyRows();
    expect(row!.wrapped.includes(first)).toBe(false);

    await withTx(db.pool, (c) => svc.createNameKey(projectId, c));
    expect((await svc.getNameKey(projectId)).equals(first)).toBe(true);
    expect((await nameKeyRows())[0]!.wrapped.equals(row!.wrapped)).toBe(true);
    expect(await count('project_name_keys')).toBe(1);

    const other = await insertProject();
    await withTx(db.pool, (c) => svc.createNameKey(other, c));
    expect((await svc.getNameKey(other)).equals(first)).toBe(false);
  });

  test('getNameKey throws KeyNotFoundError for a project without one', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projectId = await insertProject();
    await svc.createProjectKey(projectId);

    await expect(svc.getNameKey(projectId)).rejects.toThrow(KeyNotFoundError);
    await expect(svc.getNameKey(randomUUID())).rejects.toThrow(KeyNotFoundError);
  });

  test('master key rotation rewraps name keys without changing them', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const projects = [await insertProject(), await insertProject()];
    const before = new Map<string, Buffer>();
    for (const projectId of projects) {
      await withTx(db.pool, (c) => svc.createNameKey(projectId, c));
      before.set(projectId, await svc.getNameKey(projectId));
    }
    const wrappedBefore = new Map((await nameKeyRows()).map((r) => [r.project_id, r.wrapped]));

    const { masterKeyId } = await svc.rotateMasterKey();

    const rows = await nameKeyRows();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.master_key_id).toBe(masterKeyId);
      expect(row.wrapped.equals(wrappedBefore.get(row.project_id)!)).toBe(false);
    }
    for (const projectId of projects) {
      expect((await svc.getNameKey(projectId)).equals(before.get(projectId)!)).toBe(true);
    }
  });

  test('ensureNameKeys backfills only missing projects', async () => {
    const svc = keyService(db.pool, providerA);
    await svc.verifyOrInit();
    const [kept, missing] = [await insertProject(), await insertProject()];
    for (const projectId of [kept, missing]) await withTx(db.pool, (c) => svc.createNameKey(projectId, c));
    const keptKey = await svc.getNameKey(kept);
    await db.pool.query('DELETE FROM project_name_keys WHERE project_id = $1', [missing]);

    expect(await svc.ensureNameKeys()).toBe(1);
    expect(await svc.ensureNameKeys()).toBe(0);

    expect(await svc.getNameKey(missing)).toHaveLength(32);
    expect((await svc.getNameKey(kept)).equals(keptKey)).toBe(true);
    const { id: masterId } = await currentMaster();
    expect(await count('project_name_keys WHERE master_key_id = $1', [masterId])).toBe(2);
  });

  test('sealSecret/openSecret round-trip and survive root key rewrap via previous key', async () => {
    const svcA = keyService(db.pool, providerA);
    const secret = randomBytes(20);
    const sealed = svcA.sealSecret('totp:user-1', secret);

    expect(sealed[0]).toBe(rootA.id.length);
    expect(sealed.subarray(1, 1 + rootA.id.length).toString('utf8')).toBe(rootA.id);
    expect(sealed.includes(secret)).toBe(false);
    expect(svcA.openSecret('totp:user-1', sealed).equals(secret)).toBe(true);
    expect(() => svcA.openSecret('totp:user-2', sealed)).toThrow(DecryptionError);

    const svcB = keyService(db.pool, new EnvKeyProvider(rootB, rootA));
    expect(svcB.openSecret('totp:user-1', sealed).equals(secret)).toBe(true);
    const resealed = svcB.sealSecret('totp:user-1', secret);
    expect(resealed.subarray(1, 1 + rootB.id.length).toString('utf8')).toBe(rootB.id);

    const svcOnlyB = keyService(db.pool, new EnvKeyProvider(rootB));
    expect(svcOnlyB.openSecret('totp:user-1', resealed).equals(secret)).toBe(true);
    expect(() => svcOnlyB.openSecret('totp:user-1', sealed)).toThrow(
      expect.objectContaining({ code: 'UNKNOWN_KEY' }),
    );
    expect(() => svcOnlyB.openSecret('totp:user-1', Buffer.from([200, 1, 2]))).toThrow(
      expect.objectContaining({ code: 'MALFORMED' }),
    );
  });
});
