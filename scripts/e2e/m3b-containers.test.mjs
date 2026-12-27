// node --test scripts/e2e/m3b-containers.test.mjs
// Which containers `m3b.mjs cleanup --clone-name` removes, on a stand-in for docker. No Docker.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCloneContainer, removeCloneContainers } from './m3b-containers.mjs';

const ID = '11111111-2222-4333-8444-555555555555';
const OTHER_ID = '99999999-2222-4333-8444-555555555555';
const DIR = 'C:\\Users\\me\\AppData\\Local\\Temp\\sbuild-e2e\\m3b\\clones\\rust1';
const container = (source, { clone = ID, destination = '/repo', extra = [] } = {}) => ({
  Config: { Labels: clone === null ? { 'io.sbuild': '1' } : { 'io.sbuild': '1', 'io.sbuild.clone': clone } },
  Mounts: [{ Type: 'bind', Source: source, Destination: destination, RW: false }, ...extra],
});

test("a session's container is the clone's when both its label and its /repo mount say so", () => {
  assert.equal(isCloneContainer(container(DIR), { dirs: [DIR], cloneId: ID }), true);
  // Docker Desktop also names a bind source by its place in the VM; the case and the separators can differ too.
  for (const source of [DIR.replaceAll('\\', '/'), `${DIR.toLowerCase()}\\`, '/run/desktop/mnt/host/c/Users/me/AppData/Local/Temp/sbuild-e2e/m3b/clones/rust1', '/host_mnt/c/Users/me/AppData/Local/Temp/sbuild-e2e/m3b/clones/rust1']) {
    assert.equal(isCloneContainer(container(source), { dirs: [DIR], cloneId: ID }), true, source);
  }
  // A clone whose ID cannot be read any more: the label must be there, and the mount decides.
  assert.equal(isCloneContainer(container(DIR), { dirs: [DIR], cloneId: undefined }), true);
});

test('one of the two is not enough', () => {
  const is = (c, cloneId = ID) => isCloneContainer(c, { dirs: [DIR], cloneId });
  // A worktree of the clone has the same clone ID and its own folder; a folder whose name starts the same is another one.
  assert.equal(is(container(DIR.replace('rust1', 'wt'))), false);
  assert.equal(is(container(`${DIR}0`)), false);
  assert.equal(is(container(`${DIR}\\sub`)), false);
  assert.equal(is(container(DIR, { clone: OTHER_ID })), false);
  assert.equal(is(container(DIR, { clone: null })), false);
  assert.equal(is(container(DIR, { clone: null }), undefined), false);
  // The clone's folder somewhere other than /repo, and no readable mounts.
  assert.equal(is(container(DIR, { destination: '/import' })), false);
  assert.equal(is({ Config: { Labels: { 'io.sbuild.clone': ID } } }), false);
  assert.equal(is({ Config: { Labels: { 'io.sbuild.clone': ID } }, Mounts: [{ Type: 'volume', Source: DIR, Destination: '/repo' }] }), false);
  assert.equal(is(undefined), false);
});

function fakeDocker(containers, { stuck = [] } = {}) {
  const left = new Map(Object.entries(containers));
  const calls = [];
  const docker = async (...args) => {
    calls.push(args);
    if (args[0] === 'ps') return `${[...left.keys()].join('\n')}\n`;
    const id = args.at(-1);
    if (!left.has(id)) throw new Error('no such container');
    if (args[0] === 'container') return JSON.stringify([left.get(id)]);
    assert.deepEqual(args, ['rm', '-f', id]);
    if (stuck.includes(id)) throw new Error('in use');
    left.delete(id);
    return '';
  };
  return { docker, left, calls };
}

test("only the clone's containers go, running or not", async () => {
  const d = fakeDocker({ a: container(DIR), b: container(DIR.replace('rust1', 'go1'), { clone: OTHER_ID }), c: container(DIR.replace('rust1', 'wt')) });
  // `c` has the clone's ID and another folder: a worktree's, or a mount named in a way `place` does not know. It is told.
  assert.deepEqual(await removeCloneContainers(d.docker, { dirs: [DIR], cloneId: ID }), { removed: 1, left: 0, elsewhere: 1 });
  assert.deepEqual([...d.left.keys()], ['b', 'c']);
  assert.deepEqual(d.calls[0], ['ps', '-aq', '--filter', 'label=io.sbuild.clone']);
});

test('one that cannot be removed is counted, one that went meanwhile is not', async () => {
  const stuck = fakeDocker({ a: container(DIR) }, { stuck: ['a'] });
  assert.deepEqual(await removeCloneContainers(stuck.docker, { dirs: [DIR], cloneId: ID }), { removed: 0, left: 1, elsewhere: 0 });
  const gone = async (...args) => {
    if (args[0] === 'ps') return 'a\n';
    throw new Error('no such container');
  };
  assert.deepEqual(await removeCloneContainers(gone, { dirs: [DIR], cloneId: ID }), { removed: 0, left: 0, elsewhere: 0 });
  // Without the clone's ID nothing says that another folder's container belongs to it.
  const other = fakeDocker({ c: container(DIR.replace('rust1', 'wt')) });
  assert.deepEqual(await removeCloneContainers(other.docker, { dirs: [DIR], cloneId: undefined }), { removed: 0, left: 0, elsewhere: 0 });
});

test('docker that does not answer is an error, not "nothing left"', async () => {
  await assert.rejects(removeCloneContainers(async () => { throw new Error('no daemon'); }, { dirs: [DIR], cloneId: ID }));
});
