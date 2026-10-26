import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

describe('migrate', () => {
  let db: TestDb | undefined;

  afterEach(async () => {
    await db?.drop();
    db = undefined;
  });

  test('applies 001_init once and is idempotent', async () => {
    db = await createTestDb({ migrate: false });
    expect(await migrate(db.pool)).toEqual(['001_init.sql']);
    expect(await migrate(db.pool)).toEqual([]);

    const { rows } = await db.pool.query<{ name: string }>('SELECT name FROM schema_migrations');
    expect(rows.map((r) => r.name)).toEqual(['001_init.sql']);
  });

  test('only one active data key per project is allowed', async () => {
    db = await createTestDb();
    const projectId = randomUUID();
    await db.pool.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [projectId, 'game']);
    await db.pool.query(
      "INSERT INTO data_keys (project_id, version, status) VALUES ($1, 1, 'active')",
      [projectId],
    );

    await expect(
      db.pool.query("INSERT INTO data_keys (project_id, version, status) VALUES ($1, 2, 'active')", [
        projectId,
      ]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'data_keys_one_active' });

    await db.pool.query(
      "INSERT INTO data_keys (project_id, version, status) VALUES ($1, 2, 'readonly')",
      [projectId],
    );
  });

  test('refresh_tokens is indexed by user_id and family_id', async () => {
    db = await createTestDb();
    const { rows } = await db.pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'refresh_tokens' ORDER BY indexname`,
    );
    const defs = rows.map((r) => r.indexdef);
    expect(defs.some((d) => /\(user_id\)$/.test(d))).toBe(true);
    expect(defs.some((d) => /\(family_id\)$/.test(d))).toBe(true);
  });

  test('only one current master key is allowed', async () => {
    db = await createTestDb();
    await db.pool.query("INSERT INTO master_keys (id, root_key_id) VALUES ($1, 'root-1')", [randomUUID()]);

    await expect(
      db.pool.query("INSERT INTO master_keys (id, root_key_id) VALUES ($1, 'root-1')", [randomUUID()]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'master_keys_one_current' });
  });
});
