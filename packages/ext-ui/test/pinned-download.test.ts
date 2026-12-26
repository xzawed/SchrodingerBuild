import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pinnedFile, type Pin, type PinnedResult } from '../src/pinned-download.js';

// C# VSIX download design chapters 4 and 6: a real server and a real folder. Only the https rule uses a fake fetch, and
// only the pinned address itself may be http here.

const BYTES = randomBytes(300_000);
const NAME = 'thing.vsix';
const FINAL = `1.2.3-${NAME}`;
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const LIMITS = { totalMs: 5_000, idleMs: 2_000 };

let dir: string;
let server: Server;
let base: string;
let requests: IncomingMessage[];
let answer: (req: IncomingMessage, res: ServerResponse) => void;
let downloads: number;

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), 'sbuild-pinned-')), 'pinned');
  requests = [];
  downloads = 0;
  answer = (_req, res) => void res.writeHead(200, { 'content-length': BYTES.length }).end(BYTES);
  server = createServer((req, res) => {
    requests.push(req);
    answer(req, res);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(join(dir, '..'), { recursive: true, force: true });
});

const pin = (more: Partial<Pin> = {}): Pin => ({ version: '1.2.3', size: BYTES.length, sha256: sha256(BYTES), url: `${base}/file`, ...more });
const get = (more: Partial<Parameters<typeof pinnedFile>[0]> = {}): Promise<PinnedResult> =>
  pinnedFile({ name: NAME, pin: pin(), dir, signal: new AbortController().signal, fetch, onDownload: () => void downloads++, limits: LIMITS, ...more });
const files = async () => (await readdir(dir).catch(() => [])).sort();
const ok = (r: PinnedResult, from: 'cache' | 'download') => {
  expect(r.ok && { from: r.from, same: r.bytes.equals(BYTES) }).toEqual({ from, same: true });
};
const fails = async (r: PinnedResult, why: string) => {
  // Not the whole result: a failure would print the file.
  expect(r.ok ? 'ok' : r.why).toBe(why);
  expect(await files()).toEqual([]);
};

describe('a download that works', () => {
  it('checks the bytes, keeps them under the version and tells nothing but the address', async () => {
    ok(await get(), 'download');
    expect(await files()).toEqual([FINAL]);
    expect((await readFile(join(dir, FINAL))).equals(BYTES)).toBe(true);
    expect(downloads).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe('GET');
    expect(requests[0]!.url).toBe('/file');
    for (const name of ['authorization', 'cookie', 'referer', 'origin']) expect(requests[0]!.headers[name]).toBeUndefined();
  });

  it('works without a Content-Length', async () => {
    answer = (_req, res) => {
      res.writeHead(200);
      res.write(BYTES.subarray(0, 1000));
      res.end(BYTES.subarray(1000));
    };
    ok(await get(), 'download');
  });

  it('takes a compressed answer, whose Content-Length is of the compressed bytes', async () => {
    const packed = gzipSync(BYTES);
    expect(packed.length).not.toBe(BYTES.length);
    answer = (_req, res) => void res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': packed.length }).end(packed);
    ok(await get(), 'download');
  });

  it('gives the checked bytes although the folder cannot be written', async () => {
    await writeFile(dir, 'a file where the folder should be');
    ok(await get(), 'download');
    expect(await readFile(dir, 'utf8')).toBe('a file where the folder should be');
  });

  it('two at once both work and leave one file', async () => {
    const [a, b] = await Promise.all([get(), get()]);
    ok(a, 'download');
    ok(b, 'download');
    expect(await files()).toEqual([FINAL]);
  });

  it('removes other versions and old temporary files, not another window\'s new one or other files', async () => {
    await mkdir(dir, { recursive: true });
    const old = [`1.2.2-${NAME}`, `1.2.2-${NAME}.00ff.tmp`, `${FINAL}.aa11.tmp`];
    const kept = [`${FINAL}.bb22.tmp`, '1.0.0-other.vsix', 'notes.txt'];
    for (const f of [...old, ...kept]) await writeFile(join(dir, f), 'x');
    const longAgo = new Date(Date.now() - 61 * 60_000);
    for (const f of [...old.slice(1), '1.0.0-other.vsix']) await utimes(join(dir, f), longAgo, longAgo);
    ok(await get(), 'download');
    expect(await files()).toEqual([FINAL, ...kept].sort());
  });
});

it('goes on tidying when a file it saw is gone or cannot be looked at', async () => {
  // Another window renames its temporary file between the listing and the look at it: a link to nowhere acts the same.
  await mkdir(dir, { recursive: true });
  await symlink(join(dir, 'nowhere'), join(dir, `0.0.1-${NAME}.00aa.tmp`), 'junction');
  await writeFile(join(dir, `1.2.2-${NAME}`), 'x');
  ok(await get(), 'download');
  expect(await files()).not.toContain(`1.2.2-${NAME}`);
  expect(await files()).toContain(FINAL);
});

describe('the kept file', () => {
  beforeEach(() => mkdir(dir, { recursive: true }));

  it('is used without a request', async () => {
    await writeFile(join(dir, FINAL), BYTES);
    ok(await get(), 'cache');
    expect([requests.length, downloads]).toEqual([0, 0]);
  });

  it.each([
    ['one byte differs', () => Buffer.concat([Buffer.from([BYTES[0]! ^ 1]), BYTES.subarray(1)])],
    ['cut short', () => BYTES.subarray(0, 100)],
  ])('is replaced when %s', async (_name, bad) => {
    await writeFile(join(dir, FINAL), bad());
    ok(await get(), 'download');
    expect(downloads).toBe(1);
    expect((await readFile(join(dir, FINAL))).equals(BYTES)).toBe(true);
  });

  it('takes the place of a folder of its name', async () => {
    await mkdir(join(dir, FINAL, 'x'), { recursive: true });
    ok(await get(), 'download');
    expect(await files()).toEqual([FINAL]);
    ok(await get(), 'cache');
  });

  it('is never given out when it is wrong, also when the download fails', async () => {
    // It stays: taking it away could take another window's new one. Every call checks it.
    await writeFile(join(dir, FINAL), Buffer.alloc(BYTES.length));
    answer = (_req, res) => void res.writeHead(503).end();
    for (let i = 0; i < 2; i++) expect(await get()).toEqual({ ok: false, why: 'network' });
    expect(await files()).toEqual([FINAL]);
  });
});

describe('content that is not the pinned file', () => {
  it('another hash', async () => {
    await fails(await get({ pin: pin({ sha256: '0'.repeat(64) }) }), 'mismatch');
  });

  it('a page answered with 200', async () => {
    answer = (_req, res) => void res.writeHead(200, { 'content-type': 'text/html' }).end('<html>blocked</html>');
    await fails(await get(), 'mismatch');
  });

  it('another Content-Length, without reading the body', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-length': BYTES.length + 1 });
      res.write(BYTES.subarray(0, 10)); // the rest never comes
    };
    const t0 = performance.now();
    await fails(await get(), 'mismatch');
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it('more bytes than pinned, stopped at once', async () => {
    let closed = false;
    answer = (_req, res) => {
      res.writeHead(200);
      res.on('close', () => (closed = true));
      const more = () => {
        while (!closed && res.write(BYTES));
      };
      res.on('drain', more);
      more();
    };
    await fails(await get(), 'mismatch');
    await expect.poll(() => closed).toBe(true);
  });

  it('fewer bytes than pinned', async () => {
    answer = (_req, res) => {
      res.writeHead(200);
      res.end(BYTES.subarray(1));
    };
    await fails(await get(), 'mismatch');
  });
});

describe('a download that does not come', () => {
  it('an HTTP error', async () => {
    answer = (_req, res) => void res.writeHead(404, { 'content-length': BYTES.length }).end(BYTES);
    await fails(await get(), 'network');
  });

  it('a server that is not there', async () => {
    await fails(await get({ pin: pin({ url: 'http://127.0.0.1:1/file' }) }), 'network');
  });

  it('a connection that breaks in the middle', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-length': BYTES.length });
      res.write(BYTES.subarray(0, 1000), () => res.destroy());
    };
    await fails(await get(), 'network');
  });

  it('a body that stops', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-length': BYTES.length });
      res.write(BYTES.subarray(0, 1000));
    };
    await fails(await get({ limits: { totalMs: 60_000, idleMs: 200 } }), 'timeout');
  });

  it('an answer that never starts', async () => {
    answer = () => {};
    await fails(await get({ limits: { totalMs: 60_000, idleMs: 200 } }), 'timeout');
  });

  it('a body that keeps coming but takes too long', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-length': BYTES.length });
      let at = 0;
      const timer = setInterval(() => res.write(BYTES.subarray(at, ++at)), 50);
      res.on('close', () => clearInterval(timer));
    };
    await fails(await get({ limits: { totalMs: 500, idleMs: 60_000 } }), 'timeout');
  });

  it('a fetch that does not listen to its signal', async () => {
    await fails(await get({ fetch: () => new Promise(() => {}), limits: { totalMs: 200, idleMs: 60_000 } }), 'timeout');
  });
});

describe('the session ends', () => {
  it('before: nothing is asked for', async () => {
    await fails(await get({ signal: AbortSignal.abort() }), 'ended');
    expect([requests.length, downloads]).toEqual([0, 0]);
  });

  it('as the download begins: nothing is asked for', async () => {
    const session = new AbortController();
    await fails(await get({ signal: session.signal, onDownload: () => session.abort() }), 'ended');
    expect(requests).toHaveLength(0);
    // Also when the fetch does not listen to its signal.
    const other = new AbortController();
    await fails(await get({ signal: other.signal, onDownload: () => other.abort(), fetch: () => new Promise(() => {}) }), 'ended');
  });

  it('in the middle: it stops at once and leaves nothing', async () => {
    const session = new AbortController();
    let closed = false;
    answer = (_req, res) => {
      res.writeHead(200, { 'content-length': BYTES.length });
      res.write(BYTES.subarray(0, 1000));
      res.on('close', () => (closed = true));
      setTimeout(() => session.abort(), 50);
    };
    const t0 = performance.now();
    await fails(await get({ signal: session.signal }), 'ended');
    expect(performance.now() - t0).toBeLessThan(1_500);
    await expect.poll(() => closed).toBe(true);
  });
});

describe('redirects', () => {
  /** `hops` answers to follow, then the file. */
  const redirecting = (hops: number, to = (n: number) => `https://cdn.example/${n}`) => {
    const asked: string[] = [];
    const fake = (async (input: string, init: RequestInit) => {
      asked.push(input);
      expect(init.redirect).toBe('manual');
      return asked.length <= hops ? new Response(null, { status: 302, headers: { location: to(asked.length) } }) : new Response(new Uint8Array(BYTES));
    }) as unknown as typeof fetch;
    return { asked, fake };
  };
  const url = 'https://start.example/file';

  it('follows five', async () => {
    const { asked, fake } = redirecting(5);
    ok(await get({ pin: pin({ url }), fetch: fake }), 'download');
    expect(asked).toHaveLength(6);
    expect(asked[5]).toBe('https://cdn.example/5');
  });

  it('refuses the sixth', async () => {
    const { asked, fake } = redirecting(6);
    await fails(await get({ pin: pin({ url }), fetch: fake }), 'network');
    expect(asked).toHaveLength(6);
  });

  it('takes a relative address from the one before', async () => {
    const { asked, fake } = redirecting(1, () => '/other/file');
    ok(await get({ pin: pin({ url }), fetch: fake }), 'download');
    expect(asked[1]).toBe('https://start.example/other/file');
  });

  it.each(['http://cdn.example/file', 'file:///c:/file', 'data:text/plain,x', 'http://[bad'])('does not ask for %s', async (to) => {
    const { asked, fake } = redirecting(1, () => to);
    await fails(await get({ pin: pin({ url }), fetch: fake }), 'network');
    expect(asked).toEqual([url]);
  });

  it.each([301, 302, 303, 307, 308, 300, 304, 306])('status %i', async (status) => {
    const asked: string[] = [];
    const fake = (async (input: string) => {
      asked.push(input);
      return asked.length === 1 ? new Response(null, { status, headers: { location: 'https://cdn.example/f' } }) : new Response(new Uint8Array(BYTES));
    }) as unknown as typeof fetch;
    const r = await get({ pin: pin({ url }), fetch: fake });
    if ([300, 304, 306].includes(status)) await fails(r, 'network');
    else ok(r, 'download');
    expect(asked).toHaveLength(r.ok ? 2 : 1);
  });

  it('refuses http from the real server too, and a redirect without an address', async () => {
    answer = (req, res) => (req.url === '/file' ? void res.writeHead(302, { location: `${base}/next` }).end() : void res.writeHead(200).end(BYTES));
    await fails(await get(), 'network');
    expect(requests).toHaveLength(1);
    answer = (_req, res) => void res.writeHead(302).end();
    await fails(await get(), 'network');
  });
});

it('a callback that throws does not stop it', async () => {
  ok(await get({ onDownload: () => { throw new Error('x'); } }), 'download');
});
