import { randomBytes } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { createDeps } from '../src/deps.js';

vi.mock('../src/deps.js', () => ({ createDeps: vi.fn() }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('a failed start prints the name and message of the error, never the object or its stack, and exits with 1', async () => {
  const secret = randomBytes(16).toString('hex');
  vi.stubEnv('DATABASE_URL', `postgres://u:${secret}@127.0.0.1/x`);
  vi.stubEnv('MAIL_TRANSPORT', 'log');
  vi.stubEnv('MAIL_FROM', 'sbuild@test.local');
  vi.stubEnv('PUBLIC_BASE_URL', 'http://localhost:8080');
  vi.stubEnv('ROOT_KEY_ID', 'test-root');
  vi.stubEnv('ROOT_KEY_FILE', undefined);
  vi.stubEnv('ROOT_KEY', randomBytes(32).toString('base64'));
  // The client a pg error refers to holds the connection string.
  vi.mocked(createDeps).mockRejectedValue(
    Object.assign(new RangeError('no route to the database'), { client: { connectionString: secret }, cause: secret }),
  );
  const printed: unknown[][] = [];
  for (const method of ['log', 'error', 'warn', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(args));
  }
  const exited = new Promise<unknown>((resolve) => {
    vi.spyOn(process, 'exit').mockImplementation(((code: unknown) => resolve(code)) as never);
  });

  await import('../src/main.js');

  expect(await exited).toBe(1);
  expect(createDeps).toHaveBeenCalledTimes(1);
  expect(printed).toEqual([['startup failed: RangeError: no route to the database']]);
});
