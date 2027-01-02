#!/usr/bin/env node
// M15 (plan docs/superpowers/plans/2026-12-26-m15-linux-arm64.md Task 5): arm64 dev containers in the real editors on an
// x64 PC, E2–E4 of the design's chapter 7. The containers run by command emulation, and every report has to say so.
// The editor itself is driven by m3b.mjs.
//
//   node scripts/e2e/m15-editor.mjs setup E2|E3 [--proxy <URL>]   profile, clone, and the two volumes of this run
//   node scripts/e2e/m15-editor.mjs run E2|E3                     the queue; then E2 or E3, and E4 for that editor
//   node scripts/e2e/m15-editor.mjs clean E2|E3                   what setup made, and the container of the clone
//
// Needs the server (onprem.mjs up), the dev VSIX, the built crypto package, and the arm64 image (arm64vm.mjs images).
//
// The requester's editor volumes are only ever mounted read-only, to compare their file lists. The product names its
// arm64 volumes itself, so they cannot have a measuring name: setup stops when one exists, and makes them with this
// run's label, by which clean finds them. The clone is encrypted here instead of imported: an import's first session
// starts the product's own image tag, and would build it.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { commitRepo, docker, lines, projectKeys, readAccounts } from './m3a.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const OUT_DIR = join(tmpdir(), 'sbuild-e2e');
const RECORDS = join(OUT_DIR, 'm15');
/** What an M4 measurement keeps beside ours. `m3b cleanup` removes all of it, whatever it is asked to clean. */
export const m4Traces = (exists = existsSync) => ['m4-clones.json', 'bare', 'm4-marker', 'm4-seed'].map((name) => join(OUT_DIR, 'm3b', name)).filter((path) => exists(path));
const PROJECT = 'SchrodingerBuild';
const RUN_LABEL = 'sbuild.e2e.run';
/** m3b.mjs reads the volumes with the same image. */
const SCAN_IMAGE = 'python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);

/**
 * `without`: built-in extensions of the editor turned off for the case. Cursor loads its two agent extensions (16 MB) as
 * the container's extension host starts. Emulated, that blocks the host for about 16 s, and sbuild-ui stops waiting for
 * its own extension before it runs. The product's times stay as they are (design A4), so the measurement is lighter.
 */
export const CASES = {
  E2: { editor: 'cursor', lang: 'rust', queue: 'queue-rust.json', without: ['anysphere.cursor-agent-exec', 'anysphere.cursor-agent-host'] },
  E3: { editor: 'code', lang: 'csharp', queue: 'queue-csharp.json', without: [] },
};
export const conditions = ({ without }) => `emulated${without.length > 0 ? `, without ${without.join(' ')}` : ''}`;
export const testImage = (lang) => `sbuild-e2e-m15-${lang}:arm64`;
export const ARM64_VOLUMES = Object.fromEntries(['cursor', 'code'].map((kind) => [kind, { bin: `sbuild-${kind}-bin-arm64`, ext: `sbuild-${kind}-ext-arm64` }]));
export const REQUESTER_VOLUMES = ['sbuild-code-bin', 'sbuild-code-ext', 'sbuild-cursor-bin', 'sbuild-cursor-ext'];

const FILES = {
  // No dependencies: what is measured is the editor, and cargo under emulation is slow.
  rust: {
    'Cargo.toml': '[package]\nname = "m15"\nversion = "0.1.0"\nedition = "2021"\n',
    'src/main.rs': 'fn helper() -> i32 {\n    42\n}\n\nfn main() {\n    let answer = helper();\n    println!("{answer}");\n}\n',
  },
  csharp: {
    'App.csproj':
      '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n',
    'Program.cs': 'int answer = 42;\nSystem.Console.WriteLine(answer);\n',
  },
};

/** The clone's files as plaintext. */
export const filesOf = (lang) => ({ ...FILES[lang], 'schrodinger.yml': `devImage: ${testImage(lang)}\n` });

/** Judges one `docker container inspect` object of the session: the image by ID, and E4's volumes. */
export function containerVerdict(inspect, { imageId, editor }) {
  const volumes = (inspect.Mounts ?? []).filter((m) => m.Type === 'volume').map((m) => m.Name).sort();
  const wanted = Object.values(ARM64_VOLUMES[editor]).sort();
  const image = inspect.Image === imageId;
  const ok = image && volumes.length === wanted.length && volumes.every((name, i) => name === wanted[i]);
  return { ok, note: `${image ? 'the test image' : 'ANOTHER IMAGE'}, volumes ${volumes.join(' ') || 'none'}` };
}

/** Whether a volume (`docker volume inspect`) was made by this run's setup. */
export const ownVolume = (inspect, runId) => typeof runId === 'string' && inspect?.Labels?.project === PROJECT && inspect.Labels[RUN_LABEL] === runId;

/** The names whose file list differs; a name one side lacks is different. */
export const changedVolumes = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]).sort();

/** The ids of the notices in a launch's log (JSON lines; the last one may be cut off). */
export function noticesOf(log) {
  const ids = log.split('\n').flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry.type === 'prompt' && entry.kind === 'message' ? [entry.id] : [];
    } catch {
      return [];
    }
  });
  return [...new Set(ids)];
}

/** The longest a queue waits for the editor to come back after its session ended, and a minute. */
export const SESSION_GONE_MS = 11 * 60_000;

/**
 * Tells, from looks at whether the session's container is there, when it has been gone for longer than `graceMs`.
 * `undefined`: docker did not answer, which says nothing.
 */
export function sessionWatch(graceMs) {
  let seen = false;
  let goneSince;
  return (there, now) => {
    if (there === undefined) return false;
    if (there) {
      seen = true;
      goneSince = undefined;
    } else if (seen) goneSince ??= now;
    return goneSince !== undefined && now - goneSince > graceMs;
  };
}

/** The server takes a time step once, and the editor does not know the harness's logins: how long until the next step. */
export const untilNextStep = (now) => 30_000 - (now % 30_000) + 1_000;

/** One bad container is enough: the verdicts are of every container of the clone, also one an earlier run left. */
export const sessionVerdict = (verdicts) => verdicts.find((v) => !v.ok) ?? verdicts.at(-1);

/** The one edit a queue makes and lets the editor save. */
export function savedEdit(queue) {
  const edits = queue.steps.filter((s) => s.step === 'editUnsaved');
  if (edits.length !== 1) throw new Error(`the queue must have one editUnsaved step, not ${edits.length}`);
  return { path: edits[0].path, content: edits[0].content };
}

/** Whether the clone's file (`undefined`: missing) is the edit, encrypted. `open` decrypts and throws on other bytes. */
export function editVerdict(bytes, edit, open) {
  if (bytes === undefined) return { ok: false, note: 'the edited file is not in the clone' };
  if (bytes.includes(edit.content)) return { ok: false, note: 'PLAINTEXT in the clone' };
  try {
    const same = open(bytes).equals(Buffer.from(edit.content, 'utf8'));
    return { ok: same, note: same ? 'the saved edit is ciphertext in the clone' : 'the clone holds another text than the edit' };
  } catch {
    return { ok: false, note: "the clone's file does not decrypt" };
  }
}

// `c`: the crypto package. `keys`: { projectId, version, key }.
export const seal = (c, keys, relPath, text) => c.encryptFile({ key: keys.key, projectId: keys.projectId, dekVersion: keys.version, relPath, plaintext: Buffer.from(text, 'utf8') });
export const unseal = (c, keys, relPath, data) => c.decryptFile({ data, relPath, getKey: (projectId, version) => (projectId === keys.projectId && version === keys.version ? keys.key : undefined) }).plaintext;

// ---- docker, git, m3b -----------------------------------------------------------------------------

const nameOf = (id) => `m15${id.toLowerCase()}`;
const cloneDir = (id) => join(OUT_DIR, 'm3b', 'clones', nameOf(id));
const profileDir = (id, part) => join(OUT_DIR, 'profiles', `${nameOf(id)}-${part}`);
const recordFile = (id) => join(RECORDS, `${id}.json`);
const volumeInspect = async (name) => JSON.parse(await docker('volume', 'inspect', name))[0];
const volumeNames = async () => lines(await docker('volume', 'ls', '-q'));

/** `<files> <hash of their paths and sizes>`, or `absent`: a mount would make a volume that is not there. */
async function volumeList(name, names) {
  if (!names.includes(name)) return 'absent';
  const script = "find /v \\( -type f -o -type l \\) -printf '%y %s %P\\n' | LC_ALL=C sort | tee /tmp/l | sha256sum | cut -d' ' -f1; wc -l < /tmp/l";
  const [hash, count] = lines(
    await docker('run', '--rm', '--label', `project=${PROJECT}`, '--network', 'none', '--mount', `type=volume,source=${name},target=/v,readonly`, SCAN_IMAGE, 'sh', '-c', script),
  );
  return `${count.trim()} ${hash}`;
}

async function requesterVolumes() {
  const names = await volumeNames();
  return Object.fromEntries(await Promise.all(REQUESTER_VOLUMES.map(async (name) => [name, await volumeList(name, names)])));
}

async function imageId(lang) {
  const [id, arch] = (await docker('image', 'inspect', '--format', '{{.Id}} {{.Architecture}}', testImage(lang)).catch(() => '')).split(' ');
  if (arch !== 'arm64') throw new Error(`no arm64 image ${testImage(lang)}: run arm64vm.mjs images ${lang} first`);
  return id;
}

const m3bProcess = (args, options = {}) => spawn(process.execPath, [join(HERE, 'm3b.mjs'), ...args], { stdio: 'inherit', windowsHide: true, ...options });
const exitOf = (child) =>
  new Promise((done, failed) => {
    child.on('error', failed);
    child.on('close', (code) => done(code ?? 1));
  });
const m3b = (args, options) => exitOf(m3bProcess(args, options));

const crypto = () => import(pathToFileURL(join(ROOT, 'packages', 'crypto', 'dist', 'index.js')).href);

/** Runs `use` with the project's keys, which are wiped afterwards. */
async function withKeys(use) {
  const accounts = readAccounts();
  const keys = await projectKeys(accounts);
  try {
    return await use({ ...keys, projectId: accounts.projectId }, await crypto());
  } finally {
    keys.key.fill(0);
    keys.nameKey.fill(0);
  }
}

const inClone = (id, encrypted) => join(cloneDir(id), ...encrypted.split('/'));

async function readRecord(id) {
  if (!existsSync(recordFile(id))) throw new Error(`${id} is not set up`);
  return JSON.parse(await readFile(recordFile(id), 'utf8'));
}

// ---- commands -------------------------------------------------------------------------------------

async function setup(id, { proxy }) {
  const { editor, lang } = CASES[id];
  if (existsSync(recordFile(id)) || existsSync(cloneDir(id))) throw new Error(`${id} is set up already: run clean ${id} first`);
  await imageId(lang);
  const wanted = Object.values(ARM64_VOLUMES[editor]);
  const there = (await volumeNames()).filter((name) => wanted.includes(name));
  if (there.length > 0) throw new Error(`${there.join(' ')} exist already and are not this run's: not touched, nothing measured`);
  const before = await requesterVolumes();
  const runId = randomBytes(8).toString('hex');
  await mkdir(RECORDS, { recursive: true });
  // Written before anything is made, so clean knows the run whatever fails next.
  await writeFile(recordFile(id), JSON.stringify({ runId, before }));
  for (const name of wanted) {
    await docker('volume', 'create', '--label', `project=${PROJECT}`, '--label', `${RUN_LABEL}=${runId}`, name);
    // `volume create` also succeeds on one that someone made meanwhile.
    if (!ownVolume(await volumeInspect(name), runId)) throw new Error(`${name} was made by someone else meanwhile: not touched`);
  }
  const files = filesOf(lang);
  await withKeys(async (keys, c) => {
    for (const [relPath, text] of Object.entries(files)) {
      const path = inClone(id, c.encryptPath(keys.nameKey, relPath));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, seal(c, keys, relPath, text));
    }
  });
  await commitRepo(cloneDir(id), 'main', Object.keys(files).length);
  const code = await m3b(['prepare', '--editor', editor, '--profile', nameOf(id), ...(proxy === undefined ? [] : ['--proxy', proxy])]);
  if (code !== 0) throw new Error(`m3b prepare exited ${code}`);
  say(`${id} is ready; the requester's volumes: ${Object.entries(before).map(([name, list]) => `${name} ${list.split(' ')[0]}`).join(', ')}`);
  return 0;
}

/** Cursor asks whether to trust each publisher whose extension goes into the new, empty volume: at most two here. */
function answerTrust(id) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'm3b', 'uia-trust.ps1'), '-UserDataDir', profileDir(id, 'ud'), '-Actions', 'trust,trust', '-TimeoutSec', '3600'];
  return spawn('powershell', args, { stdio: 'inherit', windowsHide: true });
}

/** The running containers of the clone, by ID; undefined when docker does not answer in time. */
async function cloneContainers(id) {
  const ask = async (...args) => (await promisify(execFile)('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
  try {
    const ids = lines(await ask('ps', '-q', '--no-trunc', '--filter', 'label=io.sbuild.clone'));
    if (ids.length === 0) return [];
    return JSON.parse(await ask('container', 'inspect', ...ids)).filter((c) =>
      c.Mounts?.find((m) => m.Destination === '/repo')?.Source.replaceAll('\\', '/').toLowerCase().endsWith(`/m3b/clones/${nameOf(id)}`),
    );
  } catch {
    return undefined;
  }
}

/**
 * Judges the session's container once it runs, and watches it to the end. Another image or volume, or a session that
 * ended before the queue, ends the editor: the queue would wait for its window until its own timeout.
 */
async function watchContainer(id, expected, over) {
  const gone = sessionWatch(SESSION_GONE_MS);
  const verdicts = new Map();
  let verdict;
  while (!over()) {
    const containers = await cloneContainers(id);
    for (const c of containers ?? []) verdicts.set(c.Id, containerVerdict(c, expected));
    verdict = sessionVerdict([...verdicts.values()]);
    const ended = gone(containers && containers.length > 0, Date.now());
    if (ended || verdict?.ok === false) {
      await m3b(['kill-editor', '--profile', nameOf(id)], { timeout: 120_000 });
      return { ...verdict, ended };
    }
    await sleep(2_000);
  }
  return verdict ?? { ok: false, note: 'no container of the clone was seen' };
}

const cloneEdit = (id, edit) =>
  withKeys(async (keys, c) => {
    const bytes = await readFile(inClone(id, c.encryptPath(keys.nameKey, edit.path))).catch(() => undefined);
    return editVerdict(bytes, edit, (data) => unseal(c, keys, edit.path, data));
  });

async function run(id) {
  const { editor, lang, queue, without } = CASES[id];
  const record = await readRecord(id);
  const expected = { imageId: await imageId(lang), editor };
  const queueFile = join(HERE, 'm15', queue);
  const edit = savedEdit(JSON.parse(await readFile(queueFile, 'utf8')));
  // A clone an earlier run finished with would pass without this one.
  if (record.saved) throw new Error(`${id} ran already: clean and setup again`);
  await sleep(untilNextStep(Date.now()));
  const trust = editor === 'cursor' ? answerTrust(id) : undefined;
  let over = false;
  const t0 = Date.now();
  const launcher = m3bProcess(['launch', '--profile', nameOf(id), '--queue', queueFile, '--clone', cloneDir(id), '--timeout-min', '120', ...(editor === 'cursor' ? ['--a11y'] : []), ...without.flatMap((e) => ['--without', e])]);
  const launched = exitOf(launcher).finally(() => {
    over = true;
    trust?.kill();
  });
  const container = await watchContainer(id, expected, () => over);
  // m3b waits for the queue of an editor that is gone: its own end is of no use then.
  const stopped = !over;
  if (stopped) launcher.kill();
  const code = await launched;
  const seconds = Math.round((Date.now() - t0) / 1000);
  // The same the other way round: the editor's login is not in the harness's list, and a session can end within its step.
  await sleep(untilNextStep(Date.now()));
  const saved = await cloneEdit(id, edit);
  if (saved.ok) await writeFile(recordFile(id), JSON.stringify({ ...record, saved: true }));
  const changed = changedVolumes(record.before, await requesterVolumes());
  const passed = code === 0 && !stopped && container.ok && saved.ok;
  const alone = container.ok && changed.length === 0;
  const notices = noticesOf(await readFile(join(OUT_DIR, 'm3b', `${nameOf(id)}.jsonl`), 'utf8').catch(() => ''));
  say(`${id}: ${passed ? 'PASS' : 'FAIL'} ${conditions(CASES[id])}, ${container.ended ? 'the session ended before the queue' : stopped ? 'the editor was stopped' : `queue exit ${code}`}, ${container.note}; ${saved.note}; notices: ${notices.join(' ') || 'none'} (${seconds}s)`);
  say(`E4-${editor}: ${alone ? 'PASS' : 'FAIL'} ${container.note}; the requester's volumes ${changed.length === 0 ? 'are as before' : `CHANGED: ${changed.join(' ')}`}`);
  return passed && alone ? 0 : 1;
}

async function clean(id) {
  const { runId } = await readRecord(id);
  const m4 = m4Traces();
  if (m4.length > 0) throw new Error(`an M4 measurement keeps ${m4.join(' ')}, which m3b cleanup would remove too: nothing removed`);
  // The profile, the clone, and the clone's container first: it uses the volumes.
  const code = await m3b(['cleanup', '--profile', nameOf(id), '--clone-name', nameOf(id)]);
  if (code !== 0) throw new Error(`m3b cleanup exited ${code}; the volumes stay`);
  // m3b only says so. The record stays with what is left, or neither setup nor clean would take the case again.
  const left = [cloneDir(id), profileDir(id, 'ud'), profileDir(id, 'ext')].filter((dir) => existsSync(dir));
  if (left.length > 0) throw new Error(`still there, something uses it: ${left.join(' ')}; the volumes stay, run clean ${id} again`);
  const names = await volumeNames();
  for (const name of Object.values(ARM64_VOLUMES[CASES[id].editor]).filter((n) => names.includes(n))) {
    if (!ownVolume(await volumeInspect(name), runId)) {
      say(`${name} is not of this run: not removed`);
      continue;
    }
    // Docker refuses while any container, also a stopped one, uses it.
    await docker('volume', 'rm', name);
    say(`removed ${name}`);
  }
  await rm(recordFile(id), { force: true });
  return 0;
}

const COMMANDS = { setup, run, clean };

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { proxy: { type: 'string' } } });
    const [command, id, ...rest] = positionals;
    if (!Object.hasOwn(COMMANDS, command ?? '') || !Object.hasOwn(CASES, id ?? '') || rest.length > 0) throw new TypeError('usage: m15-editor.mjs setup|run|clean E2|E3 [--proxy <URL>]');
    process.exitCode = await COMMANDS[command](id, values);
  } catch (err) {
    console.error(`m15-editor: ${err.message}`);
    process.exitCode = 2;
  }
}
