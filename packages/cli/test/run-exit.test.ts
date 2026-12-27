import { ApiError, InvalidServerUrlError, NetworkError } from '@sbuild/edit-client';
import { expect, test } from 'vitest';
import { UsageError } from '../src/args.js';
import { DockerUnavailableError } from '../src/docker.js';
import { HelperError, type HelperErrorCode } from '../src/helper/errors.js';
import { ImageError } from '../src/images.js';
import { AppNotStarted, Cancelled, DockerFailed } from '../src/job.js';
import { credentialAppExit, credentialFailure } from '../src/run-exit.js';
import { PromptCancelled } from '../src/session.js';

const api = (status: number, code: string) => new ApiError('x', status, code);
const helper = (code: HelperErrorCode) => new HelperError(code);

test.each<[string, unknown, number]>([
  ['Ctrl+C or SIGTERM', new Cancelled('interrupt'), 130],
  ['Ctrl+C at the question', new PromptCancelled(), 130],
  ['a closed output', new Cancelled('output'), 1],
  ['revoked', new Cancelled('session', 'revoked'), 3],
  ['expired', new Cancelled('session', 'expired'), 3],
  ['unreachable', new Cancelled('session', 'unreachable'), 4],
  ['a usage error', new UsageError('x'), 2],
  ['a server URL that is refused', new InvalidServerUrlError(), 2],
  ['INVALID', api(401, 'DEPLOY_CREDENTIAL_INVALID'), 3],
  ['REVOKED', api(401, 'DEPLOY_CREDENTIAL_REVOKED'), 3],
  ['EXPIRED', api(401, 'DEPLOY_CREDENTIAL_EXPIRED'), 3],
  ['no connection', new NetworkError('x'), 4],
  ['429', api(429, 'RATE_LIMITED'), 4],
  ['500', api(500, 'INTERNAL'), 4],
  ['a proxy 502', api(502, 'HTTP_502'), 4],
  ['another 4xx', api(404, 'NOT_FOUND'), 1],
  ['a malformed answer', api(200, 'BAD_RESPONSE'), 1],
  ['a file that is not a bundle', helper('BAD_BUNDLE'), 2],
  ["another project's bundle", helper('WRONG_PROJECT'), 2],
  ['a key version that is gone', helper('UNKNOWN_KEY'), 2],
  ['a tampered bundle', helper('TAMPERED'), 2],
  ['a bad payload', helper('BAD_PAYLOAD'), 2],
  ['another helper error', helper('UNSEAL_FAILED'), 1],
  ['the helper timed out', helper('PING_TIMEOUT'), 1],
  ['docker refused the volume', new DockerFailed('volume'), 1],
  ['docker is not there', new DockerUnavailableError(), 1],
  ['the image did not build', new ImageError('ENV_BUILD'), 1],
  ['the image declares a volume that is not mounted', new ImageError('ENV_VOLUME'), 2],
  ['the image could not be inspected', new ImageError('ENV_INSPECT'), 1],
  ['the app did not start', new AppNotStarted(), 1],
  ['anything else', new Error('x'), 1],
  ['not an error', undefined, 1],
])('credentialFailure: %s', (_label, err, code) => {
  expect(credentialFailure(err)).toBe(code);
});

test('credentialAppExit keeps 0 and turns every other code into 1', () => {
  expect(credentialAppExit(0)).toBe(0);
  for (const code of [1, 2, 3, 4, 125, 130, 137, 143, 255]) expect(credentialAppExit(code), String(code)).toBe(1);
});
