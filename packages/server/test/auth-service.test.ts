import { createHash, randomBytes } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { AuthService } from '../src/auth/auth-service.js';
import { LockoutService } from '../src/auth/lockout.js';
import { TokenService } from '../src/auth/token-service.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService } from '../src/keys/key-service.js';
import { LinkService } from '../src/links/link-service.js';
import { MailDispatcher } from '../src/mail/dispatcher.js';
import { MemoryNotifier } from '../src/mail/notifier.js';
import { UserService } from '../src/users/user-service.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const ACCESS_TTL = 900;
const REFRESH_TTL = 28800;
const PASSWORD = 'correct horse battery staple';
const META = { ip: '203.0.113.7', client: 'sbuild-cli/0.1' };

const root = { id: 'root-a', key: randomBytes(32) };
const provider = new EnvKeyProvider(root);

function totpCode(secret: string, timestamp = Date.now()): string {
  return TOTP.generate({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30, timestamp });
}

function wrongTotpCode(secret: string): string {
  const now = Date.now();
  const valid = new Set([-1, 0, 1].map((d) => totpCode(secret, now + d * 30_000)));
  for (let i = 0; ; i++) {
    const candidate = String(i).padStart(6, '0');
    if (!valid.has(candidate)) return candidate;
  }
}

function expectSecondsFromNow(iso: string, seconds: number): void {
  const delta = (new Date(iso).getTime() - Date.now()) / 1000;
  expect(delta).toBeGreaterThan(seconds - 10);
  expect(delta).toBeLessThanOrEqual(seconds + 1);
}

describe('TokenService', () => {
  const tokens = new TokenService(provider, ACCESS_TTL);

  test('issue/verify round-trip with HS256 and sub/role/iat/exp claims', async () => {
    const now = new Date();
    const { token, expiresAt } = await tokens.issue({ userId: 'u-1', role: 'admin', sessionEpoch: 3 }, now);
    expect(expiresAt.getTime()).toBe(Math.floor(now.getTime() / 1000) * 1000 + ACCESS_TTL * 1000);
    const [header, payload] = token
      .split('.')
      .slice(0, 2)
      .map((p) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8')));
    expect(header).toEqual({ alg: 'HS256' });
    expect(payload).toEqual({
      sub: 'u-1',
      role: 'admin',
      sep: 3,
      iat: Math.floor(now.getTime() / 1000),
      exp: Math.floor(now.getTime() / 1000) + ACCESS_TTL,
    });
    expect(await tokens.verify(token)).toEqual({ userId: 'u-1', role: 'admin', sessionEpoch: 3 });
  });

  test('verify rejects expired, tampered, foreign-key and garbage tokens with INVALID_TOKEN', async () => {
    const expired = await tokens.issue({ userId: 'u-1', role: 'developer', sessionEpoch: 0 }, new Date(Date.now() - 2 * ACCESS_TTL * 1000));
    const valid = await tokens.issue({ userId: 'u-1', role: 'developer', sessionEpoch: 0 });
    const [h, p, s] = valid.token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), role: 'admin' })).toString('base64url');
    const foreign = await new TokenService(new EnvKeyProvider({ id: 'root-x', key: randomBytes(32) }), ACCESS_TTL).issue({
      userId: 'u-1',
      role: 'admin',
      sessionEpoch: 0,
    });
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${p}.`;

    for (const bad of [expired.token, `${h}.${forgedPayload}.${s}`, foreign.token, unsigned, 'garbage', '']) {
      await expect(tokens.verify(bad)).rejects.toMatchObject({ name: 'AuthError', code: 'INVALID_TOKEN' });
    }
  });
});

describe('AuthService', () => {
  let db: TestDb;
  let keys: KeyService;
  let users: UserService;
  let auth: AuthService;

  beforeEach(async () => {
    db = await createTestDb();
    const audit = new AuditService(db.pool);
    keys = new KeyService(db.pool, provider, audit);
    users = new UserService(db.pool, keys, audit);
    const links = new LinkService(db.pool, keys, audit, {
      publicBaseUrl: 'http://localhost:8080',
      linkTtlHours: 24,
      unlockLinkTtlMin: 60,
    });
    const lockout = new LockoutService(db.pool, links, new MailDispatcher(new MemoryNotifier(), audit, () => {}), audit, {
      lockTotpThreshold: 5,
      lockPasswordThreshold: 20,
      unlockWindowMin: 15,
    });
    auth = new AuthService(db.pool, keys, new TokenService(provider, ACCESS_TTL), audit, lockout, {
      refreshTokenTtlSec: REFRESH_TTL,
    });
  });

  afterEach(async () => {
    await db.drop();
  });

  async function createUser(
    email = 'admin@x.com',
    role: 'admin' | 'developer' = 'admin',
  ): Promise<{ id: string; secret: string }> {
    const { id, totpUri } = await users.create({ email, password: PASSWORD, role });
    return { id, secret: new URL(totpUri).searchParams.get('secret')! };
  }

  async function resetTotpStep(userId: string): Promise<void> {
    await db.pool.query('UPDATE users SET totp_last_step = 0 WHERE id = $1', [userId]);
  }

  async function auditRows(): Promise<Array<{ user_id: string | null; action: string; result: string; ip: string | null; client: string | null; detail: Record<string, unknown> }>> {
    const { rows } = await db.pool.query('SELECT user_id, action, result, ip, client, detail FROM audit_log ORDER BY id');
    return rows;
  }

  test('login returns token pair with 900s access and 28800s refresh expiry', async () => {
    const user = await createUser();
    const pair = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, META);

    expectSecondsFromNow(pair.accessExpiresAt, ACCESS_TTL);
    expectSecondsFromNow(pair.refreshExpiresAt, REFRESH_TTL);
    expect(pair.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await auth.authenticate(pair.accessToken)).toEqual({ userId: user.id, role: 'admin', sessionEpoch: 0, loginAt: expect.any(Number) });

    const { rows } = await db.pool.query('SELECT token_hash FROM refresh_tokens');
    expect(rows).toHaveLength(1);
    expect((rows[0].token_hash as Buffer).length).toBe(32);
    expect((rows[0].token_hash as Buffer).includes(Buffer.from(pair.refreshToken))).toBe(false);

    expect(await auditRows()).toEqual([
      { user_id: user.id, action: 'login', result: 'ok', ip: META.ip, client: META.client, detail: {} },
    ]);
  });

  test('login normalizes email', async () => {
    const user = await createUser('admin@x.com');
    const pair = await auth.login({ email: ' Admin@X.com ', password: PASSWORD, totp: totpCode(user.secret) }, {});
    expect(await auth.authenticate(pair.accessToken)).toMatchObject({ userId: user.id, role: 'admin' });
  });

  test('login access token carries loginAt; refreshed one does not', async () => {
    const user = await createUser();
    const login = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    const claims = await auth.authenticate(login.accessToken);
    expect(Math.abs(claims.loginAt! - Date.now() / 1000)).toBeLessThanOrEqual(5);
    const payload = JSON.parse(Buffer.from(login.accessToken.split('.')[1]!, 'base64url').toString('utf8'));
    expect(payload.lat).toBe(claims.loginAt);

    const refresh = await auth.refresh(login.refreshToken, {});
    const refreshed = await auth.authenticate(refresh.accessToken);
    expect(refreshed.loginAt).toBeUndefined();
    expect(refreshed).toEqual({ userId: user.id, role: 'admin', sessionEpoch: 0 });
  });

  test('login rejects wrong password, wrong totp, unknown email with INVALID_CREDENTIALS', async () => {
    const user = await createUser();
    const attempts = [
      { email: 'admin@x.com', password: `${PASSWORD}!`, totp: totpCode(user.secret) },
      { email: 'admin@x.com', password: PASSWORD, totp: wrongTotpCode(user.secret) },
      { email: 'nobody@x.com', password: PASSWORD, totp: totpCode(user.secret) },
    ];
    for (const input of attempts) {
      await expect(auth.login(input, META)).rejects.toMatchObject({ name: 'AuthError', code: 'INVALID_CREDENTIALS' });
    }
    expect((await auditRows()).map((r) => [r.user_id, r.action, r.result, r.detail])).toEqual([
      [user.id, 'login', 'denied', { reason: 'bad_password' }],
      [user.id, 'login', 'denied', { reason: 'bad_totp' }],
      [null, 'login', 'denied', { reason: 'unknown_email' }],
    ]);
    expect(await db.pool.query('SELECT 1 FROM refresh_tokens')).toMatchObject({ rowCount: 0 });
  });

  test('login zeroizes the opened TOTP secret, also when the code is wrong', async () => {
    const user = await createUser();
    const opened = vi.spyOn(keys, 'openSecret');
    await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    await expect(
      auth.login({ email: 'admin@x.com', password: PASSWORD, totp: wrongTotpCode(user.secret) }, {}),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });

    expect(opened).toHaveBeenCalledTimes(2);
    for (const r of opened.mock.results) {
      expect(r.type).toBe('return');
      expect((r.value as Buffer).every((b) => b === 0)).toBe(true);
    }
  });

  test('login rejects reused totp code', async () => {
    const user = await createUser();
    const code = totpCode(user.secret);
    await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: code }, {});
    await expect(auth.login({ email: 'admin@x.com', password: PASSWORD, totp: code }, {})).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    expect((await auditRows()).at(-1)).toMatchObject({ result: 'denied', detail: { reason: 'totp_replay' } });
  });

  test('concurrent logins with the same totp code succeed at most once', async () => {
    const user = await createUser();
    const code = totpCode(user.secret);
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => auth.login({ email: 'admin@x.com', password: PASSWORD, totp: code }, {})),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }
  });

  test('login rejects disabled user', async () => {
    const user = await createUser();
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);
    await expect(
      auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {}),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect((await auditRows()).at(-1)).toMatchObject({ user_id: user.id, result: 'denied', detail: { reason: 'disabled' } });
  });

  async function failureCounts(userId: string): Promise<{ failed_password_count: number; failed_totp_count: number }> {
    const { rows } = await db.pool.query(
      'SELECT failed_password_count, failed_totp_count FROM users WHERE id = $1',
      [userId],
    );
    return rows[0];
  }

  for (const [label, column] of [
    ['TOTP', 'totp_secret_enc'],
    ['password', 'password_hash'],
  ] as const) {
    test(`login rejects a user whose ${label} is pending without counting a failure`, async () => {
      const user = await createUser();
      const code = totpCode(user.secret);
      await db.pool.query(`UPDATE users SET ${column} = NULL WHERE id = $1`, [user.id]);
      for (const input of [
        { email: 'admin@x.com', password: PASSWORD, totp: code },
        { email: 'admin@x.com', password: `${PASSWORD}!`, totp: wrongTotpCode(user.secret) },
      ]) {
        await expect(auth.login(input, META)).rejects.toMatchObject({ name: 'AuthError', code: 'INVALID_CREDENTIALS' });
      }

      expect((await auditRows()).map((r) => [r.user_id, r.action, r.result, r.detail])).toEqual([
        [user.id, 'login', 'denied', { reason: 'credential_pending' }],
        [user.id, 'login', 'denied', { reason: 'credential_pending' }],
      ]);
      expect(await failureCounts(user.id)).toEqual({ failed_password_count: 0, failed_totp_count: 0 });
      expect(await db.pool.query('SELECT 1 FROM refresh_tokens')).toMatchObject({ rowCount: 0 });
    });
  }

  test('refresh rotates token and keeps absolute expiry', async () => {
    const user = await createUser('dev@x.com', 'developer');
    const p1 = await auth.login({ email: 'dev@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    const p2 = await auth.refresh(p1.refreshToken, META);

    expect(p2.refreshToken).not.toBe(p1.refreshToken);
    expect(p2.refreshExpiresAt).toBe(p1.refreshExpiresAt);
    expect(await auth.authenticate(p2.accessToken)).toEqual({ userId: user.id, role: 'developer', sessionEpoch: 0 });
    const { rows } = await db.pool.query('SELECT DISTINCT family_id, expires_at FROM refresh_tokens');
    expect(rows).toHaveLength(1);

    const p3 = await auth.refresh(p2.refreshToken, {});
    expect(p3.refreshExpiresAt).toBe(p1.refreshExpiresAt);
    expect((await auditRows()).filter((r) => r.action === 'refresh').map((r) => [r.user_id, r.result])).toEqual([
      [user.id, 'ok'],
      [user.id, 'ok'],
    ]);
  });

  test('refresh token reuse revokes the whole family', async () => {
    const user = await createUser();
    const p1 = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    const p2 = await auth.refresh(p1.refreshToken, {});
    await expect(auth.refresh(p1.refreshToken, {})).rejects.toMatchObject({ code: 'REFRESH_REUSED' });
    await expect(auth.refresh(p2.refreshToken, {})).rejects.toMatchObject({ code: 'REFRESH_REUSED' });
    expect(await db.pool.query('SELECT 1 FROM refresh_tokens WHERE revoked_at IS NULL')).toMatchObject({ rowCount: 0 });

    await resetTotpStep(user.id);
    const other = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    await expect(auth.refresh(other.refreshToken, {})).resolves.toMatchObject({ refreshExpiresAt: other.refreshExpiresAt });
  });

  test('concurrent refreshes of one token: one rotates, the other is treated as reuse', async () => {
    const user = await createUser();
    const p1 = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    const results = await Promise.allSettled([auth.refresh(p1.refreshToken, {}), auth.refresh(p1.refreshToken, {})]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'REFRESH_REUSED' });
    expect(await db.pool.query('SELECT 1 FROM refresh_tokens')).toMatchObject({ rowCount: 2 });
  });

  async function waitForLockWaiters(n: number): Promise<void> {
    for (let i = 0; i < 400; i++) {
      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows[0]!.n >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`timed out waiting for ${n} lock waiters`);
  }

  // Holds the row lock on `token` so `first` is parked mid-rotation; `second` is started only
  // once `first` waits, then both are released together.
  async function raceBehindRowLock<A, B>(
    token: string,
    first: () => Promise<A>,
    second: () => Promise<B>,
  ): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const blocker = await db.pool.connect();
    let open = false;
    try {
      await blocker.query('BEGIN');
      open = true;
      await blocker.query('SELECT 1 FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE', [
        createHash('sha256').update(token).digest(),
      ]);
      const a = Promise.allSettled([first()]);
      await waitForLockWaiters(1);
      const b = Promise.allSettled([second()]);
      await waitForLockWaiters(2);
      await blocker.query('COMMIT');
      open = false;
      const [[ra], [rb]] = await Promise.all([a, b]);
      return [ra!, rb!];
    } finally {
      if (open) await blocker.query('ROLLBACK');
      blocker.release();
    }
  }

  async function liveTokens(where: string, param: string): Promise<number> {
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM refresh_tokens WHERE ${where} = $1 AND revoked_at IS NULL`,
      [param],
    );
    return rows[0]!.n;
  }

  async function familyOf(token: string): Promise<string> {
    const { rows } = await db.pool.query<{ family_id: string }>(
      'SELECT family_id FROM refresh_tokens WHERE token_hash = $1',
      [createHash('sha256').update(token).digest()],
    );
    return rows[0]!.family_id;
  }

  test('reuse detection revokes a token minted by a concurrent rotation of the same family', async () => {
    const user = await createUser();
    const p1 = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    const p2 = await auth.refresh(p1.refreshToken, {});
    const familyId = await familyOf(p1.refreshToken);

    const [rotation, reuse] = await raceBehindRowLock(
      p2.refreshToken,
      () => auth.refresh(p2.refreshToken, {}),
      () => auth.refresh(p1.refreshToken, {}),
    );

    expect(rotation.status).toBe('fulfilled');
    expect(reuse).toMatchObject({ status: 'rejected', reason: { code: 'REFRESH_REUSED' } });
    expect(await liveTokens('family_id', familyId)).toBe(0);
    const p3 = (rotation as PromiseFulfilledResult<Awaited<ReturnType<AuthService['refresh']>>>).value;
    await expect(auth.refresh(p3.refreshToken, {})).rejects.toMatchObject({ code: 'REFRESH_REUSED' });
  });

  test('logout revokes a token minted by a concurrent refresh of the same family', async () => {
    const user = await createUser();
    const p1 = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    const familyId = await familyOf(p1.refreshToken);

    const [rotation, logout] = await raceBehindRowLock(
      p1.refreshToken,
      () => auth.refresh(p1.refreshToken, {}),
      () => auth.logout(p1.refreshToken, {}),
    );

    expect(rotation.status).toBe('fulfilled');
    expect(logout.status).toBe('fulfilled');
    expect(await liveTokens('family_id', familyId)).toBe(0);
    const p2 = (rotation as PromiseFulfilledResult<Awaited<ReturnType<AuthService['refresh']>>>).value;
    await expect(auth.refresh(p2.refreshToken, {})).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  test('revokeAllSessions revokes a token minted by a concurrent refresh', async () => {
    const user = await createUser();
    const p1 = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});

    const [rotation, revoked] = await raceBehindRowLock(
      p1.refreshToken,
      () => auth.refresh(p1.refreshToken, {}),
      () => auth.revokeAllSessions(user.id),
    );

    expect(rotation.status).toBe('fulfilled');
    expect(revoked).toEqual({ status: 'fulfilled', value: { revoked: 1, editSessionsRevoked: 0 } });
    expect(await liveTokens('user_id', user.id)).toBe(0);
  });

  test('refresh fails after absolute expiry', async () => {
    const user = await createUser();
    const p1 = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    await db.pool.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second'`);
    await expect(auth.refresh(p1.refreshToken, {})).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  test('refresh rejects unknown token with INVALID_TOKEN', async () => {
    await expect(auth.refresh(randomBytes(32).toString('base64url'), {})).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
    expect((await auditRows()).at(-1)).toMatchObject({ action: 'refresh', result: 'denied', detail: { reason: 'invalid' } });
  });

  test('authenticate rejects token of user disabled after issue', async () => {
    const user = await createUser();
    const pair = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);
    await expect(auth.authenticate(pair.accessToken)).rejects.toMatchObject({ code: 'USER_DISABLED' });
    await expect(auth.refresh(pair.refreshToken, {})).rejects.toMatchObject({ code: 'USER_DISABLED' });
  });

  test('authenticate uses the current role and rejects tokens of deleted users', async () => {
    const user = await createUser();
    const pair = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    await db.pool.query(`UPDATE users SET role = 'developer' WHERE id = $1`, [user.id]);
    expect(await auth.authenticate(pair.accessToken)).toMatchObject({ userId: user.id, role: 'developer' });
    await db.pool.query('DELETE FROM users WHERE id = $1', [user.id]);
    await expect(auth.authenticate(pair.accessToken)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    await expect(auth.authenticate('not-a-jwt')).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  test('logout revokes the whole family', async () => {
    const user = await createUser();
    const p1 = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    const p2 = await auth.refresh(p1.refreshToken, {});
    await auth.logout(p2.refreshToken, META);
    await expect(auth.refresh(p2.refreshToken, {})).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    await auth.logout(randomBytes(32).toString('base64url'), META);
    expect((await auditRows()).filter((r) => r.action === 'logout')).toEqual([
      { user_id: user.id, action: 'logout', result: 'ok', ip: META.ip, client: META.client, detail: {} },
    ]);
  });

  test('revokeAllSessions revokes every live session of the user', async () => {
    const user = await createUser();
    const other = await createUser('dev@x.com', 'developer');
    const a = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    await auth.refresh(a.refreshToken, {});
    await resetTotpStep(user.id);
    const b = await auth.login({ email: 'admin@x.com', password: PASSWORD, totp: totpCode(user.secret) }, {});
    const c = await auth.login({ email: 'dev@x.com', password: PASSWORD, totp: totpCode(other.secret) }, {});

    expect(await auth.revokeAllSessions(user.id)).toEqual({ revoked: 2, editSessionsRevoked: 0 });
    await expect(auth.refresh(b.refreshToken, {})).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    await expect(auth.refresh(c.refreshToken, {})).resolves.toBeDefined();
    expect(await auth.revokeAllSessions(user.id)).toEqual({ revoked: 0, editSessionsRevoked: 0 });
  });

  test('audit records failed login without password in detail', async () => {
    const user = await createUser();
    const attempted = 'hunter2-but-much-longer';
    await expect(
      auth.login({ email: 'admin@x.com', password: attempted, totp: totpCode(user.secret) }, META),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: user.id,
      action: 'login',
      result: 'denied',
      ip: META.ip,
      client: META.client,
      detail: { reason: 'bad_password' },
    });
    expect(rows[0]!.detail).toEqual({ reason: 'bad_password' });

    await expect(
      auth.login({ email: attempted, password: attempted, totp: totpCode(user.secret) }, META),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect((await auditRows()).at(-1)).toMatchObject({ user_id: null, detail: { reason: 'unknown_email' } });
    expect((await auditRows()).at(-1)!.detail).toEqual({ reason: 'unknown_email' });

    const { rows: raw } = await db.pool.query('SELECT detail::text AS text FROM audit_log');
    for (const r of raw) {
      expect(r.text).not.toContain(attempted);
      expect(r.text).not.toContain(PASSWORD);
      expect(r.text).not.toContain('admin@x.com');
    }
  });

  test('totp secret is not stored in plaintext', async () => {
    const user = await createUser();
    const { rows } = await db.pool.query('SELECT totp_secret_enc FROM users WHERE id = $1', [user.id]);
    const stored = rows[0].totp_secret_enc as Buffer;
    expect(stored.includes(Buffer.from(user.secret, 'utf8'))).toBe(false);
    expect(stored.includes(Buffer.from(Secret.fromBase32(user.secret).bytes))).toBe(false);
    expect(stored.toString('latin1')).not.toContain(user.secret);
  });
});
