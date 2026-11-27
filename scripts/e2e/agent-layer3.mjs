#!/usr/bin/env node
// One attempt at the local-window → container-window loop on this Linux agent.
// A failure here does not erase layer 1 or layer 2. This is not the Windows + Cursor
// completion run from the design's chapter 11. The log contribution is message ids and
// step errors only.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

const exec = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(join(ROOT, 'packages/ext-ui/package.json'));
const { downloadAndUnzipVSCode, runTests } = require('@vscode/test-electron');
const OUT = process.env.SBUILD_LAYER3_OUT ?? join(tmpdir(), 'sbuild-layer3-report.json');
const dir = join(tmpdir(), 'sbuild-layer3');
mkdirSync(dir, { recursive: true });

const report = {
  layer: 3,
  host: 'linux-agent',
  completionTarget: false,
  windowSwitch: 'NOT MEASURED',
  R9: 'NOT MEASURED',
};

function write() {
  writeFileSync(OUT, `${JSON.stringify(report)}\n`);
}

// The extension looks for Dockerfiles under its resources/ folder, which package:dev copies and git ignores.
try {
  execFileSync('corepack', ['pnpm', '--filter', 'sbuild-workspace', 'package'], { cwd: ROOT, stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/copy-resources.mjs'], { cwd: join(ROOT, 'packages/ext-ui'), stdio: 'inherit' });
  report.resources = 'copied';
} catch (err) {
  const e = err instanceof Error ? err : new Error('resources');
  report.resources = 'failed';
  report.installError = e.name;
  report.windowSwitch = 'NOT MEASURED';
  write();
  console.log(JSON.stringify({ resources: report.resources, windowSwitch: report.windowSwitch }));
  process.exit(0);
}

const saved = join(tmpdir(), 'sbuild-layer2', 'vscode-path');
const code = existsSync(saved) ? readFileSync(saved, 'utf8').trim() : await downloadAndUnzipVSCode('stable');
const userData = join(dir, 'user-data');
const extensions = join(dir, 'extensions');
mkdirSync(userData, { recursive: true });
mkdirSync(extensions, { recursive: true });

function containersInstalled() {
  return readdirSync(extensions).some((name) => name.startsWith('ms-vscode-remote.remote-containers-'));
}

// The id install opens a window and does not exit when the download finishes. A local VSIX
// installs and returns. The folder check is what "installed" means.
async function downloadContainersVsix(dest) {
  const query = await fetch('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json;api-version=3.0-preview.1' },
    body: JSON.stringify({
      filters: [{ criteria: [{ filterType: 7, value: 'ms-vscode-remote.remote-containers' }] }],
      flags: 914,
    }),
  });
  if (!query.ok) throw new Error('gallery');
  const body = await query.json();
  const files = body?.results?.[0]?.extensions?.[0]?.versions?.[0]?.files;
  const asset = Array.isArray(files) ? files.find((f) => f?.assetType === 'Microsoft.VisualStudio.Services.VSIXPackage') : undefined;
  const url = asset?.source;
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error('gallery');
  const bin = await fetch(url);
  if (!bin.ok) throw new Error('gallery');
  writeFileSync(dest, Buffer.from(await bin.arrayBuffer()));
}

try {
  const vsix = join(dir, 'remote-containers.vsix');
  await downloadContainersVsix(vsix);
  // The electron binary opens a window. bin/code runs cli.js and returns when the install finishes.
  const cli = join(dirname(code), 'bin', 'code');
  await exec(cli, ['--user-data-dir', userData, '--extensions-dir', extensions, '--install-extension', vsix, '--force'], {
    timeout: 180_000,
    env: { ...process.env, DISPLAY: process.env.DISPLAY || ':1' },
  });
  if (!containersInstalled()) throw new Error('missing');
  report.containersExtension = 'installed';
} catch (err) {
  const e = err instanceof Error ? err : new Error('install failed');
  report.containersExtension = 'failed';
  report.installError = e.name;
  report.windowSwitch = 'NOT MEASURED';
  write();
  console.log(JSON.stringify({ containersExtension: report.containersExtension, windowSwitch: report.windowSwitch }));
  process.exit(0);
}

if (!existsSync(join(tmpdir(), 'sbuild-e2e', 'accounts.json'))) {
  report.server = 'down';
  report.windowSwitch = 'NOT MEASURED';
  write();
  console.log(JSON.stringify({ server: 'down', windowSwitch: report.windowSwitch }));
  process.exit(0);
}

const repo = join(dir, 'clone');
mkdirSync(repo, { recursive: true });
await exec('git', ['init', repo]);
const accounts = JSON.parse(readFileSync(join(tmpdir(), 'sbuild-e2e', 'accounts.json'), 'utf8'));
if (typeof accounts.projectId !== 'string') {
  report.server = 'no-project';
  write();
  process.exit(0);
}
await exec('git', ['-C', repo, 'config', '--local', 'sbuild.projectId', accounts.projectId]);
await exec('git', ['-C', repo, 'config', '--local', 'sbuild.server', 'http://127.0.0.1:8080']);
const queue = join(dir, 'queue.json');
const log = join(dir, 'layer3.jsonl');
writeFileSync(
  queue,
  JSON.stringify({
    runId: 'layer3',
    steps: [{ step: 'startEditing', account: 'dev1', devImage: 'go', server: 'http://127.0.0.1:8080', switchTimeoutMs: 60_000 }],
  }),
);

const child = spawn(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `
      import { createRequire } from 'node:module';
      const require = createRequire(${JSON.stringify(join(ROOT, 'packages/ext-ui/package.json'))});
      const { runTests } = require('@vscode/test-electron');
      await runTests({
        vscodeExecutablePath: ${JSON.stringify(code)},
        extensionDevelopmentPath: ${JSON.stringify(join(ROOT, 'packages/ext-ui'))},
        extensionTestsPath: ${JSON.stringify(join(ROOT, 'scripts/e2e/layer2/layer3-runner.cjs'))},
        launchArgs: [${JSON.stringify(repo)}, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-gpu', '--user-data-dir', ${JSON.stringify(userData)}, '--extensions-dir', ${JSON.stringify(extensions)}],
        extensionTestsEnv: {
          SBUILD_DEV_SCRIPT: ${JSON.stringify(queue)},
          SBUILD_DEV_LOG: ${JSON.stringify(log)},
          SBUILD_LAYER2: '1',
        },
      });
    `,
  ],
  { env: { ...process.env, DISPLAY: process.env.DISPLAY || ':1' } },
);

const finished = await new Promise((resolve) => {
  const timer = setTimeout(() => {
    child.kill('SIGTERM');
    resolve('timeout');
  }, 8 * 60_000);
  child.on('exit', (code) => {
    clearTimeout(timer);
    resolve(code);
  });
});

let messages = [];
let stepError;
if (existsSync(log)) {
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    if (line === '') continue;
    try {
      const row = JSON.parse(line);
      if (row.type === 'step' && Array.isArray(row.messages)) messages.push(...row.messages);
      if (row.type === 'step' && typeof row.error === 'string') stepError = row.error;
    } catch {
      // A torn last line is ignored.
    }
  }
}
report.editorExit = finished;
report.messages = [...new Set(messages)];
if (stepError !== undefined) report.stepError = stepError;
const blocked = ['containersExtensionMissing', 'dockerUnavailable', 'imageBuildFailed', 'imageLabelMissing'].some((id) => messages.includes(id));
report.windowSwitch = finished === 0 && stepError === undefined && !blocked ? 'pass' : 'NOT MEASURED';

// runArgs labels each container io.sbuild.project=<lowercased id>. Anything else removes nothing.
const HARNESS_PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const harnessProjectId = typeof accounts.projectId === 'string' ? accounts.projectId.toLowerCase() : '';
if (!HARNESS_PROJECT_ID.test(harnessProjectId)) {
  report.containersSeen = null;
} else {
  try {
    const { stdout } = await exec('docker', [
      'ps', '-a',
      '--filter', 'label=io.sbuild=1',
      '--filter', `label=io.sbuild.project=${harnessProjectId}`,
      '--format', '{{.Names}}',
    ]);
    const names = stdout.split('\n').map((n) => n.trim()).filter((n) => n.startsWith('sbuild-'));
    report.containersSeen = names.length;
    for (const name of names) await exec('docker', ['rm', '-f', name]).catch(() => undefined);
  } catch {
    report.containersSeen = null;
  }
}

write();
console.log(JSON.stringify({ windowSwitch: report.windowSwitch, messages: report.messages, editorExit: report.editorExit }));
