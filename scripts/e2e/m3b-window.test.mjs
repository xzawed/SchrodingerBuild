// node --test scripts/e2e/m3b-window.test.mjs
// The watch over an isolated editor's window, on a stand-in for its Windows helper. The last tests run the helper itself
// for a profile that does not exist, so it finds and touches no window.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { followWindows, markLabel, markReached, mayMinimize, minutes, sameLaunch, setMinimized, windowChanges, windowHelper } from './m3b-window.mjs';

const START = { count: 0, windows: new Map() };
/** Runs `looks` (each a list of [handle, minimized]) through windowChanges, one every 2 s. */
function changes(looks, keepBehind) {
  let state = START;
  return looks.map((look, i) => {
    const r = windowChanges(state, look.map(([h, minimized]) => ({ h, minimized })), { keepBehind, at: i * 2_000 });
    state = r.state;
    return [r.events, r.actions.map((a) => `${a.verb} ${a.h}${a.first ? '' : ' again'}`)];
  });
}

test('without keep-behind the watch only tells when a window was minimized and restored', () => {
  assert.deepEqual(changes([[['7', false]], [['7', false]], [['7', true]], [['7', true]], [['7', false]], [['7', false]]], false), [
    [[{ event: 'seen', window: 1 }], []],
    [[], []],
    [[{ event: 'minimized', window: 1 }], []],
    [[], []],
    [[{ event: 'restored', window: 1, minimizedMs: 4_000 }], []],
    [[], []],
  ]);
});

test('with keep-behind a window goes behind once, and comes back behind when it was minimized', () => {
  assert.deepEqual(changes([[['7', false]], [['7', false]], [['7', true]], [['7', false]], [['7', false]]], true), [
    [[{ event: 'seen', window: 1 }], ['behind 7']],
    [[], []],
    [[{ event: 'minimized', window: 1 }], ['restore 7']],
    [[{ event: 'restored', window: 1, minimizedMs: 2_000 }], []],
    [[], []],
  ]);
});

test('a minimized window that closed is told: it was minimized until then, not to the end of the run', () => {
  assert.deepEqual(changes([[['7', true], ['9', false]], [['9', false]], []], false).slice(1), [
    [[{ event: 'closed', window: 1, minimizedMs: 2_000 }], []],
    [[], []],
  ]);
});

test('a window that stays minimized is restored again at every look, and told once', () => {
  assert.deepEqual(changes([[['7', true]], [['7', true]], [['7', true]]], true), [
    [[{ event: 'seen', window: 1 }, { event: 'minimized', window: 1 }], ['restore 7']],
    [[], ['restore 7 again']],
    [[], ['restore 7 again']],
  ]);
});

test('a second window gets its own number and goes behind on its own first look', () => {
  const [, second, third] = changes([[['7', false]], [['7', false], ['9', false]], [['9', true]]], true);
  assert.deepEqual(second, [[{ event: 'seen', window: 2 }], ['behind 9']]);
  assert.deepEqual(third, [[{ event: 'minimized', window: 2 }], ['restore 9']]);
});

/** A run of followWindows on `looks` with a clock that only `sleep` moves. It is stopped in the wait after the last look. */
async function follow(looks, { keepBehind = false, ok = true, over = () => undefined } = {}) {
  const records = [];
  const asked = [];
  let at = 0;
  let next = 0;
  let stopped = false;
  await followWindows({
    ask: async (line) => {
      asked.push(line);
      if (line !== 'look') return { ok };
      const look = looks[next];
      next += 1;
      if (look instanceof Error) throw look;
      return look;
    },
    record: (r) => records.push(r),
    over: () => (stopped ? 'now' : over(next, at)),
    keepBehind,
    sleep: async (ms) => {
      at += ms;
      stopped = next >= looks.length;
    },
    now: () => at,
  });
  return { records, asked, looks: next };
}
const seen = (...windows) => ({ processes: 1, windows: windows.map(([h, minimized]) => ({ h, minimized })) });
const NONE = { processes: 0, windows: [] };

test('the run says that it is watched, and every request to the window that was carried out', async () => {
  const { records, asked } = await follow([seen(['7', false]), seen(['7', true]), seen(['7', false])], { keepBehind: true });
  assert.deepEqual(records, [
    { event: 'watching', keepBehind: true },
    { event: 'seen', window: 1 },
    { event: 'sentBehind', window: 1, ok: true },
    { event: 'minimized', window: 1 },
    { event: 'sentBehind', window: 1, ok: true },
    { event: 'restored', window: 1, minimizedMs: 2_000 },
  ]);
  assert.deepEqual(asked, ['look', 'behind 7', 'look', 'restore 7', 'look']);
});

test('when the queue is over the watch looks once more: what happened since the last look is in the log', async () => {
  // Minimized between the first look and the end of the queue, both in the wait after that look.
  const over = (_, waited) => (waited > 0 ? 'last' : undefined);
  const { records, asked } = await follow([seen(['7', false]), seen(['7', true]), seen(['7', false])], { keepBehind: true, over });
  assert.deepEqual(records.map((r) => r.event), ['watching', 'seen', 'sentBehind', 'minimized', 'watched']);
  // Told, not acted on: the run is over.
  assert.deepEqual(asked, ['look', 'behind 7', 'look']);
  // A last look that fails leaves that time unknown.
  const broken = await follow([seen(['7', false]), new Error('ended')], { over });
  assert.deepEqual(broken.records.at(-1), { event: 'watchFailed' });
});

test('a last look that finds no window does not count as one: the editor was closed before it', async () => {
  const over = (_, waited) => (waited > 0 ? 'last' : undefined);
  assert.deepEqual((await follow([seen(['7', false]), NONE], { over })).records.at(-1), { event: 'editorGone' });
  assert.deepEqual((await follow([seen(['7', false]), seen()], { over })).records.at(-1), { event: 'editorGone' });
});

test('a queue that ends during a look is looked at once more at once, without touching the window', async () => {
  let ended = false;
  const asked = [];
  const records = [];
  await followWindows({
    ask: async (line) => {
      asked.push(line);
      ended = true;
      return seen(['7', asked.length > 1]);
    },
    record: (r) => records.push(r.event),
    over: () => (ended ? 'last' : undefined),
    keepBehind: true,
    sleep: () => assert.fail('it waited'),
  });
  assert.deepEqual(asked, ['look', 'look']);
  assert.deepEqual(records, ['watching', 'seen', 'minimized', 'watched']);
});

test('a launch that comes during a look gets no record of the watch before it: the log is already the new one', async () => {
  const { records } = await follow([seen(['7', false]), seen(['7', true])], { over: (n) => (n >= 2 ? 'now' : undefined) });
  assert.deepEqual(records.map((r) => r.event), ['watching', 'seen']);
});

test('the same queue launched again is another launch', () => {
  const folder = mkdtempSync(join(tmpdir(), 'sbuild-window-'));
  try {
    const file = join(folder, 'queue.json');
    writeFileSync(file, '{}');
    const same = sameLaunch(file);
    assert.equal(same(), true);
    const until = Date.now() + 20;
    while (Date.now() < until);
    writeFileSync(file, '{}');
    assert.equal(same(), false);
    rmSync(file);
    assert.equal(same(), false);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('without keep-behind nothing but looks is asked for', async () => {
  const { records, asked } = await follow([seen(['7', false]), seen(['7', true]), seen(['7', false])]);
  assert.deepEqual(records.map((r) => r.event), ['watching', 'seen', 'minimized', 'restored']);
  assert.deepEqual(asked, ['look', 'look', 'look']);
});

test('a request the window refused is recorded as such', async () => {
  const { records } = await follow([seen(['7', false])], { keepBehind: true, ok: false });
  assert.deepEqual(records.at(-1), { event: 'sentBehind', window: 1, ok: false });
});

test('the watch ends when no editor of the profile was there for 30 s, not while it starts or between two looks', async () => {
  assert.equal((await follow([...Array(10).fill(NONE), seen(['7', false]), NONE, NONE, seen(['7', false])])).looks, 14);
  const none = await follow(Array(40).fill(NONE));
  assert.equal(none.looks, 17);
  // It says so: what a window did after that is not in the run's log.
  assert.deepEqual(none.records, [{ event: 'watching', keepBehind: false }, { event: 'editorGone' }]);
});

test('a watch that broke says so: a run without records of a minimized window then proves nothing', async () => {
  const { records } = await follow([seen(['7', false]), new Error('the helper ended'), seen(['7', false])]);
  assert.deepEqual(records, [{ event: 'watching', keepBehind: false }, { event: 'seen', window: 1 }, { event: 'watchFailed' }]);
  // The driver closed the helper because the queue was over: that is not a failure.
  assert.deepEqual((await follow([seen(['7', false]), new Error('closed')], { over: (n) => (n >= 2 ? 'now' : undefined) })).records, [{ event: 'watching', keepBehind: false }, { event: 'seen', window: 1 }]);
});

/** An editor's windows on a stand-in for the helper: a request changes the window `lag` looks later, or never. */
function editorWindows(handles, { lag = 0, ok = () => true } = {}) {
  const windows = new Map(handles.map((h) => [h, { minimized: false, looks: 0 }]));
  const asked = [];
  const ask = async (line) => {
    asked.push(line);
    if (line === 'look') {
      for (const w of windows.values()) if (w.next !== undefined && ++w.looks > lag) w.minimized = w.next;
      return { processes: windows.size > 0 ? 1 : 0, windows: [...windows].map(([h, w]) => ({ h, minimized: w.minimized })) };
    }
    const [verb, h] = line.split(' ');
    if (ok(h)) Object.assign(windows.get(h), { next: verb === 'minimize', looks: 0 });
    return { ok: ok(h) };
  };
  return { ask, asked };
}
const noWait = async () => undefined;

test('minimize sends the handle and parses the answer', async () => {
  const { ask, asked } = editorWindows(['7', '9']);
  assert.equal(await setMinimized({ ask, minimized: true, sleep: noWait }), 2);
  assert.deepEqual(asked, ['look', 'minimize 7', 'minimize 9', 'look']);
  asked.length = 0;
  assert.equal(await setMinimized({ ask, minimized: false, sleep: noWait }), 2);
  assert.deepEqual(asked, ['look', 'restore 7', 'restore 9', 'look']);
});

test('the command ends only when the windows are minimized: the request is only posted to them', async () => {
  const { ask, asked } = editorWindows(['7'], { lag: 2 });
  let waited = 0;
  await setMinimized({ ask, minimized: true, sleep: async (ms) => { waited += ms; } });
  assert.deepEqual(asked, ['look', 'minimize 7', 'look', 'look', 'look']);
  assert.ok(waited > 0);
  // One that never does is an error: what follows would measure an open window.
  await assert.rejects(setMinimized({ ask: editorWindows(['7'], { lag: Infinity }).ask, minimized: true, sleep: noWait }), /still not minimized/);
});

test('an unknown handle is an error', async () => {
  const { ask } = editorWindows(['7', '9'], { ok: (h) => h !== '9' });
  await assert.rejects(setMinimized({ ask, minimized: true, sleep: noWait }), /refused/);
});

test('an editor without a window is an error', async () => {
  await assert.rejects(setMinimized({ ask: editorWindows([]).ask, minimized: true, sleep: noWait }), /no window/);
});

const watching = (keepBehind) => ({ type: 'editorWindow', event: 'watching', keepBehind });

test('minimize refuses a profile launched with --keep-behind', () => {
  assert.equal(mayMinimize([watching(false)]), true);
  assert.equal(mayMinimize([watching(true)]), false);
  // A watch started by hand after the launch's own ended counts as well.
  assert.equal(mayMinimize([watching(false), watching(true)]), false);
});

test('minimize refuses it also before the watch has looked for the first time', () => {
  assert.equal(mayMinimize([{ type: 'editorWindow', event: 'launched', keepBehind: true }]), false);
  assert.equal(mayMinimize([{ type: 'editorWindow', event: 'launched', keepBehind: false }]), true);
});

test('a name whose folder would hold the folder of another profile is refused', () => {
  const command = (name) => spawnSync(process.execPath, [fileURLToPath(new URL('./m3b.mjs', import.meta.url)), 'minimize-window', '--profile', name], { encoding: 'utf8' });
  // Editors are told by the folder `<name>-ud` in their command line: `x1-ud-ud` holds `x1-ud`.
  assert.match(command('x1-ud').stderr, /--profile: /);
  assert.match(command('no-such-profile').stderr, /no profile no-such-profile/);
});

test('--after-mark refuses a label that the log hides: the wait would never end', () => {
  // dev-log.ts writes what looks like a token as `[redacted]`.
  const source = readFileSync(new URL('../../packages/ext-ui/src/dev-log.ts', import.meta.url), 'utf8');
  assert.match(source, /const TOKEN_LIKE = \/\^\[A-Za-z0-9_-\]\{32,\}\$\/;/);
  for (const fine of ['m-ready', 'a'.repeat(31), `${'a'.repeat(31)}.b`]) assert.equal(markLabel(fine), fine);
  for (const hidden of ['a'.repeat(32), 'se-e3-before-the-window-is-minimized']) assert.throws(() => markLabel(hidden), /after-mark/, hidden);
  // Nor one that no `mark` step can have.
  for (const wrong of ['', 'two words', 'x'.repeat(65), true]) assert.throws(() => markLabel(wrong), /after-mark/, String(wrong));
});

const mark = (label, more = {}) => ({ type: 'step', step: 'mark', label, ok: true, ...more });

/** Runs markReached on logs that grow by one list at every look. */
async function reached(logs, limitMs) {
  let at = 0;
  let next = 0;
  const entries = () => logs.slice(0, Math.min(++next, logs.length)).flat();
  const answer = await markReached({ entries, label: 'm-ready', limitMs, sleep: async (ms) => { at += ms; }, now: () => at });
  return { answer, at };
}

test('--after-mark waits for the label and fails at its limit', async () => {
  const late = await reached([[], [mark('other')], [mark('m-ready')]], 60_000);
  assert.equal(late.answer, true);
  assert.ok(late.at > 0);
  const never = await reached([[], [mark('other')]], 60_000);
  assert.equal(never.answer, false);
  assert.ok(never.at >= 60_000);
  // A step that carries the label but is no mark, or that failed, is not the moment the queue speaks of.
  assert.equal((await reached([[{ ...mark('m-ready'), step: 'wait' }, mark('m-ready', { ok: false })]], 60_000)).answer, false);
});

test('a limit that is not a number above 0 is an error, not a wait without an end', () => {
  assert.equal(minutes(undefined, 30), 1_800_000);
  assert.equal(minutes('0.5', 30), 30_000);
  for (const wrong of ['foo', '', '0', '-1', 'Infinity']) assert.throws(() => minutes(wrong, 30), /max-min/, wrong);
});

test('a queue that ends without the mark is not waited for to the limit', async () => {
  for (const end of ['queueDone', 'queueInvalid']) {
    const { answer, at } = await reached([[], [{ type: end }]], 600_000);
    assert.equal(answer, false);
    assert.ok(at < 60_000, end);
  }
  // The mark can be the queue's last step.
  assert.equal((await reached([[mark('m-ready'), { type: 'queueDone' }]], 600_000)).answer, true);
});

const skip = process.platform !== 'win32' && 'a Windows helper';
const NO_PROFILE = join(tmpdir(), 'sbuild-window-no-such-profile-ud');

test('the helper answers a look, and refuses a window its look did not give', { skip, timeout: 60_000 }, async () => {
  const helper = windowHelper(NO_PROFILE);
  try {
    assert.deepEqual(await helper.ask('look'), NONE);
    // Whatever window that handle is, the look did not give it.
    for (const line of ['behind 65552', 'restore 65552', 'minimize 65552', 'behind', 'behind x', 'close 65552', '']) assert.deepEqual(await helper.ask(line), { ok: false }, line);
    assert.deepEqual(await helper.ask('look'), NONE);
  } finally {
    helper.close();
  }
});

test('the helper ends with its driver, and a request after that is an error', { skip, timeout: 60_000 }, async () => {
  const helper = windowHelper(NO_PROFILE);
  await helper.ask('look');
  helper.close();
  assert.equal(await helper.ended, 0);
  await assert.rejects(helper.ask('look'));
});
