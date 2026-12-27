import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { MIN_PASSWORD_LENGTH } from './auth/password.js';
import { loadConfig } from './config.js';
import { withTx } from './db/pool.js';
import { createDeps, type AppDeps } from './deps.js';
import { EnvKeyProvider } from './keys/key-provider.js';
import { PasswordInputError, readPassword } from './password-input.js';
import { EmailTakenError, UserDisabledError } from './users/user-service.js';

const USAGE = [
  'usage: node dist/bootstrap.js create-admin --email=<email> [--password-stdin]',
  '       node dist/bootstrap.js reset-admin --email=<email> [--password-stdin]',
  '       node dist/bootstrap.js unlock --email=<email>',
];
const COMMANDS = ['create-admin', 'reset-admin', 'unlock'] as const;
type Command = (typeof COMMANDS)[number];

// A login does not take a longer one.
const MAX_PASSWORD_LENGTH = 1024;

const email = z.string().trim().max(320).pipe(z.email());

export interface BootstrapIo {
  out(line: string): void;
  readPassword(fromStdin: boolean): Promise<string>;
}

type Parsed = { ok: true; command: Command; email: string; passwordStdin: boolean } | { ok: false; reason: string };

const isPasswordOption = (arg: string): boolean => arg === '--password' || arg.startsWith('--password=');

// Error messages are built here rather than taken from parseArgs/zod so no argument value is ever echoed.
function parse(argv: string[]): Parsed {
  if (argv.some(isPasswordOption)) {
    return {
      ok: false,
      reason:
        '--password is not accepted: a command line stays in the shell history; ' +
        'type the password at the prompt or pipe it with --password-stdin',
    };
  }
  let values: { email?: string; 'password-stdin'?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { email: { type: 'string' }, 'password-stdin': { type: 'boolean' } },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    // Only the error code is read: parseArgs messages can quote the arguments.
    if ((err as { code?: unknown }).code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      return { ok: false, reason: '--email needs a value, written as --email=<email>; --password-stdin takes none' };
    }
    return { ok: false, reason: 'invalid arguments' };
  }
  const command = COMMANDS.find((name) => name === positionals[0]);
  if (positionals.length !== 1 || command === undefined) {
    return { ok: false, reason: 'expected create-admin, reset-admin or unlock' };
  }
  if (values.email === undefined) return { ok: false, reason: '--email is required' };
  const parsedEmail = email.safeParse(values.email);
  if (!parsedEmail.success) return { ok: false, reason: '--email must be a valid email address' };
  const passwordStdin = values['password-stdin'] ?? false;
  if (command === 'unlock' && passwordStdin) return { ok: false, reason: 'unlock takes no password' };
  return { ok: true, command, email: parsedEmail.data, passwordStdin };
}

export async function runBootstrap(argv: string[], deps: AppDeps, io: BootstrapIo): Promise<number> {
  const args = parse(argv);
  const usageError = (reason: string): number => {
    for (const line of [`error: ${reason}`, ...USAGE]) io.out(line);
    return 2;
  };
  if (!args.ok) return usageError(args.reason);
  const newPassword = async (): Promise<string> => {
    const password = await io.readPassword(args.passwordStdin);
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      throw new PasswordInputError(`the password must have ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`);
    }
    return password;
  };
  try {
    if (args.command === 'create-admin') return await createAdmin(args.email, newPassword, deps, io.out);
    if (args.command === 'reset-admin') return await resetAdmin(args.email, newPassword, deps, io.out);
    return await unlock(args.email, deps, io.out);
  } catch (err) {
    if (err instanceof PasswordInputError) return usageError(err.message);
    throw err;
  }
}

async function createAdmin(
  email: string,
  newPassword: () => Promise<string>,
  deps: AppDeps,
  out: BootstrapIo['out'],
): Promise<number> {
  const adminExists = async (): Promise<boolean> => {
    if (!(await deps.userService.hasAdmin())) return false;
    out('admin already exists; to get back into that account use reset-admin or unlock');
    return true;
  };
  if (await adminExists()) return 1;
  const password = await newPassword();
  // Again: the prompt waits for as long as someone types, and another run can have finished meanwhile.
  if (await adminExists()) return 1;
  let created: { id: string; totpUri: string };
  try {
    created = await deps.userService.create({ email, password, role: 'admin' });
  } catch (err) {
    if (!(err instanceof EmailTakenError)) throw err;
    out('email is taken');
    return 1;
  }
  // Printed before the audit write: the TOTP secret cannot be recovered once this process exits.
  out(`admin user id: ${created.id}`);
  out(created.totpUri);
  await deps.audit.record({
    action: 'user.create',
    result: 'ok',
    detail: { targetUserId: created.id, role: 'admin', via: 'bootstrap' },
  });
  return 0;
}

async function resetAdmin(
  email: string,
  newPassword: () => Promise<string>,
  deps: AppDeps,
  out: BootstrapIo['out'],
): Promise<number> {
  const user = await deps.userService.findByEmail(email);
  if (user?.role !== 'admin') {
    out('no administrator has this email address');
    return 1;
  }
  const { totpUri } = await deps.userService.resetAdmin(user.id, await newPassword(), {
    links: deps.links,
    auth: deps.authService,
  });
  out(`admin user id: ${user.id}`);
  out(totpUri);
  return 0;
}

async function unlock(email: string, deps: AppDeps, out: BootstrapIo['out']): Promise<number> {
  const user = await deps.userService.findByEmail(email);
  if (!user) {
    out('no account has this email address');
    return 1;
  }
  try {
    const wasLocked = await withTx(deps.pool, (c) => deps.lockout.unlock(c, user.id, 'bootstrap', {}));
    out(wasLocked ? 'unlocked' : 'the account was not locked; its count of failed logins starts again at 0');
    return 0;
  } catch (err) {
    if (!(err instanceof UserDisabledError)) throw err;
    out('the account is disabled');
    return 1;
  }
}

const errorSummary = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error');

async function cli(): Promise<number> {
  const deps = await createDeps(loadConfig(process.env), EnvKeyProvider.fromEnv(process.env));
  try {
    return await runBootstrap(process.argv.slice(2), deps, {
      out: (line) => console.log(line),
      // The prompt goes to stderr, so it is seen when stdout is redirected.
      readPassword: (fromStdin) => readPassword(fromStdin, process.stdin, process.stderr),
    });
  } finally {
    await deps.pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().then(
    (code) => {
      process.exitCode = code;
    },
    // Never print the error object itself: pg errors reference the client config, including DATABASE_URL.
    (err: unknown) => {
      console.error(`bootstrap failed: ${errorSummary(err)}`);
      process.exitCode = 1;
    },
  );
}
