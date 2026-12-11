import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { httpGetBody, portCheckOk, waitForBody } from '../src/dev-port.js';

// M5-A plan Task 4: `portCheck` with `expectBody` (phase-1 roadmap design 6.3).
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return (server.address() as AddressInfo).port;
}

describe('httpGetBody', () => {
  test('returns the body of a 2xx answer as it is', async () => {
    const port = await serve((_req, res) => res.end('m3b-v1\n'));
    expect(await httpGetBody('127.0.0.1', port, 2_000)).toBe('m3b-v1\n');
  });

  test('cuts a large body at 4096 bytes', async () => {
    const port = await serve((_req, res) => res.end('x'.repeat(10 * 1024)));
    expect(await httpGetBody('127.0.0.1', port, 2_000)).toBe('x'.repeat(4096));
  });

  test('cuts a body that arrives in several chunks at 4096 bytes, keeping the chunks in order', async () => {
    const port = await serve((_req, res) => {
      res.write('a'.repeat(3000));
      setTimeout(() => {
        res.write('b'.repeat(3000));
        setTimeout(() => res.end('c'.repeat(3000)), 50);
      }, 50);
    });
    expect(await httpGetBody('127.0.0.1', port, 2_000)).toBe('a'.repeat(3000) + 'b'.repeat(1096));
  });

  test('a 500 answer, a dropped socket and a closed port give undefined', async () => {
    const failing = await serve((_req, res) => {
      res.statusCode = 500;
      res.end('m3b-v1');
    });
    expect(await httpGetBody('127.0.0.1', failing, 2_000)).toBeUndefined();
    const dropping = await serve((req) => req.socket.destroy());
    expect(await httpGetBody('127.0.0.1', dropping, 2_000)).toBeUndefined();
    const closed = await serve(() => undefined);
    await new Promise((done) => servers.pop()?.close(done));
    expect(await httpGetBody('127.0.0.1', closed, 2_000)).toBeUndefined();
  });

  test('a server that never answers times out as undefined', async () => {
    const port = await serve(() => undefined);
    const started = Date.now();
    expect(await httpGetBody('127.0.0.1', port, 300)).toBeUndefined();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(2_000);
  });
});

test('portCheckOk keeps the binding verdict without expectBody and needs a match with it', () => {
  expect(portCheckOk(true, undefined, undefined)).toBe(true);
  expect(portCheckOk(false, undefined, undefined)).toBe(false);
  expect(portCheckOk(true, 'm3b-v1', true)).toBe(true);
  expect(portCheckOk(true, 'm3b-v1', false)).toBe(false);
  expect(portCheckOk(false, 'm3b-v1', true)).toBe(false);
  expect(portCheckOk(true, 'm3b-v1', undefined)).toBe(false);
});

describe('waitForBody', () => {
  function clock() {
    let t = 1_000;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  }

  test('stops at the first body equal to the expectation, ignoring surrounding white space', async () => {
    const answers = [undefined, 'm3b-v1\n', ' m3b-v2\r\n', 'm3b-v3'];
    let calls = 0;
    const deps = clock();
    const r = await waitForBody(async () => answers[calls++], 'm3b-v2', 60_000, deps);
    expect(r).toEqual({ matched: true, waitedMs: 2_000 });
    expect(calls).toBe(3);
  });

  test('gives up at the deadline', async () => {
    const deps = clock();
    const r = await waitForBody(async () => 'm3b-v1', 'm3b-v2', 5_000, { ...deps, intervalMs: 1_000 });
    expect(r.matched).toBe(false);
    expect(r.waitedMs).toBeGreaterThanOrEqual(5_000);
  });
});
