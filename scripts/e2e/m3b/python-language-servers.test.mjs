// node --test scripts/e2e/m3b/python-language-servers.test.mjs (Linux: the check reads /proc)
// The B1 check of queue-python.json, run the way containerCheck runs it (sh -c <script> <name>), against stand-in
// processes whose command lines name a language server the way the editor's server processes do.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SCRIPT = readFileSync(new URL('./python-language-servers.sh', import.meta.url), 'utf8');
const skip = process.platform !== 'linux' && 'reads /proc (Linux)';

const BASEDPYRIGHT = '/root/.vscode-server/extensions/detachhead.basedpyright-1.40.2/dist/server.js';
const CURSORPYRIGHT = '/root/.cursor-server/extensions/anysphere.cursorpyright-1.0.13/dist/server.js';
const PYLANCE = '/root/.vscode-server/extensions/ms-python.vscode-pylance-2026.4.1/dist/server.bundle.js';
const JEDI = '/root/.local/bin/jedi-language-server';

const check = (script) => spawnSync('sh', ['-c', script, 'sbuild-b1-scan'], { encoding: 'utf8' }).status;

/** Runs the check while one stand-in process per path runs (a node that sleeps, with the path as its argument). */
async function withServers(paths, script = SCRIPT) {
  const children = paths.map((p) => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', p], { stdio: 'ignore' }));
  try {
    await Promise.all(children.map((c) => new Promise((resolve) => c.once('spawn', resolve))));
    return check(script);
  } finally {
    for (const c of children) c.kill('SIGKILL');
  }
}

test('exit 2 when basedpyright is not seen, so a scan that reads nothing cannot pass', { skip }, async () => {
  assert.equal(await withServers([]), 2);
});

test('exit 0 when basedpyright runs and no other Python language server does', { skip }, async () => {
  assert.equal(await withServers([BASEDPYRIGHT]), 0);
});

test('exit 1 when Cursor runs its own pyright beside basedpyright', { skip }, async () => {
  assert.equal(await withServers([BASEDPYRIGHT, CURSORPYRIGHT]), 1);
});

test('exit 1 when Pylance or jedi runs beside basedpyright', { skip }, async () => {
  assert.equal(await withServers([BASEDPYRIGHT, PYLANCE]), 1);
  assert.equal(await withServers([BASEDPYRIGHT, JEDI]), 1);
});

test('exit 1 when another server runs and basedpyright does not', { skip }, async () => {
  assert.equal(await withServers([CURSORPYRIGHT]), 1);
});

// The script text is the check's own command line, one argument over many lines; a comment line must not count.
test('the check never counts its own text, whatever its comments name', { skip }, async () => {
  assert.equal(await withServers([BASEDPYRIGHT], `# pylsp and jedi are other servers\n${SCRIPT}`), 0);
});
