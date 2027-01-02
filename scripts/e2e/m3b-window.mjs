// The watch over an isolated editor's window during a measurement. A minimized window makes the container side look
// unresponsive after a minute or two, which spoils the run, so the run's log has to say when that happened.
// m3b/window-watch.ps1 looks and acts; what to do and what to record is decided here, so the tests run it.
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { WINDOW_RECORD } from './m3b-log.mjs';

const SCRIPT = fileURLToPath(new URL('./m3b/window-watch.ps1', import.meta.url));
const LOOK_MS = 2_000;
/** An editor that starts or that is closed has no process for a while; past this it is gone. */
const GONE_MS = 30_000;
/** A look takes well under a second. A helper that does not answer for this long is taken for broken. */
const ANSWER_MS = 60_000;
const CLOSE_MS = 10_000;
/** How long a window gets to become minimized, or to come back: the request is only posted to it. */
const SETTLE_MS = 10_000;
const SETTLE_LOOK_MS = 250;
const MARK_LOOK_MS = 1_000;

/**
 * What one look changes. Windows are numbered in the order they were first seen: handles stay out of the log.
 * With `keepBehind`, a window is put behind once when it is first seen, and a minimized one is restored behind at every
 * look until it is no longer minimized. `first` marks the requests that are recorded, once per minimizing.
 *
 * @param {{ count: number, windows: Map<string, { window: number, minimizedAt?: number }> }} state
 * @param {{ h: string, minimized: boolean }[]} seen
 * @param {{ keepBehind: boolean, at: number }} opts
 */
export function windowChanges(state, seen, { keepBehind, at }) {
  let { count } = state;
  const windows = new Map();
  const events = [];
  const actions = [];
  for (const { h, minimized } of seen) {
    const before = state.windows.get(h);
    const window = before?.window ?? ++count;
    if (before === undefined) events.push({ event: 'seen', window });
    const since = before?.minimizedAt;
    const minimizedNow = minimized && since === undefined;
    if (minimizedNow) events.push({ event: 'minimized', window });
    if (!minimized && since !== undefined) events.push({ event: 'restored', window, minimizedMs: at - since });
    if (keepBehind && (minimized || before === undefined)) actions.push({ verb: minimized ? 'restore' : 'behind', h, window, first: minimizedNow || before === undefined });
    windows.set(h, minimized ? { window, minimizedAt: since ?? at } : { window });
  }
  for (const [h, { window, minimizedAt }] of state.windows) {
    if (minimizedAt !== undefined && !windows.has(h)) events.push({ event: 'closed', window, minimizedMs: at - minimizedAt });
  }
  return { state: { count, windows }, events, actions };
}

/**
 * Looks every 2 s until `over()`, or until no editor of the profile was there for 30 s (`editorGone`). `over` answers
 * 'last' when the queue ended (a look that starts after that only records, then `watched` ends the watch: a window
 * minimized since the look before is told; with no window left it is `editorGone`) and 'now' when nothing may be recorded any more. Records: `watching` once a look
 * was answered, `seen` for each new window, `minimized`, `restored` or `closed` (with the time in between), `sentBehind`, and
 * `watchFailed` when it had to stop.
 *
 * @param {object} p
 * @param {(line: string) => Promise<any>} p.ask one request to the helper and its answer
 * @param {(record: Record<string, unknown>) => void} p.record
 * @param {() => 'last' | 'now' | undefined} p.over
 * @param {boolean} [p.keepBehind]
 * @param {(ms: number) => Promise<unknown>} p.sleep
 * @param {() => number} [p.now]
 */
export async function followWindows({ ask, record: write, over, keepBehind = false, sleep, now = Date.now }) {
  // Asked again here: it can have turned to 'now' during a look.
  const record = (entry) => {
    if (over() !== 'now') write(entry);
  };
  let state = { count: 0, windows: new Map() };
  let watching = false;
  let seenAt = now();
  try {
    for (let ending = over(); ending !== 'now'; ending = over()) {
      const { processes, windows } = await ask('look');
      const at = now();
      if (!watching) record({ event: 'watching', keepBehind });
      watching = true;
      if (processes > 0) seenAt = at;
      else if (at - seenAt > GONE_MS) return record({ event: 'editorGone' });
      const change = windowChanges(state, windows, { keepBehind, at });
      state = change.state;
      change.events.forEach(record);
      if (ending === 'last') return record({ event: windows.length > 0 ? 'watched' : 'editorGone' });
      if (over() === 'last') continue;
      for (const a of change.actions) {
        const { ok } = await ask(`${a.verb} ${a.h}`);
        if (a.first) record({ event: 'sentBehind', window: a.window, ok });
      }
      await sleep(LOOK_MS);
    }
  } catch {
    // The driver closes the helper when it stops the watch, also in the middle of a request: then nothing is recorded.
    record({ event: 'watchFailed' });
  }
}

/**
 * Minimizes the windows of the profile's editor, or brings them back behind the others, and waits until they are.
 * Returns how many there are. Throws when there is none, when Windows refused one, or when one did not follow.
 *
 * @param {object} p
 * @param {(line: string) => Promise<any>} p.ask one request to the helper and its answer
 * @param {boolean} p.minimized
 * @param {(ms: number) => Promise<unknown>} p.sleep
 */
export async function setMinimized({ ask, minimized, sleep }) {
  const { windows } = await ask('look');
  if (windows.length === 0) throw new Error('the editor has no window');
  for (const { h } of windows) {
    if (!(await ask(`${minimized ? 'minimize' : 'restore'} ${h}`)).ok) throw new Error('Windows refused the request');
  }
  for (let waited = 0; waited <= SETTLE_MS; waited += SETTLE_LOOK_MS) {
    const now = (await ask('look')).windows;
    if (now.length > 0 && now.every((w) => w.minimized === minimized)) return now.length;
    await sleep(SETTLE_LOOK_MS);
  }
  throw new Error(`a window is still ${minimized ? 'not ' : ''}minimized`);
}

/**
 * Whether the run's window may be minimized: a watch with `keepBehind` would bring it back within two seconds. The launch says
 * so itself (`launched`): the watch records nothing before its first look.
 */
export function mayMinimize(entries) {
  return !entries.some((e) => e.type === WINDOW_RECORD && ['launched', 'watching'].includes(e.event) && e.keepBehind === true);
}

/**
 * Waits until the queue passed its `mark` step with this label. False when it did not within `limitMs`, or when the
 * queue ended without it.
 *
 * @param {object} p
 * @param {() => Array<Record<string, unknown>>} p.entries the run's log as it is now
 * @param {string} p.label
 * @param {number} p.limitMs
 * @param {(ms: number) => Promise<unknown>} p.sleep
 * @param {() => number} [p.now]
 */
export async function markReached({ entries, label, limitMs, sleep, now = Date.now }) {
  for (const startedAt = now(); ; await sleep(MARK_LOOK_MS)) {
    const log = entries();
    if (log.some((e) => e.type === 'step' && e.step === 'mark' && e.ok === true && e.label === label)) return true;
    if (log.some((e) => e.type === 'queueDone' || e.type === 'queueInvalid') || now() - startedAt >= limitMs) return false;
  }
}

/**
 * The label of `--after-mark`. The harness's log writes 32 or more letters, digits, `_` and `-` as `[redacted]` (dev-log.ts),
 * so the wait for such a mark would only end at its limit.
 */
export function markLabel(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(value)) throw new Error('--after-mark: the label of a mark step');
  if (/^[A-Za-z0-9_-]{32,}$/.test(value)) throw new Error('--after-mark: the log hides a label of 32 or more letters, digits, _ and -; use a shorter one');
  return value;
}

/** `--max-min` in milliseconds. Anything but a number above 0 is an error: a wait for NaN never ends. */
export function minutes(value, fallback) {
  const given = Number(value ?? fallback);
  if (value === '' || !Number.isFinite(given) || given <= 0) throw new Error('--max-min: a number above 0');
  return given * 60_000;
}

/** Tells whether `queueFile` is still the one written for this launch: every launch writes it anew, also with the same text. */
export function sameLaunch(queueFile) {
  const written = () => statSync(queueFile, { throwIfNoEntry: false })?.mtimeMs;
  const before = written();
  return () => before !== undefined && written() === before;
}

/** The Windows helper for one profile: a line in, a JSON line out. It ends when its input does, so also with this process. */
export function windowHelper(userDataDir) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-UserDataDir', userDataDir], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  child.stdin.on('error', () => undefined); // it ended: the next answer is an error
  const ended = new Promise((resolve) => {
    child.on('error', () => resolve(undefined));
    child.on('exit', resolve);
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (line) => {
    child.stdin.write(`${line}\n`);
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('the window helper does not answer')), ANSWER_MS);
    });
    const { value, done } = await Promise.race([lines.next(), late]).finally(() => clearTimeout(timer));
    if (done) throw new Error('the window helper ended');
    return JSON.parse(value);
  };
  const close = () => {
    child.stdin.end();
    // One that hangs in a Windows query would keep the driver from ending.
    setTimeout(() => child.kill(), CLOSE_MS).unref();
  };
  return { ask, ended, close };
}
