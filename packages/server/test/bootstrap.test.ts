import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../src/auth/password.js';
import { runBootstrap } from '../src/bootstrap.js';
import { withTx } from '../src/db/pool.js';
import { createDeps, type AppDeps } from '../src/deps.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { MemoryNotifier } from '../src/mail/notifier.js';
import { PasswordInputError } from '../src/password-input.js';
import { UserNotFoundError } from '../src/users/user-service.js';
import { testConfig, totpCode } from './helpers/app.js';
import { createTestDb } from './helpers/db.js';

const PASSWORD = 'correct-horse-battery';
const USAGE = [
  'usage: node dist/bootstrap.js create-admin --email=<email> [--password-stdin]',
  '       node dist/bootstrap.js reset-admin --email=<email> [--password-stdin]',
  '       node dist/bootstrap.js unlock --email=<email>',
];

describe('runBootstrap', () => {
  let drop: () => Promise<void>;
  let deps: AppDeps;
  let mail: MemoryNotifier;
  let lines: string[];
  let asked: boolean[];

  beforeEach(async () => {
    lines = [];
    asked = [];
    mail = new MemoryNotifier();
    const db = await createTestDb({ migrate: false });
    drop = db.drop;
    deps = await createDeps(testConfig(db.url), new EnvKeyProvider({ id: 'root-a', key: randomBytes(32) }), { notifier: mail });
  });

  afterEach(async () => {
    await deps.mail.idle();
    await deps.pool.end();
    await drop();
  });

  const run = (argv: string[], password: string | Error = PASSWORD): Promise<number> =>
    runBootstrap(argv, deps, {
      out: (line) => lines.push(line),
      readPassword: async (fromStdin) => {
        asked.push(fromStdin);
        if (password instanceof Error) throw password;
        return password;
      },
    });

  async function userCount(): Promise<number> {
    const { rows } = await deps.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
    return rows[0]!.n;
  }

  // Oldest first, without the rows that a first start leaves.
  const audits = async () =>
    (await deps.audit.list({ limit: 100 }))
      .reverse()
      .filter((e) => e.action !== 'master_key.create')
      .map(({ action, userId, result, detail }) => ({ action, userId, result, detail }));

  const login = (email: string, password: string, totpSecret: string) =>
    deps.authService.login({ email, password, totp: totpCode(totpSecret) }, {});

  const userRow = async (id: string) => (await deps.pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];

  const secretOf = (uri: string): string => new URL(uri).searchParams.get('secret')!;

  describe('create-admin', () => {
    test('creates the first admin and prints the otpauth uri', async () => {
      expect(await run(['create-admin', '--email', ' Admin@Example.com '])).toBe(0);

      expect(asked).toEqual([false]);
      expect(lines).toHaveLength(2);
      const id = /^admin user id: ([0-9a-f-]{36})$/.exec(lines[0]!)?.[1];
      expect(id).toBeDefined();
      const uri = new URL(lines[1]!);
      expect(uri.protocol).toBe('otpauth:');
      expect(uri.host).toBe('totp');
      expect(decodeURIComponent(uri.pathname)).toBe('/SchrodingerBuild:admin@example.com');
      expect(uri.searchParams.get('secret')).toMatch(/^[A-Z2-7]+$/);
      expect(lines.join('\n')).not.toContain(PASSWORD);

      const row = await userRow(id!);
      expect(row).toMatchObject({ email: 'admin@example.com', role: 'admin', disabled_at: null });
      expect(await verifyPassword(PASSWORD, row.password_hash)).toBe(true);
      expect(await deps.userService.hasAdmin()).toBe(true);

      const audit = await audits();
      expect(audit).toEqual([
        { action: 'user.create', userId: undefined, result: 'ok', detail: { targetUserId: id, role: 'admin', via: 'bootstrap' } },
      ]);
    });

    test('reads the password from standard input with --password-stdin', async () => {
      const password = `-${PASSWORD}`;
      expect(await run(['create-admin', '--email=admin@example.com', '--password-stdin'], password)).toBe(0);
      expect(asked).toEqual([true]);
      expect(lines.join('\n')).not.toContain(PASSWORD);
      const { rows } = await deps.pool.query('SELECT password_hash FROM users');
      expect(await verifyPassword(password, rows[0].password_hash)).toBe(true);
    });

    test.each([MIN_PASSWORD_LENGTH, 1024])('accepts a password of %i characters', async (length) => {
      expect(await run(['create-admin', '--email', 'admin@example.com'], 'x'.repeat(length))).toBe(0);
      expect(await userCount()).toBe(1);
    });

    test.each([true, false])('refuses when an admin exists, also a disabled one (disabled: %s), before asking for a password', async (disabled) => {
      const { id } = await deps.userService.create({ email: 'first@example.com', password: PASSWORD, role: 'admin' });
      if (disabled) await deps.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [id]);

      expect(await run(['create-admin', '--email', 'second@example.com'])).toBe(1);
      expect(lines).toEqual(['admin already exists; to get back into that account use reset-admin or unlock']);
      expect(asked).toEqual([]);
      expect(await userCount()).toBe(1);
      expect(await audits()).toEqual([]);
    });

    test('refuses when an admin was created while the password was typed', async () => {
      const code = await runBootstrap(['create-admin', '--email=second@example.com'], deps, {
        out: (line) => lines.push(line),
        readPassword: async () => {
          await deps.userService.create({ email: 'first@example.com', password: PASSWORD, role: 'admin' });
          return PASSWORD;
        },
      });
      expect(code).toBe(1);
      expect(lines).toEqual(['admin already exists; to get back into that account use reset-admin or unlock']);
      expect(await userCount()).toBe(1);
      expect(await audits()).toEqual([]);
    });

    test('prints the admin id and otpauth uri before the audit write', async () => {
      await deps.pool.query('ALTER TABLE audit_log RENAME TO audit_log_moved');
      await expect(run(['create-admin', '--email', 'admin@example.com'])).rejects.toThrow();

      expect(lines).toHaveLength(2);
      const id = /^admin user id: ([0-9a-f-]{36})$/.exec(lines[0]!)?.[1];
      expect(await deps.userService.get(id!)).toMatchObject({ email: 'admin@example.com', role: 'admin' });
      expect(new URL(lines[1]!).protocol).toBe('otpauth:');
    });

    test('reports a taken email without creating a user', async () => {
      await deps.userService.create({ email: 'dev@example.com', password: PASSWORD, role: 'developer' });
      expect(await run(['create-admin', '--email', 'DEV@example.com'])).toBe(1);
      expect(lines).toEqual(['email is taken']);
      expect(await userCount()).toBe(1);
    });
  });

  describe('reset-admin', () => {
    const NEW_PASSWORD = 'another long password';

    test('gives a disabled and locked admin new credentials and ends what the old ones opened', async () => {
      const { id, totpUri } = await deps.userService.create({ email: 'admin@example.com', password: PASSWORD, role: 'admin' });
      const old = await login('admin@example.com', PASSWORD, secretOf(totpUri));
      const { url } = await withTx(deps.pool, (c) => deps.links.issue(c, id, 'password_reset', {}));
      await deps.pool.query(
        `UPDATE users SET disabled_at = now(), locked_at = now(), unlock_until = now(), failed_password_count = 20, failed_totp_count = 3 WHERE id = $1`,
        [id],
      );
      const before = (await audits()).length;

      expect(await run(['reset-admin', '--email', ' Admin@Example.com '], NEW_PASSWORD)).toBe(0);

      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe(`admin user id: ${id}`);
      const secret = secretOf(lines[1]!);
      expect(secret).not.toBe(secretOf(totpUri));
      expect(lines.join('\n')).not.toContain(NEW_PASSWORD);
      expect(await userRow(id)).toMatchObject({
        role: 'admin',
        disabled_at: null,
        locked_at: null,
        unlock_until: null,
        failed_password_count: 0,
        failed_totp_count: 0,
      });

      expect((await audits()).slice(before)).toEqual([
        { action: 'user.enable', userId: undefined, result: 'ok', detail: { targetUserId: id, via: 'bootstrap' } },
        {
          action: 'session.revoke',
          userId: undefined,
          result: 'ok',
          detail: { targetUserId: id, revoked: 1, editSessionsRevoked: 0, reason: 'credential_reset', via: 'bootstrap' },
        },
        { action: 'link.invalidate', userId: undefined, result: 'ok', detail: { purpose: 'password_reset', reason: 'superseded', targetUserId: id } },
        { action: 'credential.reset', userId: undefined, result: 'ok', detail: { kind: 'all', targetUserId: id, via: 'bootstrap' } },
      ]);
      const { rows } = await deps.pool.query<{ text: string }>('SELECT detail::text AS text FROM audit_log');
      for (const { text } of rows) {
        for (const value of [secret, NEW_PASSWORD, 'admin@example.com']) expect(text).not.toContain(value);
      }

      await expect(deps.authService.authenticate(old.accessToken)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
      await expect(deps.authService.refresh(old.refreshToken, {})).rejects.toThrow();
      expect(await deps.links.findActive(url.slice(url.lastIndexOf('/') + 1))).toBeUndefined();
      await expect(login('admin@example.com', PASSWORD, secret)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
      // The step the old secret's login used does not hold back the new secret's first code.
      expect(await login('admin@example.com', NEW_PASSWORD, secret)).toMatchObject({ accessToken: expect.any(String) });
    });

    test('records no user.enable for an admin that was active, and works for one whose invite is still open', async () => {
      const { id } = await deps.userService.create({ email: 'admin@example.com', password: PASSWORD, role: 'admin' });
      await deps.pool.query('UPDATE users SET password_hash = NULL, totp_secret_enc = NULL WHERE id = $1', [id]);
      expect(await run(['reset-admin', '--email=admin@example.com', '--password-stdin'], NEW_PASSWORD)).toBe(0);
      expect(asked).toEqual([true]);
      expect((await audits()).map((a) => a.action)).toEqual(['session.revoke', 'credential.reset']);
      expect(await login('admin@example.com', NEW_PASSWORD, secretOf(lines[1]!))).toMatchObject({ accessToken: expect.any(String) });
    });

    test('refuses an unknown email and a developer with one answer, before asking for a password', async () => {
      const { id } = await deps.userService.create({ email: 'dev@example.com', password: PASSWORD, role: 'developer' });
      const before = await userRow(id);
      for (const email of ['dev@example.com', 'nobody@example.com']) {
        lines = [];
        expect(await run(['reset-admin', `--email=${email}`])).toBe(1);
        expect(lines).toEqual(['no administrator has this email address']);
      }
      expect(asked).toEqual([]);
      expect(await userRow(id)).toEqual(before);
      expect(await audits()).toEqual([]);
    });

    test('the service itself refuses an account that is not an admin', async () => {
      const { id } = await deps.userService.create({ email: 'dev@example.com', password: PASSWORD, role: 'developer' });
      const before = await userRow(id);
      const reset = deps.userService.resetAdmin(id, NEW_PASSWORD, { links: deps.links, auth: deps.authService });
      await expect(reset).rejects.toBeInstanceOf(UserNotFoundError);
      expect(await userRow(id)).toEqual(before);
      expect(await audits()).toEqual([]);
    });

    test('changes nothing when a part of it fails', async () => {
      const { id, totpUri } = await deps.userService.create({ email: 'admin@example.com', password: PASSWORD, role: 'admin' });
      await deps.pool.query(`ALTER TABLE audit_log ADD CHECK (action <> 'credential.reset')`);
      const before = await userRow(id);
      await expect(run(['reset-admin', '--email=admin@example.com'], NEW_PASSWORD)).rejects.toThrow();
      expect(lines).toEqual([]);
      expect(await userRow(id)).toEqual(before);
      expect(await login('admin@example.com', PASSWORD, secretOf(totpUri))).toMatchObject({ accessToken: expect.any(String) });
    });
  });

  describe('unlock', () => {
    const lock = (id: string) =>
      deps.pool.query('UPDATE users SET locked_at = now(), failed_password_count = 20 WHERE id = $1', [id]);

    test.each(['admin', 'developer'] as const)('ends the lock of a %s and nothing else', async (role) => {
      const { id, totpUri } = await deps.userService.create({ email: 'user@example.com', password: PASSWORD, role });
      await lock(id);
      const { url } = await withTx(deps.pool, (c) => deps.links.issue(c, id, 'unlock', {}));
      const before = await userRow(id);

      expect(await run(['unlock', '--email=User@example.com'])).toBe(0);
      expect(lines).toEqual(['unlocked']);
      expect(asked).toEqual([]);
      expect(await userRow(id)).toEqual({ ...before, locked_at: null, unlock_until: null, failed_password_count: 0, failed_totp_count: 0 });
      expect(await deps.links.findActive(url.slice(url.lastIndexOf('/') + 1))).toBeUndefined();
      expect((await audits()).slice(1)).toEqual([
        { action: 'link.invalidate', userId: undefined, result: 'ok', detail: { purpose: 'unlock', reason: 'superseded', targetUserId: id } },
        { action: 'account.unlock', userId: undefined, result: 'ok', detail: { via: 'bootstrap', targetUserId: id } },
      ]);
      expect(await login('user@example.com', PASSWORD, secretOf(totpUri))).toMatchObject({ accessToken: expect.any(String) });
    });

    test('says so when the account was not locked', async () => {
      await deps.userService.create({ email: 'user@example.com', password: PASSWORD, role: 'admin' });
      expect(await run(['unlock', '--email=user@example.com'])).toBe(0);
      expect(lines).toEqual(['the account was not locked; its count of failed logins starts again at 0']);
    });

    test('refuses an unknown email and a disabled account', async () => {
      expect(await run(['unlock', '--email=nobody@example.com'])).toBe(1);
      const { id } = await deps.userService.create({ email: 'user@example.com', password: PASSWORD, role: 'admin' });
      await lock(id);
      await deps.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [id]);
      expect(await run(['unlock', '--email=user@example.com'])).toBe(1);
      expect(lines).toEqual(['no account has this email address', 'the account is disabled']);
      expect((await userRow(id)).locked_at).not.toBeNull();
      expect(await audits()).toEqual([]);
    });
  });

  const EMAIL_VALUE = '--email needs a value, written as --email=<email>; --password-stdin takes none';
  const PASSWORD_GONE = '--password is not accepted: a command line stays in the shell history; type the password at the prompt or pipe it with --password-stdin';

  test.each([
    { name: 'missing --email', argv: ['create-admin'], reason: '--email is required' },
    { name: 'invalid email', argv: ['reset-admin', '--email', 'not-an-email'], reason: '--email must be a valid email address' },
    { name: 'missing command', argv: ['--email', 'a@example.com'], reason: 'expected create-admin, reset-admin or unlock' },
    { name: 'unknown command', argv: ['create-user', '--email', 'a@example.com'], reason: 'expected create-admin, reset-admin or unlock' },
    { name: 'two commands', argv: ['create-admin', 'unlock', '--email', 'a@example.com'], reason: 'expected create-admin, reset-admin or unlock' },
    { name: 'unknown option', argv: ['create-admin', '--email', 'a@example.com', '--role', 'developer'], reason: 'invalid arguments' },
    { name: 'an option without its value', argv: ['create-admin', '--email'], reason: EMAIL_VALUE },
    { name: 'a value for --password-stdin', argv: ['create-admin', '--email=a@example.com', `--password-stdin=${PASSWORD}`], reason: EMAIL_VALUE },
    { name: '--password with a value', argv: ['create-admin', '--email', 'a@example.com', '--password', PASSWORD], reason: PASSWORD_GONE },
    { name: '--password=<value>', argv: ['reset-admin', '--email=a@example.com', `--password=${PASSWORD}`], reason: PASSWORD_GONE },
    { name: 'a password for unlock', argv: ['unlock', '--email=a@example.com', '--password-stdin'], reason: 'unlock takes no password' },
  ])('refuses $name', async ({ argv, reason }) => {
    expect(await run(argv)).toBe(2);
    expect(lines).toEqual([`error: ${reason}`, ...USAGE]);
    expect(asked).toEqual([]);
    const printed = lines.join('\n');
    for (const value of [PASSWORD, 'a@example.com', 'not-an-email']) expect(printed).not.toContain(value);
    expect(await userCount()).toBe(0);
  });

  test.each([
    { name: 'a short password', password: 'x'.repeat(MIN_PASSWORD_LENGTH - 1), reason: 'the password must have 12 to 1024 characters' },
    { name: 'a password longer than a login accepts', password: 'x'.repeat(1025), reason: 'the password must have 12 to 1024 characters' },
    { name: 'a password that could not be read', password: new PasswordInputError('the two passwords differ'), reason: 'the two passwords differ' },
  ])('refuses $name and changes nothing', async ({ password, reason }) => {
    expect(await run(['create-admin', '--email=new@example.com'], password)).toBe(2);
    const { rows } = await deps.pool.query(
      `INSERT INTO users (id, email, password_hash, totp_secret_enc, role) VALUES (gen_random_uuid(), 'admin@example.com', $1, NULL, 'admin') RETURNING id`,
      [await hashPassword(PASSWORD)],
    );
    const before = await userRow(rows[0].id);
    expect(await run(['reset-admin', '--email=admin@example.com'], password)).toBe(2);
    expect(lines).toEqual([`error: ${reason}`, ...USAGE, `error: ${reason}`, ...USAGE]);
    expect(await userRow(rows[0].id)).toEqual(before);
    expect(await userCount()).toBe(1);
  });
});
