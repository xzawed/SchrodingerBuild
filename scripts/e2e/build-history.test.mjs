// node --test scripts/e2e/build-history.test.mjs
// The build record cleanup of the measurement drivers, on a stand-in for docker. No Docker.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { removeBuildRecords } from './build-history.mjs';

/** `docker buildx history` over `records` (newest first): `ls` gives the newest 50. `stuck` ones cannot be removed. */
function fakeDocker(records, { stuck = [] } = {}) {
  const left = [...records];
  const calls = { ls: 0, inspect: 0 };
  const docker = async (...args) => {
    assert.deepEqual(args.slice(0, 2), ['buildx', 'history']);
    const [verb, ...rest] = args.slice(2);
    if (verb === 'ls') {
      calls.ls += 1;
      assert.deepEqual(rest, ['--format', '{{.Ref}}']);
      return left.slice(0, 50).map((r) => r.ref).join('\n');
    }
    const at = left.findIndex((r) => r.ref === rest[0]);
    if (at < 0) throw new Error('no such record');
    if (verb === 'inspect') {
      calls.inspect += 1;
      return `io.sbuild.project ${left[at].project}`;
    }
    assert.equal(verb, 'rm');
    if (stuck.includes(rest[0])) throw new Error('in use');
    left.splice(at, 1);
    return '';
  };
  return { docker, left, calls };
}
const records = (project, n, from = 0) => Array.from({ length: n }, (_, i) => ({ ref: `${project}-${from + i}`, project }));
const mine = (text) => text.includes('mine');

test('it looks again until a pass removes nothing, so more than one listing of records goes', async () => {
  const d = fakeDocker(records('mine', 120));
  assert.equal(await removeBuildRecords(d.docker, mine), 120);
  assert.deepEqual(d.left, []);
});

test("other projects' records stay", async () => {
  const d = fakeDocker([...records('other', 20), ...records('mine', 60), ...records('other', 5, 20)]);
  assert.equal(await removeBuildRecords(d.docker, mine), 60);
  assert.deepEqual(d.left.map((r) => r.project), Array(25).fill('other'));
});

test('a record behind 50 of other projects is out of reach (documented limit)', async () => {
  const d = fakeDocker([...records('other', 50), ...records('mine', 3)]);
  assert.equal(await removeBuildRecords(d.docker, mine), 0);
  assert.equal(d.left.length, 53);
});

test('a record that cannot be removed ends the search, and no record is inspected twice', async () => {
  const d = fakeDocker([...records('mine', 4), ...records('other', 2)], { stuck: ['mine-1'] });
  assert.equal(await removeBuildRecords(d.docker, mine), 3);
  assert.deepEqual(d.left.map((r) => r.ref), ['mine-1', 'other-0', 'other-1']);
  assert.equal(d.calls.inspect, 6);
});

test('no docker, or a buildx without history, removes nothing', async () => {
  assert.equal(await removeBuildRecords(async () => { throw new Error('ENOENT'); }, mine), 0);
});

test('every driver that cleans build records does it here', () => {
  for (const driver of ['m3a.mjs', 'm12.mjs', 'm13.mjs', 'm14.mjs']) {
    const text = readFileSync(new URL(driver, import.meta.url), 'utf8');
    assert.match(text, /removeBuildRecords\(/, driver);
    assert.doesNotMatch(text, /'history', 'ls'/, driver);
  }
});
