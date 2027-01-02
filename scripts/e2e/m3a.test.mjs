// node --test scripts/e2e/m3a.test.mjs
// Checks of the M3-A harness's R4 judgement that run without Docker, the server or the network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitRepo, ensurePrivateTestbed, eventIds, ShortCommitError, TestbedNotPrivateError, unexpectedDiff } from './m3a.mjs';

/** A fresh folder with one file at `segments`, for commitRepo. Removed again if writing the file fails. */
function repoWith(segments) {
  const repo = mkdtempSync(join(tmpdir(), 'm3a-commit-'));
  try {
    mkdirSync(join(repo, ...segments.slice(0, -1)), { recursive: true });
    writeFileSync(join(repo, ...segments), 'x');
    return repo;
  } catch (err) {
    rmSync(repo, { recursive: true, force: true });
    throw err;
  }
}

const lsFiles = (repo) => execFileSync('git', ['-C', repo, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);

test('a file whose encrypted path passes 260 characters is committed', async () => {
  // M5-B3: java/src/main/java/sbuild/example/Server.java is 250 characters encrypted (7 names); under %TEMP% that
  // passed Windows' 260, and `git add -A` without core.longpaths skipped the folder with only a warning.
  const segments = [...Array.from({ length: 7 }, (_, i) => `${'q'.repeat(38)}${i}`), 'f'.repeat(40)];
  const repo = repoWith(segments);
  try {
    assert.ok(join(repo, ...segments).length > 300);
    await commitRepo(repo, 'run-test', 1);
    assert.deepEqual(lsFiles(repo), [segments.join('/')]);
    // Linux has no 260 limit, so the commit alone passes there without the option: check the option too.
    const longpaths = execFileSync('git', ['-C', repo, 'config', '--local', '--get', 'core.longpaths'], { encoding: 'utf8' });
    assert.equal(longpaths.trim(), 'true');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('commitRepo refuses a commit that holds fewer files than were written', async () => {
  const repo = repoWith(['a', 'b']);
  try {
    await assert.rejects(commitRepo(repo, 'run-test', 2), (err) => err instanceof ShortCommitError && err.message === 'committed 1 of 2 files');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/** A stand-in for `gh`: `repo view` answers `view` (or fails when it is undefined). */
function fakeGh(view) {
  const calls = [];
  const gh = async (...args) => {
    calls.push(args);
    if (args[1] === 'view' && view === undefined) throw new Error('not found');
    return args[1] === 'view' ? view : '';
  };
  return { gh, calls };
}

test('the testbed is used only when GitHub says it is private', async () => {
  const f = fakeGh('{"isPrivate":true}\n');
  await ensurePrivateTestbed('owner/bed', f.gh);
  assert.deepEqual(f.calls, [['repo', 'view', 'owner/bed', '--json', 'isPrivate']]);
  for (const answer of ['{"isPrivate":false}', '{}', '{"isPrivate":"true"}', 'null', '']) {
    const g = fakeGh(answer);
    await assert.rejects(ensurePrivateTestbed('owner/bed', g.gh), (err) => err instanceof TestbedNotPrivateError, answer);
    assert.equal(g.calls.length, 1, answer);
  }
});

test('a testbed that is not there is created private', async () => {
  const f = fakeGh(undefined);
  await ensurePrivateTestbed('owner/bed', f.gh);
  assert.deepEqual(f.calls[1].slice(0, 4), ['repo', 'create', 'owner/bed', '--private']);
});

// What `docker inspect` gave for the cpp app container (M5-B2 measurement): the bundle volume, the guard
// and two tmpfs folders.
const APP = {
  Mounts: [{ Destination: '/app' }, { Destination: '/.sbuild/sbuild-guard' }],
  HostConfig: { Tmpfs: { '/root': '', '/tmp': '' } },
  Config: { WorkingDir: '/app' },
};
const GUARD_AND_APP = ['A /.sbuild', 'A /.sbuild/sbuild-guard', 'A /app'];

test('merged /usr images: Docker puts its init at /usr/sbin/docker-init, which is not unexpected', () => {
  // debian:trixie-slim links /sbin to /usr/sbin, so --init lands under /usr (M5-B2 cpp.R4-app: 3 unexpected).
  assert.equal(unexpectedDiff(APP, [...GUARD_AND_APP, 'C /usr', 'C /usr/sbin', 'A /usr/sbin/docker-init']), 0);
});

test('images with a real /sbin: /sbin/docker-init stays allowed', () => {
  assert.equal(unexpectedDiff(APP, [...GUARD_AND_APP, 'C /sbin', 'A /sbin/docker-init']), 0);
});

test('anything else written beside the init still counts', () => {
  const diff = [...GUARD_AND_APP, 'C /usr', 'C /usr/sbin', 'A /usr/sbin/docker-init', 'A /usr/sbin/other', 'A /usr/bin/tool', 'A /sbin/x'];
  assert.equal(unexpectedDiff(APP, diff), 3);
});

test('docker events output becomes one id per line, across chunk borders', () => {
  const ids = [];
  const feed = eventIds((id) => ids.push(id));
  feed('aaa\nbb');
  feed('b\r\n');
  feed('\nccc');
  assert.deepEqual(ids, ['aaa', 'bbb']);
  feed('\n');
  assert.deepEqual(ids, ['aaa', 'bbb', 'ccc']);
});
