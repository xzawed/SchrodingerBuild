import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import type pg from 'pg';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { MailDispatcher } from '../src/mail/dispatcher.js';
import {
  createNotifier,
  LogNotifier,
  MemoryNotifier,
  SmtpNotifier,
  type MailMessage,
  type Notifier,
} from '../src/mail/notifier.js';
import { credentialChangedMail, inviteCodeMail, unlockMail } from '../src/mail/templates.js';
import { createTestDb } from './helpers/db.js';

async function startSmtpServer(
  options: SMTPServerOptions,
): Promise<{ port: number; received: string[]; close: () => Promise<void> }> {
  const received: string[] = [];
  const server = new SMTPServer({
    disabledCommands: ['STARTTLS'],
    ...options,
    onData(stream, _session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        received.push(Buffer.concat(chunks).toString('latin1'));
        callback();
      });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server.server, 'listening');
  const { port } = server.server.address() as AddressInfo;
  return { port, received, close: () => new Promise<void>((resolve) => server.close(resolve)) };
}

// Minimal MIME decoding for the single-part UTF-8 messages nodemailer produces.
function parseRaw(raw: string): { headers: Map<string, string>; body: string } {
  const split = raw.indexOf('\r\n\r\n');
  const headers = new Map<string, string>();
  for (const line of raw.slice(0, split).replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  const bytes = (latin1: string) => Buffer.from(latin1, 'latin1').toString('utf8');
  const decodeWords = (v: string) =>
    v
      .replace(/\?=\s+=\?/g, '?==?')
      .replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_m, enc: string, data: string) =>
        enc.toLowerCase() === 'b'
          ? Buffer.from(data, 'base64').toString('utf8')
          : bytes(data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_h, hex: string) => String.fromCharCode(parseInt(hex, 16)))),
      );
  for (const [k, v] of headers) headers.set(k, decodeWords(v));
  const rawBody = raw.slice(split + 4);
  const cte = headers.get('content-transfer-encoding')?.toLowerCase();
  const body =
    cte === 'base64'
      ? Buffer.from(rawBody.replace(/\s+/g, ''), 'base64').toString('utf8')
      : cte === 'quoted-printable'
        ? bytes(rawBody.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_h, hex: string) => String.fromCharCode(parseInt(hex, 16))))
        : bytes(rawBody);
  return { headers, body: body.replace(/\r\n/g, '\n').trimEnd() };
}

describe('SmtpNotifier', () => {
  test('SmtpNotifier delivers to a real SMTP server', async () => {
    const smtp = await startSmtpServer({ authOptional: true });
    try {
      const msg = unlockMail('dev@test.local', 'http://localhost:8080/links/abc', 15);
      await new SmtpNotifier({ host: '127.0.0.1', port: smtp.port, secure: false, requireTls: false }, 'sbuild@test.local').send(msg);

      expect(smtp.received).toHaveLength(1);
      const raw = smtp.received[0]!;
      expect(raw).toMatch(/^To: dev@test\.local\r$/m);
      expect(raw).toMatch(/^From: sbuild@test\.local\r$/m);
      expect(raw).toMatch(/^Subject: /m);
      const { headers, body } = parseRaw(raw);
      expect(headers.get('subject')).toBe(msg.subject);
      expect(body).toBe(msg.text.trimEnd());
    } finally {
      await smtp.close();
    }
  });

  test('SmtpNotifier never sends credentials when the server offers no STARTTLS', async () => {
    const logins: Array<string | undefined> = [];
    const smtp = await startSmtpServer({
      authOptional: false,
      allowInsecureAuth: true,
      onAuth(auth, _session, callback) {
        logins.push(auth.username);
        callback(null, { user: auth.username });
      },
    });
    try {
      const sending = new SmtpNotifier(
        { host: '127.0.0.1', port: smtp.port, secure: false, requireTls: false, user: 'apikey', password: 'smtp-password' },
        'sbuild@test.local',
      ).send({ to: 'dev@test.local', subject: 'hello', text: 'plain body' });
      await expect(sending).rejects.toMatchObject({ code: 'ETLS' });
      expect(logins).toEqual([]);
      expect(smtp.received).toEqual([]);
    } finally {
      await smtp.close();
    }
  });

  test('SmtpNotifier sends no mail without TLS when it is required', async () => {
    const smtp = await startSmtpServer({ authOptional: true });
    try {
      const sending = new SmtpNotifier(
        { host: '127.0.0.1', port: smtp.port, secure: false, requireTls: true },
        'sbuild@test.local',
      ).send({ to: 'dev@test.local', subject: 'hello', text: 'plain body' });
      await expect(sending).rejects.toMatchObject({ code: 'ETLS' });
      expect(smtp.received).toEqual([]);
    } finally {
      await smtp.close();
    }
  });

  test('SmtpNotifier gives up on a server that greets and then stalls', async () => {
    const stalled = await startStalledServer();
    try {
      const notifier = new SmtpNotifier({ host: '127.0.0.1', port: stalled.port, secure: false, requireTls: false }, 'sbuild@test.local', {
        timeouts: { connectionTimeout: 300, greetingTimeout: 300, socketTimeout: 300 },
      });
      const started = Date.now();
      const err: unknown = await notifier
        .send({ to: 'dev@test.local', subject: 'hello', text: 'plain body' })
        .catch((e: unknown) => e);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error & { code?: string }).code).toBe('ETIMEDOUT');
    } finally {
      await stalled.close();
    }
  });
});

// Accepts SMTP connections, sends the greeting, then never answers.
async function startStalledServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('220 hello\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('LogNotifier and MemoryNotifier', () => {
  test('LogNotifier warns once at startup and logs recipient, subject and body', async () => {
    const lines: string[] = [];
    const notifier = new LogNotifier((line) => lines.push(line));
    expect(lines).toEqual(['MAIL_TRANSPORT=log: mail is written to the log, do not use in production']);
    await notifier.send({ to: 'dev@test.local', subject: '제목', text: '링크: http://localhost:8080/links/abc' });
    await notifier.send({ to: 'ops@test.local', subject: 'two', text: 'second' });
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('dev@test.local');
    expect(lines[1]).toContain('제목');
    expect(lines[1]).toContain('http://localhost:8080/links/abc');
    expect(lines[2]).toContain('ops@test.local');
  });

  test('MemoryNotifier keeps sent messages in order', async () => {
    const notifier = new MemoryNotifier();
    const a: MailMessage = { to: 'a@test.local', subject: 'a', text: 'a' };
    const b: MailMessage = { to: 'b@test.local', subject: 'b', text: 'b' };
    await notifier.send(a);
    await notifier.send(b);
    expect(notifier.sent).toEqual([a, b]);
  });

  test('createNotifier picks the configured transport', () => {
    const lines: string[] = [];
    const base = { DATABASE_URL: 'postgres://x', PUBLIC_BASE_URL: 'http://localhost:8080' };
    const smtp = loadConfig({ ...base, SMTP_HOST: '127.0.0.1', MAIL_FROM: 'sbuild@test.local' });
    expect(createNotifier(smtp, (line) => lines.push(line))).toBeInstanceOf(SmtpNotifier);
    expect(lines).toEqual([]);
    const log = loadConfig({ ...base, MAIL_TRANSPORT: 'log' });
    expect(createNotifier(log, (line) => lines.push(line))).toBeInstanceOf(LogNotifier);
    expect(lines).toHaveLength(1);
  });
});

describe('MailDispatcher', () => {
  let pool: pg.Pool;
  let url: string;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    ({ pool, url, drop } = await createTestDb());
  });

  afterAll(async () => {
    await drop();
  });

  async function mailAudit(): Promise<Array<{ result: string; detail: Record<string, unknown> }>> {
    const { rows } = await pool.query<{ result: string; detail: Record<string, unknown> }>(
      `SELECT result, detail FROM audit_log WHERE action = 'mail.send' ORDER BY result DESC`,
    );
    return rows;
  }

  test('MailDispatcher audits mail.send ok and error without the address', async () => {
    const audit = new AuditService(pool);
    const lines: string[] = [];
    const log = (line: string): void => {
      lines.push(line);
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let delivered = false;
    const gated: Notifier = {
      async send() {
        await gate;
        delivered = true;
      },
    };
    const failing: Notifier = {
      async send() {
        throw Object.assign(new Error("Can't send mail - all recipients were rejected: 550 <dev@test.local>"), {
          code: 'EENVELOPE',
          responseCode: 550,
        });
      },
    };
    const okUser = randomUUID();
    const errorUser = randomUUID();
    const msg = unlockMail('dev@test.local', 'http://localhost:8080/links/tok', 15);
    const ok = new MailDispatcher(gated, audit, log);
    const bad = new MailDispatcher(failing, audit, log);

    expect(ok.dispatch(msg, { purpose: 'unlock', userId: okUser })).toBeUndefined();
    expect(delivered).toBe(false);
    bad.dispatch(msg, { purpose: 'invite_code', userId: errorUser });
    expect(await mailAudit()).toEqual([]);

    release();
    await ok.idle();
    await bad.idle();

    expect(delivered).toBe(true);
    const rows = await mailAudit();
    expect(rows).toEqual([
      { result: 'ok', detail: { purpose: 'unlock', targetUserId: okUser } },
      { result: 'error', detail: { purpose: 'invite_code', targetUserId: errorUser } },
    ]);
    for (const row of rows) expect(JSON.stringify(row.detail)).not.toContain('@');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(errorUser);
    expect(lines[0]).toContain('EENVELOPE');
    expect(lines[0]).not.toContain('@');
  });

  test('MailDispatcher.idle waits for every pending send', async () => {
    const audit = new AuditService(pool);
    const notifier = new MemoryNotifier();
    const mail = new MailDispatcher(notifier, audit, () => {});
    const userId = randomUUID();
    for (let i = 0; i < 3; i++) {
      mail.dispatch(credentialChangedMail(`u${i}@test.local`, 'password'), { purpose: 'credential_changed', userId });
    }
    await mail.idle();
    expect(notifier.sent).toHaveLength(3);
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log WHERE action = 'mail.send' AND detail->>'targetUserId' = $1`,
      [userId],
    );
    expect(rows[0]!.n).toBe(3);
    await expect(mail.idle()).resolves.toBeUndefined();
  });

  test('MailDispatcher logs instead of rejecting when the audit write fails', async () => {
    const ended = createPool(url);
    await ended.end();
    const lines: string[] = [];
    const notifier = new MemoryNotifier();
    const mail = new MailDispatcher(notifier, new AuditService(ended), (line) => lines.push(line));
    mail.dispatch(inviteCodeMail('dev@test.local', '123456', 10), { purpose: 'invite_code', userId: randomUUID() });
    await mail.idle();
    expect(notifier.sent).toHaveLength(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^mail\.send audit failed: Error: /);
    expect(lines[0]).not.toContain('@');
  });

  test('MailDispatcher audits an error when the SMTP server stalls', async () => {
    const stalled = await startStalledServer();
    try {
      const notifier = new SmtpNotifier({ host: '127.0.0.1', port: stalled.port, secure: false, requireTls: false }, 'sbuild@test.local', {
        timeouts: { connectionTimeout: 300, greetingTimeout: 300, socketTimeout: 300 },
      });
      const lines: string[] = [];
      const mail = new MailDispatcher(notifier, new AuditService(pool), (line) => lines.push(line));
      const userId = randomUUID();
      const started = Date.now();
      mail.dispatch(unlockMail('dev@test.local', 'http://localhost:8080/links/tok', 15), { purpose: 'unlock', userId });
      await mail.idle();
      expect(Date.now() - started).toBeLessThan(2000);
      const { rows } = await pool.query<{ result: string }>(
        `SELECT result FROM audit_log WHERE action = 'mail.send' AND detail->>'targetUserId' = $1`,
        [userId],
      );
      expect(rows).toEqual([{ result: 'error' }]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('code=ETIMEDOUT');
    } finally {
      await stalled.close();
    }
  });

  test('MailDispatcher survives a throwing log', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const ended = createPool(url);
      await ended.end();
      const failing: Notifier = {
        async send() {
          throw new Error('send failed');
        },
      };
      const mail = new MailDispatcher(failing, new AuditService(ended), () => {
        throw new Error('logger closed');
      });
      mail.dispatch(inviteCodeMail('dev@test.local', '123456', 10), { purpose: 'invite_code', userId: randomUUID() });
      await expect(mail.idle()).resolves.toBeUndefined();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('templates', () => {
  const all = [
    unlockMail('dev@test.local', 'https://sbuild.example.com/links/tok123', 15),
    inviteCodeMail('dev@test.local', '042137', 10),
    credentialChangedMail('dev@test.local', 'password'),
    credentialChangedMail('dev@test.local', 'totp'),
    credentialChangedMail('dev@test.local', 'all'),
  ];

  test('templates never contain otpauth or the word secret', () => {
    for (const m of all) {
      expect(`${m.subject}\n${m.text}`).not.toMatch(/otpauth/i);
      expect(`${m.subject}\n${m.text}`).not.toMatch(/secret/i);
    }
  });

  test('templates are Korean, addressed to the recipient and carry the link or code', () => {
    for (const m of all) {
      expect(m.to).toBe('dev@test.local');
      expect(m.subject).toMatch(/[가-힣]/);
      expect(m.text).toMatch(/[가-힣]/);
    }
    const [unlock, invite, password, totp, both] = all;
    expect(unlock!.text).toContain('https://sbuild.example.com/links/tok123');
    expect(unlock!.text).toContain('15분');
    expect(unlock!.text).toContain('관리자');
    expect(invite!.text).toContain('042137');
    expect(invite!.text).toContain('10분');
    expect(inviteCodeMail('dev@test.local', '042137', 7).text).toContain('7분');
    expect(new Set([password!.subject, totp!.subject, both!.subject]).size).toBe(3);
  });
});
