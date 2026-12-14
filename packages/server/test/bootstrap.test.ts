import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { MIN_PASSWORD_LENGTH, verifyPassword } from '../src/auth/password.js';
import { runBootstrap } from '../src/bootstrap.js';
import { createDeps, type AppDeps } from '../src/deps.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { MemoryNotifier } from '../src/mail/notifier.js';
import { testConfig } from './helpers/app.js';
import { createTestDb } from './helpers/db.js';

const PASSWORD = 'correct-horse-battery';
const VALUE_REASON = 'an option value is missing or starts with "-"; write it as --<option>=<value>';

describe('runBootstrap', () => {
  let drop: () => Promise<void>;
  let deps: AppDeps;
  let lines: string[];
  const out = (line: string): void => {
    lines.push(line);
  };

  beforeEach(async () => {
    lines = [];
    const db = await createTestDb({ migrate: false });
    drop = db.drop;
    deps = await createDeps(testConfig(db.url), new EnvKeyProvider({ id: 'root-a', key: randomBytes(32) }), {
      notifier: new MemoryNotifier(),
    });
  });

  afterEach(async () => {
    await deps.pool.end();
    await drop();
  });

  async function userCount(): Promise<number> {
    const { rows } = await deps.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
    return rows[0]!.n;
  }

  async function userCreateAudit() {
    return (await deps.audit.list({ limit: 10 })).filter((e) => e.action === 'user.create');
  }

  test('bootstrap creates first admin and prints otpauth uri', async () => {
    const code = await runBootstrap(
      ['create-admin', '--email', ' Admin@Example.com ', '--password', PASSWORD],
      deps,
      out,
    );

    expect(code).toBe(0);
    expect(lines).toHaveLength(2);
    const id = /^admin user id: ([0-9a-f-]{36})$/.exec(lines[0]!)?.[1];
    expect(id).toBeDefined();
    const uri = new URL(lines[1]!);
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(decodeURIComponent(uri.pathname)).toBe('/SchrodingerBuild:admin@example.com');
    expect(uri.searchParams.get('secret')).toMatch(/^[A-Z2-7]+$/);
    expect(lines.join('\n')).not.toContain(PASSWORD);

    const { rows } = await deps.pool.query('SELECT email, role, password_hash, disabled_at FROM users WHERE id = $1', [id]);
    expect(rows[0]).toMatchObject({ email: 'admin@example.com', role: 'admin', disabled_at: null });
    expect(await verifyPassword(PASSWORD, rows[0].password_hash)).toBe(true);
    expect(await deps.userService.hasAdmin()).toBe(true);

    const audit = await userCreateAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'user.create',
      result: 'ok',
      detail: { targetUserId: id, role: 'admin', via: 'bootstrap' },
    });
    expect(Object.keys(audit[0]!.detail!).sort()).toEqual(['role', 'targetUserId', 'via']);
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain(PASSWORD);
    expect(serialized).not.toContain('admin@example.com');
    expect(serialized).not.toContain(uri.searchParams.get('secret')!);
  });

  test('bootstrap accepts a password of exactly MIN_PASSWORD_LENGTH characters', async () => {
    const code = await runBootstrap(
      ['create-admin', '--email', 'admin@example.com', '--password', 'x'.repeat(MIN_PASSWORD_LENGTH)],
      deps,
      out,
    );
    expect(code).toBe(0);
    expect(await userCount()).toBe(1);
  });

  test('bootstrap accepts a password that starts with "-" written as --password=<value>', async () => {
    const password = `-${PASSWORD}`;
    const code = await runBootstrap(['create-admin', '--email=admin@example.com', `--password=${password}`], deps, out);

    expect(code).toBe(0);
    expect(lines.join('\n')).not.toContain(PASSWORD);
    const { rows } = await deps.pool.query('SELECT password_hash FROM users WHERE email = $1', ['admin@example.com']);
    expect(await verifyPassword(password, rows[0].password_hash)).toBe(true);
  });

  test('bootstrap refuses when an admin exists', async () => {
    await deps.userService.create({ email: 'first@example.com', password: PASSWORD, role: 'admin' });

    const code = await runBootstrap(['create-admin', '--email', 'second@example.com', '--password', PASSWORD], deps, out);

    expect(code).toBe(1);
    expect(lines).toEqual(['admin already exists']);
    expect(await userCount()).toBe(1);
    expect(await userCreateAudit()).toEqual([]);
  });

  test('bootstrap prints the admin id and otpauth uri before the audit write', async () => {
    await deps.pool.query('ALTER TABLE audit_log RENAME TO audit_log_moved');

    await expect(
      runBootstrap(['create-admin', '--email', 'admin@example.com', '--password', PASSWORD], deps, out),
    ).rejects.toThrow();

    expect(lines).toHaveLength(2);
    const id = /^admin user id: ([0-9a-f-]{36})$/.exec(lines[0]!)?.[1];
    expect(await deps.userService.get(id!)).toMatchObject({ email: 'admin@example.com', role: 'admin' });
    expect(new URL(lines[1]!).protocol).toBe('otpauth:');
  });

  test('bootstrap refuses when the only admin is disabled', async () => {
    const { id } = await deps.userService.create({ email: 'first@example.com', password: PASSWORD, role: 'admin' });
    await deps.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [id]);

    const code = await runBootstrap(['create-admin', '--email', 'second@example.com', '--password', PASSWORD], deps, out);

    expect(code).toBe(1);
    expect(lines).toEqual(['admin already exists']);
    expect(await userCount()).toBe(1);
  });

  test('bootstrap reports a taken email without creating a user', async () => {
    await deps.userService.create({ email: 'dev@example.com', password: PASSWORD, role: 'developer' });

    const code = await runBootstrap(['create-admin', '--email', 'DEV@example.com', '--password', PASSWORD], deps, out);

    expect(code).toBe(1);
    expect(lines).toEqual(['email is taken']);
    expect(await userCount()).toBe(1);
  });

  test.each([
    { name: 'missing --email', argv: ['create-admin', '--password', PASSWORD], reason: '--email is required' },
    { name: 'missing --password', argv: ['create-admin', '--email', 'a@example.com'], reason: '--password is required' },
    {
      name: 'short password',
      argv: ['create-admin', '--email', 'a@example.com', '--password', 'x'.repeat(MIN_PASSWORD_LENGTH - 1)],
      reason: `--password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    },
    {
      name: 'invalid email',
      argv: ['create-admin', '--email', 'not-an-email', '--password', PASSWORD],
      reason: '--email must be a valid email address',
    },
    { name: 'missing command', argv: ['--email', 'a@example.com', '--password', PASSWORD], reason: 'expected the create-admin command' },
    {
      name: 'unknown command',
      argv: ['create-user', '--email', 'a@example.com', '--password', PASSWORD],
      reason: 'expected the create-admin command',
    },
    {
      name: 'unknown option',
      argv: ['create-admin', '--email', 'a@example.com', '--password', PASSWORD, '--role', 'developer'],
      reason: 'invalid arguments',
    },
    {
      name: 'option without a value',
      argv: ['create-admin', '--email', 'a@example.com', '--password'],
      reason: VALUE_REASON,
    },
    {
      name: 'password starting with "-" as a separate argument',
      argv: ['create-admin', '--email', 'a@example.com', '--password', `-${PASSWORD}`],
      reason: VALUE_REASON,
    },
  ])('bootstrap rejects $name', async ({ argv, reason }) => {
    const code = await runBootstrap(argv, deps, out);

    expect(code).toBe(2);
    expect(lines).toEqual([
      `error: ${reason}`,
      'usage: node dist/bootstrap.js create-admin --email=<email> --password=<password>',
    ]);
    const printed = lines.join('\n');
    expect(printed).not.toContain(PASSWORD);
    expect(printed).not.toContain('x'.repeat(MIN_PASSWORD_LENGTH - 1));
    expect(printed).not.toContain('a@example.com');
    expect(printed).not.toContain('not-an-email');
    expect(await userCount()).toBe(0);
  });
});
