// M15 Task 5: what the editor measurement judges and removes, without Docker, an editor or a server.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ARM64_VOLUMES,
  CASES,
  REQUESTER_VOLUMES,
  SESSION_GONE_MS,
  conditions,
  containerVerdict,
  editVerdict,
  changedVolumes,
  filesOf,
  m4Traces,
  noticesOf,
  ownVolume,
  savedEdit,
  sessionVerdict,
  sessionWatch,
  testImage,
  untilNextStep,
} from './m15-editor.mjs';

const QUEUES = join(dirname(fileURLToPath(import.meta.url)), 'm15');
const queue = (name) => JSON.parse(readFileSync(join(QUEUES, name), 'utf8'));
const RUN = '0123456789abcdef';

test('the measurement is Rust in Cursor and C# in VS Code, each with its queue', () => {
  assert.deepEqual(CASES, {
    E2: { editor: 'cursor', lang: 'rust', queue: 'queue-rust.json', without: ['anysphere.cursor-agent-exec', 'anysphere.cursor-agent-host'] },
    E3: { editor: 'code', lang: 'csharp', queue: 'queue-csharp.json', without: [] },
  });
  assert.deepEqual(readdirSync(QUEUES).filter((f) => f.endsWith('.json')).sort(), ['queue-csharp.json', 'queue-rust.json']);
});

test("the arm64 volumes are never one of the requester's four", () => {
  assert.deepEqual(ARM64_VOLUMES.cursor, { bin: 'sbuild-cursor-bin-arm64', ext: 'sbuild-cursor-ext-arm64' });
  assert.deepEqual(ARM64_VOLUMES.code, { bin: 'sbuild-code-bin-arm64', ext: 'sbuild-code-ext-arm64' });
  assert.deepEqual(REQUESTER_VOLUMES, ['sbuild-code-bin', 'sbuild-code-ext', 'sbuild-cursor-bin', 'sbuild-cursor-ext']);
});

test('a result says which of the editor\'s own extensions were off: it is not the editor as people use it', () => {
  assert.equal(conditions(CASES.E3), 'emulated');
  assert.equal(conditions(CASES.E2), 'emulated, without anysphere.cursor-agent-exec anysphere.cursor-agent-host');
});

test('the clone names the test image under the top-level key and uses no cache', () => {
  for (const { lang } of Object.values(CASES)) {
    const files = filesOf(lang);
    // The product drops a `dev.image` and starts its own image tag instead.
    assert.equal(files['schrodinger.yml'], `devImage: ${testImage(lang)}\n`);
    assert.match(testImage(lang), /^sbuild-e2e-m15-[a-z]+:arm64$/);
  }
});

const volume = (name, at) => ({ Type: 'volume', Name: name, Destination: at });
const good = () => ({
  Image: 'sha256:aa',
  Mounts: [
    { Type: 'bind', Source: 'C:/x', Destination: '/repo' },
    volume('sbuild-cursor-bin-arm64', '/root/.cursor-server/bin'),
    volume('sbuild-cursor-ext-arm64', '/root/.cursor-server/extensions'),
  ],
});

test('a container passes with the test image and the two arm64 volumes only', () => {
  assert.deepEqual(containerVerdict(good(), { imageId: 'sha256:aa', editor: 'cursor' }), { ok: true, note: 'the test image, volumes sbuild-cursor-bin-arm64 sbuild-cursor-ext-arm64' });
});

test('another image, a volume of the requester, one too many or one too few fails', () => {
  const judge = (change) => {
    const c = good();
    change(c);
    return containerVerdict(c, { imageId: 'sha256:aa', editor: 'cursor' }).ok;
  };
  assert.equal(judge((c) => (c.Image = 'sha256:bb')), false);
  assert.equal(judge((c) => (c.Mounts[1].Name = 'sbuild-cursor-bin')), false);
  assert.equal(judge((c) => c.Mounts.push(volume('sbuild-devcache-1-x', '/root/.cargo'))), false);
  assert.equal(judge((c) => c.Mounts.pop()), false);
  assert.equal(containerVerdict(good(), { imageId: 'sha256:aa', editor: 'code' }).ok, false);
  assert.equal(containerVerdict({ Image: 'sha256:aa' }, { imageId: 'sha256:aa', editor: 'cursor' }).ok, false);
});

test("a volume is the run's own only by both labels", () => {
  const labels = { project: 'SchrodingerBuild', 'sbuild.e2e.run': RUN };
  assert.equal(ownVolume({ Labels: labels }, RUN), true);
  assert.equal(ownVolume({ Labels: { ...labels, 'sbuild.e2e.run': 'other' } }, RUN), false);
  assert.equal(ownVolume({ Labels: { 'sbuild.e2e.run': RUN } }, RUN), false);
  assert.equal(ownVolume({ Labels: null }, RUN), false);
  assert.equal(ownVolume(undefined, RUN), false);
  // No run ID (a broken record) matches nothing, also not a volume without the label.
  assert.equal(ownVolume({ Labels: { project: 'SchrodingerBuild' } }, undefined), false);
});

test('volumes that changed, came or went are named', () => {
  const before = { a: '3 x', b: 'absent', c: '1 y', d: 'absent' };
  assert.deepEqual(changedVolumes(before, { ...before }), []);
  assert.deepEqual(changedVolumes(before, { a: '4 x', b: '1 z', c: 'absent', d: 'absent' }), ['a', 'b', 'c']);
  assert.deepEqual(changedVolumes(before, { a: '3 x', c: '1 y', d: 'absent' }), ['b']);
});

test('the notices of a run are told once each, in order: they say why a session ended', () => {
  const log = [
    { type: 'prompt', kind: 'input', id: 'email' },
    { type: 'prompt', kind: 'message', id: 'workspaceExtensionNotice' },
    { type: 'prompt', kind: 'message', id: 'workspaceExtensionNotice' },
    { type: 'prompt', kind: 'message', id: 'workspaceInstallFailed' },
  ].map((e) => JSON.stringify(e));
  assert.deepEqual(noticesOf([...log, '{"type":"pro'].join('\n')), ['workspaceExtensionNotice', 'workspaceInstallFailed']);
  assert.deepEqual(noticesOf(''), []);
});

test('a session whose container went away ends the run, but not while the queue may still finish', () => {
  const watch = sessionWatch(60_000);
  assert.equal(watch(false, 0), false, 'not there yet');
  assert.equal(watch(true, 1_000), false);
  assert.equal(watch(false, 2_000), false);
  assert.equal(watch(false, 61_000), false);
  assert.equal(watch(false, 62_001), true);
  // Seen again (docker did not answer once): the time starts over.
  const again = sessionWatch(60_000);
  again(true, 0);
  again(false, 1_000);
  assert.equal(again(true, 50_000), false);
  assert.equal(again(false, 70_000), false);
  assert.equal(again(false, 131_000), true);
});

test('docker not answering says nothing about the session: it is not counted as gone', () => {
  const watch = sessionWatch(60_000);
  watch(true, 0);
  assert.equal(watch(undefined, 100_000), false);
  assert.equal(watch(undefined, 200_000), false);
  // Gone is counted from the first answer that says so.
  assert.equal(watch(false, 201_000), false);
  assert.equal(watch(false, 262_000), true);
});

test('a healthy end is never cut short: the time after the container went is longer than a queue waits for the editor to come back', () => {
  for (const name of ['queue-rust.json', 'queue-csharp.json']) {
    const stops = queue(name).steps.filter((s) => s.step === 'stopEditing');
    assert.equal(stops.length, 1);
    assert.ok(SESSION_GONE_MS > stops[0].switchTimeoutMs, name);
  }
});

test('every container of the clone is judged: one left from an earlier run does not answer for the new one', () => {
  const ok = { ok: true, note: 'the test image, volumes a b' };
  const bad = { ok: false, note: 'ANOTHER IMAGE, volumes a b' };
  assert.equal(sessionVerdict([]), undefined);
  assert.deepEqual(sessionVerdict([ok]), ok);
  assert.deepEqual(sessionVerdict([ok, bad]), bad);
  assert.deepEqual(sessionVerdict([bad, ok]), bad);
});

test('the editor logs in with a time step that no login before it used', () => {
  const at = (s) => Date.UTC(2027, 0, 2, 9, 58, 0) + s * 1000;
  for (const s of [0, 0.3, 13.6, 29.9]) {
    const wait = untilNextStep(at(s));
    assert.ok(at(s) + wait > at(30), `${s}s`);
    assert.ok(at(s) + wait < at(33), `${s}s: the step is fresh`);
  }
});

test('anything of an M4 measurement stops the cleanup, not only its clones: m3b cleanup removes all of it', () => {
  const only = (name) => m4Traces((path) => path.endsWith(name));
  assert.deepEqual(m4Traces(() => false), []);
  for (const name of ['m4-clones.json', 'bare', 'm4-marker', 'm4-seed']) assert.equal(only(name).length, 1, name);
});

test('the saved edit is the one the queue makes, in a file of the clone, and it changes it', () => {
  for (const { lang, queue: name } of Object.values(CASES)) {
    const edit = savedEdit(queue(name));
    const files = filesOf(lang);
    assert.ok(Object.hasOwn(files, edit.path), edit.path);
    assert.notEqual(files[edit.path], edit.content);
  }
  assert.throws(() => savedEdit({ steps: [] }), /editUnsaved/);
  assert.throws(() => savedEdit({ steps: [{ step: 'editUnsaved', path: 'a', content: 'b' }, { step: 'editUnsaved', path: 'c', content: 'd' }] }), /editUnsaved/);
});

test('the edit passes only as ciphertext that decrypts to it', () => {
  const edit = { path: 'src/main.rs', content: 'fn saved() {}\n' };
  const open = (bytes) => {
    if (bytes.toString() !== 'sealed') throw new Error('TAMPERED');
    return Buffer.from(edit.content);
  };
  assert.equal(editVerdict(Buffer.from('sealed'), edit, open).ok, true);
  assert.equal(editVerdict(undefined, edit, open).ok, false);
  assert.equal(editVerdict(Buffer.from('other'), edit, open).ok, false);
  assert.equal(editVerdict(Buffer.from('sealed'), { ...edit, content: 'x' }, open).ok, false);
  // Plaintext in the clone, even beside something that opens.
  assert.equal(editVerdict(Buffer.from(edit.content), edit, () => Buffer.from(edit.content)).ok, false);
});

test('the queues start no product image, debug nothing and look at the architecture first', () => {
  for (const { queue: name, lang } of Object.values(CASES)) {
    const q = queue(name);
    assert.equal(q.importSource, undefined, 'an import starts the picked product image first');
    for (const s of q.steps) {
      assert.equal(s.devImage, undefined, 'a picked language builds the product tag');
      assert.ok(!/debug|lens|runTests/i.test(s.step), s.step);
    }
    const first = q.steps.find((s) => s.step === 'containerCheck');
    assert.deepEqual([first.argv, first.expectExit, first.continueOnFail], [['sh', '-c', 'test "$(uname -m)" = aarch64'], 0, undefined], lang);
    assert.equal(q.steps.at(-1).step, 'stopEditing');
  }
});

test('go to definition is asked on a call in the file as it is before the edit', () => {
  const steps = queue('queue-rust.json').steps;
  const check = steps.find((s) => s.step === 'languageCheck');
  assert.ok(steps.indexOf(check) < steps.findIndex((s) => s.step === 'editUnsaved'));
  const line = filesOf('rust')[check.path].split('\n')[check.definition.line];
  assert.ok(line.slice(0, check.definition.character).endsWith('= h') && line.slice(check.definition.character).startsWith('elper()'), line);
});

test('C# waits for the notice that there is no extension for arm64', () => {
  const notice = queue('queue-csharp.json').steps.find((s) => s.condition?.kind === 'messageShown');
  assert.equal(notice.condition.id, 'csharpUnsupportedArch');
});
