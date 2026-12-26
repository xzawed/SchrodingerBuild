import { randomBytes, randomUUID } from 'node:crypto';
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

  test('applies migrations in order once and is idempotent', async () => {
    db = await createTestDb({ migrate: false });
    const all = [
      '001_init.sql',
      '002_account_recovery.sql',
      '003_name_keys.sql',
      '004_edit_sessions.sql',
      '005_rekey_lease.sql',
      '006_session_epoch.sql',
      '007_build_token_epoch.sql',
      '008_build_token_purpose.sql',
      '009_deploy_credentials.sql',
    ];
    expect(await migrate(db.pool)).toEqual(all);
    expect(await migrate(db.pool)).toEqual([]);

    const { rows } = await db.pool.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name');
    expect(rows.map((r) => r.name)).toEqual(all);
  });

  test('003 adds project_name_keys', async () => {
    db = await createTestDb();
    const { rows: cols } = await db.pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'project_name_keys' ORDER BY ordinal_position`,
    );
    expect(cols).toEqual([
      { column_name: 'project_id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'master_key_id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'wrapped', data_type: 'bytea', is_nullable: 'NO' },
      { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    ]);

    const projectId = randomUUID();
    const masterId = randomUUID();
    await db.pool.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [projectId, 'game']);
    await db.pool.query("INSERT INTO master_keys (id, root_key_id) VALUES ($1, 'root-1')", [masterId]);
    const insertNameKey = (master: string) =>
      db!.pool.query('INSERT INTO project_name_keys (project_id, master_key_id, wrapped) VALUES ($1, $2, $3)', [
        projectId,
        master,
        randomBytes(40),
      ]);
    await expect(insertNameKey(randomUUID())).rejects.toMatchObject({ code: '23503' });
    await insertNameKey(masterId);
    await expect(insertNameKey(masterId)).rejects.toMatchObject({ code: '23505' });

    await db.pool.query('DELETE FROM projects WHERE id = $1', [projectId]);
    const { rows } = await db.pool.query('SELECT 1 FROM project_name_keys');
    expect(rows).toHaveLength(0);
  });

  test('004 adds edit_sessions', async () => {
    db = await createTestDb();
    const { rows: tables } = await db.pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'edit_sessions'`,
    );
    expect(tables).toHaveLength(1);

    const userId = randomUUID();
    const projectId = randomUUID();
    await db.pool.query(`INSERT INTO users (id, email, role) VALUES ($1, 'dev@x.com', 'developer')`, [userId]);
    await db.pool.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [projectId, 'game']);
    const insertSession = (reason: string | null) =>
      db!.pool.query(
        `INSERT INTO edit_sessions (id, user_id, project_id, clone_id, token_hash, expires_at, revoked_at, revoke_reason)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 day', CASE WHEN $6::text IS NULL THEN NULL ELSE now() END, $6)`,
        [randomUUID(), userId, projectId, randomUUID(), randomBytes(32), reason],
      );
    await expect(insertSession('bogus')).rejects.toMatchObject({ code: '23514' });
    for (const reason of [null, 'ended', 'sessions_revoked', 'member_removed']) await insertSession(reason);
    const { rows } = await db.pool.query('SELECT 1 FROM edit_sessions');
    expect(rows).toHaveLength(4);
  });

  test('005 adds the rekey lease columns, cleared when the session row goes away', async () => {
    db = await createTestDb();
    const { rows: cols } = await db.pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'projects' AND column_name LIKE 'rekey_lease_%'
        ORDER BY ordinal_position`,
    );
    expect(cols).toEqual([
      { column_name: 'rekey_lease_session', data_type: 'uuid', is_nullable: 'YES' },
      { column_name: 'rekey_lease_expires_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
    ]);

    const userId = randomUUID();
    const projectId = randomUUID();
    const sessionId = randomUUID();
    await db.pool.query(`INSERT INTO users (id, email, role) VALUES ($1, 'dev@x.com', 'developer')`, [userId]);
    await db.pool.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [projectId, 'game']);
    const lease = (session: string) =>
      db!.pool.query(
        `UPDATE projects SET rekey_lease_session = $2, rekey_lease_expires_at = now() + interval '30 minutes'
          WHERE id = $1`,
        [projectId, session],
      );
    await expect(lease(randomUUID())).rejects.toMatchObject({ code: '23503' });
    await db.pool.query(
      `INSERT INTO edit_sessions (id, user_id, project_id, clone_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 day')`,
      [sessionId, userId, projectId, randomUUID(), randomBytes(32)],
    );
    await lease(sessionId);
    await db.pool.query('DELETE FROM edit_sessions WHERE id = $1', [sessionId]);
    const { rows } = await db.pool.query('SELECT rekey_lease_session FROM projects WHERE id = $1', [projectId]);
    expect(rows).toEqual([{ rekey_lease_session: null }]);
  });

  test('002 adds lock columns and account_links', async () => {
    db = await createTestDb();
    const { rows: cols } = await db.pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'users'`,
    );
    const col = (name: string) => cols.find((c) => c.column_name === name);
    expect(col('password_hash')).toMatchObject({ is_nullable: 'YES' });
    expect(col('totp_secret_enc')).toMatchObject({ is_nullable: 'YES' });
    for (const name of ['failed_password_count', 'failed_totp_count']) {
      expect(col(name), name).toEqual({ column_name: name, data_type: 'integer', is_nullable: 'NO', column_default: '0' });
    }
    for (const name of ['locked_at', 'unlock_until', 'last_unlock_mail_at']) {
      expect(col(name), name).toEqual({
        column_name: name,
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        column_default: null,
      });
    }

    const { rows: tables } = await db.pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'account_links'`,
    );
    expect(tables).toHaveLength(1);

    const userId = randomUUID();
    await db.pool.query(`INSERT INTO users (id, email, role) VALUES ($1, 'pending@x.com', 'developer')`, [userId]);
    const { rows: counts } = await db.pool.query(
      'SELECT failed_password_count, failed_totp_count, locked_at, unlock_until, last_unlock_mail_at FROM users WHERE id = $1',
      [userId],
    );
    expect(counts[0]).toEqual({
      failed_password_count: 0,
      failed_totp_count: 0,
      locked_at: null,
      unlock_until: null,
      last_unlock_mail_at: null,
    });

    const insertLink = (purpose: string) =>
      db!.pool.query(
        `INSERT INTO account_links (id, user_id, purpose, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
        [randomUUID(), userId, purpose, randomBytes(32)],
      );
    await expect(insertLink('bogus')).rejects.toMatchObject({ code: '23514' });
    await insertLink('invite');
    const { rows: links } = await db.pool.query('SELECT attempts FROM account_links WHERE user_id = $1', [userId]);
    expect(links).toEqual([{ attempts: 0 }]);
  });

  test('009 adds deploy_credentials', async () => {
    db = await createTestDb();
    const { rows: cols } = await db.pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'deploy_credentials' ORDER BY ordinal_position`,
    );
    const timestamp = 'timestamp with time zone';
    expect(cols).toEqual([
      { column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'project_id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'label', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'secret_hash', data_type: 'bytea', is_nullable: 'NO' },
      { column_name: 'created_by', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'created_at', data_type: timestamp, is_nullable: 'NO' },
      { column_name: 'expires_at', data_type: timestamp, is_nullable: 'NO' },
      { column_name: 'last_used_at', data_type: timestamp, is_nullable: 'YES' },
      { column_name: 'revoked_at', data_type: timestamp, is_nullable: 'YES' },
      { column_name: 'revoke_reason', data_type: 'text', is_nullable: 'YES' },
    ]);

    const userId = randomUUID();
    const projectId = randomUUID();
    await db.pool.query(
      "INSERT INTO users (id, email, password_hash, totp_secret_enc, role) VALUES ($1, 'a@example.com', 'x', $2, 'admin')",
      [userId, randomBytes(8)],
    );
    await db.pool.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [projectId, 'game']);
    const insert = (o: { hash?: Buffer; by?: string; label?: string; revokedAt?: string | null; reason?: string | null } = {}) =>
      db!.pool.query(
        `INSERT INTO deploy_credentials (id, project_id, label, secret_hash, created_by, expires_at, revoked_at, revoke_reason)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 day', $6, $7)`,
        [randomUUID(), projectId, o.label ?? 'app', o.hash ?? randomBytes(32), o.by ?? userId, o.revokedAt ?? null, o.reason ?? null],
      );
    const hash = randomBytes(32);
    await insert({ hash });
    await expect(insert({ hash })).rejects.toMatchObject({ code: '23505' });
    await expect(insert({ by: randomUUID() })).rejects.toMatchObject({ code: '23503' });
    const at = new Date().toISOString();
    await expect(insert({ revokedAt: at, reason: 'bogus' })).rejects.toMatchObject({ code: '23514' });
    await expect(insert({ revokedAt: at })).rejects.toMatchObject({ code: '23514' });
    await expect(insert({ reason: 'admin' })).rejects.toMatchObject({ code: '23514' });
    for (const label of ['', 'a@b', '-a', 'a\nb', 'a\n', 'a'.repeat(65)]) {
      await expect(insert({ label })).rejects.toMatchObject({ code: '23514' });
    }
    await insert({ revokedAt: at, reason: 'admin' });
    await insert({ revokedAt: at, reason: 'creator_disabled', label: 'a'.repeat(64) });

    // The creator outlives the credentials: a delete never drops them without a trace.
    await expect(db.pool.query('DELETE FROM users WHERE id = $1', [userId])).rejects.toMatchObject({ code: '23503' });
    await db.pool.query('DELETE FROM projects WHERE id = $1', [projectId]);
    expect((await db.pool.query('SELECT 1 FROM deploy_credentials')).rows).toHaveLength(0);
    await db.pool.query('DELETE FROM users WHERE id = $1', [userId]);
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
