import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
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
