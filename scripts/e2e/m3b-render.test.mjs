// node --test scripts/e2e/m3b-render.test.mjs
// The queue template renderer of the M3-B driver (M5-B3 Task 4). No editor, Docker or network.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pinnedVersion, render } from './m3b-render.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TEMPLATES = join(ROOT, 'scripts', 'e2e', 'm3b');
const FIXTURES = join(ROOT, 'scripts', 'e2e', 'fixtures', 'm3b');
const M4 = join(ROOT, 'scripts', 'e2e', 'm4');
const M9 = join(ROOT, 'scripts', 'e2e', 'm9');
const M10 = join(ROOT, 'scripts', 'e2e', 'm10');
const M11 = join(ROOT, 'scripts', 'e2e', 'm11');
const M13 = join(ROOT, 'scripts', 'e2e', 'm13');
const CACHE_NAMES = JSON.parse(readFileSync(join(ROOT, 'packages', 'ext-protocol', 'src', 'languages.json'), 'utf8')).flatMap((l) => l.caches);
const ctx = { templates: TEMPLATES, fixtures: FIXTURES, cacheNames: CACHE_NAMES };
const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';

// The keys m3b.mjs launch passes, with stand-in values.
const launchVars = (template) => ({
  clone: 'C:\\clones\\x',
  repo: 'C:\\repo',
  work: 'C:\\work',
  projectId: PROJECT,
  startMs: 1_000,
  sinceMs: 500,
  appData: 'C:\\AppData\\Roaming',
  localAppData: 'C:\\AppData\\Local',
  temp: 'C:\\Temp',
  editorKind: 'cursor',
  extVolume: 'sbuild-cursor-ext',
  scanImage: 'python:3.12-slim-bookworm@sha256:00',
  markerGit: 'C:/work/b11-git-marker',
  markerTask: 'C:/work/b11-task-marker',
  rustAnalyzerPin: '0.3.0',
  csharpPin: '11.10.5-gabc',
  m4Fixture: 'C:\\repo\\scripts\\e2e\\fixtures\\m4',
  m9Fixture: 'C:\\repo\\scripts\\e2e\\fixtures\\m9',
  m10Fixture: 'C:\\repo\\scripts\\e2e\\fixtures\\m10',
  m13Fixture: 'C:\\repo\\scripts\\e2e\\fixtures\\m13\\cpp-target',
  ...(template.includes('{{m4Seed}}') ? { m4Seed: 'C:\\work\\seed' } : {}),
});

test('fills the dev cache volume', () => {
  assert.equal(render('"{{devCacheVolume:maven}}"', { projectId: PROJECT }, ctx), '"sbuild-devcache-0123abcd-maven"');
  assert.equal(render('"{{devCacheVolume:cargo-registry}}"', { projectId: PROJECT }, ctx), '"sbuild-devcache-0123abcd-cargo-registry"');
});

test('refuses a cache name languages.json does not list', () => {
  assert.throws(() => render('"{{devCacheVolume:nope}}"', { projectId: PROJECT }, ctx), /devCacheVolume:nope/);
});

test('refuses a dev cache volume without a project', () => {
  assert.throws(() => render('"{{devCacheVolume:maven}}"', { projectId: 'no-project' }, ctx), /project/);
});

// The behaviour render had in m3b.mjs, pinned before the move.
test('reads a whole-string file placeholder from the templates folder', () => {
  const out = JSON.parse(render('{"s":"{{file:wait-extensions.sh}}"}', {}, ctx));
  assert.equal(out.s, readFileSync(join(TEMPLATES, 'wait-extensions.sh'), 'utf8'));
});

test('turns a whole-string num placeholder into a number and refuses one that is not', () => {
  assert.deepEqual(JSON.parse(render('{"n":"{{num:sinceMs}}"}', { sinceMs: 42 }, ctx)), { n: 42 });
  assert.throws(() => render('{"n":"{{num:clone}}"}', { clone: 'x' }, ctx), /not a number/);
});

test('fills a fixture path and plain values as JSON string text', () => {
  const out = JSON.parse(render('{"f":"{{fixture:node}}","c":"{{clone}}","t":"at {{startMs}}"}', { clone: 'C:\\a "b"', startMs: 7 }, ctx));
  assert.deepEqual(out, { f: join(FIXTURES, 'node'), c: 'C:\\a "b"', t: 'at 7' });
});

test('refuses an unknown placeholder', () => {
  assert.throws(() => render('"{{nope}}"', {}, ctx), /unknown placeholder \{\{nope\}\}/);
  assert.throws(() => render('"{{file:../x}}"', {}, ctx), /unknown placeholder/);
  assert.throws(() => render('"{{a b}}"', {}, ctx), /unknown placeholder/);
  // A plain value takes no argument; the old render ignored one (Grok review of PR #176).
  assert.throws(() => render('"{{clone:abc}}"', { clone: 'x' }, ctx), /unknown placeholder \{\{clone:abc\}\}/);
  assert.throws(() => render('"{{fixture}}"', {}, ctx), /unknown placeholder \{\{fixture\}\}/);
});

// dev-queue.test.ts fills the templates with a regular expression, so it never goes through the real render.
test('renders every queue template', () => {
  const dirs = [TEMPLATES, M4, M9, M10, M11, M13];
  const queuesOf = (dir) => readdirSync(dir).filter((f) => /^queue-.*\.json$/.test(f)).map((f) => join(dir, f));
  // A folder of queues that is not in the list above would never be rendered here.
  const E2E = join(ROOT, 'scripts', 'e2e');
  const withQueues = readdirSync(E2E, { withFileTypes: true }).filter((e) => e.isDirectory() && queuesOf(join(E2E, e.name)).length > 0);
  assert.deepEqual(withQueues.map((e) => join(E2E, e.name)).sort(), [...dirs].sort());
  const files = dirs.flatMap(queuesOf);
  assert.ok(files.length > 20);
  for (const file of files) {
    const template = readFileSync(file, 'utf8');
    assert.doesNotThrow(() => JSON.parse(render(template, launchVars(template), ctx)), file);
  }
});

// M5-B4 Task 2: B10's pins come from pinned-resources.json. The C# fork's version has a suffix after the patch number.
test('pinnedVersion reads both B10 pins', () => {
  const pins = JSON.parse(readFileSync(join(ROOT, 'packages', 'ext-ui', 'pinned-resources.json'), 'utf8'));
  assert.equal(pinnedVersion(pins, 'rust-analyzer-linux-x64.vsix'), '0.3.3113');
  assert.equal(pinnedVersion(pins, 'csharp-linux-x64.vsix'), '11.10.5-ga83ff0cc93');
  assert.equal(render('"{{csharpPin}}"', { csharpPin: pinnedVersion(pins, 'csharp-linux-x64.vsix') }, ctx), '"11.10.5-ga83ff0cc93"');
});

test('pinnedVersion refuses a missing entry and a version that is not plain text for sh', () => {
  for (const version of ['1.2', '1.2.3 x', '1.2.3-$(x)', '1.2.3-', '1.2.3-a*', 3]) {
    assert.throws(() => pinnedVersion({ 'x.vsix': { version } }, 'x.vsix'), /x\.vsix/);
  }
  assert.throws(() => pinnedVersion({}, 'x.vsix'), /x\.vsix/);
});
