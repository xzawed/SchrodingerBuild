#!/usr/bin/env node
// Extension-host measurement. No Dev Containers. Downloads VS Code via @vscode/test-electron.
// R5 and the untitled collector run in sbuild-ui. R6, R7 and R8 run in sbuild-workspace on a local
// folder at /workspace, so the tracker's /workspace path check is the same one the container uses.
// Writes counts and booleans to the path in SBUILD_LAYER2_OUT. Does not print document text.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(join(ROOT, 'packages/ext-ui/package.json'));
const { downloadAndUnzipVSCode, runTests } = require('@vscode/test-electron');

const OUT = process.env.SBUILD_LAYER2_OUT ?? join(tmpdir(), 'sbuild-layer2-report.json');
const dir = join(tmpdir(), 'sbuild-layer2');
mkdirSync(dir, { recursive: true });

execFileSync('corepack', ['pnpm', '--filter', 'sbuild-ui', 'run', 'build:dev'], { cwd: ROOT, stdio: 'inherit' });
execFileSync('corepack', ['pnpm', '--filter', 'sbuild-workspace', 'run', 'build:dev'], { cwd: ROOT, stdio: 'inherit' });

function gitRepo() {
  const repo = join(dir, 'nonempty');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', repo], { stdio: 'ignore' });
  execFileSync('git', ['config', '--local', 'user.email', 'dev@e2e.local'], { cwd: repo });
  execFileSync('git', ['config', '--local', 'user.name', 'dev'], { cwd: repo });
  execFileSync('git', ['config', '--local', 'sbuild.projectId', '00000000-0000-4000-8000-000000000001'], { cwd: repo });
  writeFileSync(join(repo, 'README'), 'not empty\n');
  return repo;
}

const report = { layer: 2, host: 'linux', extensionHost: true, devContainer: false };
const code = await downloadAndUnzipVSCode('stable');
writeFileSync(join(dir, 'vscode-path'), code);

const repo = gitRepo();
const queue = join(dir, 'queue.json');
const log = join(dir, 'ui.jsonl');
writeFileSync(queue, JSON.stringify({ runId: 'layer2', steps: [{ step: 'command', id: 'sbuild.importCode' }] }));
const uiResult = join(dir, 'ui-result.json');
try {
  await runTests({
    vscodeExecutablePath: code,
    extensionDevelopmentPath: join(ROOT, 'packages/ext-ui'),
    extensionTestsPath: join(ROOT, 'scripts/e2e/layer2/ui-runner.cjs'),
    launchArgs: [repo, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-gpu'],
    extensionTestsEnv: {
      SBUILD_DEV_SCRIPT: queue,
      SBUILD_DEV_LOG: log,
      SBUILD_LAYER2: '1',
      SBUILD_LAYER2_RESULT: uiResult,
    },
  });
  report.ui = { status: 'pass' };
} catch (err) {
  report.ui = { status: 'fail', error: err instanceof Error ? err.name : 'error' };
}

try {
  report.uiResult = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(uiResult, 'utf8')));
} catch {
  report.uiResult = { status: 'missing' };
}

// /workspace is the path the document tracker accepts. On this checkout it is often a symlink to the
// repository, and following it would write the fixture into the tree. Swap in a real empty directory
// for the run and put the symlink back afterwards.
function useDedicatedWorkspace() {
  const stat = lstatSync('/workspace', { throwIfNoEntry: false });
  if (stat?.isSymbolicLink() !== true) {
    execFileSync('sudo', ['-n', 'mkdir', '-p', '/workspace']);
    execFileSync('sudo', ['-n', 'chown', `${process.getuid()}:${process.getgid()}`, '/workspace']);
    return () => {};
  }
  const target = readlinkSync('/workspace');
  execFileSync('sudo', ['-n', 'rm', '/workspace']);
  execFileSync('sudo', ['-n', 'mkdir', '/workspace']);
  execFileSync('sudo', ['-n', 'chown', `${process.getuid()}:${process.getgid()}`, '/workspace']);
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (lstatSync('/workspace').isSymbolicLink()) return;
    rmSync('/workspace/note.txt', { force: true });
    execFileSync('sudo', ['-n', 'rm', '-rf', '/workspace']);
    execFileSync('sudo', ['-n', 'ln', '-s', target, '/workspace']);
  };
}

const restoreWorkspace = useDedicatedWorkspace();
process.on('SIGINT', () => {
  restoreWorkspace();
  process.exit(1);
});
process.on('SIGTERM', () => {
  restoreWorkspace();
  process.exit(1);
});
const wsResult = join(dir, 'ws-result.json');
const project = randomUUID();
try {
  await runTests({
    vscodeExecutablePath: code,
    extensionDevelopmentPath: join(ROOT, 'packages/ext-workspace'),
    extensionTestsPath: join(ROOT, 'scripts/e2e/layer2/ws-runner.cjs'),
    launchArgs: ['/workspace', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-gpu'],
    extensionTestsEnv: {
      SBUILD_LAYER2: '1',
      SBUILD_LAYER2_DIR: join(dir, 'drafts'),
      SBUILD_LAYER2_PROJECT: project,
      SBUILD_LAYER2_RESULT: wsResult,
    },
  });
  report.workspace = { status: 'pass' };
} catch (err) {
  report.workspace = { status: 'fail', error: err instanceof Error ? err.name : 'error' };
} finally {
  restoreWorkspace();
}
try {
  report.wsResult = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(wsResult, 'utf8')));
} catch {
  report.wsResult = { status: 'missing' };
}

writeFileSync(OUT, `${JSON.stringify(report)}\n`);
console.log(JSON.stringify({ ui: report.ui, workspace: report.workspace, out: 'written' }));
if (report.ui?.status !== 'pass' || report.workspace?.status !== 'pass') process.exit(1);
