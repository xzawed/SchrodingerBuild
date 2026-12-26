import { randomBytes, randomUUID } from 'node:crypto';
import { deriveArtifactKey } from '@sbuild/crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Config } from '../src/config.js';
import type { BuildAppOptions } from '../src/http/app.js';
import { SessionEpochError } from '../src/edit-sessions/edit-session-service.js';
import { UserDisabledError } from '../src/users/user-service.js';
import { createTestApp, type TestApp, type TestUser } from './helpers/app.js';

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const unknownSecret = () => `sbdc_${randomBytes(32).toString('base64url')}`;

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

const REDEEM = { method: 'POST', url: '/deploy-credentials/current/redeem' } as const;
const STATUS = { method: 'GET', url: '/deploy-credentials/current' } as const;
const MACHINE = [REDEEM, STATUS];

interface Made {
  id: string;
  label: string;
  secret: string;
  expiresAt: string;
}

describe('HTTP deploy credentials', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  interface Fixture {
    t: TestApp;
    projectId: string;
    admin: TestUser;
    adminToken: string;
  }

  async function setup(opts: { config?: Partial<Config>; logger?: BuildAppOptions['logger'] } = {}): Promise<Fixture> {
    t = await createTestApp(opts);
    const admin = await t.createUser('admin');
    const projectId = await t.deps.projectService.create(`p-${randomBytes(4).toString('hex')}`);
    const { accessToken } = await t.loginAs(admin);
    return { t, projectId, admin, adminToken: accessToken };
  }

  const base = (projectId: string) => `/admin/projects/${projectId}/deploy-credentials`;

  const post = (f: Fixture, payload: object, projectId = f.projectId, token = f.adminToken) =>
    f.t.app.inject({ method: 'POST', url: base(projectId), headers: bearer(token), payload });

  const list = (f: Fixture, projectId = f.projectId) =>
    f.t.app.inject({ method: 'GET', url: base(projectId), headers: bearer(f.adminToken) });

  const revoke = (f: Fixture, id: string, projectId = f.projectId) =>
    f.t.app.inject({ method: 'POST', url: `${base(projectId)}/${id}/revoke`, headers: bearer(f.adminToken) });

  async function make(f: Fixture, label = 'app', projectId = f.projectId): Promise<Made> {
    const res = await post(f, { label }, projectId);
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  const call = (f: Fixture, route: (typeof MACHINE)[number], secret: string) =>
    f.t.app.inject({ ...route, headers: bearer(secret) });
  const redeem = (f: Fixture, secret: string) => call(f, REDEEM, secret);
  const status = (f: Fixture, secret: string) => call(f, STATUS, secret);

  const expire = (f: Fixture, id: string) =>
    f.t.deps.pool.query(`UPDATE deploy_credentials SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);

  async function audits(f: Fixture, action: string) {
    const { rows } = await f.t.deps.pool.query<{
      user_id: string | null;
      project_id: string | null;
      result: string;
      detail: Record<string, unknown>;
    }>('SELECT user_id, project_id, result, detail FROM audit_log WHERE action = $1 ORDER BY id', [action]);
    return rows;
  }

  /** Records every DEK buffer a request reads. */
  function watchDeks(f: Fixture): Buffer[] {
    const { keyService } = f.t.deps;
    const read = keyService.getReadableProjectKeys.bind(keyService);
    const seen: Buffer[] = [];
    keyService.getReadableProjectKeys = async (projectId: string) => {
      const keys = await read(projectId);
      seen.push(...keys.map((k) => k.key));
      return keys;
    };
    return seen;
  }

  describe('admin routes', () => {
    test('an admin creates, lists and revokes; the create answer is no-store and the list has no secret', async () => {
      const f = await setup();
      const created = await post(f, { label: 'app-1', expiresInDays: 30 });
      expect(created.statusCode).toBe(201);
      expect(created.headers['cache-control']).toBe('no-store');
      const made = created.json<Made>();
      expect(Object.keys(made).sort()).toEqual(['expiresAt', 'id', 'label', 'secret']);
      expect(made.secret).toMatch(/^sbdc_[A-Za-z0-9_-]{43}$/);
      expect(Math.abs(Date.parse(made.expiresAt) - Date.now() - 30 * 86_400_000)).toBeLessThan(10_000);

      const listed = await list(f);
      expect(listed.statusCode).toBe(200);
      expect(listed.json()).toEqual([
        {
          id: made.id,
          label: 'app-1',
          createdBy: f.admin.id,
          createdAt: expect.any(String),
          expiresAt: made.expiresAt,
          lastUsedAt: null,
          revokedAt: null,
          revokeReason: null,
        },
      ]);
      expect(listed.body).not.toContain(made.secret);

      const revoked = await revoke(f, made.id);
      expect(revoked.statusCode).toBe(204);
      expect(revoked.body).toBe('');
      expect((await list(f)).json()[0]).toMatchObject({ revokedAt: expect.any(String), revokeReason: 'admin' });
      expect(await audits(f, 'deploy_credential.create')).toEqual([
        {
          user_id: f.admin.id,
          project_id: f.projectId,
          result: 'ok',
          detail: { credentialId: made.id, label: 'app-1', expiresAt: made.expiresAt },
        },
      ]);
    });

    test('a developer gets 403 and an anonymous caller 401 on all three routes', async () => {
      const f = await setup();
      const made = await make(f);
      const member = await f.t.createUser('developer');
      await f.t.deps.projectService.addMember(f.projectId, member.id);
      const { accessToken } = await f.t.loginAs(member);
      const requests = [
        { method: 'POST', url: base(f.projectId), payload: { label: 'x' } },
        { method: 'GET', url: base(f.projectId) },
        { method: 'POST', url: `${base(f.projectId)}/${made.id}/revoke` },
      ] as const;
      for (const r of requests) {
        const developer = await f.t.app.inject({ ...r, headers: bearer(accessToken) });
        expect(developer.statusCode, `${r.method} ${r.url}`).toBe(403);
        expect(developer.json()).toEqual({ error: 'FORBIDDEN' });
        expect((await f.t.app.inject(r)).statusCode, `${r.method} ${r.url}`).toBe(401);
      }
      expect((await list(f)).json()).toHaveLength(1);
      expect((await status(f, made.secret)).statusCode).toBe(200);
    });

    test('expiresInDays accepts 1 and 365, defaults to 90 and refuses 0, 366, 1.5, "90" and null', async () => {
      const f = await setup();
      const days = async (body: object) => {
        const res = await post(f, { label: 'app', ...body });
        expect(res.statusCode).toBe(201);
        return Math.round((Date.parse(res.json<Made>().expiresAt) - Date.now()) / 86_400_000);
      };
      expect(await days({ expiresInDays: 1 })).toBe(1);
      expect(await days({ expiresInDays: 365 })).toBe(365);
      expect(await days({})).toBe(90);
      for (const expiresInDays of [0, 366, 1.5, '90', null, -1]) {
        const res = await post(f, { label: 'app', expiresInDays });
        expect(res.statusCode, String(expiresInDays)).toBe(400);
        expect(res.json().error).toBe('BAD_REQUEST');
      }
      expect((await list(f)).json()).toHaveLength(3);
    });

    test('a label with @, a space, 65 characters or a leading dot is 400; an extra field is 400', async () => {
      const f = await setup();
      for (const label of ['a@b', 'a b', 'a'.repeat(65), '.a', '', 'a\n', '한글', 1]) {
        const res = await post(f, { label });
        expect(res.statusCode, JSON.stringify(label)).toBe(400);
        expect(res.json().error).toBe('BAD_REQUEST');
      }
      expect((await post(f, {})).statusCode).toBe(400);
      expect((await post(f, { label: 'app', secret: 'mine' })).statusCode).toBe(400);
      expect((await list(f)).json()).toEqual([]);
      expect((await post(f, { label: `A${'a.-_'.repeat(15)}xyz` })).statusCode).toBe(201);
    });

    test('a malformed project or credential id is 400 before any query; an unknown one is 404', async () => {
      const f = await setup();
      const responses = async (projectId: string, credentialId: string) => [
        await post(f, { label: 'app' }, projectId),
        await list(f, projectId),
        await revoke(f, credentialId, projectId),
      ];
      const { deployCredentials } = f.t.deps;
      const spies = [
        vi.spyOn(deployCredentials, 'create'),
        vi.spyOn(deployCredentials, 'list'),
        vi.spyOn(deployCredentials, 'revoke'),
      ];
      for (const res of await responses('not-a-uuid', randomUUID())) expect(res.statusCode).toBe(400);
      expect((await revoke(f, 'not-a-uuid')).statusCode).toBe(400);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      for (const res of await responses(randomUUID(), randomUUID())) {
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ error: 'NOT_FOUND' });
      }
    });

    test("revoke answers 204 twice, and 404 for another project's credential", async () => {
      const f = await setup();
      const made = await make(f);
      const other = await f.t.deps.projectService.create('other');
      expect((await revoke(f, made.id, other)).statusCode).toBe(404);
      expect((await status(f, made.secret)).statusCode).toBe(200);
      expect((await revoke(f, made.id)).statusCode).toBe(204);
      const first = (await list(f)).json();
      expect((await revoke(f, made.id)).statusCode).toBe(204);
      expect((await list(f)).json()).toEqual(first);
      expect(await audits(f, 'deploy_credential.revoke')).toHaveLength(1);
    });

    test('a create that races a session revocation of its admin is 401 INVALID_TOKEN', async () => {
      const f = await setup();
      const { deployCredentials, authService } = f.t.deps;
      const create = deployCredentials.create.bind(deployCredentials);
      deployCredentials.create = async (...args) => {
        await authService.revokeAllSessions(f.admin.id);
        return create(...args);
      };
      const res = await post(f, { label: 'app' });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'INVALID_TOKEN' });
      deployCredentials.create = create;
      // A token of the new epoch works: the route passes the token's epoch on, not a fixed one.
      const { accessToken } = await f.t.loginAs(f.admin);
      expect((await post(f, { label: 'app' }, f.projectId, accessToken)).statusCode).toBe(201);
    });

    test('the 21st live credential is 409 DEPLOY_CREDENTIAL_LIMIT', async () => {
      const f = await setup();
      const made: Made[] = [];
      for (let i = 0; i < 20; i++) made.push(await make(f, `app-${i}`));
      const res = await post(f, { label: 'one-more' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'DEPLOY_CREDENTIAL_LIMIT' });
      expect((await revoke(f, made[0]!.id)).statusCode).toBe(204);
      await make(f, 'one-more');
    });
  });

  describe('machine routes', () => {
    test('redeem returns only artifact keys', async () => {
      const f = await setup();
      const { keyService } = f.t.deps;
      await keyService.createProjectKey(f.projectId);
      const made = await make(f);
      const res = await redeem(f, made.secret);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const body = res.json();
      expect(Object.keys(body).sort()).toEqual(['artifactKeys', 'expiresAt', 'expiresInSec', 'projectId', 'purpose']);
      expect(body).toMatchObject({ projectId: f.projectId, purpose: 'run', expiresAt: made.expiresAt });
      expect(body.expiresInSec).toBeGreaterThan(89 * 86_400);

      const deks = await keyService.getReadableProjectKeys(f.projectId);
      expect(deks).toHaveLength(2);
      const byVersion = (a: { version: number }, b: { version: number }) => a.version - b.version;
      expect([...body.artifactKeys].sort(byVersion)).toEqual(
        deks
          .map((k) => ({ version: k.version, key: deriveArtifactKey(k.key).toString('base64'), status: k.status }))
          .sort(byVersion),
      );
      const nameKey = await keyService.getNameKey(f.projectId);
      for (const secret of [...deks.map((k) => k.key), nameKey]) expect(res.body).not.toContain(secret.toString('base64'));
      expect((await list(f)).json()[0].lastUsedAt).toEqual(expect.any(String));
    });

    test('after a rotation redeem returns both versions, and a destroyed version is gone', async () => {
      const f = await setup();
      const { keyService } = f.t.deps;
      const made = await make(f);
      const versions = async () =>
        (await redeem(f, made.secret))
          .json()
          .artifactKeys.map((k: { version: number; status: string }) => `${k.version}:${k.status}`)
          .sort();
      expect(await versions()).toEqual(['1:active']);
      await keyService.createProjectKey(f.projectId);
      expect(await versions()).toEqual(['1:readonly', '2:active']);
      await keyService.destroyProjectKey(f.projectId, 1);
      expect(await versions()).toEqual(['2:active']);
    });

    test('status returns projectId, expiresAt and expiresInSec, and does not touch last_used_at', async () => {
      const f = await setup();
      const made = await make(f);
      const res = await status(f, made.secret);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ projectId: f.projectId, expiresAt: made.expiresAt, expiresInSec: expect.any(Number) });
      expect(res.json().expiresInSec).toBeGreaterThan(89 * 86_400);
      expect(res.json().expiresInSec).toBeLessThanOrEqual(90 * 86_400);
      expect((await list(f)).json()[0].lastUsedAt).toBeNull();
    });

    test('unknown, revoked and expired secrets get 401 with their codes on both routes and an audit row each', async () => {
      const f = await setup();
      const revoked = await make(f, 'revoked');
      const expired = await make(f, 'expired');
      expect((await revoke(f, revoked.id)).statusCode).toBe(204);
      await expire(f, expired.id);
      const cases = [
        { secret: unknownSecret(), code: 'INVALID', detail: { reason: 'invalid' }, project: null },
        { secret: revoked.secret, code: 'REVOKED', detail: { credentialId: revoked.id, reason: 'revoked' }, project: f.projectId },
        { secret: expired.secret, code: 'EXPIRED', detail: { credentialId: expired.id, reason: 'expired' }, project: f.projectId },
      ];
      for (const [route, action] of [[REDEEM, 'deploy_credential.redeem'], [STATUS, 'deploy_credential.status']] as const) {
        for (const c of cases) {
          const res = await call(f, route, c.secret);
          expect(res.statusCode).toBe(401);
          expect(res.json()).toEqual({ error: `DEPLOY_CREDENTIAL_${c.code}` });
        }
        expect(await audits(f, action)).toEqual(
          cases.map((c) => ({ user_id: null, project_id: c.project, result: 'denied', detail: c.detail })),
        );
      }
    });

    test('a missing or malformed bearer is DEPLOY_CREDENTIAL_INVALID', async () => {
      const f = await setup();
      for (const route of MACHINE) {
        for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: 'Bearer ' }]) {
          const res = await f.t.app.inject({ ...route, headers });
          expect(res.statusCode).toBe(401);
          expect(res.json()).toEqual({ error: 'DEPLOY_CREDENTIAL_INVALID' });
        }
      }
    });

    test('a successful redeem is audited once and a successful status check never', async () => {
      const f = await setup();
      await f.t.deps.keyService.createProjectKey(f.projectId);
      const made = await make(f);
      expect((await status(f, made.secret)).statusCode).toBe(200);
      expect((await redeem(f, made.secret)).statusCode).toBe(200);
      const rows = await audits(f, 'deploy_credential.redeem');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ user_id: null, project_id: f.projectId, result: 'ok' });
      expect((rows[0]!.detail.versions as number[]).sort()).toEqual([1, 2]);
      expect(Object.keys(rows[0]!.detail).sort()).toEqual(['credentialId', 'versions']);
      expect(rows[0]!.detail.credentialId).toBe(made.id);
      expect(await audits(f, 'deploy_credential.status')).toEqual([]);
    });

    test('a revocation that commits during the key read is refused', async () => {
      const f = await setup();
      const made = await make(f);
      const { keyService, deployCredentials } = f.t.deps;
      const read = keyService.getReadableProjectKeys.bind(keyService);
      const deks: Buffer[] = [];
      keyService.getReadableProjectKeys = async (projectId: string) => {
        const keys = await read(projectId);
        deks.push(...keys.map((k) => k.key));
        await deployCredentials.revoke(f.projectId, made.id, { userId: f.admin.id });
        return keys;
      };
      derivedKeys.length = 0;
      const res = await redeem(f, made.secret);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'DEPLOY_CREDENTIAL_REVOKED' });
      expect(await audits(f, 'deploy_credential.redeem')).toEqual([
        { user_id: null, project_id: f.projectId, result: 'denied', detail: { credentialId: made.id, reason: 'revoked' } },
      ]);
      expect((await list(f)).json()[0].lastUsedAt).toBeNull();
      expect(deks).toHaveLength(1);
      expect(derivedKeys).toHaveLength(1);
      for (const key of [...deks, ...derivedKeys]) expect(key.every((b) => b === 0)).toBe(true);
    });

    test('redeem zeroes the DEKs it read and the artifact keys it derived', async () => {
      const f = await setup();
      await f.t.deps.keyService.createProjectKey(f.projectId);
      const made = await make(f);
      const deks = watchDeks(f);
      derivedKeys.length = 0;
      expect((await redeem(f, made.secret)).statusCode).toBe(200);
      expect(deks).toHaveLength(2);
      expect(derivedKeys).toHaveLength(2);
      for (const key of [...deks, ...derivedKeys]) expect(key.every((b) => b === 0)).toBe(true);
    });

    test('an access token, an edit-session token and a build token are refused on the machine routes', async () => {
      const f = await setup();
      await f.t.deps.projectService.addMember(f.projectId, f.admin.id);
      const edit = await f.t.app.inject({
        method: 'POST',
        url: `/projects/${f.projectId}/edit-sessions`,
        headers: bearer(f.adminToken),
        payload: { cloneId: randomUUID() },
      });
      expect(edit.statusCode).toBe(201);
      const run = await f.t.app.inject({
        method: 'POST',
        url: `/projects/${f.projectId}/build-tokens`,
        headers: bearer(f.adminToken),
        payload: { purpose: 'run' },
      });
      expect(run.statusCode).toBe(201);
      for (const token of [f.adminToken, edit.json().token, run.json().token]) {
        for (const route of MACHINE) {
          const res = await call(f, route, token);
          expect(res.statusCode).toBe(401);
          expect(res.json()).toEqual({ error: 'DEPLOY_CREDENTIAL_INVALID' });
        }
      }
    });

    test('a credential is refused as an access token, an edit-session token and a build token', async () => {
      const f = await setup();
      const made = await make(f);
      const headers = bearer(made.secret);
      const requests = [
        [{ method: 'GET', url: '/me', headers }, 'INVALID_TOKEN'],
        [{ method: 'GET', url: `/projects/${f.projectId}/keys/active`, headers }, 'INVALID_TOKEN'],
        [{ method: 'GET', url: base(f.projectId), headers }, 'INVALID_TOKEN'],
        [{ method: 'GET', url: '/edit-sessions/current/keys', headers }, 'EDIT_SESSION_INVALID'],
        [{ method: 'POST', url: '/build-tokens/redeem', payload: { token: made.secret } }, 'BUILD_TOKEN_INVALID'],
      ] as const;
      for (const [request, error] of requests) {
        const res = await f.t.app.inject(request);
        expect(res.statusCode, request.url).toBe(401);
        expect(res.json()).toEqual({ error });
      }
    });
  });

  describe('disabling the creator', () => {
    interface Leaver {
      user: TestUser;
      token: string;
    }

    async function leaver(f: Fixture): Promise<Leaver> {
      const user = await f.t.createUser('admin');
      return { user, token: (await f.t.loginAs(user)).accessToken };
    }

    async function makeAs(f: Fixture, who: Leaver, label = 'app', projectId = f.projectId): Promise<Made> {
      const res = await post(f, { label }, projectId, who.token);
      expect(res.statusCode).toBe(201);
      return res.json();
    }

    const adminReq = (f: Fixture, method: 'POST' | 'DELETE', url: string) =>
      f.t.app.inject({ method, url, headers: bearer(f.adminToken) });

    async function disable(f: Fixture, userId: string) {
      const res = await adminReq(f, 'POST', `/admin/users/${userId}/disable`);
      expect(res.statusCode).toBe(200);
      return res.json<{ rotatedProjects: string[]; revokedDeployCredentials: number }>();
    }

    const newProject = (f: Fixture) => f.t.deps.projectService.create(`p-${randomBytes(4).toString('hex')}`);

    test('disabling the creator revokes the live credentials and reports the count', async () => {
      const f = await setup();
      const who = await leaver(f);
      const [a, b] = [await makeAs(f, who, 'a'), await makeAs(f, who, 'b')];
      const other = await make(f, 'other');
      expect((await status(f, a.secret)).statusCode).toBe(200);

      expect(await disable(f, who.user.id)).toEqual({ rotatedProjects: [f.projectId], revokedDeployCredentials: 2 });

      for (const made of [a, b]) {
        for (const route of MACHINE) {
          const res = await call(f, route, made.secret);
          expect(res.statusCode).toBe(401);
          expect(res.json()).toEqual({ error: 'DEPLOY_CREDENTIAL_REVOKED' });
        }
      }
      // Someone else's credential for the same project lives on.
      expect((await status(f, other.secret)).statusCode).toBe(200);
      const reasons = Object.fromEntries(
        (await list(f)).json<Array<{ id: string; revokeReason: string | null }>>().map((c) => [c.id, c.revokeReason]),
      );
      expect(reasons).toEqual({ [a.id]: 'creator_disabled', [b.id]: 'creator_disabled', [other.id]: null });

      const revokes = await audits(f, 'deploy_credential.revoke');
      expect(revokes).toHaveLength(2);
      expect(revokes).toEqual(
        expect.arrayContaining(
          [a, b].map((made) => ({
            user_id: f.admin.id,
            project_id: f.projectId,
            result: 'ok',
            detail: { credentialId: made.id, label: made.label, reason: 'creator_disabled' },
          })),
        ),
      );
      expect((await audits(f, 'user.disable')).map((r) => r.detail)).toEqual([
        { targetUserId: who.user.id, rotatedProjects: [f.projectId], revokedDeployCredentials: 2 },
      ]);
    });

    test('disabling an admin who is not a member rotates the keys of the projects they made credentials for', async () => {
      const f = await setup();
      const untouched = await newProject(f);
      const who = await leaver(f);
      await makeAs(f, who, 'a');
      await makeAs(f, who, 'b');

      expect((await disable(f, who.user.id)).rotatedProjects).toEqual([f.projectId]);

      const { projectService, keyService } = f.t.deps;
      expect(await projectService.get(f.projectId)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
      expect(await projectService.get(untouched)).toMatchObject({ rekeyRequired: false, activeVersion: 1 });
      const old = await keyService.getProjectKey(f.projectId, 1);
      expect(old.status).toBe('readonly');
      expect(old.key.some((b) => b !== 0)).toBe(true);
      // A new credential still opens what was sealed before the rotation.
      const next = await make(f, 'next');
      const keys = (await redeem(f, next.secret)).json<{ artifactKeys: Array<{ version: number }> }>().artifactKeys;
      expect(keys.map((k) => k.version).sort()).toEqual([1, 2]);
    });

    test('an expired or already revoked credential still puts its project in the rotation', async () => {
      const f = await setup();
      const second = await newProject(f);
      const who = await leaver(f);
      const expired = await makeAs(f, who, 'expired');
      const revoked = await makeAs(f, who, 'revoked', second);
      await expire(f, expired.id);
      expect((await revoke(f, revoked.id, second)).statusCode).toBe(204);
      // A rotation since then changes nothing: whether the leaver redeemed after it is not known.
      await f.t.deps.projectService.rotateKey(second);

      expect(await disable(f, who.user.id)).toEqual({
        rotatedProjects: [f.projectId, second].sort(),
        revokedDeployCredentials: 0,
      });
      // The earlier reason stays, and an expired credential is not marked revoked.
      expect((await list(f, second)).json()[0]).toMatchObject({ revokeReason: 'admin' });
      expect((await list(f)).json()[0]).toMatchObject({ revokedAt: null, revokeReason: null });
      expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
      expect(await f.t.deps.projectService.get(second)).toMatchObject({ rekeyRequired: true, activeVersion: 3 });
    });

    test('a project that is both a membership and a credential project is rotated once, in project id order', async () => {
      const f = await setup();
      const [both, memberOnly] = [await newProject(f), await newProject(f)];
      const who = await leaver(f);
      for (const id of [both, memberOnly]) await f.t.deps.projectService.addMember(id, who.user.id);
      await makeAs(f, who, 'a', both);
      await makeAs(f, who, 'b', f.projectId);

      const expected = [both, memberOnly, f.projectId].sort();
      expect((await disable(f, who.user.id)).rotatedProjects).toEqual(expected);
      expect((await audits(f, 'dek.rotate')).map((r) => r.project_id)).toEqual(expected);
      for (const id of expected) expect(await f.t.deps.projectService.get(id)).toMatchObject({ activeVersion: 2 });
    });

    test('disabling someone who made no credential rotates only memberships and reports 0', async () => {
      const f = await setup();
      const member = await newProject(f);
      const made = await make(f);
      const who = await f.t.createUser('developer');
      await f.t.deps.projectService.addMember(member, who.id);

      expect(await disable(f, who.id)).toEqual({ rotatedProjects: [member], revokedDeployCredentials: 0 });
      expect((await status(f, made.secret)).statusCode).toBe(200);
      expect(await f.t.deps.projectService.get(member)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
      expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ rekeyRequired: false, activeVersion: 1 });
    });

    test('a second disable answers { rotatedProjects: [], revokedDeployCredentials: 0 }', async () => {
      const f = await setup();
      const who = await leaver(f);
      await makeAs(f, who);
      await disable(f, who.user.id);
      expect(await disable(f, who.user.id)).toEqual({ rotatedProjects: [], revokedDeployCredentials: 0 });
      expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ activeVersion: 2 });
      expect(await audits(f, 'user.disable')).toHaveLength(1);
    });

    test('enabling again leaves the credentials revoked', async () => {
      const f = await setup();
      const who = await leaver(f);
      const made = await makeAs(f, who);
      await disable(f, who.user.id);
      expect((await adminReq(f, 'POST', `/admin/users/${who.user.id}/enable`)).statusCode).toBe(204);
      expect((await status(f, made.secret)).json()).toEqual({ error: 'DEPLOY_CREDENTIAL_REVOKED' });
    });

    test('removing a member, revoking sessions and resetting a password or an OTP leave credentials live', async () => {
      const f = await setup();
      const who = await leaver(f);
      await f.t.deps.projectService.addMember(f.projectId, who.user.id);
      const made = await makeAs(f, who);
      const user = `/admin/users/${who.user.id}`;
      for (const [method, url] of [
        ['DELETE', `/admin/projects/${f.projectId}/members/${who.user.id}`],
        ['POST', `${user}/sessions/revoke`],
        ['POST', `${user}/password/reset`],
      ] as const) {
        expect((await adminReq(f, method, url)).statusCode, url).toBe(200);
        expect((await redeem(f, made.secret)).statusCode, url).toBe(200);
      }
      // A second account: an OTP reset is refused once the password is cleared.
      const other = await leaver(f);
      const theirs = await makeAs(f, other);
      expect((await adminReq(f, 'POST', `/admin/users/${other.user.id}/totp/reset`)).statusCode).toBe(200);
      expect((await redeem(f, theirs.secret)).statusCode).toBe(200);
    });

    test('create racing a disable of its creator never leaves a live credential', async () => {
      const f = await setup();
      const { deployCredentials, userService, authService, projectService, links, pool } = f.t.deps;
      const seen = { created: 0, refused: 0 };
      for (let i = 0; i < 20; i++) {
        const { id: userId } = await f.t.createUser('admin');
        const create = () =>
          deployCredentials.create(
            { projectId: f.projectId, label: 'app', expiresInDays: 1, sessionEpoch: 0 },
            { userId },
          );
        const disableNow = () => userService.disable(userId, { auth: authService, projects: projectService, links, credentials: deployCredentials });
        // Whoever starts first usually gets the users row first, so both orders come up.
        const createFirst = i % 2 === 0;
        const first = createFirst ? create() : disableNow();
        const second = createFirst ? disableNow() : create();
        const [r1, r2] = await Promise.allSettled([first, second]);
        const [created, disabled] = createFirst ? [r1, r2] : [r2, r1];

        expect(disabled!.status).toBe('fulfilled');
        const { rows } = await pool.query<{ live: number; total: number }>(
          `SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS live, count(*)::int AS total
             FROM deploy_credentials WHERE created_by = $1`,
          [userId],
        );
        if (created!.status === 'fulfilled') {
          seen.created++;
          expect(rows[0]).toEqual({ live: 0, total: 1 });
          expect((disabled as PromiseFulfilledResult<unknown>).value).toEqual({
            rotatedProjects: [f.projectId],
            revokedDeployCredentials: 1,
          });
        } else {
          seen.refused++;
          const err: unknown = (created as PromiseRejectedResult).reason;
          expect(err instanceof UserDisabledError || err instanceof SessionEpochError).toBe(true);
          expect(rows[0]).toEqual({ live: 0, total: 0 });
        }
      }
      expect(seen.created).toBeGreaterThan(0);
      expect(seen.refused).toBeGreaterThan(0);
    }, 60_000);

    test('create racing a key rotation of the same project does not deadlock', async () => {
      const f = await setup();
      const { deployCredentials, projectService } = f.t.deps;
      for (let i = 0; i < 10; i++) {
        const create = () =>
          deployCredentials.create(
            { projectId: f.projectId, label: 'app', expiresInDays: 1, sessionEpoch: 0 },
            { userId: f.admin.id },
          );
        const rotate = () => projectService.rotateKey(f.projectId);
        // Postgres breaks a deadlock by failing one side, so both must also succeed.
        await Promise.all(i % 2 === 0 ? [create(), rotate()] : [rotate(), create()]);
      }
      expect(await projectService.get(f.projectId)).toMatchObject({ activeVersion: 11 });
      expect((await list(f)).json()).toHaveLength(10);
    }, 15_000);
  });

  describe('limits', () => {
    test('sixty status checks a minute from one credential pass and the next is 429', async () => {
      const f = await setup({ config: { deployCredentialRateLimitPerMin: 60 } });
      const made = await make(f);
      for (let i = 0; i < 60; i++) expect((await status(f, made.secret)).statusCode).toBe(200);
      const limited = await status(f, made.secret);
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toEqual({ error: 'RATE_LIMITED' });
    });

    test("two credentials behind one IP do not use each other's limit", async () => {
      const f = await setup({ config: { deployCredentialRateLimitPerMin: 2 } });
      const a = await make(f, 'a');
      const b = await make(f, 'b');
      expect((await status(f, a.secret)).statusCode).toBe(200);
      expect((await status(f, a.secret)).statusCode).toBe(200);
      const limited = await status(f, a.secret);
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await status(f, b.secret)).statusCode).toBe(200);
      expect((await redeem(f, a.secret)).statusCode).toBe(200);
    });

    test('revoked and expired credentials still answer 401 after unknown secrets from its IP hit 429', async () => {
      const f = await setup({ config: { tokenRateLimitPerMin: 2 } });
      const made = await make(f);
      const expired = await make(f, 'expired');
      expect((await revoke(f, made.id)).statusCode).toBe(204);
      await expire(f, expired.id);
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) statuses.push((await status(f, unknownSecret())).statusCode);
      expect(statuses).toEqual([401, 401, 429]);
      // The bucket is one for both routes, and per address.
      expect((await redeem(f, unknownSecret())).statusCode).toBe(429);
      const elsewhere = await f.t.app.inject({ ...STATUS, headers: bearer(unknownSecret()), remoteAddress: '192.0.2.7' });
      expect(elsewhere.statusCode).toBe(401);
      expect(await audits(f, 'deploy_credential.status')).toHaveLength(3);
      expect((await status(f, made.secret)).json()).toEqual({ error: 'DEPLOY_CREDENTIAL_REVOKED' });
      expect((await status(f, expired.secret)).json()).toEqual({ error: 'DEPLOY_CREDENTIAL_EXPIRED' });
    });

    test('two revoked credentials do not share a bucket, and each is capped before it is audited', async () => {
      const f = await setup({ config: { deployCredentialRateLimitPerMin: 2 } });
      const a = await make(f, 'a');
      const b = await make(f, 'b');
      for (const c of [a, b]) expect((await revoke(f, c.id)).statusCode).toBe(204);
      expect((await status(f, a.secret)).statusCode).toBe(401);
      expect((await status(f, a.secret)).statusCode).toBe(401);
      const limited = await status(f, a.secret);
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // One bucket for both routes.
      expect((await redeem(f, a.secret)).statusCode).toBe(429);
      expect(await audits(f, 'deploy_credential.redeem')).toEqual([]);
      expect(await audits(f, 'deploy_credential.status')).toHaveLength(2);
      expect((await status(f, b.secret)).json()).toEqual({ error: 'DEPLOY_CREDENTIAL_REVOKED' });
      expect((await redeem(f, b.secret)).json()).toEqual({ error: 'DEPLOY_CREDENTIAL_REVOKED' });
      expect((await status(f, b.secret)).statusCode).toBe(429);
    });
  });

  test('no log line and no audit row carries the secret', async () => {
    const lines: string[] = [];
    const f = await setup({ logger: { level: 'trace', stream: { write: (line) => void lines.push(line) } } });
    const made = await make(f);
    const unknown = unknownSecret();
    for (const route of MACHINE) {
      expect((await call(f, route, made.secret)).statusCode).toBe(200);
      expect((await call(f, route, unknown)).statusCode).toBe(401);
    }
    const key = (await redeem(f, made.secret)).json().artifactKeys[0].key as string;
    expect((await list(f)).statusCode).toBe(200);
    // A secret pasted into the path instead of the header.
    expect((await f.t.app.inject({ method: 'GET', url: `/deploy-credentials/${made.secret}` })).statusCode).toBe(404);
    expect((await revoke(f, made.id)).statusCode).toBe(204);
    for (const route of MACHINE) expect((await call(f, route, made.secret)).statusCode).toBe(401);

    const logs = lines.join('\n');
    expect(logs).toContain('/deploy-credentials/current/redeem');
    const { rows } = await f.t.deps.pool.query<{ row: string }>('SELECT a::text AS row FROM audit_log a');
    const audit = JSON.stringify(rows);
    for (const secret of [made.secret, made.secret.slice('sbdc_'.length), unknown, key]) {
      expect(logs).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
  });
});
