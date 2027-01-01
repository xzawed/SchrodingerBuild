import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { BuildTokenError, BuildTokenService } from '../src/build-tokens/build-token-service.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService } from '../src/keys/key-service.js';
import { ProjectService } from '../src/projects/project-service.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

describe('BuildTokenService', () => {
  let db: TestDb;
  let projects: ProjectService;
  let svc: BuildTokenService;
  let userId: string;
  let projectId: string;

  beforeEach(async () => {
    db = await createTestDb();
    const audit = new AuditService(db.pool);
    const keys = new KeyService(db.pool, new EnvKeyProvider({ id: 'root', key: randomBytes(32) }), audit);
    await keys.verifyOrInit();
    projects = new ProjectService(db.pool, keys, audit, { rekeyLeaseSec: 1800 });
    svc = new BuildTokenService(db.pool, 300);
    userId = randomUUID();
    await db.pool.query(
      `INSERT INTO users (id, email, password_hash, totp_secret_enc, role) VALUES ($1, $2, 'x', '\\x00', 'developer')`,
      [userId, `${userId}@test.local`],
    );
    projectId = await projects.create('p');
    await projects.addMember(projectId, userId);
  });

  afterEach(async () => {
    await db.drop();
  });

  async function expectRedeemError(token: string, code: BuildTokenError['code']): Promise<BuildTokenError> {
    const err = await svc.redeem(token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BuildTokenError);
    expect((err as BuildTokenError).code).toBe(code);
    return err as BuildTokenError;
  }

  test('issue returns a random base64url token stored only as a hash, expiring after the ttl', async () => {
    const before = Date.now();
    const { token, expiresAt } = await svc.issue(userId, projectId, 0, 'build');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Math.abs(Date.parse(expiresAt) - before - 300_000)).toBeLessThan(5_000);

    const { rows } = await db.pool.query<{ token_hash: Buffer; used_at: Date | null }>(
      'SELECT token_hash, used_at FROM build_tokens',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash.equals(createHash('sha256').update(token).digest())).toBe(true);
    expect(rows[0]!.used_at).toBeNull();
    expect((await svc.issue(userId, projectId, 0, 'build')).token).not.toBe(token);
  });

  test('build token redeems once', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'build');
    expect(await svc.redeem(token)).toEqual({ userId, projectId, sessionEpoch: 0, purpose: 'build' });
    const err = await expectRedeemError(token, 'USED');
    expect(err).toMatchObject({ userId, projectId, reason: 'used' });
  });

  test('redeem is atomic under concurrency', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'build');
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => svc.redeem(token)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'USED' });
    }
  });

  test('redeem after 300s returns EXPIRED', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'build');
    await db.pool.query(`UPDATE build_tokens SET expires_at = now() - interval '1 second'`);
    const err = await expectRedeemError(token, 'EXPIRED');
    expect(err).toMatchObject({ userId, projectId, reason: 'expired' });
  });

  test('redeem of garbage token returns INVALID', async () => {
    const err = await expectRedeemError(randomBytes(32).toString('base64url'), 'INVALID');
    expect(err).toMatchObject({ reason: 'unknown' });
    expect(err.userId).toBeUndefined();
    await expectRedeemError('', 'INVALID');
  });

  test('redeem fails if issuing user was disabled after issue', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'build');
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [userId]);
    const err = await expectRedeemError(token, 'INVALID');
    expect(err).toMatchObject({ userId, projectId, reason: 'user_disabled' });
    await db.pool.query('UPDATE users SET disabled_at = NULL WHERE id = $1', [userId]);
    expect(await svc.redeem(token)).toEqual({ userId, projectId, sessionEpoch: 0, purpose: 'build' });
  });

  test('redeem fails if issuing user is no longer a member', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'build');
    await projects.removeMember(projectId, userId);
    const err = await expectRedeemError(token, 'INVALID');
    expect(err).toMatchObject({ userId, projectId, reason: 'not_member' });
  });

  test('a build token minted before a session revocation is refused as sessions_revoked', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'build');
    await db.pool.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1', [userId]);

    const err = await expectRedeemError(token, 'INVALID');

    expect(err).toMatchObject({ userId, projectId, reason: 'sessions_revoked' });
  });

  test('a real disable, which also bumps the epoch, is still reported as user_disabled', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'build');
    await db.pool.query('UPDATE users SET disabled_at = now(), session_epoch = session_epoch + 1 WHERE id = $1', [userId]);

    const err = await expectRedeemError(token, 'INVALID');

    expect(err).toMatchObject({ userId, projectId, reason: 'user_disabled' });
  });

  test('a build token minted under the current epoch is redeemed', async () => {
    await db.pool.query('UPDATE users SET session_epoch = 1 WHERE id = $1', [userId]);
    const { token } = await svc.issue(userId, projectId, 1, 'build');

    expect(await svc.redeem(token)).toEqual({ userId, projectId, sessionEpoch: 1, purpose: 'build' });
  });

  test('a token row written without a purpose, as before migration 008, is a build token', async () => {
    const token = randomBytes(32).toString('base64url');
    await db.pool.query(
      `INSERT INTO build_tokens (id, token_hash, user_id, project_id, expires_at, session_epoch)
       VALUES ($1, $2, $3, $4, now() + interval '5 minutes', 0)`,
      [randomUUID(), createHash('sha256').update(token).digest(), userId, projectId],
    );

    expect(await svc.redeem(token)).toEqual({ userId, projectId, sessionEpoch: 0, purpose: 'build' });
  });

  test('issue stores the purpose and redeem returns it', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'run');

    const { rows } = await db.pool.query<{ purpose: string }>('SELECT purpose FROM build_tokens');
    expect(rows).toEqual([{ purpose: 'run' }]);
    expect(await svc.redeem(token)).toEqual({ userId, projectId, sessionEpoch: 0, purpose: 'run' });
  });

  async function waitForLockWait(fragment: string): Promise<void> {
    for (let i = 0; ; i++) {
      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [fragment],
      );
      if (rows[0]!.n > 0) return;
      if (i > 500) throw new Error(`no backend waited on a lock running: ${fragment}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  test('a redeem racing an uncommitted revocation waits for it and is refused', async () => {
    const { token } = await svc.issue(userId, projectId, 0, 'build');
    const hold = await db.pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await hold.query('BEGIN');
      await hold.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1', [userId]);
      pending = svc.redeem(token).catch((e: unknown) => e);
      await waitForLockWait('FOR SHARE');
      await hold.query('COMMIT');
    } catch (err) {
      await hold.query('ROLLBACK');
      throw err;
    } finally {
      hold.release();
    }

    const err = await pending;
    expect(err).toBeInstanceOf(BuildTokenError);
    expect(err).toMatchObject({ code: 'INVALID', reason: 'sessions_revoked' });
    const { rows } = await db.pool.query('SELECT used_at FROM build_tokens');
    expect(rows).toEqual([{ used_at: null }]);
  });
});
