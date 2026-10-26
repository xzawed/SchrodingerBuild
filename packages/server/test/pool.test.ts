import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { withTx } from '../src/db/pool.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

describe('withTx', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb({ migrate: false });
    await db.pool.query('CREATE TABLE t (v integer NOT NULL)');
  });

  afterAll(async () => {
    await db.drop();
  });

  test('commits and returns the callback result', async () => {
    const result = await withTx(db.pool, async (c) => {
      await c.query('INSERT INTO t (v) VALUES (1)');
      return 'done';
    });

    expect(result).toBe('done');
    const { rows } = await db.pool.query('SELECT v FROM t WHERE v = 1');
    expect(rows).toHaveLength(1);
  });

  test('rolls back and rethrows when the callback throws', async () => {
    const boom = new Error('boom');
    await expect(
      withTx(db.pool, async (c) => {
        await c.query('INSERT INTO t (v) VALUES (2)');
        throw boom;
      }),
    ).rejects.toBe(boom);

    const { rows } = await db.pool.query('SELECT v FROM t WHERE v = 2');
    expect(rows).toHaveLength(0);
  });

  test('releases the client in both outcomes', async () => {
    await withTx(db.pool, async () => undefined);
    await withTx(db.pool, async () => {
      throw new Error('x');
    }).catch(() => undefined);

    expect(db.pool.totalCount).toBe(db.pool.idleCount);
  });
});
