import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CleanupService, EXPIRED_ROW_DAYS } from '../src/cleanup/cleanup-service.js';
import { withTx } from '../src/db/pool.js';
import { createTestApp, type TestApp, type TestUser } from './helpers/app.js';

const TABLES = ['refresh_tokens', 'build_tokens', 'account_links', 'edit_sessions'] as const;
type Table = (typeof TABLES)[number];

describe('CleanupService', () => {
  let t: TestApp;
  let user: TestUser;
  let projectId: string;
  let cleanup: CleanupService;

  beforeEach(async () => {
    t = await createTestApp();
    user = await t.createUser('developer');
    projectId = await t.deps.projectService.create(`p-${randomBytes(4).toString('hex')}`);
    await t.deps.projectService.addMember(projectId, user.id);
    cleanup = new CleanupService(t.deps.pool, { auditRetentionDays: undefined });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await t.drop();
  });

  // `count` rows that expired `age` (a PostgreSQL interval) ago; a negative one is still valid.
  async function insert(table: Table, age: string, count = 1): Promise<string[]> {
    const columns: Record<Table, [names: string, values: string]> = {
      refresh_tokens: ['family_id', 'gen_random_uuid()'],
      build_tokens: ['project_id', '$2::uuid'],
      account_links: ['purpose', `'unlock'`],
      edit_sessions: ['project_id, clone_id', '$2::uuid, gen_random_uuid()'],
    };
    const [names, values] = columns[table];
    const { rows } = await t.deps.pool.query<{ id: string }>(
      `INSERT INTO ${table} (id, user_id, token_hash, expires_at, ${names})
       SELECT gen_random_uuid(), $1, sha256(convert_to(gen_random_uuid()::text, 'UTF8')), now() - $3::interval, ${values}
         FROM generate_series(1, $4) WHERE $2::uuid IS NOT NULL
       RETURNING id`,
      [user.id, projectId, age, count],
    );
    return rows.map((r) => r.id);
  }

  const ids = async (table: string): Promise<string[]> =>
    (await t.deps.pool.query<{ id: string }>(`SELECT id::text FROM ${table} ORDER BY 1`)).rows.map((r) => r.id);
  const countOf = async (table: string): Promise<number> => (await ids(table)).length;
  const NOTHING = { refresh_tokens: 0, build_tokens: 0, account_links: 0, edit_sessions: 0 };

  test('deletes rows 30 days after they expired, used or not, and keeps the others', async () => {
    expect(EXPIRED_ROW_DAYS).toBe(30);
    const kept: Record<string, string[]> = {};
    for (const table of TABLES) {
      const [, used] = await insert(table, '30 days 1 minute', 2);
      const mark = table === 'edit_sessions' ? 'revoked_at' : 'used_at';
      await t.deps.pool.query(`UPDATE ${table} SET ${mark} = now() - interval '31 days' WHERE id = $1`, [used]);
      const young = [
        ...(await insert(table, '29 days 23 hours')),
        ...(await insert(table, '1 minute')),
        ...(await insert(table, '-1 hour')),
      ];
      // Used or revoked long ago, but what counts is the expiry.
      await t.deps.pool.query(`UPDATE ${table} SET ${mark} = now() - interval '40 days' WHERE id = $1`, [young[2]]);
      kept[table] = young.sort();
    }

    expect(await cleanup.run()).toEqual({ refresh_tokens: 2, build_tokens: 2, account_links: 2, edit_sessions: 2 });
    for (const table of TABLES) expect(await ids(table), table).toEqual(kept[table]);
    expect(await cleanup.run()).toEqual(NOTHING);
  });

  test('never touches deploy credentials, data keys or master keys, however old', async () => {
    const { pool, keyService, projectService } = t.deps;
    await pool.query(
      `INSERT INTO deploy_credentials (id, project_id, label, secret_hash, created_by, created_at, expires_at)
       VALUES ($1, $2, 'old', $3, $4, now() - interval '3 years', now() - interval '2 years')`,
      [randomUUID(), projectId, randomBytes(32), user.id],
    );
    await projectService.rotateKey(projectId);
    await keyService.destroyProjectKey(projectId, 1, {}, { force: true });
    await keyService.rotateMasterKey();
    await pool.query(`UPDATE data_keys SET created_at = now() - interval '3 years'`);
    await pool.query(
      `UPDATE master_keys SET created_at = now() - interval '3 years',
              retired_at = CASE WHEN retired_at IS NOT NULL THEN now() - interval '2 years' END`,
    );
    await pool.query(`UPDATE audit_log SET at = now() - interval '3 years'`);
    const tables = ['deploy_credentials', 'data_keys', 'master_keys', 'project_name_keys', 'audit_log', 'users', 'projects'];
    const snapshot = async () =>
      Promise.all(tables.map(async (table) => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n));
    const before = await snapshot();
    expect(before.slice(0, 3)).toEqual([1, 2, 2]);

    expect(await cleanup.run()).toEqual(NOTHING);
    expect(await snapshot()).toEqual(before);
  });

  test('works through many rows in small steps', async () => {
    await insert('refresh_tokens', '31 days', 25);
    await insert('refresh_tokens', '1 day', 3);
    const query = vi.spyOn(t.deps.pool, 'query');
    expect(await cleanup.run({ batchSize: 10 })).toEqual({ ...NOTHING, refresh_tokens: 25 });
    const deletes = query.mock.calls.filter(([sql]) => String(sql).startsWith('DELETE FROM refresh_tokens'));
    expect(deletes).toHaveLength(3);
    query.mockRestore();
    expect(await countOf('refresh_tokens')).toBe(3);
  });

  test('two servers cleaning up at once delete every row once and without an error', async () => {
    for (const table of TABLES) await insert(table, '31 days', 300);
    const other = new CleanupService(t.deps.pool, { auditRetentionDays: undefined });
    const [a, b] = await Promise.all([cleanup.run({ batchSize: 7 }), other.run({ batchSize: 7 })]);
    for (const table of TABLES) {
      expect(a[table]! + b[table]!, table).toBe(300);
      expect(await countOf(table), table).toBe(0);
    }
  });

  test('does not wait for a row that another transaction holds, and takes it the next time', async () => {
    const [held] = await insert('account_links', '31 days', 3);
    await withTx(t.deps.pool, async (c) => {
      await c.query('SELECT 1 FROM account_links WHERE id = $1 FOR NO KEY UPDATE', [held]);
      expect(await cleanup.run({ batchSize: 1 })).toEqual({ ...NOTHING, account_links: 2 });
    });
    expect(await ids('account_links')).toEqual([held]);
    expect(await cleanup.run()).toEqual({ ...NOTHING, account_links: 1 });
  });

  // Deleting such a session would write the project's row, which disabling a user locks before the sessions.
  test('keeps a session that a project still names as its rekey lease, without waiting for the project', async () => {
    const [leased] = await insert('edit_sessions', '31 days', 2);
    await t.deps.pool.query(
      `UPDATE projects SET rekey_lease_session = $2, rekey_lease_expires_at = now() - interval '31 days' WHERE id = $1`,
      [projectId, leased],
    );
    await withTx(t.deps.pool, async (c) => {
      await c.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      expect(await cleanup.run()).toEqual({ ...NOTHING, edit_sessions: 1 });
    });
    expect(await ids('edit_sessions')).toEqual([leased]);

    await t.deps.pool.query('UPDATE projects SET rekey_lease_session = NULL, rekey_lease_expires_at = NULL');
    expect(await cleanup.run()).toEqual({ ...NOTHING, edit_sessions: 1 });
  });

  test('stops between two steps when it is told to', async () => {
    await insert('refresh_tokens', '31 days', 50);
    await insert('build_tokens', '31 days', 5);
    const stopping = new AbortController();
    const { pool } = t.deps;
    const original = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let steps = 0;
    vi.spyOn(pool, 'query').mockImplementation((async (...args: unknown[]) => {
      if (++steps === 2) stopping.abort();
      return original(...args);
    }) as never);
    expect(await cleanup.run({ batchSize: 10, signal: stopping.signal })).toEqual({ refresh_tokens: 20 });
    expect(steps).toBe(2);
    vi.restoreAllMocks();
    expect(await countOf('refresh_tokens')).toBe(30);
    expect(await countOf('build_tokens')).toBe(5);
    expect(await cleanup.run({ signal: AbortSignal.abort() })).toEqual({});
  });

  test('a table that fails keeps its count, and the others are still cleaned', async () => {
    await insert('refresh_tokens', '31 days', 25);
    await insert('build_tokens', '31 days', 5);
    const { pool } = t.deps;
    const original = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    // The second step loses its connection.
    const failSecondStep = () => {
      let steps = 0;
      return vi
        .spyOn(pool, 'query')
        .mockImplementation(((...args: unknown[]) =>
          ++steps === 2 ? original('SELECT pg_terminate_backend(pg_backend_pid())') : original(...args)) as never);
    };

    const failing = failSecondStep();
    const errors: unknown[][] = [];
    const onError = (...args: unknown[]): void => void errors.push(args);
    expect(await cleanup.run({ batchSize: 10, onError })).toEqual({ ...NOTHING, refresh_tokens: 10, build_tokens: 5 });
    expect(errors).toEqual([['refresh_tokens', expect.objectContaining({ code: '57P01' })]]);
    failing.mockRestore();
    expect(await countOf('refresh_tokens')).toBe(15);

    // Without onError nothing is swallowed.
    failSecondStep();
    await expect(cleanup.run({ batchSize: 10 })).rejects.toMatchObject({ code: '57P01' });
    vi.restoreAllMocks();
    expect(await cleanup.run()).toEqual({ ...NOTHING, refresh_tokens: 5 });
  });

  test('audit rows are kept unless a retention is set, and then by their age', async () => {
    const { pool } = t.deps;
    await pool.query('TRUNCATE audit_log');
    const add = (at: string, count: number) =>
      pool.query(
        `INSERT INTO audit_log (at, action, result) SELECT now() - $1::interval, 'test', 'ok' FROM generate_series(1, $2)`,
        [at, count],
      );
    await add('5 years', 12);
    await add('90 days 1 minute', 13);
    await add('89 days 23 hours', 4);

    expect(await cleanup.run()).toEqual(NOTHING);
    expect(await countOf('audit_log')).toBe(29);

    const keeping = new CleanupService(pool, { auditRetentionDays: 90 });
    expect(await keeping.run({ batchSize: 10 })).toEqual({ ...NOTHING, audit_log: 25 });
    expect(await countOf('audit_log')).toBe(4);
  });

  test('tokens of deleted rows are answered as unknown ones', async () => {
    const { pool } = t.deps;
    const post = (url: string, payload?: object, token?: string) =>
      t.app.inject({
        method: 'POST',
        url,
        ...(payload && { payload }),
        ...(token && { headers: { authorization: `Bearer ${token}` } }),
      });
    const pair = await t.loginAs(user);
    const session = (await post(`/projects/${projectId}/edit-sessions`, { cloneId: randomUUID() }, pair.accessToken)).json();
    const build = (await post(`/projects/${projectId}/build-tokens`, undefined, pair.accessToken)).json();
    expect((await post('/auth/refresh', { refreshToken: pair.refreshToken })).statusCode).toBe(200);
    for (const table of TABLES) await pool.query(`UPDATE ${table} SET expires_at = now() - interval '31 days'`);

    const answers = async () => [
      (await post('/auth/refresh', { refreshToken: pair.refreshToken })).json(),
      (await post('/build-tokens/redeem', { token: build.token })).json(),
      (await post('/edit-sessions/current/heartbeat', undefined, session.token)).json(),
    ];
    expect(await answers()).toEqual([
      { error: 'REFRESH_REUSED' },
      { error: 'BUILD_TOKEN_EXPIRED' },
      { error: 'EDIT_SESSION_EXPIRED' },
    ]);
    expect(await cleanup.run()).toEqual({ refresh_tokens: 2, build_tokens: 1, account_links: 0, edit_sessions: 1 });
    expect(await answers()).toEqual([
      { error: 'INVALID_TOKEN' },
      { error: 'BUILD_TOKEN_INVALID' },
      { error: 'EDIT_SESSION_INVALID' },
    ]);
  });
});
