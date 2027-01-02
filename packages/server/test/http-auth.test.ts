import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { createTestApp, totpCode, type TestApp } from './helpers/app.js';

const TOKEN_PAIR_KEYS = ['accessExpiresAt', 'accessToken', 'refreshExpiresAt', 'refreshToken'];

describe('HTTP auth', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  async function start(opts?: Parameters<typeof createTestApp>[0]): Promise<TestApp> {
    t = await createTestApp(opts);
    return t;
  }

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  test('GET /healthz returns ok', async () => {
    const { app } = await start();
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  test('login → /me returns user without password_hash or totp fields', async () => {
    const { app, deps, createUser } = await start();
    const user = await createUser('developer', 'Dev@Test.local');

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'x-schrodinger-client': 'cli' },
      payload: { email: 'dev@test.local', password: user.password, totp: totpCode(user.totpSecret) },
    });
    expect(login.statusCode).toBe(200);
    const pair = login.json();
    expect(Object.keys(pair).sort()).toEqual(TOKEN_PAIR_KEYS);

    const me = await app.inject({ method: 'GET', url: '/me', headers: bearer(pair.accessToken) });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ id: user.id, email: 'dev@test.local', role: 'developer' });

    await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'x-schrodinger-client': 'evil<script>' },
      payload: { email: 'dev@test.local', password: 'wrong password!', totp: '000000' },
    });
    const { rows } = await deps.pool.query('SELECT result, ip, client FROM audit_log WHERE action = $1 ORDER BY id', [
      'login',
    ]);
    expect(rows).toEqual([
      { result: 'ok', ip: '127.0.0.1', client: 'cli' },
      { result: 'denied', ip: '127.0.0.1', client: 'unknown' },
    ]);
  });

  test('login with bad body returns 400 BAD_REQUEST', async () => {
    const { app } = await start();
    const secret = 'super-secret-password-value';
    const bodies = [
      { payload: { email: 'a@test.local', password: secret } },
      { payload: { email: 'a@test.local', password: secret, totp: 123456 } },
      { payload: { email: ['a@test.local'], password: secret, totp: '123456' } },
      { payload: `{"email":"a@test.local","password":"${secret}"`, headers: { 'content-type': 'application/json' } },
      { payload: undefined },
    ];
    for (const body of bodies) {
      const res = await app.inject({ method: 'POST', url: '/auth/login', ...body });
      expect(res.statusCode).toBe(400);
      const json = res.json();
      expect(json.error).toBe('BAD_REQUEST');
      expect(Object.keys(json).every((k) => k === 'error' || k === 'message')).toBe(true);
      expect(res.body).not.toContain(secret);
    }
  });

  test('a login whose OTP is not six digits returns 400 and leaves no trace on the account', async () => {
    const { app, deps, createUser } = await start();
    const user = await createUser('developer');
    const login = (totp: string) =>
      app.inject({ method: 'POST', url: '/auth/login', payload: { email: user.email, password: user.password, totp } });

    for (const totp of ['', '      ', '12345', '1234567', '12345a', '-12345', '\uff11\uff12\uff13\uff14\uff15\uff16', '1 '.repeat(20)]) {
      const res = await login(totp);
      expect(res.statusCode, JSON.stringify(totp)).toBe(400);
      expect(res.json().error, JSON.stringify(totp)).toBe('BAD_REQUEST');
      if (totp.trim() !== '') expect(res.body, JSON.stringify(totp)).not.toContain(totp);
    }
    const { rows } = await deps.pool.query('SELECT failed_password_count, failed_totp_count FROM users WHERE id = $1', [user.id]);
    expect(rows).toEqual([{ failed_password_count: 0, failed_totp_count: 0 }]);
    expect((await deps.pool.query(`SELECT 1 FROM audit_log WHERE action = 'login'`)).rowCount).toBe(0);
  });

  test('a login ignores white space in the OTP, which authenticator apps show in groups', async () => {
    const { app, createUser } = await start();
    const user = await createUser('developer');
    const code = totpCode(user.totpSecret);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: user.password, totp: ` ${code.slice(0, 3)} ${code.slice(3)}\n` },
    });
    expect(res.statusCode).toBe(200);
  });

  test('login with control characters in the email returns 400, and ignores whitespace around it', async () => {
    const { app, createUser } = await start();
    const user = await createUser('developer', 'dev@test.local');
    const login = (email: string) =>
      app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email, password: user.password, totp: totpCode(user.totpSecret) },
      });
    for (const c of ['\u0000', '\u0007', '\n', '\u007f', '\u009b']) {
      const res = await login(`dev${c}@test.local`);
      const label = `U+${c.charCodeAt(0).toString(16)}`;
      expect(res.statusCode, label).toBe(400);
      expect(res.json().error, label).toBe('BAD_REQUEST');
    }
    expect((await login('   ')).statusCode).toBe(401);
    expect((await login('\tDev@Test.local\n')).statusCode).toBe(200);
  });

  test('login and refresh answers carry Cache-Control: no-store', async () => {
    const { app, createUser } = await start();
    const user = await createUser('developer');
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    const credentials = { email: user.email, password: user.password, totp: totpCode(user.totpSecret) };

    const login = await post('/auth/login', credentials);
    const refresh = await post('/auth/refresh', { refreshToken: login.json().refreshToken });
    const refused = [
      await post('/auth/login', { ...credentials, password: 'wrong password!' }),
      await post('/auth/refresh', { refreshToken: 'unknown' }),
      await post('/auth/refresh', {}),
    ];
    expect([login, refresh, ...refused].map((r) => r.statusCode)).toEqual([200, 200, 401, 401, 400]);
    for (const res of [login, refresh, ...refused]) expect(res.headers['cache-control']).toBe('no-store');
  });

  test('11th login attempt in a minute returns 429', async () => {
    const { app } = await start({ config: { loginRateLimitPerMin: 10 } });
    const attempt = (remoteAddress?: string) =>
      app.inject({
        method: 'POST',
        url: '/auth/login',
        remoteAddress,
        payload: { email: 'nobody@test.local', password: 'not the password', totp: '123456' },
      });

    for (let i = 0; i < 10; i++) {
      const res = await attempt();
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    }
    const limited = await attempt();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'RATE_LIMITED' });

    expect((await attempt('203.0.113.9')).statusCode).toBe(401);
  });

  test('token endpoints return 429 per IP after TOKEN_RATE_LIMIT_PER_MIN and do not audit the 429', async () => {
    const { app, deps } = await start({ config: { tokenRateLimitPerMin: 3 } });
    const garbage = randomBytes(32).toString('base64url');
    const endpoints = [
      { url: '/auth/refresh', payload: { refreshToken: garbage }, status: 401 },
      { url: '/auth/logout', payload: { refreshToken: garbage }, status: 204 },
      { url: '/build-tokens/redeem', payload: { token: garbage }, status: 401 },
    ];
    for (const { url, payload, status } of endpoints) {
      const send = (remoteAddress?: string) => app.inject({ method: 'POST', url, payload, remoteAddress });
      for (let i = 0; i < 3; i++) expect((await send()).statusCode, url).toBe(status);
      const limited = await send();
      expect(limited.statusCode, url).toBe(429);
      expect(limited.json()).toEqual({ error: 'RATE_LIMITED' });
      expect((await send('203.0.113.9')).statusCode, url).toBe(status);
    }

    const { rows } = await deps.pool.query(
      `SELECT action, count(*)::int AS n FROM audit_log
        WHERE action IN ('refresh', 'logout', 'build_token.redeem') GROUP BY action ORDER BY action`,
    );
    expect(rows).toEqual([
      { action: 'build_token.redeem', n: 4 },
      { action: 'refresh', n: 4 },
    ]);
  });

  const spoofedLogin = (app: TestApp['app'], i: number) =>
    app.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress: '198.51.100.1',
      headers: { 'x-forwarded-for': `203.0.113.${i + 1}` },
      payload: { email: 'nobody@test.local', password: 'not the password', totp: '123456' },
    });

  test('by default a spoofed X-Forwarded-For does not change the rate-limit key', async () => {
    const { app, deps } = await start({ config: { loginRateLimitPerMin: 10 } });
    expect(deps.config.trustProxy).toBe(false);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await spoofedLogin(app, i)).statusCode);
    expect(statuses).toEqual([...Array<number>(10).fill(401), 429]);
    const { rows } = await deps.pool.query(`SELECT DISTINCT ip FROM audit_log WHERE action = 'login'`);
    expect(rows).toEqual([{ ip: '198.51.100.1' }]);
  });

  test('with trustProxy 1 the X-Forwarded-For client address is the rate-limit key', async () => {
    const { app, deps } = await start({ config: { loginRateLimitPerMin: 10, trustProxy: 1 } });
    for (let i = 0; i < 11; i++) expect((await spoofedLogin(app, i)).statusCode).toBe(401);
    const { rows } = await deps.pool.query<{ ip: string }>(`SELECT ip FROM audit_log WHERE action = 'login' ORDER BY id`);
    expect(rows.map((r) => r.ip)).toEqual(Array.from({ length: 11 }, (_, i) => `203.0.113.${i + 1}`));
  });

  test('refresh and reuse flow over HTTP', async () => {
    const { app, createUser, loginAs } = await start();
    const user = await createUser('admin');
    const p1 = await loginAs(user);
    const refresh = (refreshToken: string) =>
      app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken } });

    const r2 = await refresh(p1.refreshToken);
    expect(r2.statusCode).toBe(200);
    const p2 = r2.json();
    expect(Object.keys(p2).sort()).toEqual(TOKEN_PAIR_KEYS);
    expect(p2.refreshToken).not.toBe(p1.refreshToken);
    expect(p2.refreshExpiresAt).toBe(p1.refreshExpiresAt);
    expect((await app.inject({ method: 'GET', url: '/me', headers: bearer(p2.accessToken) })).statusCode).toBe(200);

    const reused = await refresh(p1.refreshToken);
    expect(reused.statusCode).toBe(401);
    expect(reused.json()).toEqual({ error: 'REFRESH_REUSED' });
    const afterReuse = await refresh(p2.refreshToken);
    expect(afterReuse.statusCode).toBe(401);
    expect(afterReuse.json()).toEqual({ error: 'REFRESH_REUSED' });

    const unknown = await refresh(randomBytes(32).toString('base64url'));
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual({ error: 'INVALID_TOKEN' });

    const bad = await app.inject({ method: 'POST', url: '/auth/refresh', payload: {} });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'BAD_REQUEST' });
  });

  test('logout makes refresh token unusable', async () => {
    const { app, deps, createUser, loginAs } = await start();
    const user = await createUser('developer');
    const pair = await loginAs(user);

    const logout = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { 'x-schrodinger-client': 'extension' },
      payload: { refreshToken: pair.refreshToken },
    });
    expect(logout.statusCode).toBe(204);
    expect(logout.body).toBe('');
    const { rows } = await deps.pool.query(`SELECT user_id, result, ip, client FROM audit_log WHERE action = 'logout'`);
    expect(rows).toEqual([{ user_id: user.id, result: 'ok', ip: '127.0.0.1', client: 'extension' }]);

    const refresh = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: pair.refreshToken } });
    expect(refresh.statusCode).toBe(401);
    expect(refresh.json()).toEqual({ error: 'INVALID_TOKEN' });

    const unknown = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      payload: { refreshToken: randomBytes(32).toString('base64url') },
    });
    expect(unknown.statusCode).toBe(204);
  });

  test('/me with missing or garbage bearer returns 401', async () => {
    const { app, deps, createUser, loginAs } = await start();
    const user = await createUser('developer');
    const pair = await loginAs(user);

    const headerSets = [{}, bearer('garbage'), { authorization: 'Bearer ' }, { authorization: `Basic ${pair.accessToken}` }];
    for (const headers of headerSets) {
      const res = await app.inject({ method: 'GET', url: '/me', headers });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'INVALID_TOKEN' });
    }

    await deps.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);
    const disabled = await app.inject({ method: 'GET', url: '/me', headers: bearer(pair.accessToken) });
    expect(disabled.statusCode).toBe(401);
    expect(disabled.json()).toEqual({ error: 'USER_DISABLED' });
  });

  test('requireAdmin returns 401 without a user and 403 for developers', async () => {
    const { app, createUser, loginAs } = await start();
    app.get('/admin-probe', { preHandler: app.requireAdmin }, async () => ({ ok: true }));
    const dev = await loginAs(await createUser('developer'));
    const admin = await loginAs(await createUser('admin'));

    const anonymous = await app.inject({ method: 'GET', url: '/admin-probe' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toEqual({ error: 'INVALID_TOKEN' });
    const forbidden = await app.inject({ method: 'GET', url: '/admin-probe', headers: bearer(dev.accessToken) });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ error: 'FORBIDDEN' });
    const allowed = await app.inject({ method: 'GET', url: '/admin-probe', headers: bearer(admin.accessToken) });
    expect(allowed.statusCode).toBe(200);
  });

  test('trustProxy true takes the leftmost X-Forwarded-For entry, 1 the rightmost', async () => {
    const cases = [
      { trustProxy: true, ip: '203.0.113.66' },
      { trustProxy: 1, ip: '192.0.2.10' },
    ] as const;
    for (const { trustProxy, ip } of cases) {
      const { app, deps, drop } = await start({ config: { trustProxy } });
      await app.inject({
        method: 'POST',
        url: '/auth/login',
        remoteAddress: '198.51.100.1',
        headers: { 'x-forwarded-for': '203.0.113.66, 192.0.2.10' },
        payload: { email: 'nobody@test.local', password: 'not the password', totp: '123456' },
      });
      const { rows } = await deps.pool.query(`SELECT ip FROM audit_log WHERE action = 'login'`);
      expect(rows, `trustProxy ${trustProxy}`).toEqual([{ ip }]);
      await drop();
      t = undefined;
    }
  });

  test('requireHttps rejects plain http but allows x-forwarded-proto https', async () => {
    const { app, createUser } = await start({ config: { requireHttps: true, trustProxy: 1 } });
    const user = await createUser('developer');
    const login = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/auth/login',
        headers,
        payload: { email: user.email, password: user.password, totp: totpCode(user.totpSecret) },
      });

    const plain = await login({});
    expect(plain.statusCode).toBe(400);
    expect(plain.json()).toEqual({ error: 'HTTPS_REQUIRED' });
    const me = await app.inject({ method: 'GET', url: '/me' });
    expect(me.statusCode).toBe(400);
    expect(me.json()).toEqual({ error: 'HTTPS_REQUIRED' });

    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);

    const forwarded = await login({ 'x-forwarded-proto': 'https' });
    expect(forwarded.statusCode).toBe(200);
  });

  test('requireHttps ignores x-forwarded-proto when the proxy is not trusted', async () => {
    const { app } = await start({ config: { requireHttps: true, trustProxy: false } });
    const res = await app.inject({ method: 'GET', url: '/me', headers: { 'x-forwarded-proto': 'https' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'HTTPS_REQUIRED' });
  });

  test('500 errors do not leak internal messages', async () => {
    const { app, deps, createUser, loginAs } = await start();
    const pair = await loginAs(await createUser('developer'));
    await deps.pool.query('ALTER TABLE users RENAME TO users_moved');

    const res = await app.inject({ method: 'GET', url: '/me', headers: bearer(pair.accessToken) });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'INTERNAL' });
  });

  test('a 5xx logs the name, code and stack of the error and nothing else it carries', async () => {
    const lines: string[] = [];
    const { app } = await start({ logger: { level: 'trace', stream: { write: (l) => void lines.push(l) } } });
    const secret = randomBytes(16).toString('hex');
    // A pg error can carry all of these; the client holds the connection string.
    const carried = {
      code: '08006',
      detail: `Key (email)=(${secret})`,
      where: secret,
      cause: new Error(secret),
      client: { connectionParameters: { password: secret }, connectionString: `postgres://u:${secret}@db/x` },
    };
    app.get('/fail-probe', async () => {
      throw Object.assign(new Error('connection lost'), carried);
    });
    app.get('/refuse-probe', async () => {
      throw Object.assign(new Error('not acceptable'), { statusCode: 406 });
    });

    const res = await app.inject({ method: 'GET', url: '/fail-probe' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'INTERNAL' });
    expect((await app.inject({ method: 'GET', url: '/refuse-probe' })).statusCode).toBe(406);

    const failures = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === 'request failed');
    expect(failures).toEqual([
      {
        level: 50,
        time: expect.any(Number),
        pid: expect.any(Number),
        hostname: expect.any(String),
        reqId: expect.any(String),
        errName: 'Error',
        errCode: '08006',
        errStack: expect.stringMatching(/^Error: connection lost\r?\n\s+at /),
        msg: 'request failed',
      },
    ]);
    expect(lines.join('')).not.toContain(secret);
  });

  test('unknown routes return 404 NOT_FOUND', async () => {
    const { app } = await start();
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'NOT_FOUND' });
  });

  test('logs contain no passwords, tokens or TOTP codes', async () => {
    const lines: string[] = [];
    const { app, createUser } = await start({ logger: { level: 'trace', stream: { write: (l) => lines.push(l) } } });
    const user = await createUser('developer');
    const code = totpCode(user.totpSecret);

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: user.password, totp: code },
    });
    const pair = login.json();
    await app.inject({ method: 'GET', url: '/me', headers: bearer(pair.accessToken) });
    await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: pair.refreshToken } });
    await app.inject({ method: 'GET', url: '/nope', headers: bearer(pair.accessToken) });

    const log = lines.join('');
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [user.password, pair.accessToken, pair.refreshToken, `"${code}"`, user.totpSecret]) {
      expect(log).not.toContain(secret);
    }
  });
});
