import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { withTx } from '../src/db/pool.js';
import {
  DeployCredentialError,
  DeployCredentialLimitError,
  DeployCredentialNotFoundError,
  DeployCredentialService,
  MAX_LIVE_CREDENTIALS,
} from '../src/deploy-credentials/deploy-credential-service.js';
import { SessionEpochError } from '../src/edit-sessions/edit-session-service.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService } from '../src/keys/key-service.js';
import { ProjectNotFoundError, ProjectService } from '../src/projects/project-service.js';
import { UserDisabledError } from '../src/users/user-service.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const DAY_MS = 86_400_000;
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

describe('DeployCredentialService', () => {
  let db: TestDb;
  let audit: AuditService;
  let projects: ProjectService;
  let svc: DeployCredentialService;
  let adminId: string;
  let projectId: string;

  beforeEach(async () => {
    db = await createTestDb();
    audit = new AuditService(db.pool);
    const keys = new KeyService(db.pool, new EnvKeyProvider({ id: 'root', key: randomBytes(32) }), audit);
    await keys.verifyOrInit();
    projects = new ProjectService(db.pool, keys, audit, { rekeyLeaseSec: 1800 });
    svc = new DeployCredentialService(db.pool, audit);
    adminId = await insertAdmin();
    projectId = await projects.create('p');
  });

  afterEach(async () => {
    await db.drop();
  });

  async function insertAdmin(): Promise<string> {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO users (id, email, password_hash, totp_secret_enc, role) VALUES ($1, $2, 'x', '\\x00', 'admin')`,
      [id, `${id}@test.local`],
    );
    return id;
  }

  const make = (label = 'app', opts: { by?: string; project?: string; days?: number; epoch?: number } = {}) =>
    svc.create(
      { projectId: opts.project ?? projectId, label, expiresInDays: opts.days ?? 90, sessionEpoch: opts.epoch ?? 0 },
      { userId: opts.by ?? adminId, ip: '127.0.0.1', client: 'test' },
    );

  /** `n` live rows straight into the table: only their number matters. */
  async function insertLive(n: number): Promise<void> {
    await db.pool.query(
      `INSERT INTO deploy_credentials (id, project_id, label, secret_hash, created_by, expires_at)
       SELECT gen_random_uuid(), $1, 'filler', sha256(gen_random_uuid()::text::bytea), $2, now() + interval '1 day'
         FROM generate_series(1, $3)`,
      [projectId, adminId, n],
    );
  }

  const expire = (id: string) =>
    db.pool.query(`UPDATE deploy_credentials SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);

  const revoke = (id: string, project = projectId) => svc.revoke(project, id, { userId: adminId });

  async function audits(action: string) {
    const all = await audit.list({ limit: 200 });
    return all.filter((e) => e.action === action);
  }

  async function row(id: string) {
    const { rows } = await db.pool.query<{ last_used_at: Date | null; revoked_at: Date | null; revoke_reason: string | null }>(
      'SELECT last_used_at, revoked_at, revoke_reason FROM deploy_credentials WHERE id = $1',
      [id],
    );
    return rows[0]!;
  }

  async function waitForLockWait(fragment: string, backends = 1): Promise<void> {
    for (let i = 0; ; i++) {
      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [fragment],
      );
      if (rows[0]!.n >= backends) return;
      if (i > 500) throw new Error(`no backend waited on a lock running: ${fragment}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /** Runs `sql` in an open transaction, starts `racer`, commits once the racer waits on `fragment`. */
  async function commitUnder(sql: string, params: unknown[], racer: () => Promise<unknown>, fragment: string): Promise<unknown> {
    const hold: pg.PoolClient = await db.pool.connect();
    let pending: Promise<unknown>;
    try {
      await hold.query('BEGIN');
      await hold.query(sql, params);
      pending = racer().catch((e: unknown) => e);
      await waitForLockWait(fragment);
      await hold.query('COMMIT');
    } catch (err) {
      await hold.query('ROLLBACK');
      throw err;
    } finally {
      hold.release();
    }
    return pending;
  }

  async function expectRejected(p: Promise<unknown>, code: DeployCredentialError['code']): Promise<DeployCredentialError> {
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeployCredentialError);
    expect((err as DeployCredentialError).code).toBe(code);
    return err as DeployCredentialError;
  }

  test('create returns the secret once and stores only its hash', async () => {
    const before = Date.now();
    const made = await make('app-1');
    expect(Object.keys(made).sort()).toEqual(['expiresAt', 'id', 'label', 'secret']);
    expect(made.label).toBe('app-1');
    expect(made.secret).toMatch(/^sbdc_[A-Za-z0-9_-]{43}$/);
    expect(Math.abs(Date.parse(made.expiresAt) - before - 90 * DAY_MS)).toBeLessThan(5_000);

    const { rows } = await db.pool.query<Record<string, unknown>>('SELECT * FROM deploy_credentials');
    expect(rows).toHaveLength(1);
    expect((rows[0]!.secret_hash as Buffer).equals(sha256(made.secret))).toBe(true);
    const { rows: text } = await db.pool.query<{ t: string }>('SELECT d::text AS t FROM deploy_credentials d');
    expect(text[0]!.t).not.toContain(made.secret);
    expect(text[0]!.t).not.toContain(Buffer.from(made.secret).toString('hex'));

    const entries = await audits('deploy_credential.create');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ userId: adminId, projectId, result: 'ok', ip: '127.0.0.1', client: 'test' });
    expect(entries[0]!.detail).toEqual({ credentialId: made.id, label: 'app-1', expiresAt: made.expiresAt });
    expect((await make('app-1')).secret).not.toBe(made.secret);
  });

  test('list has no secret and no hash, and shows revoked and expired ones', async () => {
    const live = await make('live');
    const revoked = await make('revoked');
    const expired = await make('expired');
    await revoke(revoked.id);
    await expire(expired.id);
    await make('elsewhere', { project: await projects.create('other') });

    const rows = await svc.list(projectId);
    expect(rows.map((r) => r.label)).toEqual(['expired', 'revoked', 'live']);
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual([
        'createdAt', 'createdBy', 'expiresAt', 'id', 'label', 'lastUsedAt', 'revokeReason', 'revokedAt',
      ]);
      expect(r.createdBy).toBe(adminId);
    }
    expect(rows[1]).toMatchObject({ id: revoked.id, revokeReason: 'admin', revokedAt: expect.any(String) });
    expect(rows[2]).toEqual({
      id: live.id,
      label: 'live',
      createdBy: adminId,
      createdAt: expect.any(String),
      expiresAt: live.expiresAt,
      lastUsedAt: null,
      revokedAt: null,
      revokeReason: null,
    });
  });

  test('list and create for an unknown project throw ProjectNotFoundError', async () => {
    expect(await svc.list(projectId)).toEqual([]);
    await expect(svc.list(randomUUID())).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(make('app', { project: randomUUID() })).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(await audits('deploy_credential.create')).toHaveLength(0);
  });

  test('the 21st live credential is refused; a revoked or expired one frees its place', async () => {
    expect(MAX_LIVE_CREDENTIALS).toBe(20);
    await insertLive(18);
    const a = await make('a');
    const b = await make('b');
    await expect(make('c')).rejects.toBeInstanceOf(DeployCredentialLimitError);
    await make('other-project', { project: await projects.create('other') });

    await revoke(a.id);
    await make('c');
    await expect(make('d')).rejects.toBeInstanceOf(DeployCredentialLimitError);
    await expire(b.id);
    await make('d');
    await expect(make('e')).rejects.toBeInstanceOf(DeployCredentialLimitError);
  });

  test('two creates racing for the last place make exactly one', async () => {
    await insertLive(19);
    // Held until both creates wait. Without the projects row lock they would both have counted 19 by then,
    // and wait only in the insert's foreign-key check.
    const hold = await db.pool.connect();
    let pending: Promise<PromiseSettledResult<unknown>[]>;
    try {
      await hold.query('BEGIN');
      await hold.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      pending = Promise.allSettled([make('a'), make('b')]);
      await waitForLockWait('', 2);
    } finally {
      await hold.query('ROLLBACK');
      hold.release();
    }
    const results = await pending;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(DeployCredentialLimitError);
    expect(await svc.list(projectId)).toHaveLength(20);
  });

  test('create by a disabled user throws UserDisabledError', async () => {
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [adminId]);
    await expect(make()).rejects.toBeInstanceOf(UserDisabledError);
    expect(await svc.list(projectId)).toEqual([]);
  });

  test('create under an old session epoch throws SessionEpochError', async () => {
    await db.pool.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1', [adminId]);
    await expect(make()).rejects.toBeInstanceOf(SessionEpochError);
    expect(await svc.list(projectId)).toEqual([]);
    await make('app', { epoch: 1 });
  });

  test('a create waiting on a disable of its creator is refused', async () => {
    const err = await commitUnder('UPDATE users SET disabled_at = now() WHERE id = $1', [adminId], () => make(), 'FOR SHARE');
    expect(err).toBeInstanceOf(UserDisabledError);
    expect(await svc.list(projectId)).toEqual([]);
  });

  test('validate rejects unknown, revoked and expired secrets; revoked wins over expired', async () => {
    const made = await make('app', { days: 1 });
    const ok = await svc.validate(made.secret);
    expect(ok).toEqual({ id: made.id, projectId, expiresAt: new Date(made.expiresAt), expiresInSec: expect.any(Number) });
    expect(Number.isInteger(ok.expiresInSec)).toBe(true);
    expect(ok.expiresInSec).toBeGreaterThan(86_390);
    expect(ok.expiresInSec).toBeLessThanOrEqual(86_400);
    expect((await row(made.id)).last_used_at).toBeNull();

    const unknown = await expectRejected(svc.validate(`sbdc_${randomBytes(32).toString('base64url')}`), 'INVALID');
    expect(unknown.credentialId).toBeUndefined();
    expect(unknown.projectId).toBeUndefined();
    await expectRejected(svc.validate(''), 'INVALID');

    await expire(made.id);
    expect(await expectRejected(svc.validate(made.secret), 'EXPIRED')).toMatchObject({ credentialId: made.id, projectId });
    await revoke(made.id);
    const revoked = await expectRejected(svc.validate(made.secret), 'REVOKED');
    expect(revoked).toMatchObject({ credentialId: made.id, projectId });
    expect(revoked.message).not.toContain(made.secret);
  });

  test('recordUse sets last_used_at, and rejects a revoked and an expired credential without setting it', async () => {
    const used = await make('used');
    await svc.recordUse(used.secret);
    expect((await row(used.id)).last_used_at).toBeInstanceOf(Date);
    expect((await svc.list(projectId))[0]!.lastUsedAt).toEqual(expect.any(String));

    const revoked = await make('revoked');
    await revoke(revoked.id);
    await expectRejected(svc.recordUse(revoked.secret), 'REVOKED');
    expect((await row(revoked.id)).last_used_at).toBeNull();

    const expired = await make('expired');
    await expire(expired.id);
    await expectRejected(svc.recordUse(expired.secret), 'EXPIRED');
    expect((await row(expired.id)).last_used_at).toBeNull();
    await expectRejected(svc.recordUse('sbdc_nothing'), 'INVALID');
  });

  test('recordUse waits for a revocation in flight and then rejects', async () => {
    const made = await make();
    const err = await commitUnder(
      `UPDATE deploy_credentials SET revoked_at = now(), revoke_reason = 'admin' WHERE id = $1`,
      [made.id],
      () => svc.recordUse(made.secret),
      'SET last_used_at',
    );
    expect(err).toBeInstanceOf(DeployCredentialError);
    expect(err).toMatchObject({ code: 'REVOKED', credentialId: made.id });
    expect((await row(made.id)).last_used_at).toBeNull();
  });

  test('revoke writes one audit row; the second call keeps revoked_at and revoke_reason and adds none', async () => {
    const made = await make('app-1');
    await revoke(made.id);
    const first = await row(made.id);
    expect(first).toMatchObject({ revoked_at: expect.any(Date), revoke_reason: 'admin' });
    await revoke(made.id);
    expect(await row(made.id)).toEqual(first);

    const entries = await audits('deploy_credential.revoke');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ userId: adminId, projectId, result: 'ok' });
    expect(entries[0]!.detail).toEqual({ credentialId: made.id, label: 'app-1', reason: 'admin' });
  });

  test("revoke of another project's credential throws DeployCredentialNotFoundError", async () => {
    const made = await make();
    const other = await projects.create('other');
    await expect(revoke(made.id, other)).rejects.toBeInstanceOf(DeployCredentialNotFoundError);
    await expect(revoke(randomUUID())).rejects.toBeInstanceOf(DeployCredentialNotFoundError);
    expect((await row(made.id)).revoked_at).toBeNull();
    expect(await audits('deploy_credential.revoke')).toHaveLength(0);
  });

  test('revokeForCreator revokes only the live credentials of that creator, one audit row each', async () => {
    const otherAdmin = await insertAdmin();
    const second = await projects.create('second');
    const a = await make('a');
    const b = await make('b', { project: second });
    const byAdmin = await make('by-admin');
    await revoke(byAdmin.id);
    const expired = await make('expired');
    await expire(expired.id);
    const others = await make('others', { by: otherAdmin });

    const actor = { userId: otherAdmin, ip: '127.0.0.1' };
    expect(await withTx(db.pool, (c) => svc.revokeForCreator(c, adminId, actor))).toBe(2);
    for (const { id } of [a, b]) expect(await row(id)).toMatchObject({ revoked_at: expect.any(Date), revoke_reason: 'creator_disabled' });
    expect((await row(byAdmin.id)).revoke_reason).toBe('admin');
    expect((await row(expired.id)).revoked_at).toBeNull();
    expect((await row(others.id)).revoked_at).toBeNull();

    const entries = (await audits('deploy_credential.revoke')).filter((e) => e.detail!.reason === 'creator_disabled');
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.projectId === second)).toMatchObject({
      userId: otherAdmin,
      result: 'ok',
      detail: { credentialId: b.id, label: 'b', reason: 'creator_disabled' },
    });
    expect(await withTx(db.pool, (c) => svc.revokeForCreator(c, adminId, actor))).toBe(0);
  });

  test('revokeForCreator leaves nothing behind when its transaction rolls back', async () => {
    const made = await make();
    await expect(
      withTx(db.pool, async (c) => {
        await svc.revokeForCreator(c, adminId, {});
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect((await row(made.id)).revoked_at).toBeNull();
    expect(await audits('deploy_credential.revoke')).toHaveLength(0);
  });
});
