import { deriveArtifactKey } from '@sbuild/crypto';
import { ServerClient, type RedeemedBuildToken, type RedeemedDeployCredential } from '@sbuild/edit-client';
import type { Keys } from './helper-fixtures.js';

export interface FakeCredential {
  secret: string;
  projectId: string;
  expiresAt: number;
  /** 'down' drops the connection; a number is answered as that status. */
  state: 'live' | 'revoked' | 'expired' | 'down' | 429 | 503;
  /** The key versions a redeem returns; every one unless set. */
  versions?: number[];
  /** The project a redeem answers for, when it is not `projectId`. */
  redeemedProjectId?: string;
}

/**
 * The server routes the CLI uses, against one project's keys. Access tokens stay valid until the
 * test revokes the session, so the session loop sees a revocation on its next check.
 */
export class FakeSbuildServer {
  readonly calls: string[] = [];
  revoked = false;
  /** Every request fails as if the server could not be reached. */
  down = false;
  credential: FakeCredential | undefined;
  /** Runs after a request was recorded, before it is answered. */
  onCall: (call: string) => void | Promise<void> = () => undefined;
  /** Answers a redeem as if the token had the other purpose. */
  swapPurpose = false;
  /** Every key buffer a redeem handed to the CLI, so a test can check that each was zeroed. */
  readonly handedOut: Buffer[] = [];
  #n = 0;
  #tokens = new Map<string, 'build' | 'run'>();

  constructor(
    readonly projectId: string,
    readonly keys: Keys,
    public activeVersion: number,
    readonly now: () => number = Date.now,
  ) {}

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    const path = new URL(String(input)).pathname;
    this.calls.push(`${method} ${path}`);
    await this.onCall(`${method} ${path}`);
    if (this.down) throw new TypeError('fetch failed');
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, string>) : {};
    const reply = (status: number, value?: unknown) => new Response(value === undefined ? null : JSON.stringify(value), { status });
    const iso = (ms: number) => new Date(ms).toISOString();
    if (path.startsWith('/deploy-credentials/current')) {
      const c = this.credential;
      if (c?.state === 'down') throw new TypeError('fetch failed');
      if (typeof c?.state === 'number') return reply(c.state, { error: c.state === 429 ? 'RATE_LIMITED' : 'INTERNAL' });
      if (c === undefined || new Headers(init?.headers).get('authorization') !== `Bearer ${c.secret}`) return reply(401, { error: 'DEPLOY_CREDENTIAL_INVALID' });
      if (c.state === 'revoked') return reply(401, { error: 'DEPLOY_CREDENTIAL_REVOKED' });
      if (c.state === 'expired' || c.expiresAt <= this.now()) return reply(401, { error: 'DEPLOY_CREDENTIAL_EXPIRED' });
      const life = { projectId: c.projectId, expiresAt: iso(c.expiresAt), expiresInSec: Math.floor((c.expiresAt - this.now()) / 1000) };
      if (method === 'GET') return reply(200, life);
      const versions = c.versions ?? [...this.keys.deks.keys()].sort((a, b) => a - b);
      return reply(200, {
        ...life,
        projectId: c.redeemedProjectId ?? c.projectId,
        purpose: 'run',
        artifactKeys: versions.map((v) => ({
          version: v,
          key: deriveArtifactKey(this.keys.deks.get(v)!).toString('base64'),
          status: v === this.activeVersion ? 'active' : 'readonly',
        })),
      });
    }
    if (path === '/auth/login') {
      const n = ++this.#n;
      return reply(200, {
        accessToken: `a${n}`,
        accessExpiresAt: iso(this.now() + 15 * 60_000),
        refreshToken: `r${n}`,
        refreshExpiresAt: iso(this.now() + 8 * 3_600_000),
      });
    }
    if (path === '/me') return this.revoked ? reply(401, { error: 'INVALID_TOKEN' }) : reply(200, { id: 'u1', email: 'dev@test.local', role: 'developer' });
    if (path === '/auth/refresh') return reply(401, { error: 'INVALID_TOKEN' });
    if (path === '/auth/logout') return reply(204);
    if (path === `/projects/${this.projectId}/build-tokens`) {
      const token = `bt${++this.#n}`;
      this.#tokens.set(token, body.purpose === 'run' ? 'run' : 'build');
      return reply(201, { token, expiresAt: iso(this.now() + 300_000) });
    }
    if (path === '/build-tokens/redeem') {
      const issuedAs = this.#tokens.get(body.token!);
      this.#tokens.delete(body.token!);
      if (issuedAs === undefined) return reply(401, { error: 'BUILD_TOKEN_INVALID' });
      const purpose = this.swapPurpose ? (issuedAs === 'build' ? 'run' : 'build') : issuedAs;
      const versions = [...this.keys.deks.keys()].sort((a, b) => a - b);
      const status = (v: number) => (v === this.activeVersion ? 'active' : 'readonly');
      if (purpose === 'build') {
        return reply(200, {
          projectId: this.projectId,
          purpose,
          nameKey: this.keys.nameKey.toString('base64'),
          keys: versions.map((v) => ({ version: v, key: this.keys.deks.get(v)!.toString('base64'), status: status(v) })),
        });
      }
      return reply(200, {
        projectId: this.projectId,
        purpose,
        artifactKeys: versions.map((v) => ({ version: v, key: deriveArtifactKey(this.keys.deks.get(v)!).toString('base64'), status: status(v) })),
      });
    }
    return reply(404, { error: 'NOT_FOUND' });
  };

  /** A client whose redeem results are recorded, as the CLI would make one. */
  client = (server: string): ServerClient => {
    const client = new ServerClient(server, { fetch: this.fetch, client: 'cli' });
    const redeem = client.redeemBuildToken.bind(client);
    client.redeemBuildToken = async (token: string): Promise<RedeemedBuildToken> => {
      const r = await redeem(token);
      if (r.purpose === 'build') this.handedOut.push(r.nameKey, ...r.keys.map((k) => k.key));
      else this.handedOut.push(...r.artifactKeys.map((k) => k.key));
      return r;
    };
    const redeemCredential = client.redeemDeployCredential.bind(client);
    client.redeemDeployCredential = async (secret: string): Promise<RedeemedDeployCredential> => {
      const r = await redeemCredential(secret);
      this.handedOut.push(...r.artifactKeys.map((k) => k.key));
      return r;
    };
    return client;
  };
}
