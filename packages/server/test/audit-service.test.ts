import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AuditRowNotFoundError, AuditService } from '../src/audit/audit-service.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

describe('AuditService', () => {
  let db: TestDb;
  let audit: AuditService;

  beforeEach(async () => {
    db = await createTestDb();
    audit = new AuditService(db.pool);
  });

  afterEach(async () => {
    await db.drop();
  });

  test('record stores all fields and list returns newest first', async () => {
    const userId = randomUUID();
    const projectId = randomUUID();
    await audit.record({ action: 'login', result: 'denied', detail: { reason: 'bad_password' } });
    await audit.record({
      userId,
      projectId,
      action: 'key.fetch',
      result: 'ok',
      ip: '10.0.0.1',
      client: 'sbuild-cli/1.0',
      detail: { version: 2 },
    });

    const entries = await audit.list({ limit: 10 });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      id: expect.any(String),
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      userId,
      projectId,
      action: 'key.fetch',
      result: 'ok',
      ip: '10.0.0.1',
      client: 'sbuild-cli/1.0',
      detail: { version: 2 },
    });
    expect(entries[1]).toEqual({
      id: expect.any(String),
      at: expect.any(String),
      action: 'login',
      result: 'denied',
      detail: { reason: 'bad_password' },
    });
    expect(BigInt(entries[0]!.id)).toBeGreaterThan(BigInt(entries[1]!.id));
  });

  test('list honours limit and since', async () => {
    for (let i = 0; i < 5; i++) await audit.record({ action: 'refresh', result: 'ok', detail: { i } });
    await db.pool.query(`UPDATE audit_log SET at = now() - interval '1 hour' WHERE (detail->>'i')::int < 2`);

    expect((await audit.list({ limit: 2 })).map((e) => e.detail)).toEqual([{ i: 4 }, { i: 3 }]);
    const recent = await audit.list({ limit: 10, since: new Date(Date.now() - 10 * 60 * 1000) });
    expect(recent.map((e) => e.detail)).toEqual([{ i: 4 }, { i: 3 }, { i: 2 }]);
  });

  // `at` is the start of the writing transaction and `id` the insert, so the two orders can differ.
  async function insertAt(rows: Array<{ n: number; at: string; action?: string }>): Promise<Map<number, string>> {
    const ids = new Map<number, string>();
    for (const r of rows) {
      const res = await db.pool.query<{ id: string }>(
        `INSERT INTO audit_log (at, action, result, detail) VALUES ($1, $2, 'ok', $3) RETURNING id::text AS id`,
        [r.at, r.action ?? 'refresh', { n: r.n }],
      );
      ids.set(r.n, res.rows[0]!.id);
    }
    return ids;
  }

  test('before pages through every row once, also where id and time order differ', async () => {
    await insertAt([
      { n: 1, at: '2026-01-01T00:00:00.000100Z' },
      { n: 2, at: '2026-01-01T00:00:00.000300Z' },
      // Written later by a transaction that started earlier: a higher id with an older time.
      { n: 3, at: '2026-01-01T00:00:00.000200Z' },
      { n: 4, at: '2026-01-01T00:00:00.000300Z' },
      { n: 5, at: '2026-01-01T00:00:00.000300Z' },
      { n: 6, at: '2026-01-01T00:00:00.000150Z' },
      { n: 7, at: '2026-01-02T00:00:00.000000Z' },
    ]);
    const expected = [7, 5, 4, 2, 3, 6, 1];
    expect((await audit.list({ limit: 10 })).map((e) => e.detail?.n)).toEqual(expected);

    for (const limit of [1, 2, 3]) {
      const seen: unknown[] = [];
      let before: string | undefined;
      while (seen.length <= expected.length) {
        const page = await audit.list({ limit, ...(before !== undefined && { before }) });
        if (page.length === 0) break;
        seen.push(...page.map((e) => e.detail?.n));
        before = page.at(-1)!.id;
      }
      expect(seen, `limit ${limit}`).toEqual(expected);
    }
  });

  test('rows of the same time are ordered and paged by the number of their id', async () => {
    // One statement or transaction writes many rows with one time; the ids pass from 9 to 10 here.
    const ids = await insertAt(Array.from({ length: 12 }, (_, i) => ({ n: i + 1, at: '2026-01-01T00:00:00Z' })));
    const expected = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    expect((await audit.list({ limit: 20 })).map((e) => e.detail?.n)).toEqual(expected);
    expect((await audit.list({ limit: 4, before: ids.get(12)! })).map((e) => e.detail?.n)).toEqual([11, 10, 9, 8]);
    expect((await audit.list({ limit: 20, before: ids.get(10)! })).map((e) => e.detail?.n)).toEqual(expected.slice(3));
  });

  test('action filters exactly and combines with before and since', async () => {
    const ids = await insertAt([
      { n: 1, at: '2026-01-01T00:00:00Z', action: 'dek.destroy' },
      { n: 2, at: '2026-01-02T00:00:00Z', action: 'login' },
      { n: 3, at: '2026-01-03T00:00:00Z', action: 'dek.destroy' },
      { n: 4, at: '2026-01-04T00:00:00Z', action: 'dek.destroyed' },
      { n: 5, at: '2026-01-05T00:00:00Z', action: 'dek.destroy' },
    ]);
    const numbers = async (q: Omit<Parameters<AuditService['list']>[0], 'limit'>) =>
      (await audit.list({ limit: 10, ...q })).map((e) => e.detail?.n);
    expect(await numbers({ action: 'dek.destroy' })).toEqual([5, 3, 1]);
    expect(await numbers({ action: 'dek.destroy', before: ids.get(5)! })).toEqual([3, 1]);
    // The row the page starts at need not match the filter.
    expect(await numbers({ action: 'dek.destroy', before: ids.get(4)! })).toEqual([3, 1]);
    expect(await numbers({ before: ids.get(5)!, since: new Date('2026-01-03T00:00:00Z') })).toEqual([4, 3]);
    expect(await numbers({ action: 'no.such' })).toEqual([]);
  });

  test('an unknown before id is an error, the end of the log is an empty page', async () => {
    const ids = await insertAt([{ n: 1, at: '2026-01-01T00:00:00Z' }]);
    expect(await audit.list({ limit: 10, before: ids.get(1)! })).toEqual([]);
    await expect(audit.list({ limit: 10, before: '9223372036854775807' })).rejects.toThrow(AuditRowNotFoundError);
  });

  test('record joins a caller-supplied transaction', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await audit.record({ action: 'user.create', result: 'ok' }, client);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(await audit.list({ limit: 10 })).toEqual([]);
  });
});
