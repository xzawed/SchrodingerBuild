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

export class SmtpNotifier implements Notifier {
  readonly #transport: Transporter;
  readonly #from: string;

  constructor(smtp: NonNullable<Config['smtp']>, from: string) {
    this.#transport = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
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
