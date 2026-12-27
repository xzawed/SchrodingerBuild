import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Secret, TOTP } from 'otpauth';
import type { TokenPair } from '../../src/auth/auth-service.js';
import { loadConfig, type Config } from '../../src/config.js';
import { createDeps, type AppDeps } from '../../src/deps.js';
import { buildApp, type BuildAppOptions } from '../../src/http/app.js';
import { EnvKeyProvider, type KeyProvider } from '../../src/keys/key-provider.js';
import { MemoryNotifier } from '../../src/mail/notifier.js';
import { createTestDb } from './db.js';

export const TEST_PASSWORD = 'correct horse battery staple';

export function testConfig(databaseUrl: string): Config {
  return loadConfig({
    DATABASE_URL: databaseUrl,
    MAIL_TRANSPORT: 'log',
    MAIL_FROM: 'sbuild@test.local',
    PUBLIC_BASE_URL: 'http://localhost:8080',
  });
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  totpSecret: string;
}

export interface TestApp {
  app: FastifyInstance;
  deps: AppDeps;
  mail: MemoryNotifier;
  drop(): Promise<void>;
  createUser(role: 'admin' | 'developer', email?: string): Promise<TestUser>;
  loginAs(user: TestUser): Promise<TokenPair>;
}

export function totpCode(secret: string, timestamp = Date.now()): string {
  return TOTP.generate({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30, timestamp });
}

/** Opens an edit session with an access token of a fresh login: the way a member gets the active data key. */
export async function openEditSession(
  app: TestApp,
  projectId: string,
  accessToken: string,
): Promise<{ token: string; dek: { version: number; key: string } }> {
  const res = await app.app.inject({
    method: 'POST',
    url: `/projects/${projectId}/edit-sessions`,
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { cloneId: randomUUID() },
  });
  if (res.statusCode !== 201) throw new Error(`edit session failed: ${res.statusCode} ${res.json().error}`);
  return res.json();
}

/** The hash a login of this user checks the password against. */
export async function passwordHashOf(app: TestApp, userId: string): Promise<string> {
  const { rows } = await app.deps.pool.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [userId]);
  return rows[0]!.password_hash;
}

// Waits until `backends` of them, each running a statement that contains `fragment`, are blocked on a lock.
export async function waitForLockWait(app: TestApp, fragment: string, backends = 1): Promise<void> {
  for (let i = 0; ; i++) {
    const { rows } = await app.deps.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
      [fragment],
    );
    if (rows[0]!.n >= backends) return;
    if (i > 500) throw new Error(`no backend waited on a lock running: ${fragment}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export async function createTestApp(
  opts: { config?: Partial<Config>; logger?: BuildAppOptions['logger']; keys?: KeyProvider } = {},
): Promise<TestApp> {
  const db = await createTestDb({ migrate: false });
  const mail = new MemoryNotifier();
  let deps: AppDeps | undefined;
  let app: FastifyInstance | undefined;
  try {
    const config: Config = {
      ...testConfig(db.url),
      loginRateLimitPerMin: 1000,
      tokenRateLimitPerMin: 1000,
      editSessionRateLimitPerMin: 1000,
      deployCredentialRateLimitPerMin: 1000,
      ...opts.config,
    };
    deps = await createDeps(config, opts.keys ?? new EnvKeyProvider({ id: 'test-root', key: randomBytes(32) }), {
      notifier: mail,
    });
    app = await buildApp(deps, { logger: opts.logger ?? false });
  } catch (err) {
    await deps?.pool.end();
    await db.drop();
    throw err;
  }
  const ready = { app, deps };

  return {
    ...ready,
    mail,
    async drop() {
      await ready.app.close();
      await ready.deps.mail.idle();
      await ready.deps.pool.end();
      await db.drop();
    },
    async createUser(role, email = `${role}-${randomBytes(4).toString('hex')}@test.local`) {
      const { id, totpUri } = await ready.deps.userService.create({ email, password: TEST_PASSWORD, role });
      return { id, email, password: TEST_PASSWORD, totpSecret: new URL(totpUri).searchParams.get('secret')! };
    },
    async loginAs(user) {
      // TOTP replay protection rejects a second login within one 30s step; tests log in repeatedly.
      await ready.deps.pool.query('UPDATE users SET totp_last_step = 0 WHERE id = $1', [user.id]);
      const res = await ready.app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: user.email, password: user.password, totp: totpCode(user.totpSecret) },
      });
      if (res.statusCode !== 200) throw new Error(`loginAs ${user.email} failed: ${res.statusCode} ${res.body}`);
      return res.json<TokenPair>();
    },
  };
}
