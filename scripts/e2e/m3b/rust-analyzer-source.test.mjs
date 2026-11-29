// node --test scripts/e2e/m3b/rust-analyzer-source.test.mjs (Linux: runs the script with sh)
// The B10 check of queue-rust.json against made-up extension folders. The script reads the editor servers' folders
// under /root; the test points those paths at a temporary folder and runs it the way containerCheck does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const SCRIPT = readFileSync(new URL('./rust-analyzer-source.sh', import.meta.url), 'utf8');
const skip = process.platform !== 'linux' && 'runs sh (Linux)';
const PIN = '0.3.3113';

/** Exit code of the check with these extension folders, e.g. `.cursor-server/rust-lang.rust-analyzer-0.3.3113`. */
function check(folders, { pin = PIN, obsolete } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sbuild-b10-'));
  try {
    for (const f of folders) {
      const [server, name] = f.split('/');
      mkdirSync(join(home, server, 'extensions', name), { recursive: true });
    }
    if (obsolete !== undefined) writeFileSync(join(home, obsolete.server, 'extensions', '.obsolete'), JSON.stringify({ [obsolete.name]: true }));
    const script = SCRIPT.replaceAll('/root/', `${home}/`);
    return spawnSync('sh', ['-c', script, 'sh', pin], { encoding: 'utf8' }).status;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const RA = 'rust-lang.rust-analyzer';

test('exit 2 when no rust-analyzer is installed, 3 when no version is given', { skip }, () => {
  assert.equal(check([]), 2);
  assert.equal(check([`.cursor-server/${RA}-${PIN}`], { pin: '' }), 3);
});

test('Cursor passes with the pinned version only, with or without a platform suffix', { skip }, () => {
  assert.equal(check([`.cursor-server/${RA}-${PIN}`]), 0);
  assert.equal(check([`.cursor-server/${RA}-${PIN}-linux-x64`]), 0);
});

test('Cursor fails with another version, also beside the pinned one, unless that one is obsolete', { skip }, () => {
  assert.equal(check([`.cursor-server/${RA}-0.4.3114`]), 1);
  assert.equal(check([`.cursor-server/${RA}-${PIN}`, `.cursor-server/${RA}-0.4.3114`]), 1);
  assert.equal(check([`.cursor-server/${RA}-${PIN}`, `.cursor-server/${RA}-0.4.3114`], { obsolete: { server: '.cursor-server', name: `${RA}-0.4.3114` } }), 0);
});

// Grok review of PR #112: a pin used as a pattern would let its dots match any character.
test('the version is compared as text: no longer version and no wildcard dot', { skip }, () => {
  assert.equal(check([`.cursor-server/${RA}-0.3.31130`]), 1);
  assert.equal(check([`.cursor-server/${RA}-0a3a3113`]), 1);
});

test('VS Code passes with a marketplace version and fails with the pinned one', { skip }, () => {
  assert.equal(check([`.vscode-server/${RA}-0.3.3130-linux-x64`]), 0);
  assert.equal(check([`.vscode-server/${RA}-${PIN}-linux-x64`]), 1);
});
