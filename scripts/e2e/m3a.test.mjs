// node --test scripts/e2e/m3a.test.mjs
// Checks of the M3-A harness's R4 judgement that run without Docker, the server or the network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventIds, unexpectedDiff } from './m3a.mjs';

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
