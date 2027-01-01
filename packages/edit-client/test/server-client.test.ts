import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiError, InvalidServerUrlError, NetworkError, ServerClient } from '../src/index.js';

interface Recorded {
  method: string;
  url: string;
  authorization: string | undefined;
  client: string | undefined;
  contentType: string | undefined;
  body: unknown;
}

type Reply = { status: number; headers?: Record<string, string>; body?: unknown } | 'hang';

interface FakeServer {
  url: string;
  requests: Recorded[];
}

const servers: Server[] = [];

async function fakeServer(handle: (r: Recorded) => Reply): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const rec: Recorded = {
        method: req.method!,
        url: req.url!,
        authorization: req.headers.authorization,
        client: req.headers['x-schrodinger-client'] as string | undefined,
        contentType: req.headers['content-type'],
        body: raw === '' ? undefined : JSON.parse(raw),
      };
      requests.push(rec);
      const reply = handle(rec);
      if (reply === 'hang') return;
      res.writeHead(reply.status, {
        ...(reply.body !== undefined && { 'content-type': 'application/json' }),
        ...reply.headers,
      });
      res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('ServerClient', () => {
  test('normalizeBaseUrl accepts https and loopback http only', () => {
    expect(ServerClient.normalizeBaseUrl('https://a.example/')).toBe('https://a.example');
    expect(ServerClient.normalizeBaseUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(ServerClient.normalizeBaseUrl('http://localhost:8080')).toBe('http://localhost:8080');
    expect(ServerClient.normalizeBaseUrl('http://[::1]:8080')).toBe('http://[::1]:8080');
    expect(ServerClient.normalizeBaseUrl('https://a.example/sbuild/')).toBe('https://a.example/sbuild');
    for (const bad of ['http://10.0.0.5', 'ftp://x', 'not a url', 'http://localhost.a.example']) {
      expect(() => ServerClient.normalizeBaseUrl(bad), bad).toThrow(InvalidServerUrlError);
    }
    // Refused, not left out without a word: the address that is stored and shown is the one that was given.
    for (const bad of ['https://user@a.example', 'https://:word@a.example', 'https://a.example/sbuild?x=1', 'https://a.example/#x']) {
      expect(() => ServerClient.normalizeBaseUrl(bad), bad).toThrow(InvalidServerUrlError);
    }
    expect(() => new ServerClient('http://10.0.0.5')).toThrow(InvalidServerUrlError);
  });

  test('login, issue and keys send the documented bodies, the client header and decode base64 keys', async () => {
    const dek = randomBytes(32);
    const nameKey = randomBytes(32);
    const old = randomBytes(32);
    const access = 'access-' + randomBytes(8).toString('hex');
    const refresh = 'refresh-' + randomBytes(8).toString('hex');
    const session = 'session-' + randomBytes(8).toString('hex');
    const projectId = '8d0f3c55-1b4e-4c55-9a43-2f4a3f1f6a10';
    const cloneId = '0b3c1f4e-9d2a-4f6b-8e7d-5c4b3a291807';
    const srv = await fakeServer((r) => {
      switch (`${r.method} ${r.url}`) {
        case 'POST /auth/login':
          return {
            status: 200,
            body: { accessToken: access, accessExpiresAt: 'x', refreshToken: refresh, refreshExpiresAt: 'y' },
          };
        case 'POST /auth/logout':
          return { status: 204 };
        case `POST /projects/${projectId}/edit-sessions`:
          return {
            status: 201,
            body: {
              token: session,
              expiresAt: '2026-11-02T00:00:00.000Z',
              expiresInSec: 86400,
              dek: { version: 2, key: dek.toString('base64') },
              nameKey: nameKey.toString('base64'),
            },
          };
        case 'POST /edit-sessions/current/heartbeat':
          return {
            status: 200,
            body: {
              status: 'active',
              expiresAt: '2026-11-02T00:00:00.000Z',
              expiresInSec: 86390,
              activeVersion: 2,
              rekeyRequired: true,
            },
          };
        case 'GET /edit-sessions/current/keys':
          return { status: 200, body: { dek: { version: 2, key: dek.toString('base64') }, nameKey: nameKey.toString('base64') } };
        case 'GET /edit-sessions/current/keys/1':
          return { status: 200, body: { version: 1, key: old.toString('base64'), status: 'readonly' } };
        case 'DELETE /edit-sessions/current':
          return { status: 204 };
        default:
          return { status: 404, body: { error: 'NOT_FOUND' } };
      }
    });
    const client = new ServerClient(srv.url + '/');

    expect(await client.login('dev@test.local', 'pw', '123456')).toEqual({
      accessToken: access,
      accessExpiresAt: 'x',
      refreshToken: refresh,
      refreshExpiresAt: 'y',
    });
    const issued = await client.issueEditSession(access, projectId, cloneId);
    await client.logout(refresh);
    const hb = await client.heartbeat(session);
    const keys = await client.currentKeys(session);
    const v1 = await client.keyVersion(session, 1);
    await client.endEditSession(session);

    expect(issued.token).toBe(session);
    expect(issued.expiresInSec).toBe(86400);
    expect(issued.dek.version).toBe(2);
    for (const k of [issued.dek.key, issued.nameKey, keys.dek.key, keys.nameKey, v1.key]) {
      expect(Buffer.isBuffer(k)).toBe(true);
      expect(k).toHaveLength(32);
    }
    expect(issued.dek.key.equals(dek)).toBe(true);
    expect(issued.nameKey.equals(nameKey)).toBe(true);
    expect(keys.dek).toEqual({ version: 2, key: dek });
    expect(keys.nameKey.equals(nameKey)).toBe(true);
    expect(v1).toEqual({ version: 1, key: old, status: 'readonly' });
    expect(hb).toEqual({
      expiresAt: '2026-11-02T00:00:00.000Z',
      expiresInSec: 86390,
      activeVersion: 2,
      rekeyRequired: true,
    });

    expect(srv.requests.map((r) => [r.method, r.url, r.authorization, r.body])).toEqual([
      ['POST', '/auth/login', undefined, { email: 'dev@test.local', password: 'pw', totp: '123456' }],
      ['POST', `/projects/${projectId}/edit-sessions`, `Bearer ${access}`, { cloneId }],
      ['POST', '/auth/logout', undefined, { refreshToken: refresh }],
      ['POST', '/edit-sessions/current/heartbeat', `Bearer ${session}`, undefined],
      ['GET', '/edit-sessions/current/keys', `Bearer ${session}`, undefined],
      ['GET', '/edit-sessions/current/keys/1', `Bearer ${session}`, undefined],
      ['DELETE', '/edit-sessions/current', `Bearer ${session}`, undefined],
    ]);
    for (const r of srv.requests) {
      expect(r.client).toBe('extension');
      // Fastify rejects an empty body declared as JSON.
      expect(r.contentType).toBe(r.body === undefined ? undefined : 'application/json');
    }
  });

  test('rekey lease, release and completion use the edit session token', async () => {
    const session = 'session-' + randomBytes(8).toString('hex');
    const srv = await fakeServer((r) => {
      switch (`${r.method} ${r.url}`) {
        case 'POST /edit-sessions/current/rekey-lease':
          return { status: 200, body: { expiresAt: '2026-11-04T01:30:00.000Z', expiresInSec: 1800, activeVersion: 3 } };
        case 'DELETE /edit-sessions/current/rekey-lease':
        case 'POST /edit-sessions/current/rekey-complete':
          return { status: 204 };
        default:
          return { status: 404, body: { error: 'NOT_FOUND' } };
      }
    });
    const client = new ServerClient(srv.url);

    expect(await client.acquireRekeyLease(session)).toEqual({
      expiresAt: '2026-11-04T01:30:00.000Z',
      expiresInSec: 1800,
      activeVersion: 3,
    });
    expect(await client.completeRekey(session, 3)).toBeUndefined();
    expect(await client.releaseRekeyLease(session)).toBeUndefined();

    expect(srv.requests.map((r) => [r.method, r.url, r.authorization, r.contentType, r.body])).toEqual([
      ['POST', '/edit-sessions/current/rekey-lease', `Bearer ${session}`, undefined, undefined],
      ['POST', '/edit-sessions/current/rekey-complete', `Bearer ${session}`, 'application/json', { version: 3 }],
      ['DELETE', '/edit-sessions/current/rekey-lease', `Bearer ${session}`, undefined, undefined],
    ]);
    for (const r of srv.requests) expect(r.client).toBe('extension');

    await expect(client.completeRekey(session, 0)).rejects.toBeInstanceOf(RangeError);
    await expect(client.completeRekey(session, 1.5)).rejects.toBeInstanceOf(RangeError);
    expect(srv.requests).toHaveLength(3);
  });

  test('rekey conflicts arrive as ApiError codes', async () => {
    const srv = await fakeServer((r) => {
      if (r.url === '/edit-sessions/current/rekey-lease') return { status: 409, body: { error: 'REKEY_IN_PROGRESS' } };
      if (r.url === '/edit-sessions/current/rekey-complete') {
        const stale = (r.body as { version: number }).version === 1;
        return { status: 409, body: { error: stale ? 'REKEY_STALE' : 'REKEY_LEASE_REQUIRED' } };
      }
      return { status: 404 };
    });
    const client = new ServerClient(srv.url);
    const busy = await client.acquireRekeyLease('t').catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(ApiError);
    expect(busy).toMatchObject({ status: 409, code: 'REKEY_IN_PROGRESS' });
    expect(await client.completeRekey('t', 2).catch((e: unknown) => e)).toMatchObject({
      status: 409,
      code: 'REKEY_LEASE_REQUIRED',
    });
    expect(await client.completeRekey('t', 1).catch((e: unknown) => e)).toMatchObject({ status: 409, code: 'REKEY_STALE' });
  });

  test('API errors carry status, code and retry-after but no secrets', async () => {
    const token = 'tok-' + randomBytes(16).toString('hex');
    const srv = await fakeServer((r) => {
      if (r.url === '/edit-sessions/current/heartbeat') return { status: 401, body: { error: 'EDIT_SESSION_REVOKED' } };
      if (r.url === '/edit-sessions/current/keys') {
        return { status: 429, headers: { 'retry-after': '17' }, body: { error: 'RATE_LIMITED' } };
      }
      if (r.url === '/auth/login') return { status: 502 };
      return { status: 418, body: { error: 'not a code <script>' } };
    });
    const client = new ServerClient(srv.url);

    const revoked = await client.heartbeat(token).catch((e: unknown) => e);
    expect(revoked).toBeInstanceOf(ApiError);
    expect(revoked).toMatchObject({ status: 401, code: 'EDIT_SESSION_REVOKED', retryAfterSec: undefined });

    const limited = await client.currentKeys(token).catch((e: unknown) => e);
    expect(limited).toBeInstanceOf(ApiError);
    expect(limited).toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterSec: 17 });

    const bad = await client.login('dev@test.local', 'secret-password', '654321').catch((e: unknown) => e);
    expect(bad).toMatchObject({ status: 502, code: 'HTTP_502' });

    const odd = await client.keyVersion(token, 3).catch((e: unknown) => e);
    expect(odd).toMatchObject({ status: 418, code: 'HTTP_418' });

    for (const e of [revoked, limited, bad, odd] as ApiError[]) {
      const text = `${e.message} ${String(e)} ${e.stack}`;
      for (const secret of [token, 'secret-password', '654321', srv.url]) expect(text).not.toContain(secret);
    }
  });

  test('a redirect is never followed and becomes NetworkError', async () => {
    const elsewhere = await fakeServer(() => ({ status: 200, body: { accessToken: 'a', refreshToken: 'r' } }));
    for (const status of [301, 302, 303, 307, 308]) {
      const srv = await fakeServer((r) => ({ status, headers: { location: `${elsewhere.url}${r.url}` } }));
      const client = new ServerClient(srv.url);
      await expect(client.login('dev@test.local', 'pw', '123456'), String(status)).rejects.toBeInstanceOf(NetworkError);
      await expect(client.logout('refresh-token'), String(status)).rejects.toBeInstanceOf(NetworkError);
      await expect(client.currentKeys('session-token'), String(status)).rejects.toBeInstanceOf(NetworkError);
      expect(srv.requests).toHaveLength(3);
    }
    expect(elsewhere.requests).toEqual([]);
  });

  test('malformed success responses are BAD_RESPONSE with the actual status', async () => {
    const short = randomBytes(16).toString('base64');
    const good = randomBytes(32).toString('base64');
    const srv = await fakeServer((r) => {
      switch (`${r.method} ${r.url}`) {
        case 'GET /edit-sessions/current/keys':
          return { status: 200, body: { dek: { version: 1, key: short }, nameKey: good } };
        case 'GET /edit-sessions/current/keys/1':
          return { status: 200, body: { version: 1, key: good } };
        case 'POST /edit-sessions/current/heartbeat':
          return { status: 200, body: { status: 'active' } };
        case 'POST /projects/p/edit-sessions':
          return { status: 201, body: { token: 't', expiresAt: 'x', expiresInSec: 'soon' } };
        case 'POST /auth/login':
          return { status: 200, body: ['not', 'an', 'object'] };
        case 'POST /edit-sessions/current/rekey-lease':
          return { status: 200, body: { expiresAt: 'x', expiresInSec: 1800 } };
        default:
          return { status: 404 };
      }
    });
    const client = new ServerClient(srv.url);
    const cases: [string, () => Promise<unknown>, number][] = [
      ['lease shape', () => client.acquireRekeyLease('t'), 200],
      ['short key', () => client.currentKeys('t'), 200],
      ['missing status', () => client.keyVersion('t', 1), 200],
      ['heartbeat shape', () => client.heartbeat('t'), 200],
      ['issue shape', () => client.issueEditSession('a', 'p', 'c'), 201],
      ['array body', () => client.login('e', 'p', '1'), 200],
    ];
    for (const [label, call, status] of cases) {
      const err = await call().catch((e: unknown) => e);
      expect(err, label).toBeInstanceOf(ApiError);
      expect(err, label).toMatchObject({ status, code: 'BAD_RESPONSE' });
    }
  });

  test('a bad nameKey zeroes the DEK that was already decoded', async () => {
    const dek = randomBytes(32).toString('base64');
    const srv = await fakeServer(() => ({
      status: 200,
      body: { dek: { version: 1, key: dek }, nameKey: randomBytes(8).toString('base64') },
    }));
    const from = vi.spyOn(Buffer, 'from');
    try {
      const err = await new ServerClient(srv.url).currentKeys('t').catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 200, code: 'BAD_RESPONSE' });
      const decoded = from.mock.results.filter((_, i) => from.mock.calls[i]![0] === dek);
      expect(decoded).toHaveLength(1);
      const key = decoded[0]!.value as Buffer;
      expect(key).toHaveLength(32);
      expect(key.every((b) => b === 0)).toBe(true);
    } finally {
      from.mockRestore();
    }
  });

  const tokenProjectId = '0f6a1c2e-1111-4222-8333-444455556666';
  const keyEntry = (version: number, key: Buffer, status: string) => ({ version, key: key.toString('base64'), status });

  test('redeemBuildToken decodes a run reply into artifact keys', async () => {
    const k1 = randomBytes(32);
    const k2 = randomBytes(32);
    const srv = await fakeServer(() => ({
      status: 200,
      body: { projectId: tokenProjectId, purpose: 'run', artifactKeys: [keyEntry(1, k1, 'readonly'), keyEntry(2, k2, 'active')] },
    }));

    const redeemed = await new ServerClient(srv.url).redeemBuildToken('tok');

    expect(redeemed).toEqual({
      purpose: 'run',
      projectId: tokenProjectId,
      artifactKeys: [
        { version: 1, key: k1, status: 'readonly' },
        { version: 2, key: k2, status: 'active' },
      ],
    });
    expect(srv.requests[0]).toMatchObject({ method: 'POST', url: '/build-tokens/redeem', authorization: undefined, body: { token: 'tok' } });
  });

  test('redeemBuildToken decodes a build reply into data keys and the name key', async () => {
    const dek = randomBytes(32);
    const nameKey = randomBytes(32);
    const srv = await fakeServer(() => ({
      status: 200,
      body: { projectId: tokenProjectId, purpose: 'build', nameKey: nameKey.toString('base64'), keys: [keyEntry(3, dek, 'active')] },
    }));

    expect(await new ServerClient(srv.url).redeemBuildToken('tok')).toEqual({
      purpose: 'build',
      projectId: tokenProjectId,
      nameKey,
      keys: [{ version: 3, key: dek, status: 'active' }],
    });
  });

  /** Every buffer Buffer.from made from one of `encoded` during `run`, so a test can check each is zeroed. */
  async function decodedFrom(encoded: string[], run: () => Promise<unknown>): Promise<{ err: unknown; buffers: Buffer[] }> {
    const from = vi.spyOn(Buffer, 'from');
    try {
      const err = await run().catch((e: unknown) => e);
      const buffers = from.mock.results
        .filter((_, i) => encoded.includes(from.mock.calls[i]![0] as string))
        .map((r) => r.value as Buffer);
      return { err, buffers };
    } finally {
      from.mockRestore();
    }
  }

  const allZero = (b: Buffer) => b.every((x) => x === 0);

  test('redeemBuildToken rejects a 31-byte key and zeroes the keys it already decoded', async () => {
    const good = randomBytes(32).toString('base64');
    const short = randomBytes(31).toString('base64');
    const srv = await fakeServer(() => ({
      status: 200,
      body: {
        projectId: tokenProjectId,
        purpose: 'run',
        artifactKeys: [
          { version: 1, key: good, status: 'readonly' },
          { version: 2, key: short, status: 'active' },
        ],
      },
    }));

    const { err, buffers } = await decodedFrom([good, short], () => new ServerClient(srv.url).redeemBuildToken('tok'));

    expect(err).toMatchObject({ status: 200, code: 'BAD_RESPONSE' });
    expect(buffers.map((b) => b.length)).toEqual([32, 31]);
    expect(buffers.every(allZero)).toBe(true);
  });

  test('a build reply with a bad name key zeroes the data keys it already decoded', async () => {
    const dek = randomBytes(32).toString('base64');
    const shortName = randomBytes(31).toString('base64');
    const srv = await fakeServer(() => ({
      status: 200,
      body: { projectId: tokenProjectId, purpose: 'build', nameKey: shortName, keys: [{ version: 1, key: dek, status: 'active' }] },
    }));

    const { err, buffers } = await decodedFrom([dek, shortName], () => new ServerClient(srv.url).redeemBuildToken('tok'));

    expect(err).toMatchObject({ status: 200, code: 'BAD_RESPONSE' });
    expect(buffers.map((b) => b.length)).toEqual([32, 31]);
    expect(buffers.every(allZero)).toBe(true);
  });

  test('a reply with an unknown purpose leaves no decoded key unzeroed', async () => {
    const keys = [randomBytes(32), randomBytes(32), randomBytes(32)].map((k) => k.toString('base64'));
    const srv = await fakeServer(() => ({
      status: 200,
      body: {
        projectId: tokenProjectId,
        purpose: 'deploy',
        nameKey: keys[0],
        keys: [{ version: 1, key: keys[1], status: 'active' }],
        artifactKeys: [{ version: 1, key: keys[2], status: 'active' }],
      },
    }));

    const { err, buffers } = await decodedFrom(keys, () => new ServerClient(srv.url).redeemBuildToken('tok'));

    expect(err).toMatchObject({ status: 200, code: 'BAD_RESPONSE' });
    expect(buffers.every(allZero)).toBe(true);
  });

  test('redeemBuildToken rejects an unknown purpose, an unknown status and a missing key list', async () => {
    const bodies = [
      { projectId: tokenProjectId, purpose: 'deploy', artifactKeys: [] },
      { projectId: tokenProjectId, purpose: 'run', artifactKeys: [keyEntry(1, randomBytes(32), 'destroyed')] },
      { projectId: tokenProjectId, purpose: 'run' },
      { projectId: tokenProjectId, purpose: 'build', keys: [] },
    ];
    for (const body of bodies) {
      const srv = await fakeServer(() => ({ status: 200, body }));
      const err = await new ServerClient(srv.url).redeemBuildToken('tok').catch((e: unknown) => e);
      expect(err, JSON.stringify(body)).toMatchObject({ code: 'BAD_RESPONSE' });
    }
  });

  const secret = 'sbdc_' + 'A'.repeat(43);
  const credentialReply = {
    projectId: tokenProjectId,
    purpose: 'run',
    expiresAt: '2027-03-26T00:00:00.000Z',
    expiresInSec: 7_776_000,
  };

  test('redeemDeployCredential sends the secret as a bearer and nothing in the body', async () => {
    const k1 = randomBytes(32);
    const k2 = randomBytes(32);
    const srv = await fakeServer(() => ({
      status: 200,
      body: { ...credentialReply, artifactKeys: [keyEntry(1, k1, 'readonly'), keyEntry(2, k2, 'active')] },
    }));

    expect(await new ServerClient(srv.url, { client: 'cli' }).redeemDeployCredential(secret)).toEqual({
      projectId: tokenProjectId,
      artifactKeys: [
        { version: 1, key: k1, status: 'readonly' },
        { version: 2, key: k2, status: 'active' },
      ],
      expiresAt: '2027-03-26T00:00:00.000Z',
      expiresInSec: 7_776_000,
    });
    expect(srv.requests).toEqual([
      {
        method: 'POST',
        url: '/deploy-credentials/current/redeem',
        authorization: `Bearer ${secret}`,
        client: 'cli',
        contentType: undefined,
        body: undefined,
      },
    ]);
  });

  test('a redeem answer whose purpose is not run, or with a bad key, is BAD_RESPONSE and the decoded keys are zeroed', async () => {
    const good = randomBytes(32).toString('base64');
    const short = randomBytes(31).toString('base64');
    const entry = (version: number, key: string, status = 'active') => ({ version, key, status });
    const keys = [entry(1, good)];
    const cases: [string, object, number][] = [
      ['a build answer', { ...credentialReply, purpose: 'build', keys, artifactKeys: keys }, 0],
      ['no purpose', { ...credentialReply, purpose: undefined, artifactKeys: keys }, 0],
      ['no projectId', { ...credentialReply, projectId: undefined, artifactKeys: keys }, 0],
      ['no expiresAt', { ...credentialReply, expiresAt: undefined, artifactKeys: keys }, 0],
      ['a negative expiresInSec', { ...credentialReply, expiresInSec: -1, artifactKeys: keys }, 0],
      ['a 31-byte key', { ...credentialReply, artifactKeys: [entry(1, good), entry(2, short)] }, 2],
      ['an unknown status', { ...credentialReply, artifactKeys: [entry(1, good), entry(2, good, 'destroyed')] }, 1],
      ['no keys', { ...credentialReply, artifactKeys: [] }, 0],
    ];
    for (const [label, body, decoded] of cases) {
      const srv = await fakeServer(() => ({ status: 200, body }));
      const { err, buffers } = await decodedFrom([good, short], () =>
        new ServerClient(srv.url).redeemDeployCredential(secret),
      );
      expect(err, label).toBeInstanceOf(ApiError);
      expect(err, label).toMatchObject({ status: 200, code: 'BAD_RESPONSE' });
      expect((err as Error).message, label).not.toContain(secret);
      expect(buffers, label).toHaveLength(decoded);
      expect(buffers.every(allZero), label).toBe(true);
    }
  });

  test('deployCredentialStatus refuses an answer without projectId, expiresAt or expiresInSec', async () => {
    const live = { projectId: tokenProjectId, expiresAt: '2027-03-26T00:00:00.000Z', expiresInSec: 60 };
    let body: object = { ...live, extra: 'dropped' };
    const srv = await fakeServer(() => ({ status: 200, body }));
    const client = new ServerClient(srv.url);

    expect(await client.deployCredentialStatus(secret)).toEqual(live);
    expect(srv.requests[0]).toMatchObject({
      method: 'GET',
      url: '/deploy-credentials/current',
      authorization: `Bearer ${secret}`,
      body: undefined,
    });

    for (const bad of [
      { projectId: undefined },
      { expiresAt: undefined },
      { expiresAt: 5 },
      { expiresInSec: undefined },
      { expiresInSec: -1 },
      { expiresInSec: 1.5 },
    ]) {
      body = { ...live, ...bad };
      const err = await client.deployCredentialStatus(secret).catch((e: unknown) => e);
      expect(err, JSON.stringify(bad)).toBeInstanceOf(ApiError);
      expect(err, JSON.stringify(bad)).toMatchObject({ status: 200, code: 'BAD_RESPONSE' });
    }
  });

  test('issueBuildToken sends the purpose in the body', async () => {
    const srv = await fakeServer(() => ({ status: 201, body: { token: 'bt', expiresAt: '2026-11-28T00:05:00.000Z' } }));

    const issued = await new ServerClient(srv.url).issueBuildToken('access', tokenProjectId, 'run');

    expect(issued).toEqual({ token: 'bt', expiresAt: '2026-11-28T00:05:00.000Z' });
    expect(srv.requests[0]).toMatchObject({
      method: 'POST',
      url: `/projects/${tokenProjectId}/build-tokens`,
      authorization: 'Bearer access',
      contentType: 'application/json',
      body: { purpose: 'run' },
    });
  });

  test('me returns id and role and drops the email', async () => {
    const srv = await fakeServer(() => ({ status: 200, body: { id: 'u1', email: 'dev@test.local', role: 'developer' } }));

    const me = await new ServerClient(srv.url).me('access');

    expect(me).toEqual({ id: 'u1', role: 'developer' });
    expect(JSON.stringify(me)).not.toContain('@');
    expect(srv.requests[0]).toMatchObject({ method: 'GET', url: '/me', authorization: 'Bearer access' });
  });

  test('login and refresh return both expiry times', async () => {
    const tokens = {
      accessToken: 'a2',
      accessExpiresAt: '2026-11-28T00:15:00.000Z',
      refreshToken: 'r2',
      refreshExpiresAt: '2026-11-28T08:00:00.000Z',
    };
    const srv = await fakeServer(() => ({ status: 200, body: tokens }));
    const client = new ServerClient(srv.url);

    expect(await client.login('dev@test.local', 'pw', '123456')).toEqual(tokens);
    expect(await client.refresh('r1')).toEqual(tokens);
    expect(srv.requests[1]).toMatchObject({ method: 'POST', url: '/auth/refresh', body: { refreshToken: 'r1' } });
    const old = await fakeServer(() => ({ status: 200, body: { accessToken: 'a', refreshToken: 'r' } }));
    expect(await new ServerClient(old.url).login('e', 'p', '1').catch((e: unknown) => e)).toMatchObject({ code: 'BAD_RESPONSE' });
  });

  test('the client label defaults to extension and can be cli', async () => {
    const srv = await fakeServer(() => ({ status: 200, body: { id: 'u1', role: 'developer' } }));

    await new ServerClient(srv.url).me('a');
    await new ServerClient(srv.url, { client: 'cli' }).me('a');

    expect(srv.requests.map((r) => r.client)).toEqual(['extension', 'cli']);
  });

  test('a hung server becomes NetworkError after timeoutMs', async () => {
    const token = 'tok-' + randomBytes(16).toString('hex');
    const srv = await fakeServer(() => 'hang');
    const client = new ServerClient(srv.url, { timeoutMs: 200 });
    const started = performance.now();
    const err = await client.heartbeat(token).catch((e: unknown) => e);
    const elapsed = performance.now() - started;
    expect(err).toBeInstanceOf(NetworkError);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(5000);
    expect(`${(err as Error).message} ${(err as Error).stack}`).not.toContain(token);

    const refused = new ServerClient('http://127.0.0.1:1', { timeoutMs: 2000 });
    await expect(refused.heartbeat(token)).rejects.toBeInstanceOf(NetworkError);
  });
});
