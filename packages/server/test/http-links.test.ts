import { randomBytes } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { withTx } from '../src/db/pool.js';
import { redactUrl } from '../src/http/app.js';
import { escapeHtml, html } from '../src/http/pages/html.js';
import type { LinkPurpose } from '../src/links/link-service.js';
import { credentialChangedMail } from '../src/mail/templates.js';
import { createTestApp, TEST_PASSWORD, totpCode, waitForLockWait, type TestApp, type TestUser } from './helpers/app.js';

const LINK_HEADERS = {
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const NEW_PASSWORD = 'a brand new passphrase';
const tokenOf = (url: string): string => new URL(url).pathname.split('/')[2]!;
const stepOf = (body: string): string => /name="step" value="([^"]+)"/.exec(body)?.[1] ?? '';
const keyOf = (body: string): string => (/<code>([A-Z2-7 ]+)<\/code>/.exec(body)?.[1] ?? '').replaceAll(' ', '');
// The next 30s step: password/verify and totp/complete consume the current one.
const nextCode = (secret: string): string => totpCode(secret, Date.now() + 30_000);
// Six-digit codes are searched as JSON strings so they do not match digits inside ids or timestamps.
const needle = (secret: string): string => (/^\d{6}$/.test(secret) ? `"${secret}"` : secret);

describe('link page HTML', () => {
  test('interpolated values are escaped unless already SafeHtml', () => {
    const hostile = `"><script>alert('x')</script>&`;
    const out = html`<p title="${hostile}">${hostile}${html`<b>${'<i>'}</b>`}</p>`.value;
    expect(out).toBe(
      '<p title="&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;">' +
        '&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;<b>&lt;i&gt;</b></p>',
    );
    expect(escapeHtml(hostile)).not.toMatch(/[<>"']/);
  });

  test('redactUrl hides the token in every link path', () => {
    expect(redactUrl('/links/abc_DEF-123')).toBe('/links/[redacted]');
    expect(redactUrl('/links/abc/totp/verify?x=1')).toBe('/links/[redacted]/totp/verify?x=1');
    expect(redactUrl('//LINKS/abc')).toBe('//LINKS/[redacted]');
    expect(redactUrl('/auth/login')).toBe('/auth/login');
    const token = randomBytes(32).toString('base64url');
    for (const url of [`/links//${token}/unlock`, `/links/a/../${token}`, `/links/x?t=${token}`, `/other?t=${token}#${token}`]) {
      const out = redactUrl(url)!;
      expect(out, url).not.toContain(token);
      expect(out, url).toContain('[redacted]');
    }
    expect(redactUrl(`/links//${token}/unlock`)).toBe('/links/[redacted]/[redacted]/unlock');
    expect(redactUrl(`/links/a/../${token}`)).toBe('/links/[redacted]/../[redacted]');
  });
});

describe('HTTP link pages', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  async function start(opts?: Parameters<typeof createTestApp>[0]): Promise<{ t: TestApp; user: TestUser }> {
    t = await createTestApp(opts);
    return { t, user: await t.createUser('developer') };
  }

  // Mirrors the admin routes (spec §7): a totp_reset clears the OTP, a password_reset the password.
  async function issue(app: TestApp, user: TestUser, purpose: LinkPurpose): Promise<string> {
    const { url } = await withTx(app.deps.pool, async (c) => {
      const issued = await app.deps.links.issue(c, user.id, purpose, {});
      if (purpose === 'totp_reset') await c.query('UPDATE users SET totp_secret_enc = NULL WHERE id = $1', [user.id]);
      if (purpose === 'password_reset') await c.query('UPDATE users SET password_hash = NULL WHERE id = $1', [user.id]);
      return issued;
    });
    return tokenOf(url);
  }

  const get = (app: TestApp, token: string) => app.app.inject({ method: 'GET', url: `/links/${token}` });
  const post = (app: TestApp, token: string, path: string, fields: Record<string, string> = {}) =>
    app.app.inject({
      method: 'POST',
      url: `/links/${token}/${path}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(fields).toString(),
    });
  const login = (app: TestApp, user: TestUser, password: string, totp: string) =>
    app.app.inject({ method: 'POST', url: '/auth/login', payload: { email: user.email, password, totp } });
  const linkRow = async (app: TestApp, token: string) => {
    const { rows } = await app.deps.pool.query<{
      attempts: number;
      used_at: Date | null;
      invalidated_at: Date | null;
      pending: boolean;
      step: boolean;
    }>(
      `SELECT attempts, used_at, invalidated_at, pending_totp_secret_enc IS NOT NULL AS pending,
              step_token_hash IS NOT NULL AS step
         FROM account_links WHERE token_hash = sha256(convert_to($1, 'UTF8'))`,
      [token],
    );
    return rows[0]!;
  };
  const lock = (app: TestApp, user: TestUser) =>
    app.deps.pool.query('UPDATE users SET locked_at = now(), unlock_until = NULL WHERE id = $1', [user.id]);

  test('GET on any link changes nothing', async () => {
    const { t, user } = await start();
    await lock(t, user);
    const unlock = await issue(t, user, 'unlock');
    const totp = await issue(t, user, 'totp_reset');
    const password = await issue(t, user, 'password_reset');
    const invite = await issue(t, user, 'invite');
    const before = await t.deps.pool.query('SELECT locked_at, unlock_until FROM users WHERE id = $1', [user.id]);
    const userBefore = await t.deps.pool.query('SELECT * FROM users WHERE id = $1', [user.id]);
    const fullLinkRow = async (token: string) =>
      (await t.deps.pool.query('SELECT * FROM account_links WHERE token_hash = sha256(convert_to($1, $2))', [token, 'UTF8']))
        .rows[0];
    const inviteBefore = await fullLinkRow(invite);

    const unlockPage = await get(t, unlock);
    expect(unlockPage.statusCode).toBe(200);
    expect(unlockPage.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(unlockPage.body).toContain(`<form method="post" action="${unlock}/unlock">`);
    const totpPage = await get(t, totp);
    expect(totpPage.statusCode).toBe(200);
    expect(totpPage.body).toContain(`action="${totp}/totp/verify"`);
    expect(totpPage.body).toContain('type="password" name="password"');
    expect(totpPage.body).not.toContain('<svg');
    const passwordPage = await get(t, password);
    expect(passwordPage.statusCode).toBe(200);
    expect(passwordPage.body).toContain(`action="${password}/password/verify"`);
    expect(passwordPage.body).toContain('name="code"');
    // The one GET exception (spec §4.2): an invite link mails its code, changing only the email-code columns.
    const invitePage = await get(t, invite);
    expect(invitePage.statusCode).toBe(200);
    expect(invitePage.body).toContain(`action="${invite}/invite/verify"`);

    const after = await t.deps.pool.query('SELECT locked_at, unlock_until FROM users WHERE id = $1', [user.id]);
    expect(after.rows).toEqual(before.rows);
    expect(after.rows[0].unlock_until).toBeNull();
    expect((await t.deps.pool.query('SELECT * FROM users WHERE id = $1', [user.id])).rows).toEqual(userBefore.rows);
    for (const token of [unlock, totp, password, invite]) {
      expect(await linkRow(t, token)).toEqual({ attempts: 0, used_at: null, invalidated_at: null, pending: false, step: false });
    }
    for (const token of [unlock, totp, password]) {
      expect(await fullLinkRow(token)).toMatchObject({ email_code_hash: null, email_code_sent_at: null });
    }
    const emailColumns = ['email_code_hash', 'email_code_expires_at', 'email_code_sent_at'];
    const inviteAfter = await fullLinkRow(invite);
    for (const [column, value] of Object.entries(inviteBefore)) {
      if (emailColumns.includes(column)) expect(inviteAfter[column], column).not.toBeNull();
      else expect(inviteAfter[column], column).toEqual(value);
    }
    await t.deps.mail.idle();
    expect(t.mail.sent).toHaveLength(1);
    const { rows } = await t.deps.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'link.%' AND action <> 'link.issue'`);
    expect(rows[0].n).toBe(0);
  });

  test('every link page sends the security headers', async () => {
    const { t, user } = await start();
    const totp = await issue(t, user, 'totp_reset');
    const responses = [
      await get(t, totp),
      await get(t, randomBytes(32).toString('base64url')),
      await get(t, 'not-a-token'),
      await post(t, totp, 'totp/verify', { password: 'not the password' }),
      await post(t, totp, 'totp/verify', {}),
      await post(t, totp, 'totp/verify', { password: TEST_PASSWORD }),
    ];
    expect(responses.map((r) => r.statusCode)).toEqual([200, 404, 404, 400, 400, 200]);
    for (const res of responses) {
      expect(res.headers).toMatchObject(LINK_HEADERS);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.body).not.toMatch(/<script|<link|<img|src=|href=/i);
    }
  });

  test('link routes are limited per IP by TOKEN_RATE_LIMIT_PER_MIN with an HTML 429', async () => {
    const { t } = await start({ config: { tokenRateLimitPerMin: 2 } });
    const token = randomBytes(32).toString('base64url');
    expect((await get(t, token)).statusCode).toBe(404);
    expect((await get(t, token)).statusCode).toBe(404);
    const limited = await get(t, token);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers).toMatchObject(LINK_HEADERS);
    expect(limited.headers['content-type']).toBe('text/html; charset=utf-8');
    const other = await t.app.inject({ method: 'GET', url: `/links/${token}`, remoteAddress: '203.0.113.9' });
    expect(other.statusCode).toBe(404);
  });

  test('all link routes share one per-IP bucket', async () => {
    const { t } = await start({ config: { tokenRateLimitPerMin: 3 } });
    const token = randomBytes(32).toString('base64url');
    expect((await get(t, token)).statusCode).toBe(404);
    expect((await post(t, token, 'unlock')).statusCode).toBe(404);
    expect((await post(t, token, 'invite/resend')).statusCode).toBe(404);
    const limited = await post(t, token, 'password/verify', { code: '000000' });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['content-type']).toBe('text/html; charset=utf-8');
    expect((await get(t, randomBytes(32).toString('base64url'))).statusCode).toBe(429);
  });

  test('form bodies are parsed only by link routes', async () => {
    const { t, user } = await start();
    const res = await t.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ email: user.email, password: TEST_PASSWORD, totp: totpCode(user.totpSecret) }).toString(),
    });
    expect(res.statusCode).toBe(415);
  });

  test('invalid, expired, used and superseded links render the same 404 page', async () => {
    const { t, user } = await start();
    const expired = await issue(t, user, 'password_reset');
    await t.deps.pool.query(`UPDATE account_links SET expires_at = now() - interval '1 minute' WHERE purpose = 'password_reset'`);
    await lock(t, user);
    const used = await issue(t, user, 'unlock');
    expect((await post(t, used, 'unlock')).statusCode).toBe(200);
    const superseded = await issue(t, user, 'totp_reset');
    await issue(t, user, 'totp_reset');

    const invalid = await get(t, randomBytes(32).toString('base64url'));
    expect(invalid.statusCode).toBe(404);
    expect(invalid.body).toContain('유효하지 않은 링크');
    for (const token of [expired, used, superseded]) {
      const res = await get(t, token);
      expect(res.statusCode, token).toBe(404);
      expect(res.body).toBe(invalid.body);
      expect(res.body).not.toContain(token);
      for (const path of ['unlock', 'totp/verify', 'password/verify']) {
        const posted = await post(t, token, path, { password: TEST_PASSWORD, code: '123456' });
        expect(posted.statusCode, `${token} ${path}`).toBe(404);
        expect(posted.body).toBe(invalid.body);
      }
    }
    const wrongPurpose = await post(t, superseded, 'unlock');
    expect(wrongPurpose.body).toBe(invalid.body);
  });

  test('unlock: POST opens the window and consumes the link; a second POST shows invalid', async () => {
    const { t, user } = await start();
    await lock(t, user);
    expect((await login(t, user, TEST_PASSWORD, totpCode(user.totpSecret))).json()).toEqual({ error: 'ACCOUNT_LOCKED' });
    const token = await issue(t, user, 'unlock');

    const res = await post(t, token, 'unlock');
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject(LINK_HEADERS);
    expect(res.body).toContain('잠금이 해제되었습니다');
    expect((await linkRow(t, token)).used_at).not.toBeNull();
    const second = await post(t, token, 'unlock');
    expect(second.statusCode).toBe(404);
    expect(second.body).toContain('유효하지 않은 링크');

    const { rows } = await t.deps.pool.query(
      `SELECT detail FROM audit_log WHERE action = 'account.unlock' AND user_id = $1`,
      [user.id],
    );
    expect(rows).toEqual([{ detail: { via: 'email' } }]);
    expect((await login(t, user, TEST_PASSWORD, totpCode(user.totpSecret))).statusCode).toBe(200);
  });

  test('unlock: a link for an account that is not locked reports already and is consumed', async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'unlock');
    const res = await post(t, token, 'unlock');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('이미 잠금이 풀려 있습니다');
    expect((await linkRow(t, token)).used_at).not.toBeNull();
    const { rows } = await t.deps.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'account.unlock'`);
    expect(rows[0].n).toBe(0);
  });

  test('totp reset: wrong password counts toward the link, right password shows a QR once', async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'totp_reset');

    const wrong = await post(t, token, 'totp/verify', { password: 'not the password' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body).toContain('남은 시도: 4회');
    expect(wrong.body).toContain('action="verify"');
    expect(wrong.body).not.toContain('not the password');
    expect((await linkRow(t, token)).attempts).toBe(1);

    const right = await post(t, token, 'totp/verify', { password: TEST_PASSWORD });
    expect(right.statusCode).toBe(200);
    expect(right.body).toContain('<svg');
    expect(right.body).toContain('action="complete"');
    const key = keyOf(right.body);
    expect(key).toMatch(/^[A-Z2-7]{32}$/);
    expect(stepOf(right.body)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await linkRow(t, token)).toMatchObject({ attempts: 1, pending: true, step: true });

    const again = await get(t, token);
    expect(again.statusCode).toBe(200);
    expect(again.body).not.toContain('<svg');
    expect(again.body).not.toContain(key.slice(0, 4));
  });

  test('totp reset: a second browser without the step token cannot complete', async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'totp_reset');
    const qr = await post(t, token, 'totp/verify', { password: TEST_PASSWORD });
    const step = stepOf(qr.body);
    const key = keyOf(qr.body);

    const foreign = await post(t, token, 'totp/complete', { step: randomBytes(32).toString('base64url'), code: totpCode(key) });
    expect(foreign.statusCode).toBe(400);
    expect(foreign.body).toContain('남은 시도: 4회');
    expect(foreign.body).not.toContain('<svg');
    expect(foreign.body).not.toContain(step);
    expect((await linkRow(t, token)).used_at).toBeNull();

    const done = await post(t, token, 'totp/complete', { step, code: totpCode(key) });
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('OTP를 다시 등록했습니다');
    expect(await linkRow(t, token)).toMatchObject({ used_at: expect.any(Date), pending: false, step: false });

    expect((await login(t, user, TEST_PASSWORD, nextCode(user.totpSecret))).statusCode).toBe(401);
    expect((await login(t, user, TEST_PASSWORD, nextCode(key))).statusCode).toBe(200);

    await t.deps.mail.idle();
    expect(t.mail.sent).toEqual([credentialChangedMail(user.email, 'totp')]);
    const { rows } = await t.deps.pool.query(
      `SELECT user_id, detail FROM audit_log WHERE action = 'credential.change'`,
    );
    expect(rows).toEqual([{ user_id: user.id, detail: { kind: 'totp' } }]);
    const steps = await t.deps.pool.query(
      `SELECT detail->>'step' AS step, result FROM audit_log WHERE action = 'link.verify' ORDER BY id`,
    );
    expect(steps.rows).toEqual([
      { step: 'password', result: 'ok' },
      { step: 'step_token', result: 'denied' },
    ]);
  });

  test('totp reset: a wrong new code counts and keeps the step token without showing the QR again', async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'totp_reset');
    const qr = await post(t, token, 'totp/verify', { password: TEST_PASSWORD });
    const step = stepOf(qr.body);
    const key = keyOf(qr.body);
    const wrongCode = totpCode(key) === '000000' ? '111111' : '000000';

    const wrong = await post(t, token, 'totp/complete', { step, code: wrongCode });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body).toContain('남은 시도: 4회');
    expect(wrong.body).not.toContain('<svg');
    expect(wrong.body).not.toContain(key.slice(0, 4));
    expect(stepOf(wrong.body)).toBe(step);
    expect(wrong.body).toContain('action="complete"');
    const { rows } = await t.deps.pool.query(
      `SELECT detail->>'step' AS step FROM audit_log WHERE action = 'link.verify' AND result = 'denied'`,
    );
    expect(rows).toEqual([{ step: 'new_totp' }]);

    expect((await post(t, token, 'totp/complete', { step, code: totpCode(key) })).statusCode).toBe(200);
  });

  test('totp reset: restarting re-generates the pending secret', async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'totp_reset');
    const first = await post(t, token, 'totp/verify', { password: TEST_PASSWORD });
    const second = await post(t, token, 'totp/verify', { password: TEST_PASSWORD });
    const [key1, key2] = [keyOf(first.body), keyOf(second.body)];
    const [step1, step2] = [stepOf(first.body), stepOf(second.body)];
    expect(key1).not.toBe(key2);
    expect(step1).not.toBe(step2);

    expect((await post(t, token, 'totp/complete', { step: step2, code: totpCode(key1) })).statusCode).toBe(400);
    expect((await post(t, token, 'totp/complete', { step: step1, code: totpCode(key2) })).statusCode).toBe(400);
    expect((await post(t, token, 'totp/complete', { step: step2, code: totpCode(key2) })).statusCode).toBe(200);
    expect((await login(t, user, TEST_PASSWORD, nextCode(key2))).statusCode).toBe(200);
  });

  test('password reset: verify with current OTP, weak passwords are rejected without counting, success replaces the password', async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'password_reset');
    const code = totpCode(user.totpSecret);

    const form = await post(t, token, 'password/verify', { code });
    expect(form.statusCode).toBe(200);
    expect(form.body).toContain('action="complete"');
    expect(form.body).toContain('name="confirm"');
    const step = stepOf(form.body);
    expect(step).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const replay = await post(t, token, 'password/verify', { code });
    expect(replay.statusCode).toBe(400);
    expect(replay.body).toContain('남은 시도: 4회');
    expect((await linkRow(t, token)).attempts).toBe(1);

    const short = 'x'.repeat(11);
    for (const fields of [
      { step, password: short, confirm: short },
      { step, password: NEW_PASSWORD, confirm: `${NEW_PASSWORD}!` },
    ]) {
      const weak = await post(t, token, 'password/complete', fields);
      expect(weak.statusCode).toBe(400);
      expect(weak.body).toContain('12자 이상');
      expect(stepOf(weak.body)).toBe(step);
      expect(weak.body).not.toContain(fields.password);
      expect((await linkRow(t, token)).attempts).toBe(1);
    }

    const done = await post(t, token, 'password/complete', { step, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('비밀번호를 변경했습니다');
    expect((await linkRow(t, token)).used_at).not.toBeNull();
    const counters = await t.deps.pool.query(
      'SELECT failed_password_count, failed_totp_count FROM users WHERE id = $1',
      [user.id],
    );
    expect(counters.rows).toEqual([{ failed_password_count: 0, failed_totp_count: 0 }]);

    expect((await login(t, user, TEST_PASSWORD, nextCode(user.totpSecret))).statusCode).toBe(401);
    expect((await login(t, user, NEW_PASSWORD, nextCode(user.totpSecret))).statusCode).toBe(200);

    await t.deps.mail.idle();
    expect(t.mail.sent).toEqual([credentialChangedMail(user.email, 'password')]);
    const { rows } = await t.deps.pool.query(
      `SELECT user_id, detail FROM audit_log WHERE action = 'credential.change'`,
    );
    expect(rows).toEqual([{ user_id: user.id, detail: { kind: 'password' } }]);
  });

  // Both requests are inside their transactions before either can go on, as two clicks can be.
  async function completeTwice(t: TestApp, user: TestUser, send: Array<() => Promise<LightMyRequestResponse>>) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => (locked = resolve));
    const blocker = withTx(t.deps.pool, async (c) => {
      await c.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [user.id]);
      locked();
      await held;
    });
    await ready;
    const both = Promise.all(send.map((s) => s()));
    try {
      await waitForLockWait(t, 'SELECT totp_secret_enc, totp_last_step FROM users', 2);
    } finally {
      release();
      await blocker;
    }
    return both;
  }

  async function changesOf(t: TestApp): Promise<unknown[]> {
    const { rows } = await t.deps.pool.query(
      `SELECT action, detail FROM audit_log WHERE action IN ('link.use', 'credential.change') ORDER BY id`,
    );
    return rows;
  }

  // Longer than the default 5 s, which waitForLockWait alone may take: the scrypt work comes on top.
  test('password reset: of two completions at once exactly one sets its password', { timeout: 30_000 }, async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'password_reset');
    const step = stepOf((await post(t, token, 'password/verify', { code: totpCode(user.totpSecret) })).body);
    const passwords = [`${NEW_PASSWORD} one`, `${NEW_PASSWORD} two`];

    const results = await completeTwice(
      t,
      user,
      passwords.map((password) => () => post(t, token, 'password/complete', { step, password, confirm: password })),
    );

    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 404]);
    const winner = results.findIndex((r) => r.statusCode === 200);
    expect(results[1 - winner]!.body).toContain('유효하지 않은 링크');
    expect((await login(t, user, passwords[1 - winner]!, nextCode(user.totpSecret))).statusCode).toBe(401);
    expect((await login(t, user, passwords[winner]!, nextCode(user.totpSecret))).statusCode).toBe(200);
    expect(await changesOf(t)).toEqual([
      { action: 'link.use', detail: { purpose: 'password_reset' } },
      { action: 'credential.change', detail: { kind: 'password' } },
    ]);
    await t.deps.mail.idle();
    expect(t.mail.sent).toEqual([credentialChangedMail(user.email, 'password')]);
  });

  test('totp reset: of two completions at once exactly one succeeds', { timeout: 30_000 }, async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'totp_reset');
    const qr = await post(t, token, 'totp/verify', { password: TEST_PASSWORD });
    const [step, key] = [stepOf(qr.body), keyOf(qr.body)];
    const complete = () => post(t, token, 'totp/complete', { step, code: totpCode(key) });

    const results = await completeTwice(t, user, [complete, complete]);

    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 404]);
    expect(await changesOf(t)).toEqual([
      { action: 'link.use', detail: { purpose: 'totp_reset' } },
      { action: 'credential.change', detail: { kind: 'totp' } },
    ]);
    await t.deps.mail.idle();
    expect(t.mail.sent).toEqual([credentialChangedMail(user.email, 'totp')]);
    expect((await login(t, user, TEST_PASSWORD, nextCode(key))).statusCode).toBe(200);
  });

  test('five wrong second factors invalidate the link', async () => {
    const { t, user } = await start();
    const token = await issue(t, user, 'totp_reset');
    for (let i = 1; i <= 4; i++) {
      const res = await post(t, token, 'totp/verify', { password: `wrong password ${i}` });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain(`남은 시도: ${5 - i}회`);
    }
    const fifth = await post(t, token, 'totp/verify', { password: 'wrong password 5' });
    expect(fifth.statusCode).toBe(404);
    const sixth = await post(t, token, 'totp/verify', { password: TEST_PASSWORD });
    expect(sixth.statusCode).toBe(404);
    expect(sixth.body).toBe(fifth.body);
    expect((await get(t, token)).statusCode).toBe(404);
    expect(await linkRow(t, token)).toMatchObject({ attempts: 5, invalidated_at: expect.any(Date), pending: false });
    const counters = await t.deps.pool.query(
      'SELECT failed_password_count, failed_totp_count FROM users WHERE id = $1',
      [user.id],
    );
    expect(counters.rows).toEqual([{ failed_password_count: 0, failed_totp_count: 0 }]);
  });

  // Runs a full totp reset and a full password reset, returning every secret that passed through.
  async function runFlows(app: TestApp, user: TestUser): Promise<string[]> {
    const totp = await issue(app, user, 'totp_reset');
    await get(app, totp);
    await post(app, totp, 'totp/verify', { password: 'not the password' });
    const qr = await post(app, totp, 'totp/verify', { password: TEST_PASSWORD });
    const step = stepOf(qr.body);
    const key = keyOf(qr.body);
    const keyCode = totpCode(key);
    await post(app, totp, 'totp/complete', { step: 'forged-step-token-value', code: keyCode });
    expect((await post(app, totp, 'totp/complete', { step, code: keyCode })).statusCode).toBe(200);

    const password = await issue(app, user, 'password_reset');
    const code = nextCode(key);
    const form = await post(app, password, 'password/verify', { code });
    const step2 = stepOf(form.body);
    await post(app, password, 'password/complete', { step: step2, password: 'short pw', confirm: 'short pw' });
    expect(
      (await post(app, password, 'password/complete', { step: step2, password: NEW_PASSWORD, confirm: NEW_PASSWORD }))
        .statusCode,
    ).toBe(200);
    await app.app.inject({ method: 'GET', url: `/links/${totp}/nope` });
    await app.deps.mail.idle();
    return [totp, password, step, step2, key, keyCode, code, TEST_PASSWORD, NEW_PASSWORD, 'short pw', 'forged-step-token-value'];
  }

  test('audit rows of link actions carry the address of the request', async () => {
    const { t, user } = await start();
    const from = '203.0.113.7';
    const use = (token: string, path: string, fields: Record<string, string> = {}) =>
      t.app.inject({
        method: 'POST',
        url: `/links/${token}/${path}`,
        remoteAddress: from,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(fields).toString(),
      });

    await lock(t, user);
    expect((await use(await issue(t, user, 'unlock'), 'unlock')).statusCode).toBe(200);

    const password = await issue(t, user, 'password_reset');
    const step = stepOf((await use(password, 'password/verify', { code: totpCode(user.totpSecret) })).body);
    // Weak password with a wrong step token, then a wrong step token: both counted on the link.
    await use(password, 'password/complete', { step: 'forged', password: 'short', confirm: 'short' });
    await use(password, 'password/complete', { step: 'forged', password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    const done = await use(password, 'password/complete', { step, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    expect(done.statusCode).toBe(200);

    const totp = await issue(t, user, 'totp_reset');
    const qr = await use(totp, 'totp/verify', { password: NEW_PASSWORD });
    await use(totp, 'totp/complete', { step: 'forged', code: '000000' });
    const key = keyOf(qr.body);
    const enrolled = await use(totp, 'totp/complete', { step: stepOf(qr.body), code: totpCode(key) });
    expect(enrolled.statusCode).toBe(200);

    const dead = await issue(t, user, 'password_reset');
    for (let i = 0; i < 5; i++) await use(dead, 'password/verify', { code: 'no' });

    await t.deps.mail.idle();
    // The others are the server's own: the first key, the links issued above and the mails it sent.
    const { rows } = await t.deps.pool.query(
      `SELECT action, result, ip, client, count(*)::int AS n FROM audit_log
        WHERE action NOT IN ('master_key.create', 'link.issue', 'mail.send') GROUP BY action, result, ip, client ORDER BY action, result`,
    );
    const row = { ip: from, client: 'unknown' };
    expect(rows).toEqual([
      { action: 'account.unlock', result: 'ok', ...row, n: 1 },
      { action: 'credential.change', result: 'ok', ...row, n: 2 },
      { action: 'link.invalidate', result: 'ok', ...row, n: 1 },
      { action: 'link.use', result: 'ok', ...row, n: 3 },
      { action: 'link.verify', result: 'denied', ...row, n: 8 },
      { action: 'link.verify', result: 'ok', ...row, n: 2 },
    ]);
  });

  test('logs never contain the link token or form fields', async () => {
    const lines: string[] = [];
    const { t, user } = await start({
      config: { tokenRateLimitPerMin: 10 },
      logger: { level: 'trace', stream: { write: (l) => lines.push(l) } },
    });
    const secrets = await runFlows(t, user);
    const limitedToken = await issue(t, user, 'unlock');
    const statuses: number[] = [];
    // Another IP: runFlows used most of 127.0.0.1's shared link budget.
    for (let i = 0; i < 11; i++) {
      const res = await t.app.inject({ method: 'GET', url: `/links/${limitedToken}`, remoteAddress: '203.0.113.7' });
      statuses.push(res.statusCode);
    }
    expect(statuses.at(-1)).toBe(429);

    const log = lines.join('');
    expect(log).toContain('/links/[redacted]/totp/complete');
    expect(log).toContain('/links/[redacted]/nope');
    for (const secret of [...secrets, limitedToken]) expect(log, secret).not.toContain(needle(secret));
    expect(log).not.toContain(user.email);
  });

  test('audit details never contain tokens, codes or secrets', async () => {
    const { t, user } = await start();
    const secrets = await runFlows(t, user);
    const { rows } = await t.deps.pool.query<{ detail: string }>('SELECT detail::text AS detail FROM audit_log');
    const all = rows.map((r) => r.detail).join('\n');
    expect(rows.length).toBeGreaterThan(5);
    for (const secret of secrets) expect(all, secret).not.toContain(needle(secret));
    expect(all).not.toContain(user.email);
  });
});
