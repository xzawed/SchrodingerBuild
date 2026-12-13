// node --test scripts/e2e/m3b/csharp-source.test.mjs (Linux: runs the script with sh)
// The B10 check of queue-csharp.json against made-up extension folders. The script reads the editor servers' folders
// under /root; the test points those paths at a temporary folder and runs it the way containerCheck does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const SCRIPT = readFileSync(new URL('./csharp-source.sh', import.meta.url), 'utf8');
const skip = process.platform !== 'linux' && 'runs sh (Linux)';
const PIN = '11.10.5-ga83ff0cc93';

/** Exit code of the check with these extension folders, e.g. `.vscode-server/muhammad-sammy.csharp-<pin>-linux-x64`. */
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

const CS = 'muhammad-sammy.csharp';

test('exit 2 when no C# extension is installed, 3 when no version is given', { skip }, () => {
  assert.equal(check([]), 2);
  assert.equal(check([`.vscode-server/${CS}-${PIN}-linux-x64`], { pin: '' }), 3);
});

// The editor rule is the reverse of rust-analyzer's: VS Code has the pinned VSIX, Cursor the marketplace version.
test('VS Code passes with the pinned version only, with or without a platform suffix', { skip }, () => {
  assert.equal(check([`.vscode-server/${CS}-${PIN}`]), 0);
  assert.equal(check([`.vscode-server/${CS}-${PIN}-linux-x64`]), 0);
});

test('VS Code fails with another version, also beside the pinned one, unless that one is obsolete', { skip }, () => {
  assert.equal(check([`.vscode-server/${CS}-11.10.6-linux-x64`]), 1);
  assert.equal(check([`.vscode-server/${CS}-${PIN}-linux-x64`, `.vscode-server/${CS}-11.10.6-linux-x64`]), 1);
  assert.equal(
    check([`.vscode-server/${CS}-${PIN}-linux-x64`, `.vscode-server/${CS}-11.10.6-linux-x64`], { obsolete: { server: '.vscode-server', name: `${CS}-11.10.6-linux-x64` } }),
    0,
  );
});

test('the version is compared as text: no wildcard dot', { skip }, () => {
  assert.equal(check([`.vscode-server/${CS}-11a10a5-ga83ff0cc93-linux-x64`]), 1);
  assert.equal(check([`.vscode-server/${CS}-11.10.5-ga83ff0cc930`]), 1);
});

test('Cursor passes with any version from its marketplace', { skip }, () => {
  assert.equal(check([`.cursor-server/${CS}-11.10.5-ga83ff0cc93`]), 0);
  assert.equal(check([`.cursor-server/${CS}-11.10.6-linux-x64`]), 0);
});

test('a folder named in .obsolete does not count', { skip }, () => {
  assert.equal(check([`.cursor-server/${CS}-11.10.4`], { obsolete: { server: '.cursor-server', name: `${CS}-11.10.4` } }), 2);
});
