#!/usr/bin/env node
// M3-B measurement driver (plan docs/superpowers/plans/2026-11-28-m3b-dev-loop.md Task 9, design 7): isolated editor
// profiles, queue launches, and the checks a queue cannot make from inside the editor (B5 container removal times,
// B7 peak memory, B11 whether the clone was reopened).
//
//   node scripts/e2e/m3b.mjs prepare --editor cursor|code --profile <name> [--proxy <url>] [--local-port-host <value>]
//   node scripts/e2e/m3b.mjs clone --name <name>                 an empty git repository for a new protected clone
//   node scripts/e2e/m3b.mjs launch --profile <name> --queue <template> --clone <path> [--a11y] [--no-wait] [--timeout-min <n>] [--since-min <n>] [--ext-volume sbuild-e2e-ext-<n>]
//   node scripts/e2e/m3b.mjs watch-container (--clone-id <id> | --clone <path>) --out <file> [--max-min <n>]
//   node scripts/e2e/m3b.mjs agent-host-watch (--clone-id <id> | --clone <path>) --out <file> [--min-sec <n>] [--max-min <n>] [--no-agent-host]
//   node scripts/e2e/m3b.mjs kill-editor --profile <name>
//   node scripts/e2e/m3b.mjs close-editor --profile <name>          WM_CLOSE, so the editor flushes its state (B3)
//   node scripts/e2e/m3b.mjs window --profile <name> --clone <path>
//   node scripts/e2e/m3b.mjs b11-control [--timeout-min <n>]        Docker and VS Code; a plain folder, no server
//   node scripts/e2e/m3b.mjs bare --name <name>                  M4: a bare repository, and the M4 seed on first use
//   node scripts/e2e/m3b.mjs clone-from --name <name> --from <bare name>   M4: a clone whose origin is that bare repository
//   node scripts/e2e/m3b.mjs worktree --clone-name <name> --name <name>    M4: a git worktree of an M4 clone
//   node scripts/e2e/m3b.mjs cleanup [--profile <name>] [--clone-name <name>]   also every M4 worktree, clone, bare repository, marker and seed
//
// node:sqlite (Cursor's glass switch, `prepare`) needs --experimental-sqlite before Node 22.13: the driver starts
// itself again with the flag. Output is counts, booleans, times and digests. Window titles are not printed: a
// container window's title carries the open file's plaintext name.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { LANGUAGES } from '../lib/languages.mjs';
import { agentHostVerdict, endWatchShortfalls } from './m3b-log.mjs';
import { processRoots } from './m3b-procs.mjs';
import { pinnedVersion, render } from './m3b-render.mjs';

const [MAJOR, MINOR] = process.versions.node.split('.').map(Number);
if (MAJOR < 22 || (MAJOR === 22 && MINOR < 5)) {
  console.error('m3b: Node 22.5 or later is needed (node:sqlite)');
  process.exit(1);
}
if (MAJOR === 22 && MINOR < 13 && !process.execArgv.includes('--experimental-sqlite')) {
  const again = spawnSync(process.execPath, ['--experimental-sqlite', ...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(again.status ?? 1);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = join(tmpdir(), 'sbuild-e2e');
const WORK = join(OUT_DIR, 'm3b');
const PROFILES = join(OUT_DIR, 'profiles');
const ACCOUNTS_FILE = join(OUT_DIR, 'accounts.json');
const VSIX = join(ROOT, 'packages', 'ext-ui', 'dist', 'sbuild-ui-dev.vsix');
const TEMPLATES = join(ROOT, 'scripts', 'e2e', 'm3b');
const FIXTURES = join(ROOT, 'scripts', 'e2e', 'fixtures', 'm3b');
// M4 (plan docs/superpowers/plans/2026-12-05-m4-git-diff-merge.md Task 8): clones with a shared remote, and E6's markers.
const CLONES = join(WORK, 'clones');
const BARE = join(WORK, 'bare');
const M4_FIXTURE = join(ROOT, 'scripts', 'e2e', 'fixtures', 'm4');
/** M9: the history measurement's example (plan 2026-12-16 Task 10). Its canaries derive from the M4 seed. */
const M9_FIXTURE = join(ROOT, 'scripts', 'e2e', 'fixtures', 'm9');
/** M10: the rename pairing measurement's example (plan 2026-12-16 Task 6). */
const M10_FIXTURE = join(ROOT, 'scripts', 'e2e', 'fixtures', 'm10');
const M13_FIXTURE = join(ROOT, 'scripts', 'e2e', 'fixtures', 'm13', 'cpp-target');
/** 64 hex digits; the harness derives the M4 canaries from it. Every launch of one measurement renders the same one. */
const M4_SEED = join(WORK, 'm4-seed');
/** Where E6's planted commands leave files: the harness's log folder (WORK) + `m4-marker`. */
const M4_MARKER = join(WORK, 'm4-marker');
/** The clones and worktrees `clone-from` and `worktree` made, for `cleanup`. */
const M4_REGISTRY = join(WORK, 'm4-clones.json');
const SEED = /^[0-9a-f]{64}$/;
const PINS = join(ROOT, 'packages', 'ext-ui', 'pinned-resources.json');
const EDITORS = {
  cursor: {
    exe: process.env.SBUILD_E2E_CURSOR ?? 'C:\\cursor\\Cursor.exe',
    cli: process.env.SBUILD_E2E_CURSOR_CLI ?? 'C:\\cursor\\resources\\app\\bin\\cursor.cmd',
    containers: 'anysphere.remote-containers',
  },
  code: {
    exe: process.env.SBUILD_E2E_CODE ?? 'C:\\Microsoft VS Code\\Code.exe',
    cli: process.env.SBUILD_E2E_CODE_CLI ?? 'C:\\Microsoft VS Code\\bin\\code.cmd',
    containers: 'ms-vscode-remote.remote-containers',
  },
};
/** For reading sbuild volumes in the B3 scan: the python dev image's base, already pulled for the dev image. */
const SCAN_IMAGE = 'python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64';
/** M3-B spike S5/S6: with this key in the global state DB, a new Cursor profile does not switch to the Agents window. */
const GLASS_KEY = 'cursor.glassDefaultOnLogin.handledAtMs';
/**
 * Dev Containers 0.486.0 asks once per profile, in a modal, before it attaches to a container, and keeps the answer in
 * its global state under this key. A new profile carries the answer a person gives with "Got It" (M4 Task 9).
 */
const ATTACH_CONFIRMED = { extension: 'ms-vscode-remote.remote-containers', key: 'userConfirmedAttachToContainerRequiresTrust' };
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (line) => console.log(`${new Date().toISOString()} ${line}`);
const sha12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);

function fail(message) {
  console.error(`m3b: ${message}`);
  process.exit(1);
}

function profile(name) {
  if (typeof name !== 'string' || !NAME.test(name)) fail('--profile: lowercase letters, digits and -');
  return { name, ud: join(PROFILES, `${name}-ud`), ext: join(PROFILES, `${name}-ext`), meta: join(PROFILES, `${name}.json`) };
}

function readMeta(p) {
  if (!existsSync(p.meta)) fail(`no profile ${p.name}; run prepare first`);
  const meta = JSON.parse(readFileSync(p.meta, 'utf8'));
  if (!(meta.editor in EDITORS)) fail(`profile ${p.name}: unknown editor`);
  return meta;
}

/** A `.cmd` wrapper through cmd.exe, every argument quoted (none of ours holds a quote). */
function cli(editor, p, args) {
  const line = [editor.cli, '--user-data-dir', p.ud, '--extensions-dir', p.ext, ...args].map((a) => `"${a}"`).join(' ');
  return new Promise((resolveExit) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => resolveExit(-1));
    child.on('close', (code) => resolveExit(code ?? -1));
  });
}

/** Writes one row of the profile's global state DB, making the editor's table when the new profile has no DB yet. */
async function putGlobalState(ud, key, value) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(ud, 'User', 'globalStorage', 'state.vscdb'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(key, value);
  } finally {
    db.close();
  }
}

async function noGlass(ud) {
  await putGlobalState(ud, GLASS_KEY, String(Date.now()));
  const storage = join(ud, 'User', 'globalStorage', 'storage.json');
  if (!existsSync(storage)) return 0;
  const state = JSON.parse(readFileSync(storage, 'utf8'));
  const windows = [state.windowsState?.lastActiveWindow, ...(state.windowsState?.openedWindows ?? [])];
  // A window without uiState has no saved glass mode to clear, and the key above stops the login default; a uiState
  // made up here would also hold no window bounds for Cursor to restore.
  let changed = 0;
  for (const w of windows) {
    if (w?.uiState !== undefined && typeof w.uiState === 'object') {
      w.uiState.glassMode = false;
      changed += 1;
    }
  }
  writeFileSync(storage, JSON.stringify(state));
  return changed;
}

async function prepare(o) {
  const editor = EDITORS[o.editor] ?? fail('--editor cursor|code');
  const p = profile(o.profile);
  if (existsSync(p.ud) || existsSync(p.ext) || existsSync(p.meta)) fail(`profile ${p.name} exists; run cleanup first`);
  if (!existsSync(VSIX)) fail('no dev VSIX; run pnpm --filter sbuild-ui package:dev');
  await mkdir(join(p.ud, 'User', 'globalStorage'), { recursive: true });
  await mkdir(p.ext, { recursive: true });
  // VS Code 1.148 opens an experimental onboarding modal ("Sign in to use GitHub Copilot") in a new profile. With it
  // the first container window did not resolve in 9 minutes; with it off the same queue went on (2026-11-29).
  const settings = { 'update.mode': 'none', 'workbench.welcomePage.experimentalOnboarding': false };
  if (o.proxy !== undefined) settings['sbuild.containerProxy'] = o.proxy;
  if (o['local-port-host'] !== undefined) settings['remote.localPortHost'] = o['local-port-host'];
  writeFileSync(join(p.ud, 'User', 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  if (o.editor === 'cursor') say(`glass switch blocked (storage windows changed: ${await noGlass(p.ud)})`);
  if (o.editor === 'code') {
    // An extension's global state is one JSON row under its id.
    await putGlobalState(p.ud, ATTACH_CONFIRMED.extension, JSON.stringify({ [ATTACH_CONFIRMED.key]: true }));
    say('Dev Containers attach warning answered for the profile');
  }
  for (const [label, ext] of [['sbuild-ui-dev.vsix', VSIX], [editor.containers, editor.containers]]) {
    const code = await cli(editor, p, ['--install-extension', ext, '--force']);
    say(`install ${label}: exit ${code}`);
    if (code !== 0) fail('extension install failed');
  }
  writeFileSync(p.meta, JSON.stringify({ editor: o.editor, createdAt: new Date().toISOString(), proxy: o.proxy !== undefined, localPortHost: o['local-port-host'] ?? null }));
  say(`profile ${p.name} ready (${o.editor})`);
}

async function clone(o) {
  if (typeof o.name !== 'string' || !NAME.test(o.name)) fail('--name: lowercase letters, digits and -');
  const dir = join(WORK, 'clones', o.name);
  if (existsSync(dir)) fail(`clone ${o.name} exists`);
  await mkdir(dir, { recursive: true });
  await run('git', ['init', '-q', '-b', 'main', dir]);
  console.log(dir);
}

// ---- M4 ----------------------------------------------------------------------------------------

function m4Name(value, flag, what) {
  if (typeof value !== 'string') fail(`${flag} <${what}>`);
  if (!NAME.test(value)) fail(`${flag}: lowercase letters, digits and -`);
  return value;
}

function readRegistry() {
  if (!existsSync(M4_REGISTRY)) return { clones: [], worktrees: [] };
  const raw = JSON.parse(readFileSync(M4_REGISTRY, 'utf8'));
  return {
    clones: (raw.clones ?? []).filter((n) => NAME.test(n)),
    worktrees: (raw.worktrees ?? []).filter((w) => NAME.test(w?.name) && NAME.test(w?.of)),
  };
}

function register(update) {
  const reg = readRegistry();
  update(reg);
  writeFileSync(M4_REGISTRY, JSON.stringify(reg));
}

function readSeed() {
  const seed = existsSync(M4_SEED) ? readFileSync(M4_SEED, 'utf8').trim() : '';
  if (!SEED.test(seed)) fail('no M4 seed; run bare first');
  return seed;
}

async function bare(o) {
  const name = m4Name(o.name, '--name', 'name');
  const dir = join(BARE, `${name}.git`);
  if (existsSync(dir)) fail(`bare repository ${name} exists`);
  await mkdir(BARE, { recursive: true });
  await run('git', ['init', '--bare', '-q', '-b', 'main', dir]);
  if (!existsSync(M4_SEED)) writeFileSync(M4_SEED, randomBytes(32).toString('hex'));
  console.log(dir);
}

/**
 * Local settings that keep the measurement off the requester's global git config: a fixed identity (no real name or
 * e-mail in the commits), no signing, the default conflict style (E3's diff3 round sets its own), no rerere (a later
 * round would replay an earlier resolution) and a pull that may merge.
 */
const CLONE_CONFIG = [
  ['user.name', 'sbuild-e2e'],
  ['user.email', 'sbuild-e2e@example.invalid'],
  ['commit.gpgsign', 'false'],
  ['merge.conflictStyle', 'merge'],
  ['rerere.enabled', 'false'],
  ['pull.ff', 'true'],
];

async function cloneFrom(o) {
  const name = m4Name(o.name, '--name', 'name');
  const from = m4Name(o.from, '--from', 'bare name');
  const source = join(BARE, `${from}.git`);
  if (!existsSync(join(source, 'HEAD'))) fail(`no bare repository ${from}; run bare first`);
  const dir = join(CLONES, name);
  if (existsSync(dir)) fail(`clone ${name} exists`);
  await mkdir(CLONES, { recursive: true });
  register((reg) => reg.clones.includes(name) || reg.clones.push(name));
  await run('git', ['clone', '-q', source, dir], { windowsHide: true });
  for (const [key, value] of CLONE_CONFIG) await run('git', ['-C', dir, 'config', '--local', key, value], { windowsHide: true });
  // A clone of an empty repository: its first commit goes on main whatever init.defaultBranch says.
  const born = await run('git', ['-C', dir, 'rev-parse', '--verify', '-q', 'HEAD'], { windowsHide: true }).then(
    () => true,
    () => false,
  );
  if (!born) await run('git', ['-C', dir, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { windowsHide: true });
  console.log(dir);
}

async function worktree(o) {
  const of = m4Name(o['clone-name'], '--clone-name', 'clone name');
  const name = m4Name(o.name, '--name', 'worktree name');
  const main = join(CLONES, of);
  if (!existsSync(join(main, '.git'))) fail(`no clone ${of}; run clone-from first`);
  const dir = join(CLONES, name);
  if (existsSync(dir)) fail(`${name} exists`);
  register((reg) => reg.worktrees.some((w) => w.name === name) || reg.worktrees.push({ name, of }));
  await run('git', ['-C', main, 'worktree', 'add', '-q', dir], { windowsHide: true });
  console.log(dir);
}

const rmTree = (dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => undefined);

/** Every M4 worktree (through git first, so its clone forgets it), clone, bare repository, marker and the seed. */
async function cleanupM4() {
  const reg = readRegistry();
  for (const w of reg.worktrees) {
    const main = join(CLONES, w.of);
    const dir = join(CLONES, w.name);
    if (existsSync(join(main, '.git')) && existsSync(dir)) {
      await run('git', ['-C', main, 'worktree', 'remove', '--force', '--force', dir], { windowsHide: true }).catch(() => undefined);
    }
    await rmTree(dir);
  }
  for (const name of reg.clones) await rmTree(join(CLONES, name));
  for (const dir of [BARE, M4_MARKER]) await rmTree(dir);
  rmSync(M4_SEED, { force: true });
  const dirs = [...reg.worktrees.map((w) => join(CLONES, w.name)), ...reg.clones.map((n) => join(CLONES, n)), BARE, M4_MARKER];
  let left = 0;
  for (const dir of dirs) left += (await countFiles(dir)) + (existsSync(dir) ? 1 : 0);
  if (left === 0) rmSync(M4_REGISTRY, { force: true });
  say(`M4: ${reg.clones.length} clone(s), ${reg.worktrees.length} worktree(s); ${left} item(s) could not be removed`);
  return left;
}

/** The version sbuild-ui pins for a bundled file (B10 checks rust-analyzer and the C# fork against it). */
function pinned(name) {
  try {
    return pinnedVersion(JSON.parse(readFileSync(PINS, 'utf8')), name);
  } catch (err) {
    return fail(`${err instanceof Error ? err.message : String(err)} in ${PINS}`);
  }
}

/** Queue templates and their placeholders: m3b-render.mjs. The dev cache names are every `caches` of languages.json. */
function renderQueue(text, vars) {
  try {
    return render(text, vars, { templates: TEMPLATES, fixtures: FIXTURES, cacheNames: LANGUAGES.flatMap((l) => l.caches) });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

function readLog(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

/** Step names, indices and ok only; prompt ids (no values). */
/** Prints the run and returns what the exit code needs: the failed steps (continueOnFail ones too) and the prompts. */
function summarize(entries) {
  const steps = entries.filter((e) => e.type === 'step' && e.phase !== 'resumed');
  // A stop the window that resumed it judged as failed logs its failure there (phase resumed). The window that started
  // the stop can log the same failure if it outlives its wait, so a step is listed once (Grok review).
  const failed = [...new Set(entries.filter((e) => e.type === 'step' && e.ok === false).map((e) => `${e.index}:${e.step}`))];
  // An end watch passes when it counted the documents; they must also all turn to the reopen text later (M10 R10).
  failed.push(...endWatchShortfalls(entries).filter((f) => !failed.includes(f)));
  const prompts = [...new Set(entries.filter((e) => e.type === 'prompt').map((e) => e.id))];
  const done = entries.find((e) => e.type === 'queueDone');
  say(`steps ${steps.length}, failed ${failed.length}${failed.length > 0 ? ` (${failed.join(', ')})` : ''}`);
  say(`prompts: ${prompts.join(', ') || 'none'}`);
  if (done !== undefined) say(`queueDone ok=${done.ok} failedAt=${done.failedAt ?? '-'} window=${done.window}`);
  return { failed, prompts };
}

async function launch(o) {
  const p = profile(o.profile);
  const meta = readMeta(p);
  const editor = EDITORS[meta.editor];
  if ((await editorProcesses(p.ud)).length > 0) fail(`the editor of ${p.name} is running; a new launch would join it with the old environment`);
  // Cursor applies "glass default on login" again after the profile signs in, and its Agents window then replaces the
  // editor window a few seconds into the session (second Go session, 2026-11-28). Mark it handled before every launch;
  // the editor is not running, so it does not overwrite the files on exit.
  if (meta.editor === 'cursor') {
    say(`glass switch blocked (storage windows changed: ${await noGlass(p.ud)})`);
    // One that started meanwhile read the files before the change and writes its own back on exit (Grok re-review).
    if ((await editorProcesses(p.ud)).length > 0) fail(`an editor of ${p.name} started while the glass switch was blocked; close it and launch again`);
  }
  if (typeof o.clone !== 'string' || !existsSync(join(resolve(o.clone), '.git'))) fail('--clone must be a git repository');
  if (typeof o.queue !== 'string' || !existsSync(resolve(o.queue))) fail('--queue: a template file');
  const clonePath = resolve(o.clone);
  const accounts = existsSync(ACCOUNTS_FILE) ? JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8')) : {};
  const template = readFileSync(resolve(o.queue), 'utf8');
  const projectId = typeof accounts.projectId === 'string' && UUID.test(accounts.projectId) ? accounts.projectId : undefined;
  // Cursor Bugbot on PR #106: a placeholder made the harness refuse the queue, which then looked like "did not start".
  if (projectId === undefined && template.includes('{{projectId}}')) fail('no project ID in accounts.json; run node scripts/e2e/onprem.mjs up first');
  const queue = renderQueue(template, {
    clone: clonePath,
    repo: ROOT,
    work: WORK,
    projectId: projectId ?? 'no-project',
    startMs: Date.now(),
    // B3: only files changed since the measurement started (--since-min before this launch, default 4 h).
    sinceMs: Date.now() - Number(o['since-min'] ?? 240) * 60_000,
    appData: process.env.APPDATA ?? fail('no APPDATA'),
    localAppData: process.env.LOCALAPPDATA ?? fail('no LOCALAPPDATA'),
    temp: tmpdir(),
    editorKind: meta.editor,
    // B3 searches the extensions volume this launch mounts.
    extVolume: o['ext-volume'] ?? `sbuild-${meta.editor}-ext`,
    scanImage: SCAN_IMAGE,
    // B11: files the planted fsmonitor hook and folder-open task would create on the host (forward slashes for sh and cmd).
    markerGit: join(WORK, 'b11-git-marker').replaceAll('\\', '/'),
    markerTask: join(WORK, 'b11-task-marker').replaceAll('\\', '/'),
    // B10: Cursor's rust-analyzer and VS Code's C# fork must be the versions sbuild-ui pins.
    rustAnalyzerPin: pinned('rust-analyzer-linux-x64.vsix'),
    csharpPin: pinned('csharp-linux-x64.vsix'),
    m4Fixture: M4_FIXTURE,
    m9Fixture: M9_FIXTURE,
    m10Fixture: M10_FIXTURE,
    m13Fixture: M13_FIXTURE,
    ...(template.includes('{{m4Seed}}') ? { m4Seed: readSeed() } : {}),
  });
  // A template whose JSON the rendering broke (a value with a quote) fails here, not as `queueInvalid` in the editor.
  try {
    JSON.parse(queue);
  } catch {
    fail('the rendered queue is not JSON');
  }
  // A port a portCheck step uses must be free on this PC, or the check could reach another program (Grok review).
  for (const port of JSON.parse(queue).steps.filter((s) => s.step === 'portCheck').map((s) => s.port)) {
    if (await portInUse(port)) fail(`port ${port} is in use on this PC; portCheck would not reach the container`);
  }
  // Its own extensions volume, so the user's sbuild-<kind>-ext is neither filled nor emptied. Labelled, to be removed
  // by name afterwards (`docker volume rm`); an existing one is used as it is.
  if (o['ext-volume'] !== undefined) {
    if (!/^sbuild-e2e-ext-[a-z0-9][a-z0-9-]{0,31}$/.test(o['ext-volume'])) fail('--ext-volume: sbuild-e2e-ext-<lower case, digits, ->');
    await run('docker', ['volume', 'create', '--label', 'project=SchrodingerBuild', o['ext-volume']], { windowsHide: true });
  }
  await mkdir(WORK, { recursive: true });
  const queueFile = join(WORK, `${p.name}-queue.json`);
  const log = join(WORK, `${p.name}.jsonl`);
  writeFileSync(queueFile, queue);
  rmSync(log, { force: true });
  const args = ['--user-data-dir', p.ud, '--extensions-dir', p.ext, ...(o.a11y === true ? ['--force-renderer-accessibility'] : []), clonePath];
  const child = spawn(editor.exe, args, {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, SBUILD_DEV_SCRIPT: queueFile, SBUILD_DEV_LOG: log, ...(o['ext-volume'] === undefined ? {} : { SBUILD_DEV_EXT_VOLUME: o['ext-volume'] }) },
  });
  child.unref();
  say(`launched ${meta.editor} for ${p.name}; log ${log}`);
  if (o['no-wait'] === true) return;
  const deadline = Date.now() + Number(o['timeout-min'] ?? 60) * 60_000;
  // The harness logs its activation seconds after the window opens; none means the window never reached the clone.
  const startDeadline = Date.now() + Number(o['start-min'] ?? 10) * 60_000;
  while (Date.now() < deadline) {
    const entries = readLog(log);
    // The harness refused the queue and runs nothing: waiting for queueDone would last until the timeout.
    const invalid = entries.find((e) => e.type === 'queueInvalid');
    if (invalid !== undefined) fail(`the harness refused the queue (${invalid.error ?? '-'} at ${invalid.at ?? '-'}); the editor is still open`);
    if (entries.some((e) => e.type === 'queueDone')) {
      const { failed, prompts } = summarize(entries);
      // A notice the run must show (a refusal: B2, B8); a queue alone cannot see one shown in the other window.
      const missing = (o['expect-prompt'] ?? []).filter((id) => !prompts.includes(id));
      if (missing.length > 0) fail(`expected prompt(s) not shown: ${missing.join(', ')}`);
      // A failed step fails the launch, also with continueOnFail, so a script cannot mistake it for a pass (Grok review).
      if (failed.length > 0 && o['allow-failed'] !== true) {
        console.error(`m3b: ${failed.length} step(s) failed`);
        process.exit(3);
      }
      return;
    }
    if (entries.length === 0 && Date.now() > startDeadline) fail('the harness did not start; check the window with `window --clone`');
    await sleep(5_000);
  }
  summarize(readLog(log));
  fail('the queue did not finish in time');
}

function portInUse(port) {
  return new Promise((resolveUse) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (used) => {
      socket.destroy();
      resolveUse(used);
    };
    socket.setTimeout(2_000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** With `waitMs`, waits for a new clone's ID, which the import writes seconds after the launch. */
async function cloneIdOf(o, waitMs = 0) {
  if (typeof o['clone-id'] === 'string') {
    if (!UUID.test(o['clone-id'])) fail('--clone-id must be a UUID');
    return o['clone-id'].toLowerCase();
  }
  if (typeof o.clone !== 'string') fail('--clone-id or --clone');
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { stdout } = await run('git', ['-C', resolve(o.clone), 'config', '--local', 'sbuild.cloneId'], { windowsHide: true }).catch(() => ({ stdout: '' }));
    const id = stdout.trim();
    if (UUID.test(id)) return id.toLowerCase();
    if (Date.now() >= deadline) fail('the clone has no sbuild.cloneId yet');
    await sleep(250);
  }
}

async function containerIds(cloneId, { running = false } = {}) {
  try {
    const { stdout } = await run('docker', ['ps', running ? '-q' : '-aq', '--filter', `label=io.sbuild.clone=${cloneId}`], { windowsHide: true });
    return stdout.split(/\s+/).filter(Boolean);
  } catch {
    return undefined;
  }
}

const UNITS = { B: 1, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };

/** The used side of `docker stats` MemUsage ("1.2GiB / 15GiB"), in bytes. */
function memBytes(text) {
  const m = /^\s*([0-9.]+)\s*([A-Za-z]+)/.exec(text);
  const unit = m === null ? undefined : UNITS[m[2].toUpperCase()];
  return unit === undefined ? 0 : Math.round(Number(m[1]) * unit);
}

async function watchContainer(o) {
  const cloneId = await cloneIdOf(o);
  if (typeof o.out !== 'string') fail('--out <file>');
  const out = resolve(o.out);
  const maxMs = Number(o['max-min'] ?? 30) * 60_000;
  const start = Date.now();
  const line = (entry) => appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  line({ type: 'start', cloneId });
  let seenAt;
  let peak = 0;
  for (let i = 0; Date.now() - start < maxMs; i++) {
    const ids = await containerIds(cloneId);
    if (ids === undefined) line({ type: 'dockerFailed' });
    else if (ids.length > 0) {
      seenAt ??= Date.now();
      // Every third pass: `docker stats` takes about a second, and the removal time matters more.
      if (i % 3 === 0) {
        const { stdout } = await run('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}', ...ids], { windowsHide: true }).catch(() => ({ stdout: '' }));
        const used = stdout.split('\n').reduce((n, l) => n + memBytes(l), 0);
        if (used > peak) {
          peak = used;
          line({ type: 'peak', bytes: peak });
        }
      }
    } else if (seenAt !== undefined) {
      const gone = { type: 'gone', sinceStartMs: Date.now() - start, peakBytes: peak };
      line(gone);
      say(`container gone ${Math.round(gone.sinceStartMs / 1000)} s after the watch started; peak memory ${(peak / 1024 ** 3).toFixed(2)} GiB`);
      return;
    }
    await sleep(1_000);
  }
  line({ type: 'timeout', seen: seenAt !== undefined, peakBytes: peak });
  say(`no removal within ${maxMs / 60_000} min (container seen: ${seenAt !== undefined})`);
}

/**
 * Counts in the container, about ten times a second: VS Code's agent hosts, the credential folders they open, extension
 * hosts. Names only: no environment value is read out, and nothing is sent to a socket. It ends by itself.
 */
const AGENT_HOST_SAMPLES = [
  'end=$(($(date +%s) + $1))',
  'while t=$(date +%s%3N); [ "${t%???}" -lt "$end" ]; do',
  "  a=$(grep -lz '^VSCODE_ESM_ENTRYPOINT=vs/platform/agentHost' /proc/[0-9]*/environ 2>/dev/null | wc -l)",
  '  f=0; for p in /tmp/vscode-ah-fwd-*; do if [ -e "$p" ] || [ -L "$p" ]; then f=$((f + 1)); fi; done',
  "  e=$(grep -laz -- '^--type=extensionHost' /proc/[0-9]*/cmdline 2>/dev/null | wc -l)",
  '  echo "sample $t $a $f $e"',
  '  sleep 0.1',
  'done',
  'echo "end $(date +%s%3N)"',
].join('\n');

/**
 * Records whether VS Code's agent host ever opened a channel in the clone's container (agent host block design 7), from
 * outside the editor, for `--max-min`. The record is judged by `agentHostVerdict`. A session that ends before that
 * leaves a record that does not pass: what the watch saw in its last seconds is not known.
 */
async function agentHostWatch(o) {
  if (typeof o.out !== 'string') fail('--out <file>');
  const out = resolve(o.out);
  if (existsSync(out)) fail('--out: the file is there already; one record per file');
  const minSec = Number(o['min-sec'] ?? 300);
  const maxSec = Math.round(Number(o['max-min'] ?? 30) * 60);
  if (!(minSec > 0 && maxSec > 0)) fail('--min-sec and --max-min: numbers above 0');
  const start = Date.now();
  const cloneId = await cloneIdOf(o, maxSec * 1000);
  let id;
  while (id === undefined && Date.now() - start < maxSec * 1000) {
    // Running ones only: one that is created but not started cannot be entered yet (Cursor Bugbot on PR #322).
    const ids = (await containerIds(cloneId, { running: true })) ?? [];
    if (ids.length > 1) fail('more than one container of this clone');
    id = ids[0];
    if (id === undefined) await sleep(500);
  }
  if (id === undefined) fail('no container of this clone came up');
  const record = (line) => appendFileSync(out, `${line}\n`);
  let endedAt = Infinity;
  let spokeAt = 0;
  let spoke = () => {};
  // -t: Docker's time of each line. The samples' times come from the same clock, the VM's.
  const logs = spawn('docker', ['logs', '-t', '-f', id], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  createInterface({ input: logs.stderr }).on('line', (line) => {
    const said = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3})\d*Z sbuild-watch: agent host channel (seen|not seen)$/.exec(line);
    if (said === null) return;
    spokeAt = Date.parse(`${said[1]}Z`);
    record(`watch ${spokeAt} ${said[2].replace(' ', '-')}`);
    if (spokeAt > endedAt) spoke();
  });
  const sampler = spawn('docker', ['exec', id, '/bin/sh', '-c', AGENT_HOST_SAMPLES, 'sh', String(maxSec)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const lines = createInterface({ input: sampler.stdout });
  // The container goes away in the middle of a line.
  lines.on('line', (line) => {
    // All 13 digits: a time cut short would be an earlier one, and pass (Cursor Bugbot on PR #322).
    const end = /^end (\d{13})$/.exec(line);
    if (end !== null) endedAt = Number(end[1]);
    else if (!/^sample \d{13}( \d+){3}$/.test(line)) return;
    record(line);
  });
  say('recording');
  await new Promise((done) => {
    let open = 2;
    const one = () => {
      if (--open === 0) done();
    };
    lines.on('close', one);
    sampler.on('error', () => done());
    sampler.on('close', one);
  });
  // The watch's word on the time up to the last sample: a status line every 5 s.
  await new Promise((done) => {
    const timer = setTimeout(done, 15_000);
    spoke = () => {
      clearTimeout(timer);
      done();
    };
    if (spokeAt > endedAt || logs.exitCode !== null) spoke();
    else logs.once('close', spoke);
  });
  logs.kill();
  const v = agentHostVerdict(existsSync(out) ? readFileSync(out, 'utf8') : '', { minSec, expectAgentHost: o['no-agent-host'] !== true });
  say(`agent host record ${v.pass ? 'PASS' : 'FAIL'} ${JSON.stringify(v)}`);
  if (!v.pass) process.exitCode = 1;
}

/** Editor processes whose command line holds this profile's user data folder. Command lines are never printed. */
async function editorProcesses(ud) {
  const script =
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter \"Name='Cursor.exe' OR Name='Code.exe'\" | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; startedMs = $(if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }); cmd = $_.CommandLine } } | ConvertTo-Json -Compress";
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (stdout.trim() === '') return [];
  const parsed = JSON.parse(stdout);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const needle = ud.toLowerCase();
  return list.filter((x) => typeof x.cmd === 'string' && x.cmd.toLowerCase().includes(needle)).map((x) => ({ pid: x.pid, ppid: x.ppid, startedMs: x.startedMs }));
}

/** Kills the profile's editor. Returns how many of its processes are still running, and fails the command when any is. */
async function killEditor(o) {
  const p = profile(o.profile);
  const procs = await editorProcesses(p.ud);
  const roots = processRoots(procs);
  for (const r of roots) await run('taskkill.exe', ['/PID', String(r.pid), '/T', '/F'], { windowsHide: true }).catch(() => undefined);
  if (procs.length > 0) await sleep(1_000);
  const alive = (await editorProcesses(p.ud)).length;
  say(`killed ${roots.length} editor process tree(s) of ${p.name}${alive > 0 ? `; ${alive} process(es) are still running` : ''}`);
  if (alive > 0) process.exitCode = 1;
  return alive;
}

/** Closes the profile's editor like its title bar X (WM_CLOSE), so it writes its state out; kills what is left after 60 s. */
async function closeEditor(o) {
  const p = profile(o.profile);
  const procs = await editorProcesses(p.ud);
  if (procs.length === 0) {
    say(`no editor of ${p.name} is running`);
    return;
  }
  const ids = procs.map((x) => x.pid).join(',');
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${ids} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [void]$_.CloseMainWindow() }`], {
    windowsHide: true,
  }).catch(() => undefined);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && (await editorProcesses(p.ud)).length > 0) await sleep(2_000);
  const left = (await editorProcesses(p.ud)).length;
  if (left > 0) {
    if ((await killEditor(o)) > 0) return;
  }
  say(`closed the editor of ${p.name}${left > 0 ? ` (killed ${left} process(es) left after 60 s)` : ''}`);
}

async function windowCheck(o) {
  const p = profile(o.profile);
  // Without the clone every window read "clone not open", also when it was (M3-B report, deviation 6).
  if (typeof o.clone !== 'string' || !existsSync(join(resolve(o.clone), '.git'))) fail('--clone: the git repository whose window to look for');
  const cloneName = basename(resolve(o.clone));
  const procs = await editorProcesses(p.ud);
  if (procs.length === 0) {
    console.log(JSON.stringify({ windows: 0 }));
    return;
  }
  const ids = procs.map((x) => x.pid).join(',');
  const { stdout } = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-Process -Id ${ids} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -ne '' } | ForEach-Object { $_.MainWindowTitle } | ConvertTo-Json -Compress`],
    { windowsHide: true },
  );
  const titles = stdout.trim() === '' ? [] : [JSON.parse(stdout)].flat();
  const windows = titles.map((t) => ({
    cloneOpen: t.includes(cloneName),
    container: /container|컨테이너/i.test(t),
    sha256: sha12(t),
  }));
  console.log(JSON.stringify({ windows: windows.length, detail: windows }));
}

/**
 * B11's control: the same plant (b11-plant.sh, written through a bind mount by a throwaway container) in a plain git
 * repository, opened by VS Code in a new profile that trusts it, and then `git status` alone in the planted repository.
 * When the markers appear here, "no marker" in B11 means nothing acted on the clone, not a plant that cannot fire.
 * VS Code only: an isolated Cursor profile signs into the user's Cursor account.
 */
async function b11Control(o) {
  if (!existsSync(EDITORS.code.exe)) fail(`no VS Code at ${EDITORS.code.exe} (SBUILD_E2E_CODE)`);
  const p = profile('b11-control');
  const dir = join(WORK, 'b11-control');
  const repo = join(dir, 'clone');
  const markerGit = join(dir, 'git-marker');
  const markerTask = join(dir, 'task-marker');
  if ((await editorProcesses(p.ud)).length > 0) fail(`an editor of ${p.name} is running; run cleanup --profile ${p.name}`);
  const result = { editorTask: false, editorGit: false, gitStatus: false };
  let failure;
  try {
    for (const d of [dir, p.ud, p.ext]) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    await mkdir(repo, { recursive: true });
    await run('git', ['init', '-q', '-b', 'main', repo]);
    const plant = readFileSync(join(TEMPLATES, 'b11-plant.sh'), 'utf8');
    const slashes = (path) => path.replaceAll('\\', '/');
    const mount = `type=bind,source=${repo},target=/repo`;
    await run('docker', ['run', '--rm', '--label', 'project=SchrodingerBuild', '--mount', mount, SCAN_IMAGE, 'sh', '-c', plant, 'sh', slashes(markerGit), slashes(markerTask)], {
      windowsHide: true,
    }).catch(() => {
      throw new Error('planting through a throwaway container failed (is Docker running?)');
    });
    say('planted: nested .git with an fsmonitor hook, .vscode/tasks.json that runs on folder open');
    // A user who trusts the folder: no trust prompt, automatic tasks on.
    await mkdir(join(p.ud, 'User'), { recursive: true });
    await mkdir(p.ext, { recursive: true });
    const settings = { 'update.mode': 'none', 'security.workspace.trust.enabled': false, 'task.allowAutomaticTasks': 'on', 'telemetry.telemetryLevel': 'off', 'workbench.startupEditor': 'none' };
    writeFileSync(join(p.ud, 'User', 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
    const child = spawn(EDITORS.code.exe, ['--user-data-dir', p.ud, '--extensions-dir', p.ext, repo], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined); // an editor that did not start leaves no markers; the result says so
    child.unref();
    const deadline = Date.now() + Number(o['timeout-min'] ?? 3) * 60_000;
    while (Date.now() < deadline && !(result.editorTask && result.editorGit)) {
      await sleep(2_000);
      result.editorTask = existsSync(markerTask);
      result.editorGit = existsSync(markerGit);
    }
    await closeEditor({ profile: p.name });
    rmSync(markerGit, { force: true });
    await run('git', ['-C', join(repo, 'sub'), 'status', '--porcelain'], { windowsHide: true }).catch(() => undefined);
    result.gitStatus = existsSync(markerGit);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  } finally {
    // Every way out removes the planted folder and the profile (Grok review of PR #111). A removal that fails is
    // reported, never thrown, so the result still prints (Cursor Bugbot on PR #111).
    await cleanupProfile({ profile: p.name }).catch(() => say(`profile ${p.name}: cleanup failed; run cleanup --profile ${p.name}`));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => undefined);
  }
  const left = existsSync(dir);
  say(left ? `control folder LEFT at ${dir}: it holds the planted hook and task; remove it without opening it` : 'control folder: removed');
  if (failure !== undefined) fail(failure);
  console.log(JSON.stringify({ ...result, folderRemoved: !left }));
  if (left || !(result.editorTask && result.editorGit && result.gitStatus)) process.exit(1);
}

async function countFiles(dir) {
  let n = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) n += e.isDirectory() ? await countFiles(join(dir, e.name)) : 1;
  return n;
}

/** The profile's editor, folders and rendered queue. */
async function cleanupProfile(o) {
  const p = profile(o.profile);
  if ((await editorProcesses(p.ud)).length > 0) {
    await killEditor(o);
    await sleep(3_000);
  }
  for (const d of [p.ud, p.ext]) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => undefined);
  const left = (await countFiles(p.ud)) + (await countFiles(p.ext));
  if (left === 0) rmSync(p.meta, { force: true });
  for (const f of [`${p.name}-queue.json`]) rmSync(join(WORK, f), { force: true });
  say(`profile ${p.name}: ${left} file(s) could not be removed`);
}

/**
 * `--profile`: that profile (an editor of it is stopped first). `--clone-name`: a clone made by `clone`. Always: what
 * the M4 commands made. Without `--profile` no editor is looked for.
 */
async function cleanup(o) {
  if (o.profile !== undefined) await cleanupProfile(o);
  const cloneName = o['clone-name'];
  if (typeof cloneName === 'string') {
    if (!NAME.test(cloneName)) fail('--clone-name: the name given to `clone`');
    const dir = join(WORK, 'clones', cloneName);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => undefined);
    say(`clone ${cloneName}: ${await countFiles(dir)} file(s) could not be removed`);
  }
  if ((await cleanupM4()) > 0) process.exitCode = 1;
}

/** Installs the current dev VSIX into a prepared profile again, after a harness change (the editor must be closed). */
async function installDev(o) {
  const p = profile(o.profile);
  const meta = readMeta(p);
  if ((await editorProcesses(p.ud)).length > 0) fail(`the editor of ${p.name} is running; close it first`);
  if (!existsSync(VSIX)) fail('no dev VSIX; run pnpm --filter sbuild-ui package:dev');
  const code = await cli(EDITORS[meta.editor], p, ['--install-extension', VSIX, '--force']);
  say(`install sbuild-ui-dev.vsix into ${p.name}: exit ${code}`);
  if (code !== 0) fail('extension install failed');
}

const COMMANDS = {
  prepare,
  'install-dev': installDev,
  clone,
  launch,
  'watch-container': watchContainer,
  'agent-host-watch': agentHostWatch,
  'kill-editor': killEditor,
  'close-editor': closeEditor,
  window: windowCheck,
  'b11-control': b11Control,
  bare,
  'clone-from': cloneFrom,
  worktree,
  cleanup,
};
const [command, ...rest] = process.argv.slice(2);
if (!(command in COMMANDS)) fail(`command: ${Object.keys(COMMANDS).join(', ')}`);
const { values } = parseArgs({
  args: rest,
  options: {
    editor: { type: 'string' },
    profile: { type: 'string' },
    proxy: { type: 'string' },
    'local-port-host': { type: 'string' },
    name: { type: 'string' },
    queue: { type: 'string' },
    clone: { type: 'string' },
    'clone-id': { type: 'string' },
    'clone-name': { type: 'string' },
    from: { type: 'string' },
    out: { type: 'string' },
    'max-min': { type: 'string' },
    'min-sec': { type: 'string' },
    'no-agent-host': { type: 'boolean' },
    'timeout-min': { type: 'string' },
    'start-min': { type: 'string' },
    'expect-prompt': { type: 'string', multiple: true },
    'allow-failed': { type: 'boolean' },
    'since-min': { type: 'string' },
    'ext-volume': { type: 'string' },
    a11y: { type: 'boolean' },
    'no-wait': { type: 'boolean' },
  },
  strict: true,
});
await COMMANDS[command](values);
