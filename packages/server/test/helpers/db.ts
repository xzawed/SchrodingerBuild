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

export async function createTestDb(
  opts: { migrate?: boolean } = {},
): Promise<{ pool: pg.Pool; url: string; drop: () => Promise<void> }> {
  const name = `sbuild_test_${randomBytes(8).toString('hex')}`;
  await adminQuery(`CREATE DATABASE ${name}`);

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
