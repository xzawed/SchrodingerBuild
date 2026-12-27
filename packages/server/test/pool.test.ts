import { inspect } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createPool, withTx } from '../src/db/pool.js';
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

  test('leaves no listener behind on a client that is used again', async () => {
    const listeners = new Set<number>();
    for (let i = 0; i < 3; i++) await withTx(db.pool, async (c) => void listeners.add(c.listenerCount('error')));
    expect([...listeners]).toEqual([1]);
  });

  // In a statement, and between two statements while the callback does something else.
  test.each(['in', 'between'])('a connection lost %s statements fails the transaction, not the process', async (when) => {
    let lost!: () => void;
    const ended = new Promise<void>((resolve) => (lost = resolve));
    const uncaught = vi.fn(() => lost());
    process.on('uncaughtException', uncaught);
    const pool = createPool(db.url);
    const terminate = (pid: number) => db.pool.query('SELECT pg_terminate_backend($1)', [pid]);
    try {
      const tx = withTx(pool, async (c) => {
        c.once('end', lost);
        const { rows } = await c.query<{ pid: number }>('INSERT INTO t (v) VALUES (3) RETURNING pg_backend_pid() AS pid');
        if (when === 'in') {
          await Promise.all([c.query('SELECT pg_sleep(60)'), terminate(rows[0]!.pid)]);
        } else {
          await terminate(rows[0]!.pid);
          await ended;
        }
      });
      await expect(tx).rejects.toThrow();
      await ended;
      expect(uncaught).not.toHaveBeenCalled();

      // The broken client is gone, and the next transaction gets a new connection.
      expect(pool.totalCount).toBe(0);
      expect(await withTx(pool, async (c) => (await c.query('SELECT v FROM t WHERE v = 3')).rows)).toEqual([]);
    } finally {
      process.off('uncaughtException', uncaught);
      await pool.end();
    }
  });
});

describe('createPool', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb({ migrate: false });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await db.drop();
  });

  test('survives an idle client whose connection is terminated', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pool = createPool(db.url);
    try {
      const client = await pool.connect();
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      client.release();
      expect(pool.idleCount).toBe(1);

      const killer = new pg.Client({ connectionString: db.url });
      await killer.connect();
      try {
        await killer.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid]);
      } finally {
        await killer.end();
      }

      await vi.waitFor(() => expect(pool.totalCount).toBe(0));

      expect((await pool.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
      expect(consoleError).toHaveBeenCalledTimes(1);
      const logged = consoleError.mock.calls[0]!.map((a) => inspect(a, { depth: 5 })).join(' ');
      expect(logged).toContain('57P01');
      expect(logged).not.toContain(db.url);
      expect(logged).not.toMatch(/password/i);
    } finally {
      await pool.end();
    }
  });
});
