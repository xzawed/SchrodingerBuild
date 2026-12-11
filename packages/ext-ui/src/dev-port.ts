// `portCheck`'s answer check (phase-1 roadmap design 6.3, M5-A plan Task 4): the forwarded port must answer with a
// fixture marker, so a hot reload can be timed. Dev build only; no vscode. The body is compared and dropped, never
// returned to the harness result or logged.
import { request } from 'node:http';

/** The largest body read; the rest is cut off. */
export const MAX_BODY_BYTES = 4096;

/**
 * `GET /` on `host:port`. The body as UTF-8, cut at `maxBytes`; `undefined` on a refused or dropped connection, a
 * timeout or a status outside 2xx.
 */
export function httpGetBody(host: string, port: number, timeoutMs: number, maxBytes = MAX_BODY_BYTES): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    const body = () => Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
    const done = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolve(value);
    };
    const req = request({ host, port, path: '/', method: 'GET', agent: false }, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 299) {
        done(undefined);
        return;
      }
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= maxBytes) done(body());
      });
      res.on('end', () => done(body()));
      // A connection dropped before the end closes the response without `end`.
      res.on('close', () => done(undefined));
      res.on('error', () => done(undefined));
    });
    req.on('error', () => done(undefined));
    timer = setTimeout(() => done(undefined), timeoutMs);
    req.end();
  });
}

/**
 * Asks `fetchBody` every `intervalMs` (default 1000) until its body, trimmed, equals `expect`, or `deadlineMs` has
 * passed since the first request (it always asks at least once). `waitedMs` runs from the first request.
 */
export async function waitForBody(
  fetchBody: () => Promise<string | undefined>,
  expect: string,
  deadlineMs: number,
  deps: { now: () => number; sleep: (ms: number) => Promise<void>; intervalMs?: number },
): Promise<{ matched: boolean; waitedMs: number }> {
  const start = deps.now();
  for (;;) {
    const body = await fetchBody();
    const waitedMs = deps.now() - start;
    if (body !== undefined && body.trim() === expect) return { matched: true, waitedMs };
    if (waitedMs >= deadlineMs) return { matched: false, waitedMs };
    await deps.sleep(deps.intervalMs ?? 1_000);
  }
}

/** Without `expectBody` the binding checks decide alone, as before; with it the marker must have matched too. */
export function portCheckOk(base: boolean, expectBody: string | undefined, bodyMatched: boolean | undefined): boolean {
  return expectBody === undefined ? base : base && bodyMatched === true;
}
