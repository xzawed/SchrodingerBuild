import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { IMAGE_DIRS } from './languages.mjs';
import { IMAGE_INPUTS, imageBumpVerdict, wsBumpVerdict } from './ws-bump.mjs';

const ROOT = new URL('../../', import.meta.url);
const MANIFEST = 'packages/ext-workspace/package.json';

/** A workspace manifest with this version. */
const ws = (version, rest = {}) => ({ name: 'sbuild-workspace', version, engines: { vscode: '^1.128.0' }, ...rest });

test('a bundle input with the same version fails', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], ws('0.3.3'), ws('0.3.3')), {
    ok: false,
    inputs: ['packages/sync/src/engine.ts'],
    reason: 'bundle inputs changed but the workspace extension version is unchanged (0.3.3)',
  });
});

test('a bundle input with a higher version passes', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], ws('0.3.3'), ws('0.3.4')), {
    ok: true,
    inputs: ['packages/sync/src/engine.ts'],
  });
});

test('tests and docs are not bundle inputs', () => {
  assert.deepEqual(
    wsBumpVerdict(['packages/sync/test/x.test.ts', 'docs/x.md'], ws('0.3.3'), ws('0.3.3')),
    { ok: true, inputs: [] },
  );
});

test('a lower version fails', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], ws('0.3.4'), ws('0.3.3')), {
    ok: false,
    inputs: ['packages/sync/src/engine.ts'],
    reason: 'workspace extension version was lowered: 0.3.4 -> 0.3.3',
  });
});

test('versions compare numerically, so 0.3.10 is newer than 0.3.9', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], ws('0.3.9'), ws('0.3.10')), {
    ok: true,
    inputs: ['packages/sync/src/engine.ts'],
  });
});

test('a malformed head version fails', () => {
  assert.deepEqual(wsBumpVerdict(['packages/sync/src/engine.ts'], ws('0.3.3'), ws('0.3')), {
    ok: false,
    inputs: ['packages/sync/src/engine.ts'],
    reason: "malformed workspace extension version: head '0.3'",
  });
});

test('a malformed base version fails', () => {
  assert.deepEqual(wsBumpVerdict([], ws('0.3'), ws('0.3.4')), {
    ok: false,
    inputs: [],
    reason: "malformed workspace extension version: base '0.3'",
  });
});

test('bundle input roots match sources and listed manifests only', () => {
  const matched = [
    'packages/ext-workspace/src/extension.ts',
    'packages/ext-workspace/esbuild.mjs',
    'packages/crypto/src/x.ts',
    'packages/ext-protocol/src/index.ts',
    'packages/sync/package.json',
  ];
  const ignored = [
    'packages/ext-workspace/test/a.test.ts',
    'packages/server/src/main.ts',
    'packages/crypto/test/x.test.ts',
  ];
  assert.deepEqual(wsBumpVerdict([...matched, ...ignored], ws('0.3.3'), ws('0.3.4')), {
    ok: true,
    inputs: matched,
  });
  assert.deepEqual(wsBumpVerdict(ignored, ws('0.3.3'), ws('0.3.3')), {
    ok: true,
    inputs: [],
  });
});

// The container's editor reads the installed manifest: engines, commands, menus, settings.
test('the workspace manifest is a bundle input when it differs in more than version, scripts and devDependencies', () => {
  const base = ws('0.3.3', { scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.0.5' }, contributes: { commands: [{ command: 'a' }] } });
  const same = ws('0.3.3', { scripts: { test: 'vitest' }, devDependencies: {}, contributes: { commands: [{ command: 'a' }] } });
  assert.deepEqual(wsBumpVerdict([MANIFEST], base, same), { ok: true, inputs: [] });
  assert.deepEqual(wsBumpVerdict([MANIFEST], base, { ...same, version: '0.3.4' }), { ok: true, inputs: [] });
  for (const change of [{ engines: { vscode: '^1.130.0' } }, { contributes: { commands: [{ command: 'b' }] } }, { icon: 'x.png' }, { dependencies: {} }]) {
    assert.deepEqual(
      wsBumpVerdict([MANIFEST], base, { ...same, ...change }),
      { ok: false, inputs: [MANIFEST], reason: 'bundle inputs changed but the workspace extension version is unchanged (0.3.3)' },
      JSON.stringify(change),
    );
    assert.deepEqual(wsBumpVerdict([MANIFEST], base, { ...same, ...change, version: '0.3.4' }), { ok: true, inputs: [MANIFEST] });
  }
  const { engines, ...gone } = same;
  assert.equal(wsBumpVerdict([MANIFEST], base, gone).ok, false);
});

test('the order of keys in the workspace manifest does not matter', () => {
  assert.deepEqual(wsBumpVerdict([MANIFEST], { name: 'a', version: '0.3.3', main: 'x' }, { main: 'x', version: '0.3.3', name: 'a' }), { ok: true, inputs: [] });
});

test('a file of a version-tagged dev image needs a higher UI extension version', () => {
  const inputs = ['images/common/sbuild-watch', 'images/dev-rust/lldb-dap', 'images/dev-go/Dockerfile'];
  assert.deepEqual(imageBumpVerdict(inputs, '0.2.12', '0.2.12'), {
    ok: false,
    inputs,
    reason: 'dev image files changed but the UI extension version is unchanged (0.2.12)',
  });
  assert.deepEqual(imageBumpVerdict(inputs, '0.2.12', '0.2.13'), { ok: true, inputs });
  assert.deepEqual(imageBumpVerdict([], '0.2.12', '0.2.11'), {
    ok: false,
    inputs: [],
    reason: 'UI extension version was lowered: 0.2.12 -> 0.2.11',
  });
  assert.deepEqual(imageBumpVerdict([], '0.2.12', undefined), {
    ok: false,
    inputs: [],
    reason: "malformed UI extension version: head 'undefined'",
  });
});

test('files that never reach a version-tagged image need no higher UI extension version', () => {
  const others = [
    'images/test-images.mjs',
    'images/image-checks.mjs',
    'images/image-checks.test.mjs',
    'images/exec-env.mjs',
    'images/.gitattributes',
    // The overlay's tag carries a hash of its recipe (target-image.ts, OVERLAY_RECIPE).
    'images/dev-target/Dockerfile',
    'images/dev-target/sbuild-path.sh',
    'packages/ext-ui/src/container.ts',
    'examples/go/images/common/x',
  ];
  assert.deepEqual(imageBumpVerdict(others, '0.2.12', '0.2.12'), { ok: true, inputs: [] });
});

/** The files an image's Dockerfile copies from its context (images/), and the Dockerfile itself. */
function dockerfileInputs(dir) {
  const dockerfile = `images/${dir}/Dockerfile`;
  const inputs = [dockerfile];
  for (const line of readFileSync(new URL(dockerfile, ROOT), 'utf8').split(/\r?\n/)) {
    if (!/^\s*(COPY|ADD)\s/i.test(line)) continue;
    const words = line.trim().split(/\s+/).slice(1);
    if (words.some((word) => word.startsWith('--from='))) continue;
    for (const source of words.filter((word) => !word.startsWith('--')).slice(0, -1)) inputs.push(`images/${source}`);
  }
  return inputs;
}

// Every dev-<language> image is built with images/ as its context, so what counts is what the Dockerfiles copy.
test('the version-tagged folders hold exactly what their Dockerfiles copy', () => {
  const copied = new Set(IMAGE_DIRS.filter((name) => name.startsWith('dev-') && name !== 'dev-target').flatMap(dockerfileInputs));
  assert.ok(copied.has('images/common/sbuild-watch') && copied.has('images/dev-rust/lldb-dap'));
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'images'], { cwd: ROOT, encoding: 'utf8' }).split('\0');
  assert.deepEqual(tracked.filter((path) => IMAGE_INPUTS.test(path)).sort(), [...copied].sort());
});

// dev-target needs no version: its tag holds a hash of the files in OVERLAY_RECIPE, which must then be all of them.
test('the overlay recipe lists every file its Dockerfile copies', () => {
  const source = readFileSync(new URL('packages/ext-ui/src/target-image.ts', ROOT), 'utf8');
  const recipe = /OVERLAY_RECIPE = \[([^\]]*)\]/.exec(source)?.[1].match(/'[^']+'/g)?.map((name) => `images/${name.slice(1, -1)}`);
  assert.deepEqual(recipe?.sort(), dockerfileInputs('dev-target').sort());
});
