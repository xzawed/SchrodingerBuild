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
    projects = new ProjectService(db.pool, keys, audit);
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
    const { token, expiresAt } = await svc.issue(userId, projectId);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Math.abs(Date.parse(expiresAt) - before - 300_000)).toBeLessThan(5_000);

    const { rows } = await db.pool.query<{ token_hash: Buffer; used_at: Date | null }>(
      'SELECT token_hash, used_at FROM build_tokens',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash.equals(createHash('sha256').update(token).digest())).toBe(true);
    expect(rows[0]!.used_at).toBeNull();
    expect((await svc.issue(userId, projectId)).token).not.toBe(token);
  });

  test('build token redeems once', async () => {
    const { token } = await svc.issue(userId, projectId);
    expect(await svc.redeem(token)).toEqual({ userId, projectId });
    const err = await expectRedeemError(token, 'USED');
    expect(err).toMatchObject({ userId, projectId, reason: 'used' });
  });

  test('redeem is atomic under concurrency', async () => {
    const { token } = await svc.issue(userId, projectId);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => svc.redeem(token)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'USED' });
    }
  });

  test('redeem after 300s returns EXPIRED', async () => {
    const { token } = await svc.issue(userId, projectId);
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
    const { token } = await svc.issue(userId, projectId);
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [userId]);
    const err = await expectRedeemError(token, 'INVALID');
    expect(err).toMatchObject({ userId, projectId, reason: 'user_disabled' });
    await db.pool.query('UPDATE users SET disabled_at = NULL WHERE id = $1', [userId]);
    expect(await svc.redeem(token)).toEqual({ userId, projectId });
  });

  test('redeem fails if issuing user is no longer a member', async () => {
    const { token } = await svc.issue(userId, projectId);
    await projects.removeMember(projectId, userId);
    const err = await expectRedeemError(token, 'INVALID');
    expect(err).toMatchObject({ userId, projectId, reason: 'not_member' });
  });
});
