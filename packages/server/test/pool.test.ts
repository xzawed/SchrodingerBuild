import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { inspect } from 'node:util';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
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

// Stands between a pool and the test database. While `silent` is set it takes what either side sends and passes
// nothing on, like a peer that vanished without closing its connections.
async function startGate(databaseUrl: string): Promise<{ url: string; silent: boolean; close: () => Promise<void> }> {
  const target = new URL(databaseUrl);
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const database = connect(Number(target.port || 5432), target.hostname);
    for (const [from, to] of [[client, database], [database, client]] as const) {
      sockets.add(from);
      from.on('data', (chunk) => {
        if (!gate.silent) to.write(chunk);
      });
      from.on('error', () => undefined);
      from.on('close', () => {
        sockets.delete(from);
        to.destroy();
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as AddressInfo).port);
  const gate = {
    url: url.toString(),
    silent: false,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return gate;
}

describe('a statement that waits for a lock longer than its limit', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb({ migrate: false });
    await db.pool.query('CREATE TABLE t (v integer NOT NULL)');
    await db.pool.query('INSERT INTO t (v) VALUES (1)');
    // What docker-compose.yml sets for the whole server, only shorter.
    await db.pool.query(`ALTER DATABASE ${new URL(db.url).pathname.slice(1)} SET client_connection_check_interval = '200ms'`);
  });

  afterAll(async () => {
    await db.drop();
  });

  test('leaves the database as well, while the lock is still held', async () => {
    const waiting = async () =>
      (await db.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rowCount;
    const pool = createPool(db.url, { queryMs: 1000 });
    try {
      await withTx(db.pool, async (holder) => {
        await holder.query('SELECT v FROM t FOR UPDATE');
        const update = () => pool.query('UPDATE t SET v = 2');
        const statements = Promise.allSettled([update(), update(), withTx(pool, (c) => c.query('UPDATE t SET v = 2'))]);
        await vi.waitFor(async () => expect(await waiting()).toBe(3));
        for (const s of await statements) expect(String((s as PromiseRejectedResult).reason)).toContain('Query read timeout');
        await vi.waitFor(async () => expect(await waiting()).toBe(0), 5000);
      });
      expect((await db.pool.query('SELECT v FROM t')).rows).toEqual([{ v: 1 }]);
    } finally {
      await pool.end();
    }
  });
});

describe('a database that stops answering', () => {
  let db: TestDb;
  let gate: Awaited<ReturnType<typeof startGate>>;
  let pool: pg.Pool;

  beforeAll(async () => {
    db = await createTestDb({ migrate: false });
    await db.pool.query('CREATE TABLE t (v integer NOT NULL)');
  });

  beforeEach(async () => {
    gate = await startGate(db.url);
  });

  afterEach(async () => {
    // First, so that an unlimited wait ends as well and the pool can close.
    await gate.close();
    await pool.end();
  });

  afterAll(async () => {
    await db.drop();
  });

  test('the limits a pool has by default', () => {
    pool = createPool(gate.url);
    expect(pool.options).toMatchObject({ connectionTimeoutMillis: 10_000, query_timeout: 60_000, keepAlive: true });
  });

  test('a connection that gets no answer fails after its limit', async () => {
    pool = createPool(gate.url, { connectMs: 300 });
    gate.silent = true;
    await expect(pool.query('SELECT 1')).rejects.toThrow(/timeout/);
    await expect(withTx(pool, async () => undefined)).rejects.toThrow(/timeout/);
    expect(pool.totalCount).toBe(0);
  });

  test('a statement that gets no answer fails after its limit, and the next one uses a new connection', async () => {
    pool = createPool(gate.url, { queryMs: 1000 });
    await pool.query('SELECT 1');
    gate.silent = true;
    await expect(pool.query('SELECT 1')).rejects.toThrow('Query read timeout');
    expect(pool.totalCount).toBe(0);

    gate.silent = false;
    expect((await pool.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
  });

  // The statement still holds the connection, so a ROLLBACK would only wait behind it for as long again.
  test('a transaction that gets no answer is dropped without a rollback', async () => {
    pool = createPool(gate.url, { queryMs: 1000 });
    let statements: unknown[][] = [];
    const tx = withTx(pool, async (c) => {
      statements = vi.spyOn(c, 'query').mock.calls;
      await c.query('INSERT INTO t (v) VALUES (1)');
      gate.silent = true;
      await c.query('INSERT INTO t (v) VALUES (2)');
    });
    await expect(tx).rejects.toThrow('Query read timeout');
    expect(statements.map(([text]) => text)).toEqual(['INSERT INTO t (v) VALUES (1)', 'INSERT INTO t (v) VALUES (2)']);
    expect(pool.totalCount).toBe(0);

    gate.silent = false;
    expect(await withTx(pool, async (c) => (await c.query('SELECT v FROM t')).rows)).toEqual([]);
  });
});
