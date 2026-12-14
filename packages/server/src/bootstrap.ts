import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { MIN_PASSWORD_LENGTH } from './auth/password.js';
import { loadConfig } from './config.js';
import { createDeps, type AppDeps } from './deps.js';
import { EnvKeyProvider } from './keys/key-provider.js';
import { EmailTakenError } from './users/user-service.js';

// The `=` form is the one that takes any value: parseArgs refuses a separate value that starts with "-".
const USAGE = 'usage: node dist/bootstrap.js create-admin --email=<email> --password=<password>';

const email = z.string().trim().max(320).pipe(z.email());

type Parsed = { ok: true; email: string; password: string } | { ok: false; reason: string };

// Error messages are built here rather than taken from parseArgs/zod so no argument value is ever echoed.
function parse(argv: string[]): Parsed {
  let values: { email?: string; password?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { email: { type: 'string' }, password: { type: 'string' } },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    // Only the error code is read: parseArgs messages can quote the arguments.
    if ((err as { code?: unknown }).code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      return { ok: false, reason: 'an option value is missing or starts with "-"; write it as --<option>=<value>' };
    }
    return { ok: false, reason: 'invalid arguments' };
  }
  if (positionals.length !== 1 || positionals[0] !== 'create-admin') {
    return { ok: false, reason: 'expected the create-admin command' };
  }
  if (values.email === undefined) return { ok: false, reason: '--email is required' };
  if (values.password === undefined) return { ok: false, reason: '--password is required' };
  const parsedEmail = email.safeParse(values.email);
  if (!parsedEmail.success) return { ok: false, reason: '--email must be a valid email address' };
  if (values.password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, reason: `--password must be at least ${MIN_PASSWORD_LENGTH} characters` };
  }
  return { ok: true, email: parsedEmail.data, password: values.password };
}

export async function runBootstrap(argv: string[], deps: AppDeps, out: (line: string) => void): Promise<number> {
  const args = parse(argv);
  if (!args.ok) {
    out(`error: ${args.reason}`);
    out(USAGE);
    return 2;
  }
  if (await deps.userService.hasAdmin()) {
    out('admin already exists');
    return 1;
  }
  let created: { id: string; totpUri: string };
  try {
    created = await deps.userService.create({ email: args.email, password: args.password, role: 'admin' });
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

const errorSummary = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error');

async function cli(): Promise<number> {
  const deps = await createDeps(loadConfig(process.env), EnvKeyProvider.fromEnv(process.env));
  try {
    return await runBootstrap(process.argv.slice(2), deps, (line) => console.log(line));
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
