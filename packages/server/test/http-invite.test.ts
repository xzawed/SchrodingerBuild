import { randomBytes, randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import type { TokenPair } from '../src/auth/auth-service.js';
import { withTx } from '../src/db/pool.js';
import { EMAIL_CODE_RESEND_SEC, EMAIL_CODE_TTL_MIN } from '../src/links/link-service.js';
import { credentialChangedMail, inviteCodeMail } from '../src/mail/templates.js';
import { createTestApp, TEST_PASSWORD, totpCode, type TestApp, type TestUser } from './helpers/app.js';

const LINK_HEADERS = {
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const NEW_PASSWORD = 'an invited passphrase';
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const tokenOf = (url: string): string => new URL(url).pathname.split('/')[2]!;
const stepOf = (body: string): string => /name="step" value="([^"]+)"/.exec(body)?.[1] ?? '';
const keyOf = (body: string): string => (/<code>([A-Z2-7 ]+)<\/code>/.exec(body)?.[1] ?? '').replaceAll(' ', '');
const codeIn = (text: string): string => /확인 코드: (\d{6})/.exec(text)?.[1] ?? '';
const nextCode = (secret: string): string => totpCode(secret, Date.now() + 30_000);
const otherCode = (code: string, i = 1): string => String((Number(code) + i) % 1_000_000).padStart(6, '0');
const needle = (secret: string): string => (/^\d{6}$/.test(secret) ? `"${secret}"` : secret);

describe('HTTP invite flow', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  interface Fixture {
    t: TestApp;
    admin: TestUser;
    adminToken: string;
  }

  async function setup(opts?: Parameters<typeof createTestApp>[0]): Promise<Fixture> {
    const app = await createTestApp(opts);
    t = app;
    const admin = await app.createUser('admin');
    return { t: app, admin, adminToken: (await app.loginAs(admin)).accessToken };
  }

  const adminReq = (f: Fixture, url: string, payload?: object) =>
    f.t.app.inject({ method: 'POST', url, headers: bearer(f.adminToken), ...(payload && { payload }) });

  async function invite(f: Fixture, email = `dev-${randomBytes(4).toString('hex')}@test.local`) {
    const res = await adminReq(f, '/admin/users', { email, role: 'developer' });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json<{ id: string; inviteUrl: string; expiresAt: string }>();
    return { ...body, email, token: tokenOf(body.inviteUrl), res };
  }

  const get = (app: TestApp, token: string) => app.app.inject({ method: 'GET', url: `/links/${token}` });
  const post = (app: TestApp, token: string, path: string, fields: Record<string, string> = {}) =>
    app.app.inject({
      method: 'POST',
      url: `/links/${token}/${path}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(fields).toString(),
    });
  const login = (app: TestApp, email: string, password: string, totp: string) =>
    app.app.inject({ method: 'POST', url: '/auth/login', payload: { email, password, totp } });
  const sent = async (app: TestApp) => {
    await app.deps.mail.idle();
    return app.mail.sent;
  };
  const linkRow = async (app: TestApp, token: string) => {
    const { rows } = await app.deps.pool.query(
      'SELECT * FROM account_links WHERE token_hash = sha256(convert_to($1, $2))',
      [token, 'UTF8'],
    );
    return rows[0];
  };
  const userRow = async (app: TestApp, id: string) =>
    (await app.deps.pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
  const backdateCode = (app: TestApp, token: string, column: 'email_code_sent_at' | 'email_code_expires_at', seconds: number) =>
    app.deps.pool.query(
      `UPDATE account_links SET ${column} = now() - make_interval(secs => $3)
        WHERE token_hash = sha256(convert_to($1, $2))`,
      [token, 'UTF8', seconds],
    );

  // Opens the link and walks code → password → QR → confirm; returns what passed through.
  async function completeInvite(app: TestApp, token: string, password = NEW_PASSWORD) {
    const before = (await sent(app)).length;
    expect((await get(app, token)).statusCode).toBe(200);
    const mails = await sent(app);
    expect(mails).toHaveLength(before + 1);
    const code = codeIn(mails.at(-1)!.text);
    const form = await post(app, token, 'invite/verify', { code });
    expect(form.statusCode, form.body).toBe(200);
    const step = stepOf(form.body);
    const qr = await post(app, token, 'invite/password', { step, password, confirm: password });
    expect(qr.statusCode, qr.body).toBe(200);
    const key = keyOf(qr.body);
    const keyCode = totpCode(key);
    const done = await post(app, token, 'invite/complete', { step, code: keyCode });
    expect(done.statusCode, done.body).toBe(200);
    return { code, step, key, keyCode };
  }

  test('admin creates a pending user and gets an invite url, not a TOTP uri', async () => {
    const f = await setup();
    const { id, inviteUrl, expiresAt, res } = await invite(f, ' New.Dev@Test.Local ');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.json()).sort()).toEqual(['expiresAt', 'id', 'inviteUrl']);
    expect(res.body).not.toMatch(/totpUri|otpauth/i);
    expect(inviteUrl).toMatch(/^http:\/\/localhost:8080\/links\/[A-Za-z0-9_-]{43}$/);
    const hours = (Date.parse(expiresAt) - Date.now()) / 3_600_000;
    // The bounds allow for clock skew between Node and the Postgres container.
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThan(24.1);

    const user = await userRow(f.t, id);
    expect(user).toMatchObject({ email: 'new.dev@test.local', role: 'developer', password_hash: null, totp_secret_enc: null });
    const denied = await login(f.t, 'new.dev@test.local', TEST_PASSWORD, '123456');
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toEqual({ error: 'INVALID_CREDENTIALS' });

    const list = await f.t.app.inject({ method: 'GET', url: '/admin/users', headers: bearer(f.adminToken) });
    expect(list.json()).toContainEqual({
      id,
      email: 'new.dev@test.local',
      role: 'developer',
      disabledAt: null,
      state: 'pending',
      lockedAt: null,
    });
    const { rows } = await f.t.deps.pool.query(
      `SELECT action, user_id, detail, detail::text AS raw FROM audit_log
        WHERE action IN ('user.create', 'link.issue') ORDER BY id`,
    );
    expect(rows.map(({ raw: _raw, ...r }) => r)).toEqual([
      { action: 'user.create', user_id: f.admin.id, detail: { targetUserId: id, role: 'developer' } },
      { action: 'link.issue', user_id: f.admin.id, detail: { purpose: 'invite', targetUserId: id } },
    ]);
    for (const r of rows) expect(r.raw).not.toContain(tokenOf(inviteUrl));
    expect(await sent(f.t)).toEqual([]);
  });

  test('opening the invite link mails a 6-digit code once per minute', async () => {
    const f = await setup();
    const { id, email, token } = await invite(f);
    const userBefore = await userRow(f.t, id);
    const linkBefore = await linkRow(f.t, token);

    const head = await f.t.app.inject({ method: 'HEAD', url: `/links/${token}` });
    expect(head.statusCode).toBe(200);
    expect(head.headers).toMatchObject(LINK_HEADERS);
    expect(await sent(f.t)).toEqual([]);
    expect(await linkRow(f.t, token)).toEqual(linkBefore);

    const first = await get(f.t, token);
    expect(first.statusCode).toBe(200);
    expect(first.headers).toMatchObject(LINK_HEADERS);
    expect(first.body).toContain(`action="${token}/invite/verify"`);
    expect(first.body).toContain(`action="${token}/invite/resend"`);
    expect(first.body).toContain('name="code"');
    const second = await get(f.t, token);
    expect(second.statusCode).toBe(200);
    expect(second.body).toContain(`action="${token}/invite/verify"`);

    const mails = await sent(f.t);
    expect(mails).toHaveLength(1);
    const code1 = codeIn(mails[0]!.text);
    expect(code1).toMatch(/^\d{6}$/);
    expect(mails[0]).toEqual(inviteCodeMail(email, code1, EMAIL_CODE_TTL_MIN));
    expect(mails[0]!.text).toContain('10분');
    expect(first.body).not.toContain(code1);

    // The GET exception: only the email-code columns change; nothing else in the link or the user.
    const linkAfter = await linkRow(f.t, token);
    const { email_code_hash, email_code_expires_at, email_code_sent_at, ...rest } = linkAfter;
    const { email_code_hash: _h, email_code_expires_at: _e, email_code_sent_at: _s, ...restBefore } = linkBefore;
    expect(rest).toEqual(restBefore);
    expect(linkBefore).toMatchObject({ email_code_hash: null, email_code_expires_at: null, email_code_sent_at: null });
    expect(email_code_hash).toBeInstanceOf(Buffer);
    expect(email_code_hash).toHaveLength(32);
    expect((email_code_expires_at as Date).getTime() - (email_code_sent_at as Date).getTime()).toBe(EMAIL_CODE_TTL_MIN * 60_000);
    expect(await userRow(f.t, id)).toEqual(userBefore);
    const audit = await f.t.deps.pool.query(
      `SELECT action, detail FROM audit_log WHERE action <> 'link.issue' AND (action LIKE 'link.%' OR action = 'mail.send')`,
    );
    expect(audit.rows).toEqual([{ action: 'mail.send', detail: { purpose: 'invite_code', targetUserId: id } }]);

    await backdateCode(f.t, token, 'email_code_sent_at', EMAIL_CODE_RESEND_SEC + 1);
    expect((await get(f.t, token)).statusCode).toBe(200);
    const mails2 = await sent(f.t);
    expect(mails2).toHaveLength(2);
    const code2 = codeIn(mails2[1]!.text);
    expect(code2).toMatch(/^\d{6}$/);
    if (code2 !== code1) {
      const stale = await post(f.t, token, 'invite/verify', { code: code1 });
      expect(stale.statusCode).toBe(400);
      expect(stale.body).toContain('남은 시도: 4회');
    }
    const ok = await post(f.t, token, 'invite/verify', { code: code2 });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('name="confirm"');
  });

  test('concurrent opens of an invite link send exactly one code', async () => {
    const f = await setup();
    const { token } = await invite(f);
    const responses = await Promise.all(Array.from({ length: 8 }, () => get(f.t, token)));
    expect(responses.map((r) => r.statusCode)).toEqual(Array(8).fill(200));
    expect(await sent(f.t)).toHaveLength(1);
  });

  test('the invite link alone cannot register the account', async () => {
    const f = await setup();
    const { id, token } = await invite(f);
    expect((await get(f.t, token)).statusCode).toBe(200);
    const code = codeIn((await sent(f.t))[0]!.text);

    const forgedStep = randomBytes(32).toString('base64url');
    const noCode = await post(f.t, token, 'invite/password', { step: forgedStep, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    expect(noCode.statusCode).toBe(400);
    expect(noCode.body).toContain('처음부터 다시 진행하세요');
    expect(noCode.body).toContain('action="verify"');
    expect(noCode.body).not.toContain('<svg');
    const noStep = await post(f.t, token, 'invite/complete', { step: forgedStep, code: '123456' });
    expect(noStep.statusCode).toBe(400);
    expect(noStep.body).not.toContain('<svg');
    const wrong = await post(f.t, token, 'invite/verify', { code: otherCode(code) });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body).toContain('남은 시도: 2회');
    expect(await userRow(f.t, id)).toMatchObject({ password_hash: null, totp_secret_enc: null });
    expect(await linkRow(f.t, token)).toMatchObject({ attempts: 3, used_at: null, pending_totp_secret_enc: null, step_token_hash: null });
    const steps = await f.t.deps.pool.query(
      `SELECT detail->>'step' AS step, result FROM audit_log WHERE action = 'link.verify' ORDER BY id`,
    );
    expect(steps.rows).toEqual([
      { step: 'step_token', result: 'denied' },
      { step: 'step_token', result: 'denied' },
      { step: 'email_code', result: 'denied' },
    ]);

    // A fresh invite: five wrong codes invalidate the link.
    const other = await invite(f);
    expect((await get(f.t, other.token)).statusCode).toBe(200);
    const otherMail = (await sent(f.t)).at(-1)!;
    const real = codeIn(otherMail.text);
    for (let i = 1; i <= 4; i++) {
      const res = await post(f.t, other.token, 'invite/verify', { code: otherCode(real, i) });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain(`남은 시도: ${5 - i}회`);
    }
    const fifth = await post(f.t, other.token, 'invite/verify', { code: otherCode(real, 5) });
    expect(fifth.statusCode).toBe(404);
    expect(fifth.body).toContain('유효하지 않은 링크');
    const late = await post(f.t, other.token, 'invite/verify', { code: real });
    expect(late.statusCode).toBe(404);
    expect(late.body).toBe(fifth.body);
    expect((await get(f.t, other.token)).statusCode).toBe(404);
    expect((await post(f.t, other.token, 'invite/resend')).statusCode).toBe(404);
    expect(await sent(f.t)).toHaveLength(2);
    expect(await linkRow(f.t, other.token)).toMatchObject({
      attempts: 5,
      invalidated_at: expect.any(Date),
      email_code_hash: null,
      email_code_sent_at: null,
    });
    expect(await userRow(f.t, other.id)).toMatchObject({ password_hash: null, totp_secret_enc: null });
  });

  test('full invite flow: code → password → QR → confirm → login', async () => {
    const f = await setup();
    const { id, email, token } = await invite(f);
    expect((await get(f.t, token)).statusCode).toBe(200);
    const code = codeIn((await sent(f.t))[0]!.text);

    const form = await post(f.t, token, 'invite/verify', { code: ` ${code.slice(0, 3)} ${code.slice(3)} ` });
    expect(form.statusCode).toBe(200);
    expect(form.headers).toMatchObject(LINK_HEADERS);
    expect(form.body).toContain('action="password"');
    expect(form.body).toContain('name="confirm"');
    const step = stepOf(form.body);
    expect(step).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await linkRow(f.t, token)).toMatchObject({ email_code_hash: null, email_code_expires_at: null, attempts: 0 });
    const reused = await post(f.t, token, 'invite/verify', { code });
    expect(reused.statusCode).toBe(400);
    expect((await linkRow(f.t, token)).attempts).toBe(1);

    const short = 'x'.repeat(11);
    const weak = await post(f.t, token, 'invite/password', { step, password: short, confirm: short });
    expect(weak.statusCode).toBe(400);
    expect(weak.body).toContain('12자 이상');
    expect(stepOf(weak.body)).toBe(step);
    expect(weak.body).toContain('action="password"');
    expect(weak.body).not.toContain(short);
    expect((await linkRow(f.t, token)).attempts).toBe(1);
    expect((await userRow(f.t, id)).password_hash).toBeNull();

    const qr = await post(f.t, token, 'invite/password', { step, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    expect(qr.statusCode).toBe(200);
    expect(qr.body).toContain('<svg');
    expect(qr.body).toContain('action="complete"');
    expect(qr.body).not.toContain(NEW_PASSWORD);
    expect(stepOf(qr.body)).toBe(step);
    const key = keyOf(qr.body);
    expect(key).toMatch(/^[A-Z2-7]{32}$/);
    expect(await userRow(f.t, id)).toMatchObject({ password_hash: expect.any(String), totp_secret_enc: null });
    expect(await linkRow(f.t, token)).toMatchObject({ pending_totp_secret_enc: expect.any(Buffer), used_at: null });
    expect((await login(f.t, email, NEW_PASSWORD, totpCode(key))).statusCode).toBe(401);
    const again = await get(f.t, token);
    expect(again.body).not.toContain('<svg');
    expect(again.body).not.toContain(key.slice(0, 4));

    const done = await post(f.t, token, 'invite/complete', { step, code: totpCode(key) });
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('등록을 마쳤습니다');
    expect(await linkRow(f.t, token)).toMatchObject({
      used_at: expect.any(Date),
      pending_totp_secret_enc: null,
      step_token_hash: null,
      email_code_hash: null,
    });
    expect((await get(f.t, token)).statusCode).toBe(404);

    const ok = await login(f.t, email, NEW_PASSWORD, nextCode(key));
    expect(ok.statusCode).toBe(200);
    const me = await f.t.app.inject({ method: 'GET', url: '/me', headers: bearer(ok.json<TokenPair>().accessToken) });
    expect(me.json()).toEqual({ id, email, role: 'developer' });

    expect(await sent(f.t)).toEqual([inviteCodeMail(email, code, EMAIL_CODE_TTL_MIN), credentialChangedMail(email, 'all')]);
    const changes = await f.t.deps.pool.query(`SELECT user_id, detail FROM audit_log WHERE action = 'credential.change'`);
    expect(changes.rows).toEqual([{ user_id: id, detail: { kind: 'all' } }]);
    const steps = await f.t.deps.pool.query(
      `SELECT detail->>'step' AS step, result FROM audit_log WHERE action = 'link.verify' ORDER BY id`,
    );
    expect(steps.rows).toEqual([
      { step: 'email_code', result: 'ok' },
      { step: 'email_code', result: 'denied' },
    ]);
    const uses = await f.t.deps.pool.query(`SELECT user_id, detail FROM audit_log WHERE action = 'link.use'`);
    expect(uses.rows).toEqual([{ user_id: id, detail: { purpose: 'invite' } }]);
  });

  test('a wrong confirmation code keeps the step token without showing the QR again', async () => {
    const f = await setup();
    const { token } = await invite(f);
    await get(f.t, token);
    const code = codeIn((await sent(f.t))[0]!.text);
    const step = stepOf((await post(f.t, token, 'invite/verify', { code })).body);
    const qr = await post(f.t, token, 'invite/password', { step, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    const key = keyOf(qr.body);

    const wrong = await post(f.t, token, 'invite/complete', { step, code: otherCode(totpCode(key), 7) });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body).toContain('남은 시도: 4회');
    expect(wrong.body).not.toContain('<svg');
    expect(wrong.body).not.toContain(key.slice(0, 4));
    expect(stepOf(wrong.body)).toBe(step);
    expect(wrong.body).toContain('action="complete"');
    const { rows } = await f.t.deps.pool.query(
      `SELECT detail->>'step' AS step FROM audit_log WHERE action = 'link.verify' AND result = 'denied'`,
    );
    expect(rows).toEqual([{ step: 'new_totp' }]);

    const forged = await post(f.t, token, 'invite/complete', { step: randomBytes(32).toString('base64url'), code: totpCode(key) });
    expect(forged.statusCode).toBe(400);
    expect(forged.body).toContain('처음부터 다시 진행하세요');
    expect(forged.body).toContain('action="verify"');

    expect((await post(f.t, token, 'invite/complete', { step, code: totpCode(key) })).statusCode).toBe(200);
  });

  test('an expired email code is rejected and resend issues a new one', async () => {
    const f = await setup();
    const { email, token } = await invite(f);
    await get(f.t, token);
    const code1 = codeIn((await sent(f.t))[0]!.text);

    await backdateCode(f.t, token, 'email_code_expires_at', 1);
    const expired = await post(f.t, token, 'invite/verify', { code: code1 });
    expect(expired.statusCode).toBe(400);
    expect(expired.body).toContain('남은 시도: 4회');
    const denied = await f.t.deps.pool.query(
      `SELECT detail->>'step' AS step, result FROM audit_log WHERE action = 'link.verify'`,
    );
    expect(denied.rows).toEqual([{ step: 'email_code', result: 'denied' }]);

    const tooSoon = await post(f.t, token, 'invite/resend');
    expect(tooSoon.statusCode).toBe(429);
    expect(tooSoon.headers).toMatchObject(LINK_HEADERS);
    expect(tooSoon.body).toContain('1분에 한 번');
    expect(tooSoon.body).toContain('action="verify"');
    expect(await sent(f.t)).toHaveLength(1);

    await backdateCode(f.t, token, 'email_code_sent_at', EMAIL_CODE_RESEND_SEC + 1);
    const resent = await post(f.t, token, 'invite/resend');
    expect(resent.statusCode).toBe(200);
    expect(resent.headers).toMatchObject(LINK_HEADERS);
    expect(resent.body).toContain('새 확인 코드를 보냈습니다');
    expect(resent.body).toContain('action="verify"');
    expect(resent.body).toContain('action="resend"');
    const mails = await sent(f.t);
    expect(mails).toHaveLength(2);
    const code2 = codeIn(mails[1]!.text);
    expect(mails[1]).toEqual(inviteCodeMail(email, code2, EMAIL_CODE_TTL_MIN));
    expect((await post(f.t, token, 'invite/resend')).statusCode).toBe(429);
    expect(await sent(f.t)).toHaveLength(2);

    const ok = await post(f.t, token, 'invite/verify', { code: code2 });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('name="confirm"');
  });

  test('reinvite clears credentials, revokes sessions and supersedes the previous invite', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const session = await f.t.loginAs(dev);
    const { url: firstUrl } = await withTx(f.t.deps.pool, (c) => f.t.deps.links.issue(c, dev.id, 'invite', {}));
    const firstToken = tokenOf(firstUrl);
    const { url: resetUrl } = await withTx(f.t.deps.pool, (c) => f.t.deps.links.issue(c, dev.id, 'totp_reset', {}));
    await f.t.deps.pool.query(
      `UPDATE users SET failed_password_count = 3, failed_totp_count = 5, locked_at = now(), unlock_until = NULL WHERE id = $1`,
      [dev.id],
    );

    const res = await adminReq(f, `/admin/users/${dev.id}/invite`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<{ url: string; expiresAt: string }>();
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'url']);
    expect(body.url).toMatch(/^http:\/\/localhost:8080\/links\/[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now() + 23.9 * 3_600_000);

    expect(await userRow(f.t, dev.id)).toMatchObject({
      password_hash: null,
      totp_secret_enc: null,
      failed_password_count: 0,
      failed_totp_count: 0,
      locked_at: null,
      unlock_until: null,
      disabled_at: null,
    });
    const refresh = await f.t.app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: session.refreshToken } });
    expect(refresh.statusCode).toBe(401);
    const live = await f.t.deps.pool.query(
      'SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL',
      [dev.id],
    );
    expect(live.rows[0].n).toBe(0);
    const old = await login(f.t, dev.email, TEST_PASSWORD, nextCode(dev.totpSecret));
    expect(old.statusCode).toBe(401);
    expect(old.json()).toEqual({ error: 'INVALID_CREDENTIALS' });

    const invalid = await get(f.t, randomBytes(32).toString('base64url'));
    for (const stale of [firstToken, tokenOf(resetUrl)]) {
      const page = await get(f.t, stale);
      expect(page.statusCode).toBe(404);
      expect(page.body).toBe(invalid.body);
    }
    expect(await sent(f.t)).toEqual([]);

    const resets = await f.t.deps.pool.query(`SELECT user_id, detail FROM audit_log WHERE action = 'credential.reset'`);
    expect(resets.rows).toEqual([{ user_id: f.admin.id, detail: { kind: 'all', targetUserId: dev.id } }]);
    const revokes = await f.t.deps.pool.query(`SELECT user_id, result, detail FROM audit_log WHERE action = 'session.revoke'`);
    expect(revokes.rows).toEqual([
      { user_id: f.admin.id, result: 'ok', detail: { targetUserId: dev.id, revoked: 1, reason: 'reinvite' } },
    ]);
    const invalidations = await f.t.deps.pool.query(
      `SELECT user_id, detail FROM audit_log WHERE action = 'link.invalidate' ORDER BY detail->>'purpose'`,
    );
    expect(invalidations.rows).toEqual([
      { user_id: f.admin.id, detail: { purpose: 'invite', reason: 'superseded', targetUserId: dev.id } },
      { user_id: f.admin.id, detail: { purpose: 'totp_reset', reason: 'superseded', targetUserId: dev.id } },
    ]);
    const issued = await f.t.deps.pool.query(
      `SELECT user_id, detail FROM audit_log WHERE action = 'link.issue' AND user_id IS NOT NULL`,
    );
    expect(issued.rows).toEqual([{ user_id: f.admin.id, detail: { purpose: 'invite', targetUserId: dev.id } }]);

    const { key } = await completeInvite(f.t, tokenOf(body.url));
    expect((await login(f.t, dev.email, NEW_PASSWORD, nextCode(key))).statusCode).toBe(200);
  });

  // Waits until a backend running a statement that contains `fragment` is blocked on a lock.
  async function waitForLockWait(app: TestApp, fragment: string): Promise<void> {
    for (let i = 0; ; i++) {
      const { rows } = await app.deps.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [fragment],
      );
      if (rows[0]!.n > 0) return;
      if (i > 500) throw new Error(`no backend waited on a lock running: ${fragment}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  test('a login that verified the old credentials before a reinvite committed gets no session', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const { pool } = f.t.deps;
    // Parks the reinvite after its users-row UPDATE (it next takes this user's sessions lock).
    const hold = await pool.connect();
    let reinvite: Promise<LightMyRequestResponse> | undefined;
    let login: Promise<LightMyRequestResponse> | undefined;
    try {
      await hold.query('BEGIN');
      await hold.query(`SELECT pg_advisory_xact_lock(hashtextextended('refresh-user:' || $1, 0))`, [dev.id]);
      reinvite = adminReq(f, `/admin/users/${dev.id}/invite`);
      await waitForLockWait(f.t, 'pg_advisory_xact_lock');
      // The login reads and verifies the committed (old) credentials, then blocks on the users row.
      login = f.t.app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: dev.email, password: TEST_PASSWORD, totp: totpCode(dev.totpSecret) },
      });
      await waitForLockWait(f.t, 'SET totp_last_step = $2');
      await hold.query('COMMIT');
    } finally {
      hold.release();
    }
    const [reinvited, loggedIn] = await Promise.all([reinvite!, login!]);
    expect(reinvited.statusCode).toBe(200);
    expect(loggedIn.statusCode).toBe(401);
    expect(loggedIn.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1', [dev.id]);
    expect(rows[0].n).toBe(0);
    expect(await userRow(f.t, dev.id)).toMatchObject({ password_hash: null, totp_secret_enc: null });
  });

  test('re-verifying the email code discards the pending secret and the first password', async () => {
    const f = await setup();
    const { id, email, token } = await invite(f);
    await get(f.t, token);
    const code1 = codeIn((await sent(f.t))[0]!.text);
    const step1 = stepOf((await post(f.t, token, 'invite/verify', { code: code1 })).body);
    const qr1 = await post(f.t, token, 'invite/password', { step: step1, password: TEST_PASSWORD, confirm: TEST_PASSWORD });
    const key1 = keyOf(qr1.body);
    expect(key1).toMatch(/^[A-Z2-7]{32}$/);

    await backdateCode(f.t, token, 'email_code_sent_at', EMAIL_CODE_RESEND_SEC + 1);
    expect((await post(f.t, token, 'invite/resend')).statusCode).toBe(200);
    const code2 = codeIn((await sent(f.t))[1]!.text);
    const form = await post(f.t, token, 'invite/verify', { code: code2 });
    expect(form.statusCode).toBe(200);
    const step2 = stepOf(form.body);
    expect(await linkRow(f.t, token)).toMatchObject({ pending_totp_secret_enc: null });
    expect(await userRow(f.t, id)).toMatchObject({ password_hash: null, totp_secret_enc: null });

    const stale = await post(f.t, token, 'invite/complete', { step: step2, code: totpCode(key1) });
    expect(stale.statusCode).toBe(400);
    expect(stale.body).not.toContain('<svg');

    const qr2 = await post(f.t, token, 'invite/password', { step: step2, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    const key2 = keyOf(qr2.body);
    expect((await post(f.t, token, 'invite/complete', { step: step2, code: totpCode(key2) })).statusCode).toBe(200);
    expect((await login(f.t, email, TEST_PASSWORD, nextCode(key2))).statusCode).toBe(401);
    expect((await login(f.t, email, NEW_PASSWORD, nextCode(key2))).statusCode).toBe(200);
  });

  test('reinvite refuses self, unknown and disabled users', async () => {
    const f = await setup();
    for (const id of [f.admin.id, f.admin.id.toUpperCase()]) {
      const self = await adminReq(f, `/admin/users/${id}/invite`);
      expect(self.statusCode).toBe(400);
      expect(self.json()).toEqual({ error: 'CANNOT_REINVITE_SELF' });
    }
    expect(await userRow(f.t, f.admin.id)).toMatchObject({ password_hash: expect.any(String), totp_secret_enc: expect.any(Buffer) });

    const unknown = await adminReq(f, `/admin/users/${randomUUID()}/invite`);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'NOT_FOUND' });
    expect((await adminReq(f, '/admin/users/not-a-uuid/invite')).statusCode).toBe(400);

    const dev = await f.t.createUser('developer');
    expect((await adminReq(f, `/admin/users/${dev.id}/disable`)).statusCode).toBe(200);
    const disabled = await adminReq(f, `/admin/users/${dev.id}/invite`);
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json()).toEqual({ error: 'USER_DISABLED' });
    expect(await userRow(f.t, dev.id)).toMatchObject({ password_hash: expect.any(String), totp_secret_enc: expect.any(Buffer) });

    const { rows } = await f.t.deps.pool.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE action IN ('credential.reset', 'link.issue')`,
    );
    expect(rows[0].n).toBe(0);
    const links = await f.t.deps.pool.query('SELECT count(*)::int AS n FROM account_links');
    expect(links.rows[0].n).toBe(0);
  });

  test('duplicate email on invite returns 409 EMAIL_TAKEN', async () => {
    const f = await setup();
    const res = await adminReq(f, '/admin/users', { email: f.admin.email.toUpperCase(), role: 'developer' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'EMAIL_TAKEN' });
    const { rows } = await f.t.deps.pool.query(
      `SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM account_links) AS links,
              (SELECT count(*)::int FROM audit_log WHERE action IN ('user.create', 'link.issue')) AS audits`,
    );
    expect(rows[0]).toEqual({ users: 1, links: 0, audits: 0 });
  });

  test('POST /admin/users rejects a password field', async () => {
    const f = await setup();
    for (const payload of [
      { email: 'pw@test.local', password: NEW_PASSWORD, role: 'developer' },
      { email: 'pw@test.local', role: 'developer', totpSecret: 'JBSWY3DPEHPK3PXP' },
    ]) {
      const res = await adminReq(f, '/admin/users', payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('BAD_REQUEST');
      expect(res.body).not.toContain(NEW_PASSWORD);
    }
    const { rows } = await f.t.deps.pool.query('SELECT count(*)::int AS n FROM users');
    expect(rows[0].n).toBe(1);
  });

  test('invite pages send the security headers and never echo input', async () => {
    const f = await setup();
    const { token } = await invite(f);
    const hostile = `"><script>x</script>`;
    const responses: LightMyRequestResponse[] = [
      await get(f.t, token),
      await post(f.t, token, 'invite/verify', { code: hostile }),
      await post(f.t, token, 'invite/verify', {}),
      await post(f.t, token, 'invite/password', { step: hostile, password: hostile, confirm: hostile }),
      await post(f.t, token, 'invite/complete', { step: hostile, code: hostile }),
      await post(f.t, token, 'invite/resend'),
      await post(f.t, 'not-a-token', 'invite/verify', { code: '123456' }),
    ];
    expect(responses.map((r) => r.statusCode)).toEqual([200, 400, 400, 400, 400, 429, 404]);
    for (const res of responses) {
      expect(res.headers).toMatchObject(LINK_HEADERS);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.body).not.toMatch(/<script|<link|<img|src=|href=/i);
      expect(res.body).not.toContain(hostile);
    }
  });

  test('superseded and used invite links render the same invalid page on every invite route', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const superseded = tokenOf((await adminReq(f, `/admin/users/${dev.id}/invite`)).json<{ url: string }>().url);
    const current = tokenOf((await adminReq(f, `/admin/users/${dev.id}/invite`)).json<{ url: string }>().url);
    await completeInvite(f.t, current);
    const invalid = await get(f.t, randomBytes(32).toString('base64url'));
    const mailCount = (await sent(f.t)).length;
    for (const token of [superseded, current]) {
      expect((await get(f.t, token)).body).toBe(invalid.body);
      for (const path of ['invite/verify', 'invite/password', 'invite/complete', 'invite/resend']) {
        const res = await post(f.t, token, path, { code: '123456', step: 'x', password: NEW_PASSWORD, confirm: NEW_PASSWORD });
        expect(res.statusCode, path).toBe(404);
        expect(res.body).toBe(invalid.body);
      }
    }
    expect(await sent(f.t)).toHaveLength(mailCount);
    // An invite route on a link of another purpose is invalid too.
    const { url } = await withTx(f.t.deps.pool, (c) => f.t.deps.links.issue(c, dev.id, 'totp_reset', {}));
    expect((await post(f.t, tokenOf(url), 'invite/resend')).body).toBe(invalid.body);
    expect((await post(f.t, tokenOf(url), 'invite/verify', { code: '123456' })).body).toBe(invalid.body);
  });

  // Runs admin create + a full invite with a few failures, returning every secret that passed through.
  async function runInvite(f: Fixture): Promise<{ secrets: string[]; email: string }> {
    const { id, email, token, inviteUrl } = await invite(f);
    await get(f.t, token);
    const code = codeIn((await sent(f.t)).at(-1)!.text);
    await post(f.t, token, 'invite/verify', { code: otherCode(code) });
    const step = stepOf((await post(f.t, token, 'invite/verify', { code })).body);
    await post(f.t, token, 'invite/password', { step, password: 'short pw', confirm: 'short pw' });
    const qr = await post(f.t, token, 'invite/password', { step, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
    const key = keyOf(qr.body);
    const keyCode = totpCode(key);
    await post(f.t, token, 'invite/complete', { step: 'forged-step-token-value', code: keyCode });
    expect((await post(f.t, token, 'invite/complete', { step, code: keyCode })).statusCode).toBe(200);
    const reinviteUrl = (await adminReq(f, `/admin/users/${id}/invite`)).json<{ url: string }>().url;
    await sent(f.t);
    return {
      email,
      secrets: [
        inviteUrl,
        token,
        reinviteUrl,
        tokenOf(reinviteUrl),
        code,
        otherCode(code),
        step,
        key,
        keyCode,
        NEW_PASSWORD,
        'short pw',
        'forged-step-token-value',
      ],
    };
  }

  test('logs never contain invite urls, tokens, codes or form fields', async () => {
    const lines: string[] = [];
    const f = await setup({ logger: { level: 'trace', stream: { write: (l) => lines.push(l) } } });
    const { secrets, email } = await runInvite(f);
    const log = lines.join('');
    expect(log).toContain('/links/[redacted]/invite/complete');
    expect(log).toContain('/admin/users');
    for (const secret of secrets) expect(log, secret).not.toContain(needle(secret));
    expect(log).not.toContain(email);
  });

  test('audit details never contain invite tokens, codes or secrets', async () => {
    const f = await setup();
    const { secrets, email } = await runInvite(f);
    const { rows } = await f.t.deps.pool.query<{ detail: string }>('SELECT detail::text AS detail FROM audit_log');
    const all = rows.map((r) => r.detail).join('\n');
    expect(rows.length).toBeGreaterThan(5);
    for (const secret of secrets) expect(all, secret).not.toContain(needle(secret));
    expect(all).not.toContain(email);
  });
});
