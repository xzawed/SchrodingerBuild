// node --test scripts/e2e/build-history.test.mjs
// The build record cleanup of the measurement drivers, on a stand-in for docker. No Docker.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildRecordsText, removeBuildRecords } from './build-history.mjs';

/** `docker buildx history` over `records` (newest first): `ls` gives the newest 50. `stuck` ones cannot be removed. */
function fakeDocker(records, { stuck = [], fails = () => false } = {}) {
  const left = [...records];
  const calls = { ls: 0, inspect: 0 };
  const docker = async (...args) => {
    assert.deepEqual(args.slice(0, 2), ['buildx', 'history']);
    const [verb, ...rest] = args.slice(2);
    if (fails(verb, rest[0], calls)) throw new Error('no answer');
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
  assert.deepEqual(await removeBuildRecords(d.docker, mine), { removed: 120, complete: true });
  assert.deepEqual(d.left, []);
});

test("other projects' records stay", async () => {
  const d = fakeDocker([...records('other', 20), ...records('mine', 60), ...records('other', 5, 20)]);
  assert.deepEqual(await removeBuildRecords(d.docker, mine), { removed: 60, complete: true });
  assert.deepEqual(d.left.map((r) => r.project), Array(25).fill('other'));
});

test('a record behind 50 of other projects is out of reach (documented limit)', async () => {
  const d = fakeDocker([...records('other', 50), ...records('mine', 3)]);
  assert.deepEqual(await removeBuildRecords(d.docker, mine), { removed: 0, complete: true });
  assert.equal(d.left.length, 53);
});

test('a record that cannot be removed ends the search, and no record is inspected twice', async () => {
  const d = fakeDocker([...records('mine', 4), ...records('other', 2)], { stuck: ['mine-1'] });
  assert.deepEqual(await removeBuildRecords(d.docker, mine), { removed: 3, complete: false });
  assert.deepEqual(d.left.map((r) => r.ref), ['mine-1', 'other-0', 'other-1']);
  assert.equal(d.calls.inspect, 6);
});

test('a listing that fails part way does not look like the end', async () => {
  const d = fakeDocker(records('mine', 80), { fails: (verb, _ref, calls) => verb === 'ls' && calls.ls === 1 });
  assert.deepEqual(await removeBuildRecords(d.docker, mine), { removed: 50, complete: false });
});

test('a record whose inspect failed is looked at again, and one that never answers is told', async () => {
  let once = true;
  const slow = fakeDocker(records('mine', 3), { fails: (verb, ref) => verb === 'inspect' && ref === 'mine-1' && once && !(once = false) });
  assert.deepEqual(await removeBuildRecords(slow.docker, mine), { removed: 3, complete: true });
  const never = fakeDocker(records('mine', 3), { fails: (verb, ref) => verb === 'inspect' && ref === 'mine-1' });
  assert.deepEqual(await removeBuildRecords(never.docker, mine), { removed: 2, complete: false });
});

test('no docker, or a buildx without history, removes nothing and says that it does not know', async () => {
  assert.deepEqual(await removeBuildRecords(async () => { throw new Error('ENOENT'); }, mine), { removed: 0, complete: false });
});

test('the drivers say when records may remain', () => {
  assert.equal(buildRecordsText({ removed: 2, complete: true }), '2 build record(s)');
  assert.equal(buildRecordsText({ removed: 2, complete: false }), '2 build record(s) (more may remain: docker refused or did not answer)');
});

test('every driver that cleans build records does it here', () => {
  for (const driver of ['m3a.mjs', 'm12.mjs', 'm13.mjs', 'm14.mjs']) {
    const text = readFileSync(new URL(driver, import.meta.url), 'utf8');
    assert.match(text, /buildRecordsText\(await removeBuildRecords\(/, driver);
    assert.doesNotMatch(text, /'history', 'ls'/, driver);
  }
});
