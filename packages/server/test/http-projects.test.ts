import { randomBytes, randomUUID } from 'node:crypto';
import { decryptFile, deriveArtifactKey, encryptFile } from '@sbuild/crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { createTestApp, type TestApp, type TestUser } from './helpers/app.js';

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

// Every artifact key the server derives, so a test can check the redeem zeroized it afterwards.
const derivedKeys = vi.hoisted(() => [] as Buffer[]);
vi.mock('@sbuild/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sbuild/crypto')>();
  return {
    ...actual,
    deriveArtifactKey: (dek: Uint8Array) => {
      const key = actual.deriveArtifactKey(dek);
      derivedKeys.push(key);
      return key;
    },
  };
});

describe('HTTP projects, keys and build tokens', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  interface Fixture {
    t: TestApp;
    projectId: string;
    member: TestUser;
    memberToken: string;
  }

  async function setup(config: Partial<Config> = {}): Promise<Fixture> {
    t = await createTestApp({ config });
    const member = await t.createUser('developer');
    const projectId = await t.deps.projectService.create(`p-${randomBytes(4).toString('hex')}`);
    await t.deps.projectService.addMember(projectId, member.id);
    const { accessToken } = await t.loginAs(member);
    return { t, projectId, member, memberToken: accessToken };
  }

  /** Without `body` the request has no body at all, as every caller sent before M3-A. */
  async function issueBuildToken(f: Fixture, body?: object): Promise<string> {
    const res = await f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/build-tokens`,
      headers: bearer(f.memberToken),
      ...(body === undefined ? {} : { payload: body }),
    });
    expect(res.statusCode).toBe(201);
    return res.json().token;
  }

  const redeem = (f: Fixture, token: unknown) =>
    f.t.app.inject({ method: 'POST', url: '/build-tokens/redeem', payload: { token } });

  test('GET /projects lists only member projects', async () => {
    const f = await setup();
    await f.t.deps.projectService.create('not-mine');
    const res = await f.t.app.inject({ method: 'GET', url: '/projects', headers: bearer(f.memberToken) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([await f.t.deps.projectService.get(f.projectId)]);
    expect((await f.t.app.inject({ method: 'GET', url: '/projects' })).statusCode).toBe(401);
  });

  test('member gets project detail', async () => {
    const f = await setup();
    const res = await f.t.app.inject({ method: 'GET', url: `/projects/${f.projectId}`, headers: bearer(f.memberToken) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: f.projectId, name: expect.any(String), rekeyRequired: false, activeVersion: 1 });
  });

  test('no route hands a data key to an access token', async () => {
    const f = await setup();
    for (const url of [`/projects/${f.projectId}/keys/active`, `/projects/${f.projectId}/keys/1`]) {
      const res = await f.t.app.inject({ method: 'GET', url, headers: bearer(f.memberToken) });
      expect(res.statusCode, url).toBe(404);
      expect(res.json()).toEqual({ error: 'NOT_FOUND' });
    }
  });

  test('non-member gets 403 on build-tokens, rekey-complete and project detail', async () => {
    const f = await setup();
    const admin = await f.t.loginAs(await f.t.createUser('admin'));
    const outsider = await f.t.loginAs(await f.t.createUser('developer'));
    const requests = [
      { method: 'GET', url: `/projects/${f.projectId}` },
      { method: 'POST', url: `/projects/${f.projectId}/build-tokens` },
      { method: 'POST', url: `/projects/${f.projectId}/rekey-complete`, payload: { version: 1 } },
      { method: 'POST', url: `/projects/${randomUUID()}/rekey-complete`, payload: { version: 1 } },
      { method: 'POST', url: `/projects/${randomUUID()}/build-tokens` },
    ] as const;
    for (const token of [admin.accessToken, outsider.accessToken]) {
      for (const r of requests) {
        const res = await f.t.app.inject({ ...r, headers: bearer(token) });
        expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
        expect(res.json()).toEqual({ error: 'FORBIDDEN' });
      }
    }
    const { rows } = await f.t.deps.pool.query(`SELECT result, detail FROM audit_log WHERE action = 'build_token.issue'`);
    expect(rows).toEqual(Array(4).fill({ result: 'denied', detail: { reason: 'not_member', purpose: 'build' } }));
    const { rows: tokens } = await f.t.deps.pool.query('SELECT count(*)::int AS n FROM build_tokens');
    expect(tokens[0].n).toBe(0);
  });

  test('a refused project lookup is recorded, up to a limit per user', async () => {
    const f = await setup({ tokenRateLimitPerMin: 4 });
    const user = await f.t.createUser('developer');
    const { accessToken } = await f.t.loginAs(user);
    const unknown = randomUUID();
    const lookup = (id: string, headers: Record<string, string> = bearer(accessToken)) =>
      f.t.app.inject({ method: 'GET', url: `/projects/${id}`, headers });
    const rows = async () =>
      (
        await f.t.deps.pool.query(
          `SELECT user_id, project_id, result, ip, client, detail FROM audit_log WHERE action = 'project.read' ORDER BY id`,
        )
      ).rows;

    // Neither a request without a valid token nor a member's own lookup is recorded.
    expect((await lookup(f.projectId, {})).statusCode).toBe(401);
    expect((await lookup(f.projectId, bearer(f.memberToken))).statusCode).toBe(200);
    expect(await rows()).toEqual([]);

    for (const id of [f.projectId, unknown]) {
      const res = await lookup(id);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: 'FORBIDDEN' });
    }
    const row = { user_id: user.id, result: 'denied', ip: '127.0.0.1', client: 'unknown', detail: { reason: 'not_member' } };
    expect(await rows()).toEqual([
      { ...row, project_id: f.projectId },
      { ...row, project_id: unknown },
    ]);

    for (let i = 0; i < 4; i++) expect((await lookup(unknown)).statusCode).toBe(403);
    expect(await rows()).toHaveLength(4);
    // Admin attempts have their own limit, so lookups cannot use up their rows.
    const admin = await f.t.app.inject({ method: 'GET', url: '/admin/users', headers: bearer(accessToken) });
    expect(admin.statusCode).toBe(403);
    const { rows: denied } = await f.t.deps.pool.query(`SELECT user_id FROM audit_log WHERE action = 'admin.denied'`);
    expect(denied).toEqual([{ user_id: user.id }]);
  });

  test('refused build token and rekey requests of a non-member are recorded up to the same limit, each on its own', async () => {
    const f = await setup({ tokenRateLimitPerMin: 3 });
    const outsiders = [await f.t.createUser('developer'), await f.t.createUser('developer')];
    const tokens = [(await f.t.loginAs(outsiders[0]!)).accessToken, (await f.t.loginAs(outsiders[1]!)).accessToken];
    const base = `/projects/${f.projectId}`;
    const requests = [
      { method: 'POST', url: `${base}/build-tokens`, payload: { purpose: 'run' } },
      { method: 'POST', url: `${base}/rekey-complete`, payload: { version: 1 } },
    ] as const;
    const send = async (token: string, times: number) => {
      for (const r of requests) {
        for (let i = 0; i < times; i++) {
          const res = await f.t.app.inject({ ...r, headers: bearer(token) });
          expect(res.statusCode, `${r.method} ${r.url} #${i}`).toBe(403);
          expect(res.json()).toEqual({ error: 'FORBIDDEN' });
        }
      }
    };
    const rowsOf = async (user: TestUser) =>
      (
        await f.t.deps.pool.query(
          `SELECT action, project_id, result, ip, client, detail FROM audit_log
            WHERE user_id = $1 AND action IN ('build_token.issue', 'rekey.complete') ORDER BY id`,
          [user.id],
        )
      ).rows;
    const row = (action: string, detail: object) => ({
      action,
      project_id: f.projectId,
      result: 'denied',
      ip: '127.0.0.1',
      client: 'unknown',
      detail: { ...detail, reason: 'not_member' },
    });

    await send(tokens[0]!, 5);
    expect(await rowsOf(outsiders[0]!)).toEqual([
      ...Array(3).fill(row('build_token.issue', { purpose: 'run' })),
      ...Array(3).fill(row('rekey.complete', { version: 1 })),
    ]);
    // Another user's refusals have their own count, and a member's requests are not counted at all.
    await send(tokens[1]!, 1);
    expect(await rowsOf(outsiders[1]!)).toEqual([
      row('build_token.issue', { purpose: 'run' }),
      row('rekey.complete', { version: 1 }),
    ]);
    for (let i = 0; i < 5; i++) await issueBuildToken(f);
    expect(await rowsOf(f.member)).toHaveLength(5);
  });

  const accessAfterRefresh = async (f: Fixture, user: TestUser): Promise<string> => {
    const { refreshToken } = await f.t.loginAs(user);
    const refreshed = await f.t.app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken } });
    expect(refreshed.statusCode).toBe(200);
    return refreshed.json().accessToken;
  };

  test('a build or run token needs a fresh login, and the refusal is recorded', async () => {
    const f = await setup();
    const accessToken = await accessAfterRefresh(f, f.member);

    for (const purpose of ['build', 'run']) {
      const res = await f.t.app.inject({
        method: 'POST',
        url: `/projects/${f.projectId}/build-tokens`,
        headers: bearer(accessToken),
        payload: { purpose },
      });
      expect(res.statusCode, purpose).toBe(401);
      expect(res.json()).toEqual({ error: 'REAUTH_REQUIRED' });
    }

    const { pool } = f.t.deps;
    expect((await pool.query('SELECT count(*)::int AS n FROM build_tokens')).rows[0].n).toBe(0);
    const { rows } = await pool.query(
      `SELECT user_id, project_id, result, ip, client, detail FROM audit_log WHERE action = 'build_token.issue' ORDER BY id`,
    );
    const row = { user_id: f.member.id, project_id: f.projectId, result: 'denied', ip: '127.0.0.1', client: 'unknown' };
    expect(rows).toEqual([
      { ...row, detail: { purpose: 'build', reason: 'reauth_required' } },
      { ...row, detail: { purpose: 'run', reason: 'reauth_required' } },
    ]);
  });

  test('a build token is refused once the login is older than EDIT_SESSION_LOGIN_MAX_AGE_SEC', async () => {
    const f = await setup();
    const loggedInAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(loggedInAt + 302_000);
      const stale = await f.t.app.inject({
        method: 'POST',
        url: `/projects/${f.projectId}/build-tokens`,
        headers: bearer(f.memberToken),
      });
      expect(stale.statusCode).toBe(401);
      expect(stale.json()).toEqual({ error: 'REAUTH_REQUIRED' });

      vi.setSystemTime(loggedInAt + 290_000);
      await issueBuildToken(f);
    } finally {
      vi.useRealTimers();
    }
  });

  test('refusals for an old login share the limit on build token refusals', async () => {
    const f = await setup({ tokenRateLimitPerMin: 3 });
    const outsider = await f.t.createUser('developer');
    const old = await accessAfterRefresh(f, outsider);
    const { accessToken: fresh } = await f.t.loginAs(outsider);
    const ask = (token: string) =>
      f.t.app.inject({ method: 'POST', url: `/projects/${f.projectId}/build-tokens`, headers: bearer(token) });

    expect((await ask(old)).statusCode).toBe(401);
    expect((await ask(fresh)).statusCode).toBe(403);
    for (let i = 0; i < 3; i++) expect((await ask(old)).statusCode).toBe(401);

    const { rows } = await f.t.deps.pool.query(
      `SELECT detail->>'reason' AS reason FROM audit_log WHERE action = 'build_token.issue' ORDER BY id`,
    );
    expect(rows.map((r) => r.reason)).toEqual(['reauth_required', 'not_member', 'reauth_required']);
  });

  test('a redeemed key decrypts a file encrypted by @sbuild/crypto with the same key', async () => {
    const f = await setup();
    const serverKey = await f.t.deps.keyService.getActiveProjectKey(f.projectId);
    const plaintext = Buffer.from('fn main() { println!("secret"); }');
    const encrypted = encryptFile({
      key: serverKey.key,
      projectId: f.projectId,
      dekVersion: serverKey.version,
      relPath: 'src/main.rs',
      plaintext,
    });

    const res = await redeem(f, await issueBuildToken(f));
    expect(res.statusCode).toBe(200);
    const [key] = res.json().keys;
    expect(key).toEqual({ version: 1, key: expect.any(String), status: 'active' });
    const fetched = Buffer.from(key.key, 'base64');
    expect(fetched).toHaveLength(32);

    const { plaintext: decrypted } = decryptFile({
      data: encrypted,
      relPath: 'src/main.rs',
      getKey: (pid, v) => (pid === f.projectId && v === key.version ? fetched : undefined),
    });
    expect(decrypted.equals(plaintext)).toBe(true);
  });

  test('malformed path params return 400 without reaching the database', async () => {
    const f = await setup();
    for (const url of ['/projects/not-a-uuid', `/projects/${f.projectId}x`]) {
      const res = await f.t.app.inject({ method: 'GET', url, headers: bearer(f.memberToken) });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error).toBe('BAD_REQUEST');
    }
    const post = await f.t.app.inject({
      method: 'POST',
      url: '/projects/1%27%3B--/build-tokens',
      headers: bearer(f.memberToken),
    });
    expect(post.statusCode).toBe(400);
    const { rows } = await f.t.deps.pool.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE action IN ('project.read', 'build_token.issue')`,
    );
    expect(rows[0].n).toBe(0);
  });

  test('build token redeems once with all readable keys', async () => {
    const f = await setup();
    const { keyService, pool } = f.t.deps;
    await keyService.createProjectKey(f.projectId);
    await keyService.createProjectKey(f.projectId);
    await keyService.destroyProjectKey(f.projectId, 1);
    const token = await issueBuildToken(f);

    const res = await f.t.app.inject({
      method: 'POST',
      url: '/build-tokens/redeem',
      headers: { 'x-schrodinger-client': 'container' },
      payload: { token },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['keys', 'nameKey', 'projectId', 'purpose']);
    expect(body.projectId).toBe(f.projectId);
    expect(body.purpose).toBe('build');
    expect(Buffer.from(body.nameKey, 'base64')).toHaveLength(32);
    expect(body.nameKey).toBe((await keyService.getNameKey(f.projectId)).toString('base64'));
    expect(body.keys.map((k: { version: number; status: string }) => [k.version, k.status])).toEqual([
      [2, 'readonly'],
      [3, 'active'],
    ]);
    for (const k of body.keys) {
      expect(Buffer.from(k.key, 'base64').equals((await keyService.getProjectKey(f.projectId, k.version)).key)).toBe(
        true,
      );
    }

    const again = await redeem(f, token);
    expect(again.statusCode).toBe(401);
    expect(again.json()).toEqual({ error: 'BUILD_TOKEN_USED' });

    const { rows } = await pool.query(
      `SELECT action, result, user_id, project_id, client, detail FROM audit_log
        WHERE action LIKE 'build_token.%' ORDER BY id`,
    );
    expect(rows).toEqual([
      { action: 'build_token.issue', result: 'ok', user_id: f.member.id, project_id: f.projectId, client: 'unknown', detail: { purpose: 'build' } },
      { action: 'build_token.redeem', result: 'ok', user_id: f.member.id, project_id: f.projectId, client: 'container', detail: { purpose: 'build', versions: [2, 3], nameKey: true } },
      { action: 'build_token.redeem', result: 'denied', user_id: f.member.id, project_id: f.projectId, client: 'unknown', detail: { reason: 'used' } },
    ]);
  });

  test('a run token redeems to the artifact keys of every readable version and nothing else', async () => {
    const f = await setup();
    const { keyService, pool } = f.t.deps;
    await keyService.createProjectKey(f.projectId);
    const token = await issueBuildToken(f, { purpose: 'run' });

    const res = await redeem(f, token);

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['artifactKeys', 'projectId', 'purpose']);
    expect(body).toMatchObject({ projectId: f.projectId, purpose: 'run' });
    expect(body.artifactKeys.map((k: { version: number; status: string }) => [k.version, k.status])).toEqual([
      [1, 'readonly'],
      [2, 'active'],
    ]);
    for (const k of body.artifactKeys) {
      const dek = (await keyService.getProjectKey(f.projectId, k.version)).key;
      const key = Buffer.from(k.key, 'base64');
      expect(key.equals(deriveArtifactKey(dek))).toBe(true);
      expect(key.equals(dek)).toBe(false);
    }
    const { rows } = await pool.query(
      `SELECT action, result, detail FROM audit_log WHERE action LIKE 'build_token.%' ORDER BY id`,
    );
    expect(rows).toEqual([
      { action: 'build_token.issue', result: 'ok', detail: { purpose: 'run' } },
      { action: 'build_token.redeem', result: 'ok', detail: { purpose: 'run', versions: [1, 2] } },
    ]);
  });

  test('issue accepts no body, {} and a purpose and rejects anything else', async () => {
    const f = await setup();
    const url = `/projects/${f.projectId}/build-tokens`;
    const post = (payload: object) => f.t.app.inject({ method: 'POST', url, headers: bearer(f.memberToken), payload });
    await issueBuildToken(f);
    await issueBuildToken(f, {});
    await issueBuildToken(f, { purpose: 'build' });
    await issueBuildToken(f, { purpose: 'run' });

    for (const bad of [{ purpose: 'deploy' }, { purpose: 'run', x: 1 }, { purpose: 1 }]) {
      const res = await post(bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('BAD_REQUEST');
    }
    // An empty JSON body is a 400 on every route (docs/server.md "공통 HTTP").
    const empty = await f.t.app.inject({
      method: 'POST',
      url,
      headers: { ...bearer(f.memberToken), 'content-type': 'application/json' },
      payload: '',
    });
    expect(empty.statusCode).toBe(400);

    const { rows } = await f.t.deps.pool.query(
      'SELECT purpose, count(*)::int AS n FROM build_tokens GROUP BY purpose ORDER BY purpose',
    );
    expect(rows).toEqual([
      { purpose: 'build', n: 3 },
      { purpose: 'run', n: 1 },
    ]);
  });

  test('the build redeem zeroes the DEKs and the name key it read, and after a refusal too', async () => {
    const f = await setup();
    const { keyService, projectService } = f.t.deps;
    await keyService.createProjectKey(f.projectId);
    const real = {
      keys: (await keyService.getReadableProjectKeys(f.projectId)).map((k) => k.key.toString('base64')),
      nameKey: (await keyService.getNameKey(f.projectId)).toString('base64'),
    };
    const read = keyService.getReadableProjectKeys.bind(keyService);
    const readName = keyService.getNameKey.bind(keyService);
    const handedOut: Buffer[] = [];
    keyService.getReadableProjectKeys = async (projectId: string) => {
      const keys = await read(projectId);
      handedOut.push(...keys.map((k) => k.key));
      return keys;
    };
    keyService.getNameKey = async (projectId: string) => {
      const key = await readName(projectId);
      handedOut.push(key);
      return key;
    };
    const [token, refusedToken] = [await issueBuildToken(f), await issueBuildToken(f)];

    const res = await redeem(f, token);

    expect(res.statusCode).toBe(200);
    // The answer still holds the keys: it was made before they were zeroed.
    const body = res.json() as { keys: Array<{ key: string }>; nameKey: string };
    expect({ keys: body.keys.map((k) => k.key), nameKey: body.nameKey }).toEqual(real);
    expect(real.keys).toHaveLength(2);
    expect(handedOut).toHaveLength(3);
    for (const key of handedOut) expect(key.every((b) => b === 0)).toBe(true);

    handedOut.length = 0;
    const collect = keyService.getReadableProjectKeys;
    keyService.getReadableProjectKeys = async (projectId: string) => {
      const keys = await collect(projectId);
      await projectService.removeMember(f.projectId, f.member.id);
      return keys;
    };
    const refused = await redeem(f, refusedToken);

    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });
    expect(handedOut).toHaveLength(2);
    for (const key of handedOut) expect(key.every((b) => b === 0)).toBe(true);
  });

  test('the run redeem zeroes the DEKs it read and the artifact keys it derived', async () => {
    const f = await setup();
    const { keyService } = f.t.deps;
    await keyService.createProjectKey(f.projectId);
    const read = keyService.getReadableProjectKeys.bind(keyService);
    const handedOut: Buffer[] = [];
    keyService.getReadableProjectKeys = async (projectId: string) => {
      const keys = await read(projectId);
      handedOut.push(...keys.map((k) => k.key));
      return keys;
    };
    const token = await issueBuildToken(f, { purpose: 'run' });
    derivedKeys.length = 0;

    const res = await redeem(f, token);

    expect(res.statusCode).toBe(200);
    expect(res.json().purpose).toBe('run');
    const answered = (res.json().artifactKeys as Array<{ key: string }>).map((k) => Buffer.from(k.key, 'base64'));
    expect(answered.map((key) => key.some((b) => b !== 0))).toEqual([true, true]);
    expect(handedOut).toHaveLength(2);
    for (const key of handedOut) expect(key.every((b) => b === 0)).toBe(true);
    expect(derivedKeys).toHaveLength(2);
    for (const key of derivedKeys) expect(key.every((b) => b === 0)).toBe(true);
  });

  test('a run redeem refused after the key read zeroes the DEKs and the artifact keys too', async () => {
    const f = await setup();
    const { keyService, projectService } = f.t.deps;
    const token = await issueBuildToken(f, { purpose: 'run' });
    const read = keyService.getReadableProjectKeys.bind(keyService);
    const handedOut: Buffer[] = [];
    keyService.getReadableProjectKeys = async (projectId: string) => {
      const keys = await read(projectId);
      handedOut.push(...keys.map((k) => k.key));
      await projectService.removeMember(f.projectId, f.member.id);
      return keys;
    };
    derivedKeys.length = 0;

    const res = await redeem(f, token);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });
    expect(handedOut).toHaveLength(1);
    expect(derivedKeys).toHaveLength(1);
    for (const key of [...handedOut, ...derivedKeys]) expect(key.every((b) => b === 0)).toBe(true);
  });

  test('redeem after 300s returns BUILD_TOKEN_EXPIRED', async () => {
    const f = await setup();
    const token = await issueBuildToken(f);
    await f.t.deps.pool.query(`UPDATE build_tokens SET expires_at = now() - interval '1 second'`);
    const res = await redeem(f, token);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'BUILD_TOKEN_EXPIRED' });
  });

  test('redeem of garbage token returns BUILD_TOKEN_INVALID', async () => {
    const f = await setup();
    const res = await redeem(f, randomBytes(32).toString('base64url'));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });
    const { rows } = await f.t.deps.pool.query(
      `SELECT user_id, project_id, result, detail FROM audit_log WHERE action = 'build_token.redeem'`,
    );
    expect(rows).toEqual([{ user_id: null, project_id: null, result: 'denied', detail: { reason: 'unknown' } }]);
  });

  test('redeem with a malformed body returns 400', async () => {
    const f = await setup();
    for (const token of [undefined, '', 42, 'x'.repeat(257)]) {
      const res = await redeem(f, token);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('BAD_REQUEST');
    }
  });

  test('redeem fails if issuing user was disabled after issue', async () => {
    const f = await setup();
    const token = await issueBuildToken(f);
    await f.t.deps.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [f.member.id]);
    const res = await redeem(f, token);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });
  });

  test('key responses carry Cache-Control: no-store', async () => {
    const f = await setup();
    const headers = bearer(f.memberToken);
    const issue = await f.t.app.inject({ method: 'POST', url: `/projects/${f.projectId}/build-tokens`, headers });
    const redeemed = await redeem(f, issue.json().token);
    for (const res of [issue, redeemed]) {
      expect(res.statusCode).toBeLessThan(300);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  async function needRekey(f: Fixture): Promise<void> {
    const other = await f.t.createUser('developer');
    await f.t.deps.projectService.addMember(f.projectId, other.id);
    await f.t.deps.projectService.removeMember(f.projectId, other.id);
    expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
  }

  const rekeyComplete = (f: Fixture, payload: unknown, token = f.memberToken) =>
    f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/rekey-complete`,
      headers: { ...bearer(token), 'x-schrodinger-client': 'cli' },
      ...(payload !== undefined && { payload: payload as object }),
    });

  test('rekey-complete with the active version clears rekeyRequired and is audited', async () => {
    const f = await setup();
    await needRekey(f);

    const res = await rekeyComplete(f, { version: 2 });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ rekeyRequired: false, activeVersion: 2 });

    const { rows } = await f.t.deps.pool.query(
      `SELECT user_id, project_id, result, client, detail FROM audit_log WHERE action = 'rekey.complete'`,
    );
    expect(rows).toEqual([
      { user_id: f.member.id, project_id: f.projectId, result: 'ok', client: 'cli', detail: { version: 2 } },
    ]);
  });

  test('rekey-complete with a stale version returns 409 REKEY_STALE and keeps the flag', async () => {
    const f = await setup();
    await needRekey(f);
    const res = await rekeyComplete(f, { version: 1 });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'REKEY_STALE' });
    expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ rekeyRequired: true });
  });

  test('rekey-complete returns 409 REKEY_IN_PROGRESS while an edit session holds the rekey lease', async () => {
    const f = await setup();
    await needRekey(f);
    const issued = await f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/edit-sessions`,
      headers: bearer(f.memberToken),
      payload: { cloneId: randomUUID() },
    });
    expect(issued.statusCode).toBe(201);
    const lease = (method: 'POST' | 'DELETE') =>
      f.t.app.inject({ method, url: '/edit-sessions/current/rekey-lease', headers: bearer(issued.json().token) });
    expect((await lease('POST')).statusCode).toBe(200);

    const res = await rekeyComplete(f, { version: 2 });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'REKEY_IN_PROGRESS' });
    expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ rekeyRequired: true });

    expect((await lease('DELETE')).statusCode).toBe(204);
    expect((await rekeyComplete(f, { version: 2 })).statusCode).toBe(204);
    expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ rekeyRequired: false });
  });

  test('rekey-complete with a malformed body returns 400', async () => {
    const f = await setup();
    await needRekey(f);
    for (const payload of [undefined, {}, { version: 0 }, { version: 1.5 }, { version: '2' }, { version: 2 ** 31 }]) {
      const res = await rekeyComplete(f, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error).toBe('BAD_REQUEST');
    }
    expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ rekeyRequired: true });
  });

  test('rekey-complete racing the member removal cannot clear the flag the removal set', async () => {
    const f = await setup();
    const { pool, keyService, projectService } = f.t.deps;
    const removal = await pool.connect();
    try {
      await removal.query('BEGIN');
      await removal.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [
        f.projectId,
        f.member.id,
      ]);
      await keyService.createProjectKey(f.projectId, removal);
      await removal.query('UPDATE projects SET rekey_required = true WHERE id = $1', [f.projectId]);

      const pending = rekeyComplete(f, { version: 2 });
      for (let i = 0; ; i++) {
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows[0]!.n > 0) break;
        if (i > 200) throw new Error('rekey-complete never waited on the removal');
        await new Promise((r) => setTimeout(r, 10));
      }
      await removal.query('COMMIT');

      const res = await pending;
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: 'FORBIDDEN' });
    } finally {
      removal.release();
    }
    expect(await projectService.get(f.projectId)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
  });

  test('audit log never contains key material or build tokens', async () => {
    const f = await setup();
    const token = await issueBuildToken(f);
    const redeemed = await redeem(f, token);
    await redeem(f, token);
    const runToken = await issueBuildToken(f, { purpose: 'run' });
    const runRedeemed = await redeem(f, runToken);
    expect(runRedeemed.statusCode).toBe(200);
    const { rows } = await f.t.deps.pool.query(`SELECT string_agg(detail::text, ' ') AS all FROM audit_log`);
    expect(redeemed.json().keys).toHaveLength(1);
    expect(rows[0].all).not.toContain(redeemed.json().keys[0].key);
    expect(rows[0].all).not.toContain(redeemed.json().nameKey);
    expect(rows[0].all).not.toContain(token);
    expect(rows[0].all).not.toContain(runToken);
    for (const k of runRedeemed.json().artifactKeys) expect(rows[0].all).not.toContain(k.key);
  });
});
