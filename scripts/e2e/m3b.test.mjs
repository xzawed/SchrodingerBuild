// node --test scripts/e2e/m3b.test.mjs
// Checks of the M3-B driver that run before it looks at an editor, Docker or the network.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const DRIVER = fileURLToPath(new URL('./m3b.mjs', import.meta.url));
const driver = (args, env = {}) => spawnSync(process.execPath, [DRIVER, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } });

// Without --clone every window read "clone not open", also when it was (M3-B report, deviation 6).
test('window refuses to judge without --clone', () => {
  const r = driver(['window', '--profile', 'm3b-test-none']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--clone/);
  assert.doesNotMatch(r.stdout, /windows/);
});

test('window refuses a --clone that is not a git repository', () => {
  const r = driver(['window', '--profile', 'm3b-test-none', '--clone', join(tmpdir(), 'sbuild-m3b-no-such-clone')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--clone/);
  assert.doesNotMatch(r.stdout, /windows/);
});

test('prepare refuses a --workspace-trust that is neither on nor off, and makes nothing', () => {
  const temp = mkdtempSync(join(tmpdir(), 'sbuild-m3b-test-'));
  try {
    const r = driver(['prepare', '--editor', 'cursor', '--profile', 'm3b-test', '--workspace-trust', 'maybe'], { TEMP: temp, TMP: temp, TMPDIR: temp });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--workspace-trust on\|off/);
    assert.deepEqual(readdirSync(temp), []);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('watch-window needs a prepared profile with a launched queue', () => {
  const temp = mkdtempSync(join(tmpdir(), 'sbuild-m3b-test-'));
  try {
    let r = driver(['watch-window', '--profile', 'm3b-test'], tempEnv(temp));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /run prepare first/);
    mkdirSync(join(temp, 'sbuild-e2e', 'profiles'), { recursive: true });
    writeFileSync(join(temp, 'sbuild-e2e', 'profiles', 'm3b-test.json'), JSON.stringify({ editor: 'code' }));
    r = driver(['watch-window', '--profile', 'm3b-test', '--keep-behind'], tempEnv(temp));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no queue/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('watch-window writes into the run\'s log and ends with the queue', { skip: process.platform !== 'win32' && 'a Windows helper', timeout: 120_000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'sbuild-m3b-test-'));
  const work = join(temp, 'sbuild-e2e', 'm3b');
  const log = join(work, 'm3b-test.jsonl');
  const records = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  let child;
  try {
    for (const dir of [work, join(temp, 'sbuild-e2e', 'profiles')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(temp, 'sbuild-e2e', 'profiles', 'm3b-test.json'), JSON.stringify({ editor: 'code' }));
    writeFileSync(join(work, 'm3b-test-queue.json'), '{}');
    child = spawn(process.execPath, [DRIVER, 'watch-window', '--profile', 'm3b-test', '--keep-behind'], { stdio: 'ignore', env: { ...process.env, ...tempEnv(temp) } });
    const ended = once(child, 'exit');
    while (records().length === 0 && child.exitCode === null) await sleep(200);
    const [{ ts, ...first }] = records();
    assert.deepEqual(first, { type: 'editorWindow', event: 'watching', keepBehind: true });
    assert.ok(Math.abs(Date.now() - Date.parse(ts)) < 60_000);
    appendFileSync(log, `${JSON.stringify({ type: 'queueDone', ok: true })}\n`);
    assert.deepEqual(await ended, [0, null]);
    assert.deepEqual(records().slice(1).map((r) => r.event ?? r.type), ['queueDone', 'editorGone']);
  } finally {
    child?.kill();
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// M4 Task 8: the bare repository, the clones made from it and a worktree, and the wider cleanup. git only.
const tempEnv = (temp) => ({ TEMP: temp, TMP: temp, TMPDIR: temp });
const git = (args, env) => spawnSync('git', args, { encoding: 'utf8', timeout: 60_000, ...(env === undefined ? {} : { env }) });
const IDENTITY_ENV = /^(?:GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)|EMAIL|GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+))$/i;

/**
 * git that finds no identity but the repository's own: an empty global config, no system config, none in the
 * environment, and `user.useConfigOnly` so git does not make one up from the user and host names.
 */
function localIdentityOnly(temp) {
  const empty = join(temp, 'empty-gitconfig');
  writeFileSync(empty, '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) if (IDENTITY_ENV.test(key)) delete env[key];
  return (args) => git(['-c', 'user.useConfigOnly=true', ...args], env);
}

test('bare, clone-from and worktree make the M4 clones, and cleanup removes every one of them', () => {
  const temp = mkdtempSync(join(tmpdir(), 'sbuild-m4-test-'));
  const env = tempEnv(temp);
  const work = join(temp, 'sbuild-e2e', 'm3b');
  try {
    let r = driver(['bare', '--name', 'm4'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(work, 'bare', 'm4.git', 'HEAD')));
    const seed = readFileSync(join(work, 'm4-seed'), 'utf8');
    assert.match(seed, /^[0-9a-f]{64}$/);
    // Every launch of one measurement renders the same seed: a second bare keeps it.
    assert.equal(driver(['bare', '--name', 'other'], env).status, 0);
    assert.equal(readFileSync(join(work, 'm4-seed'), 'utf8'), seed);
    assert.equal(driver(['bare', '--name', 'm4'], env).status, 1);

    r = driver(['clone-from', '--name', 'a', '--from', 'm4'], env);
    assert.equal(r.status, 0, r.stderr);
    const a = join(work, 'clones', 'a');
    // origin is the bare repository, so hostGit push and pull need no path.
    assert.equal(resolve(git(['-C', a, 'config', 'remote.origin.url']).stdout.trim()), resolve(join(work, 'bare', 'm4.git')));
    // A fixed identity of its own: commits do not take the requester's global name and e-mail.
    assert.equal(git(['-C', a, 'config', '--local', 'user.name']).stdout.trim(), 'sbuild-e2e');
    assert.equal(git(['-C', a, 'config', '--local', 'user.email']).stdout.trim(), 'sbuild-e2e@example.invalid');
    assert.equal(driver(['clone-from', '--name', 'a', '--from', 'm4'], env).status, 1);

    // Bugbot on PR #127: the commit below sees no identity but the clone's, so it fails without either local value.
    // Control: the same git in a repository without one refuses to commit (no identity from this PC leaks in).
    const isolated = localIdentityOnly(temp);
    const noIdentity = join(temp, 'no-identity');
    assert.equal(git(['init', '-q', noIdentity]).status, 0);
    assert.notEqual(isolated(['-C', noIdentity, 'commit', '--allow-empty', '-q', '-m', 'x']).status, 0);
    writeFileSync(join(a, 'f.txt'), 'x\n');
    assert.equal(git(['-C', a, 'add', 'f.txt']).status, 0);
    r = isolated(['-C', a, 'commit', '-q', '-m', 'x']);
    assert.equal(r.status, 0, r.stderr);
    const both = 'sbuild-e2e <sbuild-e2e@example.invalid>';
    assert.equal(git(['-C', a, 'log', '-1', '--format=%an <%ae>|%cn <%ce>']).stdout.trim(), `${both}|${both}`);
    r = driver(['worktree', '--clone-name', 'a', '--name', 'wt'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(work, 'clones', 'wt', 'f.txt')));
    assert.match(git(['-C', a, 'worktree', 'list', '--porcelain']).stdout, /clones[\\/]wt/);

    mkdirSync(join(work, 'm4-marker'), { recursive: true });
    writeFileSync(join(work, 'm4-marker', 'post-index-change-1'), '');
    // Without --profile only the M4 part runs (no editor to look for).
    r = driver(['cleanup'], env);
    assert.equal(r.status, 0, r.stderr);
    for (const left of ['bare', 'm4-marker', 'm4-seed', join('clones', 'a'), join('clones', 'wt')]) {
      assert.equal(existsSync(join(work, left)), false, left);
    }
    // Nothing left to remove is not an error.
    assert.equal(driver(['cleanup'], env).status, 0);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('cleanup of a clone says when docker did not answer, and still removes the folder', () => {
  const temp = mkdtempSync(join(tmpdir(), 'sbuild-m3b-test-'));
  const clone = join(temp, 'sbuild-e2e', 'm3b', 'clones', 'a');
  try {
    mkdirSync(clone, { recursive: true });
    // No program is found on this path: neither git nor docker.
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path')), ...tempEnv(temp), PATH: temp };
    const r = spawnSync(process.execPath, [DRIVER, 'cleanup', '--clone-name', 'a'], { encoding: 'utf8', timeout: 60_000, env });
    assert.match(r.stdout, /clone a: docker did not answer/);
    assert.equal(existsSync(clone), false);
    assert.equal(r.status, 1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('clone-from and worktree refuse names and sources that are not there, and make nothing', () => {
  const temp = mkdtempSync(join(tmpdir(), 'sbuild-m4-test-'));
  const env = tempEnv(temp);
  try {
    let r = driver(['clone-from', '--name', 'a', '--from', 'nope'], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /bare/);
    r = driver(['clone-from', '--name', 'a'], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--from/);
    assert.equal(driver(['bare', '--name', 'Bad_Name'], env).status, 1);
    assert.equal(driver(['clone-from', '--name', 'a', '--from', '../x'], env).status, 1);
    r = driver(['worktree', '--clone-name', 'a', '--name', 'wt'], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /clone a/);
    assert.equal(existsSync(join(temp, 'sbuild-e2e', 'm3b', 'clones')), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// M4 Task 9: Dev Containers 0.486.0 asks once per profile, in a modal, before it attaches to a container ("Attaching to
// a container may execute arbitrary code."). Until a person answers, the first container window never opens, so a
// new VS Code profile has to carry the answer.
const DEV_VSIX = fileURLToPath(new URL('../../packages/ext-ui/dist/sbuild-ui-dev.vsix', import.meta.url));
test(
  'prepare for VS Code writes the settings and the Dev Containers attach confirmation into the new profile',
  { skip: process.platform !== 'win32' ? 'the driver runs the editor CLI through cmd.exe' : !existsSync(DEV_VSIX) && 'no dev VSIX' },
  async () => {
    const temp = mkdtempSync(join(tmpdir(), 'sbuild-m3b-test-'));
    try {
      const cli = join(temp, 'fake-code.cmd');
      writeFileSync(cli, '@exit /b 0\r\n');
      const r = driver(['prepare', '--editor', 'code', '--profile', 'm3b-test', '--workspace-trust', 'on'], { ...tempEnv(temp), SBUILD_E2E_CODE_CLI: cli });
      assert.equal(r.status, 0, r.stderr);
      const settings = JSON.parse(readFileSync(join(temp, 'sbuild-e2e', 'profiles', 'm3b-test-ud', 'User', 'settings.json'), 'utf8'));
      assert.equal(settings['security.workspace.trust.enabled'], true);
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(join(temp, 'sbuild-e2e', 'profiles', 'm3b-test-ud', 'User', 'globalStorage', 'state.vscdb'));
      try {
        const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('ms-vscode-remote.remote-containers');
        assert.ok(row !== undefined, 'no Dev Containers state');
        assert.equal(JSON.parse(String(row.value)).userConfirmedAttachToContainerRequiresTrust, true);
      } finally {
        db.close();
      }
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  },
);
