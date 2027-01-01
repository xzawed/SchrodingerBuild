import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { envImageBuildArgs, envImageTag } from '../src/index.js';

// Moved from the CLI's images.test.ts and docker-args.test.ts (M13 Task 2): the editor builds the same tag with the
// same arguments (M13 design 5.4).
const PROJECT = '0f6a1c2e-1111-4222-8333-444455556666';
const TAG = 'sbuild-env-0f6a1c2e:aaaaaaaaaaaa';

describe('env image', () => {
  test('the env image tag is the project and a hash of its Dockerfile', () => {
    const hash = createHash('sha256').update('FROM alpine\n').digest('hex').slice(0, 12);
    expect(envImageTag(PROJECT, 'FROM alpine\n')).toBe(`sbuild-env-0f6a1c2e:${hash}`);
  });

  // The CLI reads the Dockerfile with readFile(…, 'utf8') and the editor decodes the bytes it read; both hash the
  // decoded text, so the same file gives the same tag on either side (a BOM and CRLF included).
  test('the tag hashes the decoded text', () => {
    // A BOM, CRLF and two bytes that are no UTF-8 and decode to U+FFFD. The tag is written out: another one for the same
    // file means that every image built before is built again.
    const file = Buffer.from('efbbbf46524f4d20616c70696e650d0a2320ffc00d0a52554e20747275650d0a', 'hex');
    expect(envImageTag(PROJECT, file.toString('utf8'))).toBe('sbuild-env-0f6a1c2e:c9fbb66b8f4f');
    expect(envImageTag(PROJECT, file.toString('utf8').replaceAll('\r', ''))).not.toBe('sbuild-env-0f6a1c2e:c9fbb66b8f4f');
  });

  test('the env image builds from stdin with the project label', () => {
    expect(envImageBuildArgs(TAG, PROJECT)).toEqual(['build', '-t', TAG, '--label', 'io.sbuild=1', '--label', `io.sbuild.project=${PROJECT}`, '-']);
  });

  test('a tag or project outside their forms is refused before docker sees it', () => {
    const bad: (() => unknown)[] = [
      () => envImageBuildArgs('-v', PROJECT),
      () => envImageBuildArgs('sbuild-dev-cpp:0.2.7', PROJECT),
      () => envImageBuildArgs('sbuild-env-0f6a1c2e:aaaa', PROJECT),
      () => envImageBuildArgs(TAG, 'not-a-uuid'),
      () => envImageBuildArgs(TAG, PROJECT.toUpperCase()),
    ];
    for (const call of bad) expect(call).toThrow(TypeError);
  });
});
