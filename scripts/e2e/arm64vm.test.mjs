// M15 Task 4: the parts of the emulated machine's harness that need neither Docker nor the machine.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { LANGS } from '../lib/languages.mjs';
import { MACHINE_LANGS, PINS, archiveOfHead, foreign, languagesOf, machineEnv, pinnedFile, proxyBuildArgs } from './arm64vm.mjs';

const dir = mkdtempSync(join(tmpdir(), 'sbuild-arm64vm-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const serve = (text, calls = []) => async (url) => {
  calls.push(url);
  return new Response(text);
};

// The registry's token is fetched by the docker client, not by the daemon, which has the proxy of its own: without it in
// the client's environment every build in the machine failed at its FROM where names are not resolved (M15 Task 6).
test('what runs in the machine has the proxy in its environment, and none without one', () => {
  const url = 'http://proxy.test:3128';
  assert.deepEqual(machineEnv(url), [`SBUILD_BUILD_PROXY=${url}`, `HTTP_PROXY=${url}`, `HTTPS_PROXY=${url}`, 'NO_PROXY=localhost,127.0.0.1']);
  assert.deepEqual(machineEnv(undefined), []);
  assert.deepEqual(machineEnv(''), []);
});

test('the machine gets the bytes of the commit: no line end is converted on Windows', () => {
  const tar = archiveOfHead(['scripts/e2e/m15.mjs', 'images/dev-go/Dockerfile']);
  assert.ok(tar.includes('FROM '));
  assert.equal(tar.includes('\r\n'), false);
});

test('every downloaded file is pinned by a URL with its version and a SHA-256', () => {
  assert.deepEqual(Object.keys(PINS).sort(), ['base.img', 'docker-buildx', 'docker.tgz', 'initrd', 'node.tar.xz', 'vmlinuz']);
  for (const [name, pin] of Object.entries(PINS)) {
    assert.match(pin.sha256, /^[0-9a-f]{64}$/, name);
    // A dated or numbered folder: `release/`, `latest` and `current` move.
    assert.match(pin.url, /^https:\/\/[^ ]*\/(?:release-\d{8}|v\d+\.\d+\.\d+)\/|\/docker-\d+\.\d+\.\d+\.tgz$/, name);
  }
});

test('a file with the pinned hash is kept and not downloaded again', async () => {
  const calls = [];
  const pin = { url: 'https://example.test/v1.0.0/a', sha256: sha256('right') };
  const path = await pinnedFile(dir, 'a', pin, serve('right', calls));
  assert.equal(readFileSync(path, 'utf8'), 'right');
  assert.equal(await pinnedFile(dir, 'a', pin, serve('other', calls)), path);
  assert.deepEqual(calls, [pin.url]);
});

test('other bytes stop the run and leave no file behind', async () => {
  const pin = { url: 'https://example.test/v1.0.0/b', sha256: sha256('right') };
  await assert.rejects(pinnedFile(dir, 'b', pin, serve('wrong')), /b: SHA-256/);
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('b')), []);
});

test('a changed file in the folder is downloaded again, not used', async () => {
  const pin = { url: 'https://example.test/v1.0.0/c', sha256: sha256('right') };
  writeFileSync(join(dir, 'c'), 'changed');
  assert.equal(readFileSync(await pinnedFile(dir, 'c', pin, serve('right')), 'utf8'), 'right');
});

test('a failed download is an error and leaves no file', async () => {
  const pin = { url: 'https://example.test/v1.0.0/d', sha256: sha256('right') };
  await assert.rejects(pinnedFile(dir, 'd', pin, async () => new Response('no', { status: 404 })), /d: HTTP 404/);
  assert.equal(existsSync(join(dir, 'd')), false);
});

test('languages are checked by name; none means all', () => {
  assert.deepEqual(languagesOf([], LANGS), LANGS);
  assert.deepEqual(languagesOf(['rust', 'go'], LANGS), ['rust', 'go']);
  assert.throws(() => languagesOf(['perl'], LANGS), TypeError);
});

test('the machine loads the four languages the spike left to it', () => {
  // Report 2027-01-02-m15-spikes.md: one language takes more than 20 minutes there.
  assert.deepEqual(MACHINE_LANGS, ['go', 'python', 'rust', 'cpp']);
  for (const lang of MACHINE_LANGS) assert.ok(LANGS.includes(lang), lang);
});

test('something of the name without the project label is foreign, something missing is not', () => {
  const docker = (answers) => (args) => {
    assert.equal(args[1], 'inspect');
    return answers[args[0]] ?? { code: 1, out: '' };
  };
  assert.equal(foreign(docker({}), 'container', 'x'), false);
  assert.equal(foreign(docker({ container: { code: 0, out: 'SchrodingerBuild' } }), 'container', 'x'), false);
  assert.equal(foreign(docker({ container: { code: 0, out: '' } }), 'container', 'x'), true);
  assert.equal(foreign(docker({ volume: { code: 0, out: 'other' } }), 'volume', 'x'), true);
});

test('a proxy is given to a build in both spellings, and none is none', () => {
  assert.deepEqual(proxyBuildArgs(undefined), []);
  assert.deepEqual(proxyBuildArgs('http://p:1'), ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].flatMap((name) => ['--build-arg', `${name}=http://p:1`]));
});
