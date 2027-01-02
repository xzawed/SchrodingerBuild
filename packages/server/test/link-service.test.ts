import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { withTx } from '../src/db/pool.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService, UnknownRootKeyError } from '../src/keys/key-service.js';
import {
  LinkService,
  MAX_LINK_ATTEMPTS,
  pendingTotpContext,
  type LinkPurpose,
} from '../src/links/link-service.js';
import { UserService } from '../src/users/user-service.js';
import { createTestDb, writerOf } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const rootA = { id: 'root-a', key: randomBytes(32) };
const rootB = { id: 'root-b', key: randomBytes(32) };
const BASE_URL = 'https://sbuild.test';
const cfg = { publicBaseUrl: BASE_URL, linkTtlHours: 24, unlockLinkTtlMin: 60 };
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();
const tokenOf = (url: string) => url.slice(`${BASE_URL}/links/`.length);

describe('LinkService', () => {
  let db: TestDb;
  let audit: AuditService;
  let keys: KeyService;
  let users: UserService;
  let links: LinkService;

  beforeEach(async () => {
    db = await createTestDb();
    audit = new AuditService(db.pool);
    keys = new KeyService(db.pool, new EnvKeyProvider(rootA), audit);
    users = new UserService(db.pool, keys, audit);
    links = new LinkService(db.pool, keys, audit, cfg);
  });

  afterEach(async () => {
    await db.drop();
  });

  const createUser = async (email = `u-${randomBytes(4).toString('hex')}@x.com`) =>
    (await users.create({ email, password: 'long enough password', role: 'developer' })).id;

  const issue = (userId: string, purpose: LinkPurpose, actor: { userId?: string; ip?: string } = {}) =>
    withTx(db.pool, (c) => links.issue(c, userId, purpose, actor));

  const activeId = async (token: string) => (await links.findActive(token))!.id;

  const auditRows = async (action: string) =>
    (
      await db.pool.query<{ user_id: string | null; result: string; ip: string | null; detail: Record<string, unknown> }>(
        'SELECT user_id, result, ip, detail FROM audit_log WHERE action = $1 ORDER BY id',
        [action],
      )
    ).rows;

  test('issue returns a url under PUBLIC_BASE_URL and stores only the token hash', async () => {
    const admin = await createUser();
    const dev = await createUser('dev@x.com');
    const before = Date.now();
    const issued = await issue(dev, 'totp_reset', { userId: admin, ip: '10.0.0.1' });

    expect(issued.url.startsWith(`${BASE_URL}/links/`)).toBe(true);
    const token = tokenOf(issued.url);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Math.abs(issued.expiresAt.getTime() - (before + 24 * 3600_000))).toBeLessThan(60_000);

    const { rows } = await db.pool.query(
      'SELECT user_id, purpose, token_hash, created_by, row_to_json(l)::text AS raw FROM account_links l',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: dev, purpose: 'totp_reset', created_by: admin });
    expect(Buffer.compare(rows[0].token_hash, sha256(token))).toBe(0);
    expect(rows[0].raw).not.toContain(token);

    const { rows: auditAll } = await db.pool.query<{ raw: string }>(
      `SELECT coalesce(string_agg(detail::text, ' '), '') AS raw FROM audit_log`,
    );
    expect(auditAll[0]!.raw).not.toContain(token);
    expect(auditAll[0]!.raw).not.toContain('dev@x.com');
    expect(await auditRows('link.issue')).toEqual([
      { user_id: admin, result: 'ok', ip: '10.0.0.1', detail: { purpose: 'totp_reset', targetUserId: dev } },
    ]);

    expect(await links.findActive(token)).toEqual({
      id: expect.any(String),
      userId: dev,
      email: 'dev@x.com',
      purpose: 'totp_reset',
    });

    const unlock = await issue(dev, 'unlock');
    expect(Math.abs(unlock.expiresAt.getTime() - (Date.now() + 60 * 60_000))).toBeLessThan(60_000);
    expect(tokenOf(unlock.url)).not.toBe(token);
    expect((await auditRows('link.issue'))[1]).toEqual({
      user_id: null,
      result: 'ok',
      ip: null,
      detail: { purpose: 'unlock', targetUserId: dev },
    });
  });

  test('issuing again supersedes the unused link of the same purpose only', async () => {
    const dev = await createUser();
    const other = await createUser();
    const first = tokenOf((await issue(dev, 'totp_reset')).url);
    const firstId = await activeId(first);
    const password = tokenOf((await issue(dev, 'password_reset')).url);
    const otherUser = tokenOf((await issue(other, 'totp_reset')).url);
    const second = tokenOf((await issue(dev, 'totp_reset')).url);

    expect(await links.findActive(first)).toBeUndefined();
    expect(await links.findActive(second)).toMatchObject({ userId: dev, purpose: 'totp_reset' });
    expect(await links.findActive(password)).toMatchObject({ userId: dev, purpose: 'password_reset' });
    expect(await links.findActive(otherUser)).toMatchObject({ userId: other, purpose: 'totp_reset' });

    expect(await auditRows('link.invalidate')).toEqual([
      { user_id: null, result: 'ok', ip: null, detail: { purpose: 'totp_reset', reason: 'superseded', targetUserId: dev } },
    ]);
    const { rows } = await db.pool.query('SELECT invalidated_at FROM account_links WHERE id = $1', [firstId]);
    expect(rows[0].invalidated_at).toBeInstanceOf(Date);
  });

  test('concurrent issues for the same purpose leave exactly one active link', async () => {
    const dev = await createUser();
    const issued = await Promise.all(Array.from({ length: 6 }, () => issue(dev, 'unlock')));
    const active = await Promise.all(issued.map((i) => links.findActive(tokenOf(i.url))));
    expect(active.filter((a) => a !== undefined)).toHaveLength(1);
    const { rows } = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM account_links WHERE invalidated_at IS NULL',
    );
    expect(rows[0]!.n).toBe(1);
    expect(await auditRows('link.invalidate')).toHaveLength(5);
  });

  test('findActive rejects expired, used, invalidated and disabled-user links identically', async () => {
    const [expiredUser, usedUser, invalidatedUser, disabledUser] = [
      await createUser(),
      await createUser(),
      await createUser(),
      await createUser(),
    ];
    const expired = tokenOf((await issue(expiredUser!, 'password_reset')).url);
    const used = tokenOf((await issue(usedUser!, 'password_reset')).url);
    const invalidated = tokenOf((await issue(invalidatedUser!, 'password_reset')).url);
    const disabled = tokenOf((await issue(disabledUser!, 'password_reset')).url);
    for (const t of [expired, used, invalidated, disabled]) expect(await links.findActive(t)).toBeDefined();

    await db.pool.query(`UPDATE account_links SET expires_at = now() - interval '1 second' WHERE token_hash = $1`, [
      sha256(expired),
    ]);
    const usedId = await activeId(used);
    expect(await withTx(db.pool, (c) => links.consume(c, usedId))).toBe(true);
    expect(await withTx(db.pool, (c) => links.invalidateForUser(c, invalidatedUser!, 'disabled'))).toBe(1);
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [disabledUser]);

    const results = await Promise.all(
      [expired, used, invalidated, disabled, randomBytes(32).toString('base64url'), ''].map((t) => links.findActive(t)),
    );
    expect(results).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  test('invalidateForUser invalidates every unused link of the user, or only the given purposes', async () => {
    const dev = await createUser();
    const other = await createUser();
    const tokens = new Map<LinkPurpose, string>();
    for (const p of ['invite', 'totp_reset', 'password_reset', 'unlock'] as const) {
      tokens.set(p, tokenOf((await issue(dev, p)).url));
    }
    const otherToken = tokenOf((await issue(other, 'unlock')).url);

    expect(
      await withTx(db.pool, (c) => links.invalidateForUser(c, dev, 'superseded', ['totp_reset', 'password_reset'])),
    ).toBe(2);
    expect(await links.findActive(tokens.get('totp_reset')!)).toBeUndefined();
    expect(await links.findActive(tokens.get('password_reset')!)).toBeUndefined();
    expect(await links.findActive(tokens.get('invite')!)).toBeDefined();

    expect(await withTx(db.pool, (c) => links.invalidateForUser(c, dev, 'disabled'))).toBe(2);
    for (const t of tokens.values()) expect(await links.findActive(t)).toBeUndefined();
    expect(await links.findActive(otherToken)).toBeDefined();
    expect(await withTx(db.pool, (c) => links.invalidateForUser(c, dev, 'disabled'))).toBe(0);

    const rows = await auditRows('link.invalidate');
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.user_id === null && r.result === 'ok' && r.detail.targetUserId === dev)).toBe(true);
    const purposes = (reason: string) =>
      rows.filter((r) => r.detail.reason === reason).map((r) => r.detail.purpose as string).sort();
    expect(purposes('superseded')).toEqual(['password_reset', 'totp_reset']);
    expect(purposes('disabled')).toEqual(['invite', 'unlock']);
  });

  test('five failures invalidate the link', async () => {
    const dev = await createUser();
    const token = tokenOf((await issue(dev, 'totp_reset')).url);
    const id = await activeId(token);
    expect(MAX_LINK_ATTEMPTS).toBe(5);

    const results = [];
    for (let i = 0; i < 4; i++) results.push(await links.recordFailure(id, 'password'));
    expect(results).toEqual([
      { invalidated: false, remaining: 4 },
      { invalidated: false, remaining: 3 },
      { invalidated: false, remaining: 2 },
      { invalidated: false, remaining: 1 },
    ]);
    expect(await links.findActive(token)).toBeDefined();
    expect(await links.recordFailure(id, 'password')).toEqual({ invalidated: true, remaining: 0 });
    expect(await links.findActive(token)).toBeUndefined();

    const verify = await auditRows('link.verify');
    expect(verify).toHaveLength(5);
    for (const row of verify) {
      expect(row).toEqual({ user_id: dev, result: 'denied', ip: null, detail: { purpose: 'totp_reset', step: 'password' } });
    }
    expect(await auditRows('link.invalidate')).toEqual([
      { user_id: dev, result: 'ok', ip: null, detail: { purpose: 'totp_reset', reason: 'attempts', targetUserId: dev } },
    ]);
  });

  test('concurrent failures invalidate the link exactly once', async () => {
    const dev = await createUser();
    const id = await activeId(tokenOf((await issue(dev, 'password_reset')).url));
    const results = await Promise.all(Array.from({ length: 9 }, () => links.recordFailure(id, 'totp')));
    expect(results.filter((r) => !r.invalidated)).toHaveLength(4);
    expect(results.filter((r) => r.invalidated)).toHaveLength(5);
    expect(results.every((r) => !r.invalidated || r.remaining === 0)).toBe(true);
    const { rows } = await db.pool.query('SELECT attempts FROM account_links WHERE id = $1', [id]);
    expect(rows[0].attempts).toBe(5);
    expect(await auditRows('link.invalidate')).toHaveLength(1);
    expect(await auditRows('link.verify')).toHaveLength(9);
  });

  test('step token is required, single-browser and expires after 30 minutes', async () => {
    const dev = await createUser();
    const id = await activeId(tokenOf((await issue(dev, 'totp_reset')).url));
    const check = (stepToken: string) => withTx(db.pool, (c) => links.checkStep(c, id, stepToken));

    expect(await check(randomBytes(32).toString('base64url'))).toBe(false);
    const step = await withTx(db.pool, (c) => links.beginStep(c, id, 'password'));
    expect(step).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await check(step)).toBe(true);
    expect(await check('not the step token')).toBe(false);
    expect(await check('')).toBe(false);
    expect(await check(randomBytes(32).toString('base64url'))).toBe(false);

    const { rows } = await db.pool.query(
      `SELECT step_token_hash, extract(epoch FROM step_expires_at - now()) AS ttl, row_to_json(l)::text AS raw
         FROM account_links l WHERE id = $1`,
      [id],
    );
    expect(Buffer.compare(rows[0].step_token_hash, sha256(step))).toBe(0);
    expect(Number(rows[0].ttl)).toBeGreaterThan(29 * 60);
    expect(Number(rows[0].ttl)).toBeLessThanOrEqual(30 * 60);
    expect(rows[0].raw).not.toContain(step);

    await db.pool.query(`UPDATE account_links SET step_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    expect(await check(step)).toBe(false);

    const restarted = await withTx(db.pool, (c) => links.beginStep(c, id, 'password'));
    expect(await check(restarted)).toBe(true);
    const third = await withTx(db.pool, (c) => links.beginStep(c, id, 'password'));
    expect(await check(restarted)).toBe(false);
    expect(await check(third)).toBe(true);

    const verify = await auditRows('link.verify');
    expect(verify).toHaveLength(3);
    for (const row of verify) {
      expect(row).toEqual({ user_id: dev, result: 'ok', ip: null, detail: { purpose: 'totp_reset', step: 'password' } });
    }
    const { rows: raw } = await db.pool.query<{ raw: string }>(`SELECT string_agg(detail::text, ' ') AS raw FROM audit_log`);
    for (const t of [step, restarted, third]) expect(raw[0]!.raw).not.toContain(t);

    expect(await withTx(db.pool, (c) => links.consume(c, id))).toBe(true);
    expect(await check(third)).toBe(false);
  });

  test('pending TOTP secret round-trips, is overwritten, and survives root key rotation', async () => {
    const dev = await createUser();
    const token = tokenOf((await issue(dev, 'totp_reset')).url);
    const id = await activeId(token);
    const open = (svc: LinkService) => withTx(db.pool, (c) => svc.openPendingTotp(c, id));

    expect(await open(links)).toBeUndefined();
    const seal = vi.spyOn(keys, 'sealSecret');
    await withTx(db.pool, (c) => links.setPendingTotp(c, id, 'JBSWY3DPEHPK3PXP'));
    expect(seal).toHaveBeenCalledTimes(1);
    expect(seal.mock.calls[0]![0]).toBe(pendingTotpContext(id));
    expect(seal.mock.calls[0]![1].every((b) => b === 0)).toBe(true);

    const openSpy = vi.spyOn(keys, 'openSecret');
    expect(await open(links)).toBe('JBSWY3DPEHPK3PXP');
    const opened = openSpy.mock.results[0]!.value as Buffer;
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((b) => b === 0)).toBe(true);
    vi.restoreAllMocks();

    await withTx(db.pool, (c) => links.setPendingTotp(c, id, 'KRSXG5CTMVRXEZLU'));
    expect(await open(links)).toBe('KRSXG5CTMVRXEZLU');

    const { rows } = await db.pool.query<{ pending_totp_secret_enc: Buffer }>(
      'SELECT pending_totp_secret_enc FROM account_links WHERE id = $1',
      [id],
    );
    const sealed = rows[0]!.pending_totp_secret_enc;
    expect(sealed.toString('latin1')).not.toContain('KRSXG5CTMVRXEZLU');
    expect(() => keys.openSecret(`totp:${dev}`, sealed)).toThrow();
    expect(() => keys.openSecret(`totp:${id}`, sealed)).toThrow();

    const keysOf = (provider: EnvKeyProvider) => new KeyService(db.pool, provider, audit);
    const withKeys = (provider: EnvKeyProvider) => new LinkService(db.pool, keysOf(provider), audit, cfg);
    // The check at start, on what the links hold.
    const check = async (provider: EnvKeyProvider) =>
      keysOf(provider).assertSealedSecretsOpen(await links.sealedSecrets());
    const onlyB = withKeys(new EnvKeyProvider(rootB));
    await expect(check(new EnvKeyProvider(rootB))).rejects.toThrow(UnknownRootKeyError);

    const rotated = withKeys(new EnvKeyProvider(rootB, rootA));
    await expect(check(new EnvKeyProvider(rootB, rootA))).resolves.toBeUndefined();
    expect(await rotated.resealSecrets()).toBe(1);
    expect(await rotated.resealSecrets()).toBe(0);

    await expect(check(new EnvKeyProvider(rootB))).resolves.toBeUndefined();
    expect(await open(onlyB)).toBe('KRSXG5CTMVRXEZLU');
    await expect(check(new EnvKeyProvider(rootA))).rejects.toThrow(UnknownRootKeyError);
  });

  test('pending TOTP reseal records its row in the transaction that reseals', async () => {
    const dev = await createUser();
    const id = await activeId(tokenOf((await issue(dev, 'totp_reset')).url));
    await withTx(db.pool, (c) => links.setPendingTotp(c, id, 'JBSWY3DPEHPK3PXP'));
    const rotatedKeys = new KeyService(db.pool, new EnvKeyProvider(rootB, rootA), audit);
    const rotated = new LinkService(db.pool, rotatedKeys, audit, cfg);
    const actor = { userId: randomUUID(), ip: '203.0.113.5', client: 'cli' };
    const sealed = async (): Promise<Buffer> =>
      (await db.pool.query('SELECT pending_totp_secret_enc AS s FROM account_links WHERE id = $1', [id])).rows[0].s;
    const before = await sealed();

    await db.pool.query('ALTER TABLE audit_log RENAME TO audit_log_moved');
    await expect(rotated.resealSecrets(actor)).rejects.toThrow();
    expect((await sealed()).equals(before)).toBe(true);

    await db.pool.query('ALTER TABLE audit_log_moved RENAME TO audit_log');
    expect(await rotated.resealSecrets(actor)).toBe(1);
    const { rows } = await db.pool.query(`SELECT user_id, ip, detail FROM audit_log WHERE action = 'root_key.rewrap'`);
    expect(rows).toEqual([{ user_id: actor.userId, ip: actor.ip, detail: { resealedPending: 1 } }]);
    expect(await writerOf(db.pool, `audit_log WHERE action = 'root_key.rewrap'`)).toBe(
      await writerOf(db.pool, 'account_links WHERE id = $1', [id]),
    );
  });

  test('pending TOTP reseal waits for an in-flight setPendingTotp and keeps its value', async () => {
    const dev = await createUser();
    const id = await activeId(tokenOf((await issue(dev, 'totp_reset')).url));
    await withTx(db.pool, (c) => links.setPendingTotp(c, id, 'JBSWY3DPEHPK3PXP'));
    const rotatedKeys = new KeyService(db.pool, new EnvKeyProvider(rootB, rootA), audit);
    const rotated = new LinkService(db.pool, rotatedKeys, audit, cfg);

    const writer = await db.pool.connect();
    try {
      await writer.query('BEGIN');
      await rotated.setPendingTotp(writer, id, 'KRSXG5CTMVRXEZLU');

      let settled = false;
      const resealing = rotated.resealSecrets().finally(() => {
        settled = true;
      });
      resealing.catch(() => {});
      for (let i = 0; ; i++) {
        const { rows } = await db.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows[0]!.n > 0) break;
        if (i > 200) throw new Error('resealSecrets never waited on the pending secret write');
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(settled).toBe(false);
      await writer.query('COMMIT');
      expect(await resealing).toBe(0);
    } finally {
      writer.release();
    }
    expect(await withTx(db.pool, (c) => rotated.openPendingTotp(c, id))).toBe('KRSXG5CTMVRXEZLU');
  });

  test('consume succeeds once', async () => {
    const dev = await createUser();
    const token = tokenOf((await issue(dev, 'totp_reset')).url);
    const id = await activeId(token);
    await withTx(db.pool, (c) => links.setPendingTotp(c, id, 'JBSWY3DPEHPK3PXP'));
    await withTx(db.pool, (c) => links.beginStep(c, id, 'password'));

    expect(await withTx(db.pool, (c) => links.consume(c, id))).toBe(true);
    expect(await withTx(db.pool, (c) => links.consume(c, id))).toBe(false);
    expect(await links.findActive(token)).toBeUndefined();
    expect(await withTx(db.pool, (c) => links.openPendingTotp(c, id))).toBeUndefined();

    const { rows } = await db.pool.query(
      'SELECT used_at, pending_totp_secret_enc, step_token_hash FROM account_links WHERE id = $1',
      [id],
    );
    expect(rows[0].used_at).toBeInstanceOf(Date);
    expect(rows[0].pending_totp_secret_enc).toBeNull();
    expect(rows[0].step_token_hash).toBeNull();
    expect(await auditRows('link.use')).toEqual([
      { user_id: dev, result: 'ok', ip: null, detail: { purpose: 'totp_reset' } },
    ]);

    const expiredId = await activeId(tokenOf((await issue(dev, 'unlock')).url));
    await db.pool.query(`UPDATE account_links SET expires_at = now() - interval '1 second' WHERE id = $1`, [expiredId]);
    expect(await withTx(db.pool, (c) => links.consume(c, expiredId))).toBe(false);
  });

  // On a regression recordFailure waits on a lock its own caller holds; cancel it so the test fails fast.
  async function withinMs<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void db.pool
          .query(
            `SELECT pg_cancel_backend(pid) FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          )
          .finally(() => reject(new Error(`did not complete within ${ms} ms`)));
      }, ms);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  test('recordFailure joins the caller transaction after it wrote the same link row', async () => {
    const dev = await createUser();
    const id = await activeId(tokenOf((await issue(dev, 'totp_reset')).url));

    const work = withTx(db.pool, async (c) => {
      await links.beginStep(c, id, 'password');
      expect(await links.checkStep(c, id, 'not the step token')).toBe(false);
      return links.recordFailure(id, 'step_token', c);
    });
    work.catch(() => {});
    expect(await withinMs(work, 3000)).toEqual({ invalidated: false, remaining: 4 });

    const { rows } = await db.pool.query('SELECT attempts FROM account_links WHERE id = $1', [id]);
    expect(rows[0].attempts).toBe(1);
    expect(await auditRows('link.verify')).toEqual([
      { user_id: dev, result: 'ok', ip: null, detail: { purpose: 'totp_reset', step: 'password' } },
      { user_id: dev, result: 'denied', ip: null, detail: { purpose: 'totp_reset', step: 'step_token' } },
    ]);
  });

  test('recordFailure with a caller client uses no second connection and rolls back with the caller', async () => {
    const dev = await createUser();
    const id = await activeId(tokenOf((await issue(dev, 'password_reset')).url));
    const single = new pg.Pool({ connectionString: db.url, max: 1, connectionTimeoutMillis: 2000 });
    try {
      const scoped = new LinkService(single, keys, audit, cfg);
      expect(await withTx(single, (c) => scoped.recordFailure(id, 'totp', c))).toEqual({
        invalidated: false,
        remaining: 4,
      });
      const rolledBack = withTx(single, async (c) => {
        await scoped.recordFailure(id, 'totp', c);
        throw new Error('caller aborts');
      });
      await expect(rolledBack).rejects.toThrow('caller aborts');
    } finally {
      await single.end();
    }
    const { rows } = await db.pool.query('SELECT attempts FROM account_links WHERE id = $1', [id]);
    expect(rows[0].attempts).toBe(1);
    expect(await auditRows('link.verify')).toHaveLength(1);
  });

  test('audit step labels are a closed set', async () => {
    const dev = await createUser();
    const id = await activeId(tokenOf((await issue(dev, 'totp_reset')).url));
    const stepToken = await withTx(db.pool, (c) => links.beginStep(c, id, 'password'));

    // @ts-expect-error a form value such as the step token is not a LinkStep
    await expect(links.recordFailure(id, stepToken)).rejects.toThrow('unknown link step');
    // @ts-expect-error a form value such as the step token is not a LinkStep
    await expect(withTx(db.pool, (c) => links.beginStep(c, id, stepToken))).rejects.toThrow('unknown link step');

    const { rows } = await db.pool.query<{ raw: string; attempts: number }>(
      `SELECT (SELECT string_agg(detail::text, ' ') FROM audit_log) AS raw,
              (SELECT attempts FROM account_links WHERE id = $1) AS attempts`,
      [id],
    );
    expect(rows[0]!.raw).not.toContain(stepToken);
    expect(rows[0]!.attempts).toBe(0);
    expect(await withTx(db.pool, (c) => links.checkStep(c, id, stepToken))).toBe(true);
  });

  test('dead links keep no pending secret, step token or email code', async () => {
    const dev = await createUser();
    const admin = await createUser();
    const seeded = async (purpose: LinkPurpose) => {
      const token = tokenOf((await issue(dev, purpose)).url);
      const id = await activeId(token);
      await withTx(db.pool, async (c) => {
        await links.setPendingTotp(c, id, 'JBSWY3DPEHPK3PXP');
        await links.beginStep(c, id, 'email_code');
      });
      await db.pool.query(
        `UPDATE account_links SET email_code_hash = $2, email_code_expires_at = now() + interval '10 minutes',
                email_code_sent_at = now() WHERE id = $1`,
        [id, randomBytes(32)],
      );
      return id;
    };
    const secrets = async (id: string) =>
      (
        await db.pool.query(
          `SELECT pending_totp_secret_enc, step_token_hash, step_expires_at,
                  email_code_hash, email_code_expires_at, email_code_sent_at
             FROM account_links WHERE id = $1`,
          [id],
        )
      ).rows[0];
    const cleared = {
      pending_totp_secret_enc: null,
      step_token_hash: null,
      step_expires_at: null,
      email_code_hash: null,
      email_code_expires_at: null,
      email_code_sent_at: null,
    };

    const live = await seeded('password_reset');
    expect(Object.values(await secrets(live)).every((v) => v !== null)).toBe(true);

    const consumed = await seeded('invite');
    expect(await withTx(db.pool, (c) => links.consume(c, consumed))).toBe(true);
    expect(await secrets(consumed)).toEqual(cleared);

    const superseded = await seeded('totp_reset');
    await issue(dev, 'totp_reset');
    expect(await secrets(superseded)).toEqual(cleared);

    const attempts = await seeded('unlock');
    for (let i = 0; i < MAX_LINK_ATTEMPTS; i++) await links.recordFailure(attempts, 'email_code');
    expect(await secrets(attempts)).toEqual(cleared);

    expect(Object.values(await secrets(live)).every((v) => v !== null)).toBe(true);
    expect(await withTx(db.pool, (c) => links.invalidateForUser(c, dev, 'disabled', undefined, { userId: admin }))).toBe(2);
    expect(await secrets(live)).toEqual(cleared);
  });

  test('invalidateForUser attributes the audit to the actor when one is given', async () => {
    const dev = await createUser();
    const admin = await createUser();
    await issue(dev, 'password_reset');
    await issue(dev, 'unlock');

    expect(
      await withTx(db.pool, (c) =>
        links.invalidateForUser(c, dev, 'disabled', ['password_reset'], { userId: admin, ip: '10.0.0.2' }),
      ),
    ).toBe(1);
    expect(await withTx(db.pool, (c) => links.invalidateForUser(c, dev, 'disabled'))).toBe(1);
    expect(await auditRows('link.invalidate')).toEqual([
      {
        user_id: admin,
        result: 'ok',
        ip: '10.0.0.2',
        detail: { purpose: 'password_reset', reason: 'disabled', targetUserId: dev },
      },
      { user_id: null, result: 'ok', ip: null, detail: { purpose: 'unlock', reason: 'disabled', targetUserId: dev } },
    ]);
  });
});
