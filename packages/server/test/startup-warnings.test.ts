import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { logStartupWarnings } from '../src/startup-warnings.js';

const LOCAL = 'postgres://sbuild:db-password@localhost:5432/sbuild';

function config(env: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ DATABASE_URL: LOCAL, MAIL_TRANSPORT: 'log', PUBLIC_BASE_URL: 'http://localhost:8080', ...env });
}

async function warnings(env: NodeJS.ProcessEnv): Promise<string[]> {
  const lines: string[] = [];
  await logStartupWarnings(config(env), (line) => lines.push(line));
  return lines;
}

describe('the database connection', () => {
  test.each([
    'postgres://sbuild:db-password@db.example.com:5432/sbuild',
    'postgres://sbuild:db-password@10.0.0.5/sbuild',
    'postgres://sbuild:db-password@[fd00::5]/sbuild',
    'postgres://sbuild:db-password@db.example.com/sbuild?application_name=sslmode',
  ])('another machine without sslmode is warned about: %s', async (DATABASE_URL) => {
    const lines = await warnings({ DATABASE_URL });
    expect(lines).toEqual([expect.stringMatching(/^DATABASE_URL .*sslmode=verify-full/)]);
    expect(lines[0]).not.toContain('db-password');
  });

  test.each([
    // This machine.
    LOCAL,
    'postgres://sbuild:db-password@127.0.0.1/sbuild',
    'postgres://sbuild:db-password@[::1]/sbuild',
    'postgres:///sbuild?host=/var/run/postgresql',
    // A service of the same Compose file.
    'postgres://sbuild:db-password@postgres:5432/sbuild',
    // The operator chose.
    'postgres://sbuild:db-password@db.example.com/sbuild?sslmode=verify-full',
    'postgres://sbuild:db-password@db.example.com/sbuild?application_name=x&sslmode=disable',
    'postgres://sbuild:db-password@db.example.com/sbuild?ssl=true',
  ])('no warning: %s', async (DATABASE_URL) => {
    expect(await warnings({ DATABASE_URL })).toEqual([]);
  });

  // pg takes the mode from here when the URL has none.
  test.each(['disable', 'verify-full'])('no warning when PGSSLMODE is %s', async (mode) => {
    vi.stubEnv('PGSSLMODE', mode);
    onTestFinished(() => void vi.unstubAllEnvs());
    expect(await warnings({ DATABASE_URL: 'postgres://sbuild:db-password@db.example.com/sbuild' })).toEqual([]);
  });
});

describe('the mail connection', () => {
  let server: SMTPServer | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => (server ? server.close(resolve) : resolve()));
    server = undefined;
  });

  async function smtpEnv(disabledCommands: string[], env: NodeJS.ProcessEnv = {}): Promise<NodeJS.ProcessEnv> {
    server = new SMTPServer({ authOptional: true, disabledCommands });
    server.on('error', () => undefined);
    server.listen(0, '127.0.0.1');
    await once(server.server, 'listening');
    const { port } = server.server.address() as AddressInfo;
    return { MAIL_TRANSPORT: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), MAIL_FROM: 'sbuild@test.local', ...env };
  }

  // A mail server that answers each command with the line that starts with its name, and any other with 502.
  async function scriptedEnv(replies: Record<string, string>, env: NodeJS.ProcessEnv = {}): Promise<NodeJS.ProcessEnv> {
    const scripted = createServer((client) => {
      client.on('error', () => undefined);
      client.on('data', (line) => client.write(`${replies[line.toString().trim().split(' ')[0]!] ?? '502 no'}\r\n`));
      client.write('220 mail.test.local\r\n');
    });
    scripted.listen(0, '127.0.0.1');
    await once(scripted, 'listening');
    onTestFinished(() => void scripted.close());
    const { port } = scripted.address() as AddressInfo;
    return { MAIL_TRANSPORT: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), MAIL_FROM: 'sbuild@test.local', ...env };
  }

  test('a mail server without TLS is warned about', async () => {
    expect(await warnings(await smtpEnv(['STARTTLS']))).toEqual([
      expect.stringMatching(/^the mail server offers no TLS: .* unencrypted.*SMTP_REQUIRE_TLS=true/),
    ]);
  });

  test.each([{ SMTP_REQUIRE_TLS: 'true' }, { SMTP_USER: 'apikey', SMTP_PASSWORD: 'smtp-password' }])(
    'a mail server without TLS gets no mail when TLS is required: %j',
    async (env) => {
      expect(await warnings(await smtpEnv(['STARTTLS'], env))).toEqual([
        expect.stringMatching(/^the mail server offers no TLS, .* no mail/),
      ]);
    },
  );

  test('a mail server that offers TLS is not warned about', async () => {
    // smtp-server comes with a self-signed certificate.
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    expect(await warnings(await smtpEnv([]))).toEqual([]);
  });

  // The first gets the mail unencrypted, the second none at all: the check cannot tell which.
  test.each([
    ['knows only HELO', { HELO: '250 hi' }, 502],
    ['cannot do TLS at the moment', { EHLO: '250-hi\r\n250 STARTTLS', STARTTLS: '454 not now' }, 454],
  ])('a mail server that %s could not be checked', async (_name, replies, responseCode) => {
    const line = 'the mail server could not be checked for TLS, mail may fail';
    const error = expect.stringMatching(new RegExp(`: Error code=E[A-Z]+ responseCode=${responseCode}$`));
    const [plain, ...rest] = await warnings(await scriptedEnv(replies));
    expect(rest).toEqual([]);
    expect(plain).toEqual(error);
    expect(plain).toContain(`${line} or go unencrypted: `);
    const [required] = await warnings(await scriptedEnv(replies, { SMTP_REQUIRE_TLS: 'true' }));
    expect(required).toEqual(error);
    expect(required).toContain(`${line}: `);
  });

  test('a check that cannot be made says so, with codes only', async () => {
    const unchecked = [
      expect.stringMatching(/^the mail server could not be checked for TLS, mail may fail or go unencrypted: Error code=E[A-Z]+$/),
    ];
    const env = await smtpEnv([]);
    expect(await warnings(env), 'the certificate is not trusted').toEqual(unchecked);
    await new Promise<void>((resolve) => server!.close(resolve));
    server = undefined;
    expect(await warnings(env), 'nothing listens').toEqual(unchecked);
  });
});
