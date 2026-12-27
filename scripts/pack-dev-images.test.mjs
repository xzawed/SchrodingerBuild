import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** The script with a PATH that holds no docker, so a folder it accepts builds nothing. */
function pack(outDir) {
  const empty = mkdtempSync(join(tmpdir(), 'sbuild-pack-path-'));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
    const run = spawnSync(process.execPath, [join(ROOT, 'scripts/pack-dev-images.mjs'), outDir], { cwd: empty, encoding: 'utf8', env: { ...env, PATH: empty } });
    return { status: run.status, stderr: run.stderr };
  } finally {
    rmSync(empty, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('a folder in the repository is refused before it is made, also one whose name starts with two dots', () => {
  const name = `pack-test-${randomBytes(4).toString('hex')}`;
  for (const outDir of [ROOT, join(ROOT, name), join(ROOT, `..${name}`)]) {
    const absent = !existsSync(outDir);
    try {
      const { status, stderr } = pack(outDir);
      assert.equal(stderr.trim(), 'pack-dev-images: output directory must be outside the repository', outDir);
      assert.equal(status, 1, outDir);
      assert.equal(existsSync(outDir), !absent, outDir);
    } finally {
      if (absent) rmSync(outDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});

test('a folder outside is taken', () => {
  const parent = mkdtempSync(join(tmpdir(), 'sbuild-pack-out-'));
  try {
    const { status, stderr } = pack(join(parent, '..out'));
    // The folder was made, and the first docker command found no docker.
    assert.equal(stderr.trim(), 'pack-dev-images: docker is not available');
    assert.equal(status, 1);
    assert.deepEqual(readdirSync(parent), ['..out']);
  } finally {
    rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
  }
});
