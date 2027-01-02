import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createPool } from '../../src/db/pool.js';
import { migrate } from '../../src/db/migrate.js';

const adminUrl = process.env.TEST_DATABASE_URL ?? 'postgres://sbuild:sbuild@localhost:54329/sbuild';

async function adminQuery(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/**
 * The transaction that wrote the row `from` selects, as in `users WHERE id = $1`. An audit row and the change it
 * records must have the same one. A test that only makes the insert fail cannot see that: the error stops the change
 * even when the row goes through another connection.
 */
export async function writerOf(pool: pg.Pool, from: string, params: unknown[] = []): Promise<string> {
  const { rows } = await pool.query<{ writer: string }>(`SELECT xmin::text AS writer FROM ${from}`, params);
  if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}: ${from}`);
  return rows[0]!.writer;
}

export async function createTestDb(
  opts: { migrate?: boolean } = {},
): Promise<{ pool: pg.Pool; url: string; drop: () => Promise<void> }> {
  const name = `sbuild_test_${randomBytes(8).toString('hex')}`;
  await adminQuery(`CREATE DATABASE ${name}`);
  // A commit need not reach the disk: the database is dropped after the test. What other connections see, and when,
  // stays the same.
  await adminQuery(`ALTER DATABASE ${name} SET synchronous_commit = off`);

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString());

  const drop = async (): Promise<void> => {
    await pool.end();
    await adminQuery(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  };

  if (opts.migrate ?? true) {
    try {
      await migrate(pool);
    } catch (err) {
      await drop();
      throw err;
    }
  }

  return { pool, url: url.toString(), drop };
}
