import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, test } from 'vitest';
import { encodeFrame } from '../src/helper/frame.js';
import { OUTPUT_NAME, PROJECT, useTempDirs } from './helper-fixtures.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const tempDir = useTempDirs();

/** The helper as esbuild.mjs bundles it, with the CLI's tsconfig paths. */
const bundleHelper = () =>
  build({
    absWorkingDir: root,
    entryPoints: ['src/helper/entry.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    tsconfig: 'tsconfig.json',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });

// The helper runs inside the build container and parses nothing from schrodinger.yml: it takes only the rules and
// the glob matcher (@sbuild/targets/rules and /glob), never the package's entry point, which pulls in the YAML
// parser (M13 design 5.1). @sbuild/host-tools is about programs on the host.
test('the helper bundle carries no YAML parser and no host tools', async () => {
  const result = await bundleHelper();
  const inputs = Object.keys(result.metafile.inputs);
  // The helper does use the rules: a bundle without them would mean this test bundled something else.
  expect(inputs.some((p) => /(^|\/)rules\.ts$/.test(p))).toBe(true);
  expect(inputs.filter((p) => p.includes('/yaml/') || p.includes('ext-protocol') || p.includes('host-tools') || p.endsWith('targets/src/targets.ts'))).toEqual([]);
});

// The tests that run the helper in their own process say that a folder is on tmpfs. The helper as a container runs it
// takes that from nowhere: not from its arguments, its environment or its frame. An unseal, because it would write
// nothing for this frame either way: there is no bundle.
test('the bundled helper checks for tmpfs itself, whatever it is started with', async () => {
  const file = join(await tempDir(), 'helper.mjs');
  await writeFile(file, (await bundleHelper()).outputFiles[0]!.contents);
  const child = spawn(process.execPath, [file, '--test', '--isTmpfs'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
    env: { ...process.env, NODE_ENV: 'test', VITEST: 'true', isTmpfs: '1' },
  });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  const exit = new Promise((r) => child.once('close', r));

  child.stdin.write(encodeFrame({ mode: 'unseal', projectId: PROJECT, pingDeadlineSec: 30, artifactKeys: [{ version: 1, key: Buffer.alloc(32, 7) }], bundleName: OUTPUT_NAME }));

  expect(await exit).toBe(1);
  expect(out).toBe('{"event":"error","code":"NOT_TMPFS"}\n');
});
