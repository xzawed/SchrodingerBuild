import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { chmod, mkdir, mkdtemp, open, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { UsageError } from '../src/args.js';
import {
  credentialFileVerdict,
  parseCredential,
  readCredentialFile,
  readCredentialStdin,
  type CredentialHost,
} from '../src/credential.js';
import { PromptCancelled, terminalPrompter } from '../src/session.js';

// Runs once after the file under test was checked, before it is read.
const hook = vi.hoisted(() => ({ afterStat: undefined as (() => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const fh = await actual.open(...args);
      const stat = fh.stat.bind(fh);
      fh.stat = (async () => {
        const st = await stat();
        const run = hook.afterStat;
        hook.afterStat = undefined;
        await run?.();
        return st;
      }) as typeof fh.stat;
      return fh;
    },
  };
});

const run = promisify(execFile);
const SECRET = `sbdc_${'aB3_-'.repeat(8)}xyz`;
const OTHER = `sbdc_${'Z'.repeat(43)}`;
const MARK = 'aB3_-aB3';

async function usageError(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(UsageError);
  return (err as Error).message;
}

function parseError(text: string): string {
  try {
    parseCredential(text);
  } catch (err) {
    expect(err).toBeInstanceOf(UsageError);
    return (err as Error).message;
  }
  throw new Error('expected a UsageError');
}

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-cred-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  hook.afterStat = undefined;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('parseCredential', () => {
  test('one trailing LF or CRLF is accepted, a second line is not', () => {
    for (const text of [SECRET, `${SECRET}\n`, `${SECRET}\r\n`]) expect(parseCredential(text)).toBe(SECRET);
    for (const text of [`${SECRET}\n\n`, `${SECRET}\n${OTHER}`, `${SECRET}\n${OTHER}\n`, `\n${SECRET}`, `${SECRET}\r`]) {
      parseError(text);
    }
  });

  test('a wrong prefix, 42 or 44 characters, a space, a BOM or an empty text is refused with one fixed message', () => {
    const body = SECRET.slice('sbdc_'.length);
    const messages = [
      `sbdx_${body}`,
      body,
      `SBDC_${body}`,
      SECRET.slice(0, -1),
      `${SECRET}A`,
      ` ${SECRET}`,
      `${SECRET} `,
      `${SECRET.slice(0, -1)}+`,
      `\uFEFF${SECRET}`,
      '',
      '\n',
    ].map(parseError);
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).not.toContain(MARK);
  });
});

describe('credentialFileVerdict', () => {
  const ME = 1000;
  const CREDS = '/run/credentials/app.service';
  const file = (o: Partial<Parameters<typeof credentialFileVerdict>[0]> = {}) => ({
    isFile: true,
    size: 49,
    uid: ME,
    gid: ME,
    mode: 0o600,
    ...o,
  });
  const root = (mode: number, o: object = {}) => file({ uid: 0, gid: 0, mode, ...o });
  const systemd = { path: CREDS, uid: 0 };
  const elsewhere = { path: '/etc/sbuild', uid: 0 };
  const host: CredentialHost = { platform: 'linux', uid: ME, credentialsDirectory: CREDS };

  test.each([
    ['0600 own', file(), elsewhere, host, 'ok'],
    ['0400 own', file({ mode: 0o400 }), elsewhere, host, 'ok'],
    ['0400 root', root(0o400), elsewhere, host, 'ok'],
    ['0600 root, run by root', root(0o600), elsewhere, { ...host, uid: 0 }, 'ok'],
    ['0640', file({ mode: 0o640 }), elsewhere, host, 'mode'],
    ['0604', file({ mode: 0o604 }), elsewhere, host, 'mode'],
    ['0610', file({ mode: 0o610 }), elsewhere, host, 'mode'],
    ['another owner', file({ uid: 1001 }), elsewhere, host, 'owner'],
    ['another owner, run by root', file(), elsewhere, { ...host, uid: 0 }, 'owner'],
    ['no uid to compare', file(), elsewhere, { ...host, uid: undefined }, 'owner'],
    ['1024 bytes', file({ size: 1024 }), elsewhere, host, 'ok'],
    ['1025 bytes', file({ size: 1025 }), elsewhere, host, 'too-big'],
    ['a folder or a FIFO', file({ isFile: false }), elsewhere, host, 'not-file'],
    ['systemd 0440 root:root', root(0o440), systemd, host, 'ok'],
    ['systemd 0440 with a trailing slash in the variable', root(0o440), systemd, { ...host, credentialsDirectory: `${CREDS}/` }, 'ok'],
    ['0440 root:root elsewhere', root(0o440), elsewhere, host, 'mode'],
    ['0440 root:root below the systemd folder', root(0o440), { path: `${CREDS}/sub`, uid: 0 }, host, 'mode'],
    ['0440 in a systemd folder someone else owns', root(0o440), { path: CREDS, uid: ME }, host, 'mode'],
    ['0440 with no CREDENTIALS_DIRECTORY', root(0o440), systemd, { ...host, credentialsDirectory: undefined }, 'mode'],
    ['0440 with an empty CREDENTIALS_DIRECTORY', root(0o440), { path: process.cwd(), uid: 0 }, { ...host, credentialsDirectory: '' }, 'mode'],
    ['systemd 0440 with another gid', root(0o440, { gid: 10 }), systemd, host, 'mode'],
    ['systemd 0440 with our uid', file({ mode: 0o440, gid: 0 }), systemd, host, 'mode'],
    ['systemd 0640', root(0o640), systemd, host, 'mode'],
    ['systemd 0444', root(0o444), systemd, host, 'mode'],
    ['systemd 0450', root(0o450), systemd, host, 'mode'],
  ] as const)('credentialFileVerdict %s', (_label, f, dir, h, verdict) => {
    expect(credentialFileVerdict(f, dir, h)).toBe(verdict);
  });
});

test('win32 refuses the file option and names --credential-stdin', async () => {
  const path = join(await tempDir(), 'cred');
  await writeFile(path, SECRET);
  const message = await usageError(readCredentialFile(path, { platform: 'win32', uid: undefined, credentialsDirectory: undefined }));
  expect(message).toContain('--credential-stdin');
  expect(message).not.toContain('sbuild-cred-');
});

// scripts/test-linux.mjs runs these, as root; CI's test job runs them as an ordinary user.
describe.skipIf(process.platform === 'win32')('readCredentialFile', () => {
  const here = (): CredentialHost => ({ platform: 'linux', uid: process.getuid!(), credentialsDirectory: undefined });

  async function credentialFile(text = `${SECRET}\n`, mode = 0o600): Promise<string> {
    const path = join(await tempDir(), 'cred');
    await writeFile(path, text);
    await chmod(path, mode);
    return path;
  }

  test('a private file gives its secret', async () => {
    expect(await readCredentialFile(await credentialFile(), here())).toBe(SECRET);
    expect(await readCredentialFile(await credentialFile(SECRET, 0o400), here())).toBe(SECRET);
  });

  test('a readable file, a folder, a long file and a malformed one are refused with fixed messages', async () => {
    const dir = await tempDir();
    const refused = [
      await credentialFile(SECRET, 0o640),
      await credentialFile(SECRET, 0o604),
      dir,
      await credentialFile(SECRET.padEnd(1025, '\n')),
      await credentialFile(`${SECRET}${MARK}`),
      await credentialFile(''),
    ];
    for (const path of refused) {
      const message = await usageError(readCredentialFile(path, here()));
      expect(message).not.toContain('sbuild-cred-');
      expect(message).not.toContain(MARK);
    }
  });

  test('a symlink is refused, a symlinked parent folder is followed', async () => {
    const path = await credentialFile();
    const dir = await tempDir();
    await symlink(path, join(dir, 'link'));
    await usageError(readCredentialFile(join(dir, 'link'), here()));
    await symlink(join(path, '..'), join(dir, 'parent'));
    expect(await readCredentialFile(join(dir, 'parent', 'cred'), here())).toBe(SECRET);
  });

  test('a FIFO is refused without waiting for a writer', async () => {
    const path = join(await tempDir(), 'fifo');
    await run('mkfifo', ['-m', '600', path]);
    const started = performance.now();
    await usageError(readCredentialFile(path, here()));
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('a FIFO whose writer already sent a valid secret is refused too', async () => {
    const path = join(await tempDir(), 'fifo');
    await run('mkfifo', ['-m', '600', path]);
    // Both ends, so neither open nor write waits.
    const both = await open(path, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      await both.write(SECRET);
      await usageError(readCredentialFile(path, here()));
      // Nothing was read from it.
      const left = Buffer.alloc(100);
      const { bytesRead } = await both.read(left, 0, left.length, null);
      expect(left.toString('utf8', 0, bytesRead)).toBe(SECRET);
    } finally {
      await both.close();
    }
  });

  test('the file is read through the descriptor that was checked', async () => {
    const path = await credentialFile();
    const next = await credentialFile(OTHER);
    hook.afterStat = () => rename(next, path);
    expect(await readCredentialFile(path, here())).toBe(SECRET);
    expect(await readCredentialFile(path, here())).toBe(OTHER);
  });

  test('a file that grows after the check is refused', async () => {
    const path = await credentialFile();
    hook.afterStat = () => writeFile(path, SECRET.padEnd(5_000, '\n'));
    await usageError(readCredentialFile(path, here()));
  });

  test('a missing or unreadable file is a UsageError', async () => {
    const path = await credentialFile();
    await usageError(readCredentialFile(join(path, '..', 'missing'), here()));
    await usageError(readCredentialFile(join(path, 'below-a-file'), here()));
    // Root reads it whatever its mode is.
    await chmod(path, 0o000);
    if (process.getuid!() !== 0) await usageError(readCredentialFile(path, here()));
  });

  test('the file systemd hands to a User= service is accepted only when root owns it', async () => {
    const dir = join(await tempDir(), 'app.service');
    await mkdir(dir);
    const path = join(dir, 'sbuild');
    await writeFile(path, SECRET);
    await chmod(path, 0o440);
    const read = readCredentialFile(path, { ...here(), credentialsDirectory: dir });
    if (process.getuid!() === 0) expect(await read).toBe(SECRET);
    else await usageError(read);
    await usageError(readCredentialFile(path, here()));
  });

  test('a secret given as the path never appears in the error', async () => {
    const message = await usageError(readCredentialFile(SECRET, here()));
    expect(message).not.toContain('sbdc_');
    expect(message).not.toContain(MARK);
  });
});

describe('readCredentialStdin', () => {
  function pipe() {
    const input = new PassThrough();
    const output = new PassThrough();
    let written = '';
    output.on('data', (d: Buffer) => (written += d.toString('utf8')));
    const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
    return { input, prompter, written: () => written };
  }

  test('stdin gives its first line and is closed', async () => {
    for (const eol of ['\n', '\r\n']) {
      const p = pipe();
      p.input.write(`${SECRET}${eol}${OTHER}\n`);
      expect(await readCredentialStdin(p.prompter)).toBe(SECRET);
      expect(p.input.destroyed).toBe(true);
      expect(p.written()).toContain('Credential: ');
      expect(p.written()).not.toContain(MARK);
    }
  });

  test('a malformed line is refused with the fixed message, and stdin is closed', async () => {
    const p = pipe();
    p.input.write(`${SECRET}x\n`);
    expect(await usageError(readCredentialStdin(p.prompter))).toBe(parseError(''));
    expect(p.input.destroyed).toBe(true);
  });

  test('an ended stdin is a UsageError; an abort ends the question', async () => {
    const ended = pipe();
    ended.input.end();
    await usageError(readCredentialStdin(ended.prompter));

    const aborted = pipe();
    const ac = new AbortController();
    const reason = new PromptCancelled();
    const question = readCredentialStdin(aborted.prompter, ac.signal);
    ac.abort(reason);
    await expect(question).rejects.toBe(reason);
    expect(aborted.input.destroyed).toBe(true);
  });
});
