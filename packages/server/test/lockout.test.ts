import type { LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { verifyPassword } from '../src/auth/password.js';
import { withTx } from '../src/db/pool.js';
import { createTestApp, passwordHashOf, totpCode, waitForLockWait, type TestApp, type TestUser } from './helpers/app.js';

vi.mock('../src/auth/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/password.js')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});

const LINK_PREFIX = 'http://localhost:8080/links/';

function wrongTotpCode(secret: string): string {
  const now = Date.now();
  const valid = new Set([-2, -1, 0, 1, 2].map((d) => totpCode(secret, now + d * 30_000)));
  for (let i = 0; ; i++) {
    const candidate = String(i).padStart(6, '0');
    if (!valid.has(candidate)) return candidate;
  }
}

interface LockRow {
  failed_password_count: number;
  failed_totp_count: number;
  locked_at: Date | null;
  unlock_until: Date | null;
  last_unlock_mail_at: Date | null;
}

// Each test runs up to 20 scrypt logins in sequence; the 5 s default is too tight on a loaded machine.
describe('account lockout', { timeout: 30_000 }, () => {
  let t: TestApp;
  let user: TestUser;

  beforeEach(async () => {
    t = await createTestApp();
    user = await t.createUser('developer');
    vi.mocked(verifyPassword).mockReset();
  });

  afterEach(async () => {
    await t.drop();
  });

  const login = (
    u: { email: string; password: string },
    totp: string,
    opts: { password?: string; remoteAddress?: string } = {},
  ) =>
    t.app.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress: opts.remoteAddress,
      payload: { email: u.email, password: opts.password ?? u.password, totp },
    });

  const wrongOtp = (opts: { remoteAddress?: string } = {}) => login(user, wrongTotpCode(user.totpSecret), opts);
  const wrongPassword = () => login(user, totpCode(user.totpSecret), { password: `${user.password}!` });

  async function lockRow(id = user.id): Promise<LockRow> {
    const { rows } = await t.deps.pool.query<LockRow>(
      `SELECT failed_password_count, failed_totp_count, locked_at, unlock_until, last_unlock_mail_at
         FROM users WHERE id = $1`,
      [id],
    );
    return rows[0]!;
  }

  async function audits(action: string): Promise<Array<{ user_id: string | null; result: string; ip: string | null; detail: Record<string, unknown> }>> {
    const { rows } = await t.deps.pool.query(
      'SELECT user_id, result, ip, detail FROM audit_log WHERE action = $1 ORDER BY id',
      [action],
    );
    return rows;
  }

  async function sentMail(): Promise<TestApp['mail']['sent']> {
    await t.deps.mail.idle();
    return t.mail.sent;
  }

  const tokenOf = (text: string): string => {
    const match = /\/links\/([A-Za-z0-9_-]+)/.exec(text);
    if (!match) throw new Error('no link in mail');
    return match[1]!;
  };

  async function lockByOtp(): Promise<void> {
    for (let i = 0; i < 5; i++) expect((await wrongOtp()).json()).toEqual({ error: 'INVALID_CREDENTIALS' });
  }

  const openWindow = (id = user.id) => withTx(t.deps.pool, (c) => t.deps.lockout.openWindow(c, id));

  // A successful login consumes the TOTP step; reset it so the same 30s code can log in again.
  const resetTotpStep = () => t.deps.pool.query('UPDATE users SET totp_last_step = 0 WHERE id = $1', [user.id]);

  test('four wrong OTP codes do not lock, the fifth locks and mails one unlock link', async () => {
    for (let i = 1; i <= 4; i++) {
      expect((await wrongOtp()).statusCode).toBe(401);
      expect(await lockRow()).toMatchObject({ failed_password_count: i, failed_totp_count: i, locked_at: null });
    }
    expect(await audits('account.lock')).toEqual([]);
    expect(await sentMail()).toEqual([]);

    const fifth = await wrongOtp();
    expect(fifth.statusCode).toBe(401);
    expect(fifth.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect(await lockRow()).toMatchObject({ failed_totp_count: 5, locked_at: expect.any(Date), unlock_until: null });
    expect(await audits('account.lock')).toEqual([
      { user_id: user.id, result: 'ok', ip: '127.0.0.1', detail: { kind: 'totp', failedCount: 5 } },
    ]);

    const mail = await sentMail();
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toBe(user.email);
    expect(mail[0]!.text).toContain(LINK_PREFIX);
    expect(mail[0]!.text).not.toContain('otpauth');
    expect(mail[0]!.text).not.toContain(user.totpSecret);
    expect(await t.deps.links.findActive(tokenOf(mail[0]!.text))).toMatchObject({ userId: user.id, purpose: 'unlock' });
    expect(await audits('link.issue')).toEqual([
      { user_id: null, result: 'ok', ip: null, detail: { purpose: 'unlock', targetUserId: user.id } },
    ]);
    expect(await audits('mail.send')).toEqual([
      { user_id: null, result: 'ok', ip: null, detail: { purpose: 'unlock', targetUserId: user.id } },
    ]);

    const { rows } = await t.deps.pool.query<{ text: string }>('SELECT detail::text AS text FROM audit_log');
    for (const r of rows) expect(r.text).not.toContain(tokenOf(mail[0]!.text));
  });

  test('nineteen wrong passwords do not lock, the twentieth locks', async () => {
    for (let i = 1; i <= 19; i++) expect((await wrongPassword()).json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect(await lockRow()).toMatchObject({ failed_password_count: 19, failed_totp_count: 0, locked_at: null });
    expect(await audits('account.lock')).toEqual([]);

    expect((await wrongPassword()).json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect(await lockRow()).toMatchObject({ failed_password_count: 20, locked_at: expect.any(Date) });
    expect((await audits('account.lock')).map((r) => r.detail)).toEqual([{ kind: 'password', failedCount: 20 }]);
    expect(await sentMail()).toHaveLength(1);
  });

  test('a locked account rejects correct credentials with ACCOUNT_LOCKED and does not verify the password', async () => {
    await lockByOtp();
    const storedHash = await passwordHashOf(t, user.id);
    const verify = vi.mocked(verifyPassword);
    verify.mockClear();

    const correct = await login(user, totpCode(user.totpSecret));
    expect(correct.statusCode).toBe(401);
    expect(correct.json()).toEqual({ error: 'ACCOUNT_LOCKED' });
    const wrong = await login(user, totpCode(user.totpSecret), { password: 'not the password at all' });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: 'ACCOUNT_LOCKED' });

    expect(verify).toHaveBeenCalledTimes(2);
    for (const call of verify.mock.calls) expect(call[1]).not.toBe(storedHash);
    expect((await audits('login')).slice(-2).map((r) => r.detail)).toEqual([{ reason: 'locked' }, { reason: 'locked' }]);
    expect(await lockRow()).toMatchObject({ failed_password_count: 5, failed_totp_count: 5 });
    expect(await t.deps.pool.query('SELECT 1 FROM refresh_tokens')).toMatchObject({ rowCount: 0 });
  });

  test('failures from different IPs count toward the same account', async () => {
    for (let i = 1; i <= 5; i++) await wrongOtp({ remoteAddress: `203.0.113.${i}` });
    expect((await audits('login')).map((r) => r.ip)).toEqual([1, 2, 3, 4, 5].map((i) => `203.0.113.${i}`));
    expect(await audits('account.lock')).toHaveLength(1);
    expect((await login(user, totpCode(user.totpSecret), { remoteAddress: '198.51.100.9' })).json()).toEqual({
      error: 'ACCOUNT_LOCKED',
    });
  });

  test('unknown email, disabled and pending accounts never increment counters', async () => {
    const disabled = await t.createUser('developer');
    await t.deps.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [disabled.id]);
    const pending = await t.createUser('developer');
    await t.deps.pool.query('UPDATE users SET totp_secret_enc = NULL WHERE id = $1', [pending.id]);
    const unknown = { email: 'nobody@test.local', password: user.password };

    for (const target of [unknown, disabled, pending]) {
      for (let i = 0; i < 6; i++) {
        const res = await login(target, i % 2 === 0 ? wrongTotpCode(user.totpSecret) : '000000', {
          password: i < 3 ? target.password : 'not the password at all',
        });
        expect(res.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
      }
    }

    const { rows } = await t.deps.pool.query(
      'SELECT failed_password_count, failed_totp_count, locked_at FROM users WHERE id = ANY($1)',
      [[user.id, disabled.id, pending.id]],
    );
    expect(rows).toEqual(Array(3).fill({ failed_password_count: 0, failed_totp_count: 0, locked_at: null }));
    expect(await audits('account.lock')).toEqual([]);
    expect(await sentMail()).toEqual([]);
  });

  test('a disabled account checks its own hash once, and only the audit row tells a wrong password', async () => {
    const storedHash = await passwordHashOf(t, user.id);
    await t.deps.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);

    const wrong = await wrongPassword();
    const right = await login(user, totpCode(user.totpSecret));

    for (const res of [wrong, right]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    }
    expect(vi.mocked(verifyPassword).mock.calls).toEqual([
      [`${user.password}!`, storedHash],
      [user.password, storedHash],
    ]);
    expect((await audits('login')).map((r) => r.detail)).toEqual([{ reason: 'bad_password' }, { reason: 'disabled' }]);
    expect(await lockRow()).toMatchObject({ failed_password_count: 0, failed_totp_count: 0, locked_at: null });
  });

  test('a user who is both disabled and pending is denied as disabled', async () => {
    await t.deps.pool.query('UPDATE users SET disabled_at = now(), password_hash = NULL WHERE id = $1', [user.id]);
    expect((await login(user, totpCode(user.totpSecret))).json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect((await audits('login')).map((r) => r.detail)).toEqual([{ reason: 'disabled' }]);
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(1);
  });

  test('replaying the last accepted OTP code does not count as a failure', async () => {
    const code = totpCode(user.totpSecret);
    expect((await login(user, code)).statusCode).toBe(200);
    for (let i = 0; i < 6; i++) expect((await login(user, code)).json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect((await audits('login')).at(-1)!.detail).toEqual({ reason: 'totp_replay' });
    expect(await lockRow()).toMatchObject({ failed_password_count: 0, failed_totp_count: 0, locked_at: null });
  });

  test('a correct password with a wrong OTP counts as both failures, and success resets both', async () => {
    await wrongPassword();
    await wrongPassword();
    await wrongOtp();
    expect(await lockRow()).toMatchObject({ failed_password_count: 3, failed_totp_count: 1 });
    expect((await login(user, totpCode(user.totpSecret))).statusCode).toBe(200);
    expect(await lockRow()).toMatchObject({ failed_password_count: 0, failed_totp_count: 0 });
  });

  test('a wrong OTP that is the twentieth failure locks by the password limit', async () => {
    await t.deps.pool.query('UPDATE users SET failed_password_count = 18 WHERE id = $1', [user.id]);
    await wrongOtp();
    expect(await lockRow()).toMatchObject({ failed_password_count: 19, failed_totp_count: 1, locked_at: null });
    expect((await wrongOtp()).json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect(await lockRow()).toMatchObject({ failed_password_count: 20, failed_totp_count: 2, locked_at: expect.any(Date) });
    expect((await audits('account.lock')).map((r) => r.detail)).toEqual([{ kind: 'password', failedCount: 20 }]);
    expect(await sentMail()).toHaveLength(1);
  });

  // Every place the right one can have among the twenty tries before the lock, and none of them right.
  test('twenty different passwords and one more get the same answers wherever the right one is', async () => {
    // scrypt would take most of the time of these 441 logins, and its result is all that matters here.
    vi.mocked(verifyPassword).mockImplementation(async (password) => password === user.password);
    const expected = [...Array(20).fill('INVALID_CREDENTIALS'), 'ACCOUNT_LOCKED'];
    for (let right = 0; right <= 20; right++) {
      await t.deps.pool.query(
        'UPDATE users SET failed_password_count = 0, failed_totp_count = 0, locked_at = NULL WHERE id = $1',
        [user.id],
      );
      const answers: string[] = [];
      for (let i = 1; i <= 21; i++) {
        const password = i === right ? user.password : `candidate ${i}`;
        answers.push((await login(user, wrongTotpCode(user.totpSecret), { password })).json().error);
      }
      expect(answers, `right password at ${right}`).toEqual(expected);
    }
  });

  test('locked attempts resend the unlock mail only after 15 minutes and supersede the old link', async () => {
    await lockByOtp();
    const first = await sentMail();
    expect(first).toHaveLength(1);
    const firstToken = tokenOf(first[0]!.text);

    expect((await login(user, totpCode(user.totpSecret))).json()).toEqual({ error: 'ACCOUNT_LOCKED' });
    expect(await sentMail()).toHaveLength(1);

    await t.deps.pool.query(
      `UPDATE users SET last_unlock_mail_at = now() - interval '16 minutes' WHERE id = $1`,
      [user.id],
    );
    expect((await login(user, totpCode(user.totpSecret))).json()).toEqual({ error: 'ACCOUNT_LOCKED' });
    const mail = await sentMail();
    expect(mail).toHaveLength(2);
    expect(mail[1]!.to).toBe(user.email);
    const secondToken = tokenOf(mail[1]!.text);
    expect(secondToken).not.toBe(firstToken);
    expect(await t.deps.links.findActive(firstToken)).toBeUndefined();
    expect(await t.deps.links.findActive(secondToken)).toMatchObject({ userId: user.id, purpose: 'unlock' });
    expect((await audits('link.invalidate')).map((r) => r.detail)).toEqual([
      { purpose: 'unlock', reason: 'superseded', targetUserId: user.id },
    ]);

    expect((await login(user, totpCode(user.totpSecret))).json()).toEqual({ error: 'ACCOUNT_LOCKED' });
    expect(await sentMail()).toHaveLength(2);
  });

  test('an open window allows login, success clears the lock and counters', async () => {
    await lockByOtp();
    expect(await openWindow()).toBe(true);
    expect(await lockRow()).toMatchObject({
      failed_password_count: 0,
      failed_totp_count: 0,
      locked_at: expect.any(Date),
      unlock_until: expect.any(Date),
    });
    const row = await lockRow();
    const windowMin = (row.unlock_until!.getTime() - Date.now()) / 60_000;
    expect(windowMin).toBeGreaterThan(14);
    expect(windowMin).toBeLessThanOrEqual(15.1);
    expect(await audits('account.unlock')).toEqual([{ user_id: user.id, result: 'ok', ip: null, detail: { via: 'email' } }]);
    expect(await t.deps.userService.get(user.id)).toMatchObject({ state: 'active', lockedAt: expect.any(String) });
    expect(await openWindow()).toBe(false);

    const res = await login(user, totpCode(user.totpSecret));
    expect(res.statusCode).toBe(200);
    expect(await lockRow()).toMatchObject({
      failed_password_count: 0,
      failed_totp_count: 0,
      locked_at: null,
      unlock_until: null,
    });
    expect(await t.deps.userService.get(user.id)).toMatchObject({ state: 'active', lockedAt: null });
    expect(await openWindow()).toBe(false);
    expect(await audits('account.unlock')).toHaveLength(1);
  });

  test('an expired window locks again', async () => {
    await lockByOtp();
    expect(await openWindow()).toBe(true);
    await t.deps.pool.query(`UPDATE users SET unlock_until = now() - interval '1 second' WHERE id = $1`, [user.id]);

    expect((await login(user, totpCode(user.totpSecret))).json()).toEqual({ error: 'ACCOUNT_LOCKED' });
    expect(await t.deps.userService.get(user.id)).toMatchObject({ state: 'locked' });

    expect(await t.deps.lockout.sweepExpiredWindows()).toBe(1);
    expect(await lockRow()).toMatchObject({ locked_at: expect.any(Date), unlock_until: null });
    expect(await audits('account.relock')).toEqual([
      { user_id: user.id, result: 'ok', ip: null, detail: { reason: 'window_expired' } },
    ]);
    expect(await t.deps.lockout.sweepExpiredWindows()).toBe(0);
    expect(await audits('account.relock')).toHaveLength(1);
  });

  test('the sweeper leaves open windows and unlocked accounts alone', async () => {
    const other = await t.createUser('developer');
    await lockByOtp();
    expect(await openWindow()).toBe(true);
    await t.deps.pool.query(`UPDATE users SET unlock_until = now() - interval '1 second' WHERE id = $1`, [other.id]);
    expect(await t.deps.lockout.sweepExpiredWindows()).toBe(0);
    expect(await lockRow()).toMatchObject({ unlock_until: expect.any(Date) });
  });

  test('reaching the threshold inside an open window relocks', async () => {
    await lockByOtp();
    expect(await openWindow()).toBe(true);
    await lockByOtp();
    expect(await lockRow()).toMatchObject({ failed_totp_count: 5, locked_at: expect.any(Date), unlock_until: null });
    expect(await audits('account.relock')).toEqual([
      { user_id: user.id, result: 'ok', ip: '127.0.0.1', detail: { reason: 'failures' } },
    ]);
    expect(await audits('account.lock')).toHaveLength(1);
    expect((await login(user, totpCode(user.totpSecret))).json()).toEqual({ error: 'ACCOUNT_LOCKED' });
    expect(await sentMail()).toHaveLength(1);

    await t.deps.pool.query(
      `UPDATE users SET last_unlock_mail_at = now() - interval '16 minutes' WHERE id = $1`,
      [user.id],
    );
    expect(await openWindow()).toBe(true);
    await lockByOtp();
    expect(await audits('account.relock')).toHaveLength(2);
    const mail = await sentMail();
    expect(mail).toHaveLength(2);
    expect(await t.deps.links.findActive(tokenOf(mail[1]!.text))).toMatchObject({ purpose: 'unlock' });
  });

  test('concurrent wrong attempts lock exactly once', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => wrongOtp()));
    for (const res of results) expect(res.statusCode).toBe(401);
    expect(await audits('account.lock')).toHaveLength(1);
    expect(await sentMail()).toHaveLength(1);
    expect(await audits('link.issue')).toHaveLength(1);
    expect(await lockRow()).toMatchObject({ failed_totp_count: 5, locked_at: expect.any(Date), unlock_until: null });
  });

  // `change` commits while the login, which already read and verified the old row, waits on the
  // users row in the statement containing `waitOn`.
  async function raceLogin(
    target: TestUser,
    change: string,
    waitOn: string,
    attempt: () => Promise<LightMyRequestResponse>,
  ): Promise<LightMyRequestResponse> {
    const hold = await t.deps.pool.connect();
    let pending: Promise<LightMyRequestResponse> | undefined;
    try {
      await hold.query('BEGIN');
      await hold.query(`UPDATE users SET ${change} WHERE id = $1`, [target.id]);
      pending = attempt();
      await waitForLockWait(t, waitOn);
      await hold.query('COMMIT');
    } finally {
      hold.release();
    }
    return pending!;
  }

  test('a login that verified its credentials before a lock, disable or reset committed is refused by what changed', async () => {
    const cases = [
      { change: 'locked_at = now()', error: 'ACCOUNT_LOCKED', reason: 'locked' },
      { change: 'disabled_at = now()', error: 'INVALID_CREDENTIALS', reason: 'disabled' },
      { change: 'totp_secret_enc = NULL, failed_totp_count = 0', error: 'INVALID_CREDENTIALS', reason: 'credential_changed' },
      { change: 'password_hash = NULL', error: 'INVALID_CREDENTIALS', reason: 'credential_changed' },
    ];
    for (const c of cases) {
      const target = await t.createUser('developer');
      const res = await raceLogin(target, c.change, 'SET totp_last_step = $2', () =>
        login(target, totpCode(target.totpSecret)),
      );
      expect(res.statusCode, c.change).toBe(401);
      expect(res.json(), c.change).toEqual({ error: c.error });
      const { rows } = await t.deps.pool.query(
        `SELECT result, detail FROM audit_log WHERE action = 'login' AND user_id = $1 ORDER BY id`,
        [target.id],
      );
      expect(rows, c.change).toEqual([{ result: 'denied', detail: { reason: c.reason } }]);
      const tokens = await t.deps.pool.query('SELECT 1 FROM refresh_tokens WHERE user_id = $1', [target.id]);
      expect(tokens.rowCount, c.change).toBe(0);
    }
  });

  test('a failure whose credentials were reset to pending before it was counted does not count', async () => {
    const otpUser = await t.createUser('developer');
    await t.deps.pool.query('UPDATE users SET failed_totp_count = 4 WHERE id = $1', [otpUser.id]);
    const otp = await raceLogin(otpUser, 'totp_secret_enc = NULL', 'in_window FROM users', () =>
      login(otpUser, wrongTotpCode(otpUser.totpSecret)),
    );
    const pwUser = await t.createUser('developer');
    await t.deps.pool.query('UPDATE users SET failed_password_count = 19 WHERE id = $1', [pwUser.id]);
    const pw = await raceLogin(pwUser, 'password_hash = NULL', 'in_window FROM users', () =>
      login(pwUser, totpCode(pwUser.totpSecret), { password: `${pwUser.password}!` }),
    );

    for (const res of [otp, pw]) expect(res.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect(await lockRow(otpUser.id)).toMatchObject({ failed_totp_count: 4, locked_at: null });
    expect(await lockRow(pwUser.id)).toMatchObject({ failed_password_count: 19, locked_at: null });
    expect(await audits('account.lock')).toEqual([]);
    expect(await sentMail()).toEqual([]);
  });

  // `queue` starts callers that then wait for the users row. Meanwhile one transaction has changed the row,
  // and another holds the lock that an insert referencing the user takes (a new token or session) and keeps it.
  async function besideAnInsert<T>(queue: () => Promise<Promise<T>[]>, id = user.id): Promise<PromiseSettledResult<T>[]> {
    const insert = await t.deps.pool.connect();
    const change = await t.deps.pool.connect();
    try {
      await insert.query('BEGIN');
      await insert.query('SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE', [id]);
      await change.query('BEGIN');
      await change.query('UPDATE users SET email = email WHERE id = $1', [id]);
      const callers = await queue();
      await change.query('COMMIT');
      return await Promise.allSettled(callers);
    } finally {
      await insert.query('ROLLBACK');
      insert.release();
      change.release();
    }
  }

  test('failures that wait together are all counted while a session of the user inserts a row', async () => {
    const results = await besideAnInsert(async () => {
      const logins = Array.from({ length: 6 }, () => wrongPassword());
      await waitForLockWait(t, 'users', 6);
      return logins;
    });
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value.statusCode : 'rejected'))).toEqual(Array(6).fill(401));
    expect(await lockRow()).toMatchObject({ failed_password_count: 6, failed_totp_count: 0, locked_at: null });
    expect((await audits('login')).map((r) => r.detail)).toEqual(Array(6).fill({ reason: 'bad_password' }));
  });

  test('an unlock succeeds while failures wait for the same account', async () => {
    const hash = await passwordHashOf(t, user.id);
    const results = await besideAnInsert<unknown>(async () => {
      const unlock = withTx(t.deps.pool, (c) => t.deps.lockout.unlock(c, user.id, 'admin', { userId: user.id }));
      await waitForLockWait(t, 'users');
      const failures = Array.from({ length: 5 }, () => t.deps.lockout.recordFailure(user.id, hash, 'password', {}));
      await waitForLockWait(t, 'users', 6);
      return [unlock, ...failures];
    });
    expect(results).toEqual([false, ...Array(5).fill(undefined)].map((value) => ({ status: 'fulfilled', value })));
    expect(await lockRow()).toMatchObject({ failed_password_count: 5 });
  });

  test('reset-admin succeeds while failed logins of the old password wait, and none of them counts', async () => {
    const admin = await t.createUser('admin');
    const results = await besideAnInsert<unknown>(async () => {
      const reset = t.deps.userService.resetAdmin(admin.id, 'another long password', { links: t.deps.links, auth: t.deps.authService });
      await waitForLockWait(t, 'users');
      const failures = [
        ...Array.from({ length: 3 }, () => login(admin, totpCode(admin.totpSecret), { password: `${admin.password}!` })),
        ...Array.from({ length: 2 }, () => login(admin, wrongTotpCode(admin.totpSecret))),
      ];
      await waitForLockWait(t, 'users', 6);
      return [reset, ...failures];
    }, admin.id);
    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { totpUri: expect.any(String) } });
    expect(results.slice(1)).toMatchObject(Array(5).fill({ status: 'fulfilled', value: { statusCode: 401 } }));
    expect(await lockRow(admin.id)).toMatchObject({ failed_password_count: 0, failed_totp_count: 0, locked_at: null });
    expect((await audits('login')).map((r) => r.result)).toEqual(Array(5).fill('denied'));
  });

  test('the sweeper closes a window while links are issued for the same account', async () => {
    await lockByOtp();
    expect(await openWindow()).toBe(true);
    await t.deps.pool.query(`UPDATE users SET unlock_until = now() - interval '1 second' WHERE id = $1`, [user.id]);
    const results = await besideAnInsert<unknown>(async () => {
      const sweep = t.deps.lockout.sweepExpiredWindows();
      await waitForLockWait(t, 'users');
      const links = Array.from({ length: 5 }, () => withTx(t.deps.pool, (c) => t.deps.links.issue(c, user.id, 'unlock', {})));
      await waitForLockWait(t, 'users', 6);
      return [sweep, ...links];
    });
    expect(results.map((r) => r.status)).toEqual(Array(6).fill('fulfilled'));
    expect(results[0]).toMatchObject({ value: 1 });
  });

  test('locking does not revoke existing sessions', async () => {
    const pair = await t.loginAs(user);
    await lockByOtp();
    const res = await t.app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: pair.refreshToken } });
    expect(res.statusCode).toBe(200);
  });

  test('admin unlock clears the lock, window and counters, also when not locked', async () => {
    const admin = await t.createUser('admin');
    const actor = { userId: admin.id, ip: '10.0.0.9' };
    const unlock = (id = user.id) => withTx(t.deps.pool, (c) => t.deps.lockout.unlock(c, id, 'admin', actor));
    for (let i = 0; i < 4; i++) await wrongOtp();
    expect(await lockRow()).toMatchObject({ failed_totp_count: 4, locked_at: null });
    expect(await unlock()).toBe(false);
    expect(await lockRow()).toMatchObject({ failed_password_count: 0, failed_totp_count: 0, locked_at: null });

    await lockByOtp();
    const mail = await sentMail();
    expect(mail).toHaveLength(1);
    expect(await unlock()).toBe(true);
    expect(await lockRow()).toMatchObject({
      failed_password_count: 0,
      failed_totp_count: 0,
      locked_at: null,
      unlock_until: null,
    });
    expect(await t.deps.links.findActive(tokenOf(mail[0]!.text))).toBeUndefined();
    const detail = { via: 'admin', targetUserId: user.id };
    expect(await audits('account.unlock')).toEqual([
      { user_id: admin.id, result: 'ok', ip: '10.0.0.9', detail },
      { user_id: admin.id, result: 'ok', ip: '10.0.0.9', detail },
    ]);
    expect(await audits('link.invalidate')).toEqual([
      {
        user_id: admin.id,
        result: 'ok',
        ip: '10.0.0.9',
        detail: { purpose: 'unlock', reason: 'superseded', targetUserId: user.id },
      },
    ]);
    await resetTotpStep();
    expect((await login(user, totpCode(user.totpSecret))).statusCode).toBe(200);
  });
});
