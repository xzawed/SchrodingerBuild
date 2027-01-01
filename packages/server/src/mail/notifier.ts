import nodemailer, { type Transporter } from 'nodemailer';
import type { Config } from '../config.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Notifier {
  send(msg: MailMessage): Promise<void>;
}

export interface SmtpTimeouts {
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
}

// nodemailer's defaults (2 min / 30 s / 10 min) would hold a send, and shutdown's mail.idle(), on a stalled relay.
const SMTP_TIMEOUTS: SmtpTimeouts = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 };

/** Credentials must never travel in cleartext when the server does not offer STARTTLS; the operator can ask for more. */
export const refusesPlainMail = (smtp: NonNullable<Config['smtp']>): boolean => smtp.requireTls || smtp.user !== undefined;

/**
 * Connects to the mail server over TLS, without logging in or sending anything. A server that refuses STARTTLS
 * makes this fail with code ETLS and the responseCode of its refusal: 5xx when it does not know the command.
 */
export async function verifyMailTls({ host, port, secure }: NonNullable<Config['smtp']>): Promise<void> {
  await nodemailer.createTransport({ host, port, secure, requireTLS: !secure, ...SMTP_TIMEOUTS }).verify();
}

export class SmtpNotifier implements Notifier {
  readonly #transport: Transporter;
  readonly #from: string;

  constructor(smtp: NonNullable<Config['smtp']>, from: string, opts: { timeouts?: Partial<SmtpTimeouts> } = {}) {
    this.#transport = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
      requireTLS: !smtp.secure && refusesPlainMail(smtp),
      ...SMTP_TIMEOUTS,
      ...opts.timeouts,
    });
    this.#from = from;
  }

  async send(msg: MailMessage): Promise<void> {
    await this.#transport.sendMail({ from: this.#from, to: msg.to, subject: msg.subject, text: msg.text });
  }
}

export class LogNotifier implements Notifier {
  readonly #log: (line: string) => void;

  constructor(log: (line: string) => void) {
    this.#log = log;
    log('MAIL_TRANSPORT=log: mail is written to the log, do not use in production');
  }

  async send(msg: MailMessage): Promise<void> {
    this.#log(`mail to=${msg.to} subject=${JSON.stringify(msg.subject)} text=${JSON.stringify(msg.text)}`);
  }
}

export class MemoryNotifier implements Notifier {
  readonly sent: MailMessage[] = [];

  async send(msg: MailMessage): Promise<void> {
    this.sent.push(msg);
  }
}

export function createNotifier(config: Config, log: (line: string) => void): Notifier {
  if (config.mailTransport === 'log') return new LogNotifier(log);
  if (config.smtp === undefined) throw new Error('MAIL_TRANSPORT=smtp requires SMTP settings');
  return new SmtpNotifier(config.smtp, config.mailFrom);
}
