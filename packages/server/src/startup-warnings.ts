import { isIP } from 'node:net';
import pg from 'pg';
import type { Config } from './config.js';
import { sendErrorSummary } from './mail/dispatcher.js';
import { refusesPlainMail, verifyMailTls } from './mail/notifier.js';

// A name without a dot is a service of the same Compose file.
function isOwnNetwork(host: string): boolean {
  if (isIP(host) !== 0) return host === '::1' || host.startsWith('127.');
  return host.startsWith('/') || !host.includes('.');
}

function databaseWarning(databaseUrl: string): string | undefined {
  // Never connected: pg works out the host and the TLS settings from the URL and its own environment variables.
  const { host, ssl } = new pg.Client({ connectionString: databaseUrl });
  // sslmode=disable is a choice as well, for a private network.
  if (ssl || /[?&]sslmode=/.test(databaseUrl) || isOwnNetwork(host)) return undefined;
  return (
    'DATABASE_URL names another machine and has no sslmode: password hashes, wrapped keys and audit rows go over the ' +
    'network unencrypted; add sslmode=verify-full'
  );
}

async function mailWarning(smtp: NonNullable<Config['smtp']>): Promise<string | undefined> {
  if (smtp.secure) return undefined;
  try {
    await verifyMailTls(smtp);
    return undefined;
  } catch (err) {
    const { code, responseCode } = err as { code?: unknown; responseCode?: unknown };
    if (code !== 'ETLS' || responseCode === undefined) {
      return `the mail server could not be checked for TLS, mail may fail: ${sendErrorSummary(err)}`;
    }
    return refusesPlainMail(smtp)
      ? 'the mail server offers no TLS, which SMTP_REQUIRE_TLS or SMTP_USER requires: no mail will be sent'
      : 'the mail server offers no TLS: unlock links and invite codes go to it unencrypted; SMTP_REQUIRE_TLS=true refuses that';
  }
}

/** Says which outgoing connections are not encrypted. Either can be right in a closed network, so nothing is refused. */
export async function logStartupWarnings(config: Config, log: (line: string) => void): Promise<void> {
  for (const warning of [databaseWarning(config.databaseUrl), config.smtp && (await mailWarning(config.smtp))]) {
    if (warning !== undefined) log(warning);
  }
}
