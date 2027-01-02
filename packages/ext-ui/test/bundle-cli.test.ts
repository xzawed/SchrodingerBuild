import { expect, test } from 'vitest';
import { LANG_VSIX_IN_CONTAINER, WORKSPACE_CLI_TIMEOUT_MS, WORKSPACE_COPY_TIMEOUT_MS, runServerCliSteps, serverCliSteps, workspaceCliArgs, workspaceCopyScript, type CliStep } from '../src/bundle-cli.js';
import { ALIVE_TIMEOUT_SEC } from '../src/container.js';
import { languageBundle } from '../src/extension-bundles.js';

// M5-B4 Task 2: VS Code installs a language bundle with the editor server CLI, VSIX items from a file it copies into
// the container first (M5 language design 3.4, 7).

const DIR = '/root/.vscode-server/bin/abc123';

test('a gallery item installs by ID under timeout', () => {
  expect(serverCliSteps([{ id: 'nifty.nifty-dotnet', from: 'gallery' }], DIR)).toEqual([
    { kind: 'gallery', id: 'nifty.nifty-dotnet', argv: ['timeout', '85', `${DIR}/bin/code-server`, '--install-extension', 'nifty.nifty-dotnet'] },
  ]);
});

test('a VSIX item is copied to /tmp then installed from the file with --force', () => {
  expect(LANG_VSIX_IN_CONTAINER).toBe('/tmp/sbuild-lang.vsix');
  expect(serverCliSteps([{ id: 'muhammad-sammy.csharp', from: 'vsix', resource: 'csharp-linux-x64.vsix' }], DIR)).toEqual([
    {
      kind: 'vsix',
      id: 'muhammad-sammy.csharp',
      resource: 'csharp-linux-x64.vsix',
      copyTo: '/tmp/sbuild-lang.vsix',
      // timeout stops cat inside the container before docker exec's 120 s limit gives up on it (Grok review).
      copyScript: 'timeout 115 cat > /tmp/sbuild-lang.vsix',
      argv: ['timeout', '85', `${DIR}/bin/code-server`, '--install-extension', '/tmp/sbuild-lang.vsix', '--force'],
    },
  ]);
});

test('the workspace extension installs under timeout, well before the watch would end the container', () => {
  expect(workspaceCliArgs(DIR, '/tmp/x.vsix')).toEqual(['timeout', '115', `${DIR}/bin/code-server`, '--install-extension', '/tmp/x.vsix', '--force']);
  // A copy that outlived docker exec's limit would write into the file the next try copies.
  expect(workspaceCopyScript('/tmp/x.vsix')).toBe('timeout 55 cat > /tmp/x.vsix');
  expect(WORKSPACE_COPY_TIMEOUT_MS).toBe(60_000);
  // The setup refreshes the alive file while it installs, so the install's own limits must end a hung one: together with
  // the copy and the look for the server (60 s, docker.ts, execScript), still inside the watch's limit.
  expect(WORKSPACE_COPY_TIMEOUT_MS + 60_000 + WORKSPACE_CLI_TIMEOUT_MS).toBeLessThan(ALIVE_TIMEOUT_SEC * 1000);
});

test('keeps the bundle order', () => {
  // The .NET runtime extension first: the fork depends on it (M5-B4 plan).
  const steps = serverCliSteps(languageBundle('csharp', 'code', 'amd64').items, DIR);
  expect(steps.map((s) => [s.kind, s.id])).toEqual([
    ['gallery', 'ms-dotnettools.vscode-dotnet-runtime'],
    ['vsix', 'muhammad-sammy.csharp'],
    ['gallery', 'nifty.nifty-dotnet'],
  ]);
});

/** Runs the steps against made-up results; records what ran. The session ends right after the call `endOn`. */
async function run(steps: CliStep[], results: { copy?: Record<string, boolean | 'told'>; install?: Record<string, boolean> }, endOn?: string) {
  const calls: string[] = [];
  let ended = false;
  const counts = await runServerCliSteps(
    steps,
    {
      copy: async (step) => {
        calls.push(`copy ${step.id}`);
        if (calls.at(-1) === endOn) ended = true;
        return results.copy?.[step.id] ?? true;
      },
      install: async (step) => {
        calls.push(`install ${step.id}`);
        if (calls.at(-1) === endOn) ended = true;
        return results.install?.[step.id] ?? true;
      },
      remove: async (step) => {
        calls.push(`remove ${step.id}`);
      },
    },
    () => ended,
  );
  return { counts, calls };
}

const STEPS = serverCliSteps(languageBundle('csharp', 'code', 'amd64').items, DIR);

test('a failed copy or install counts one failure and moves on', async () => {
  // Review Focus 2: an 82 MB copy that fails skips that install, removes the partial file and goes on to the next item.
  const copyFailed = await run(STEPS, { copy: { 'muhammad-sammy.csharp': false } });
  expect(copyFailed.counts).toEqual({ installed: 2, failed: 1, told: 0 });
  expect(copyFailed.calls).toEqual([
    'install ms-dotnettools.vscode-dotnet-runtime',
    'copy muhammad-sammy.csharp',
    'remove muhammad-sammy.csharp',
    'install nifty.nifty-dotnet',
  ]);
  const installFailed = await run(STEPS, { install: { 'muhammad-sammy.csharp': false, 'nifty.nifty-dotnet': false } });
  expect(installFailed.counts).toEqual({ installed: 1, failed: 2, told: 0 });
  expect(installFailed.calls).toEqual([
    'install ms-dotnettools.vscode-dotnet-runtime',
    'copy muhammad-sammy.csharp',
    'install muhammad-sammy.csharp',
    'remove muhammad-sammy.csharp',
    'install nifty.nifty-dotnet',
  ]);
});

test('all installed counts every step', async () => {
  expect((await run(STEPS, {})).counts).toEqual({ installed: 3, failed: 0, told: 0 });
});

test('a download that failed is counted apart: the user was told why', async () => {
  // C# download design 4.5: not also the notice of a failed install, unless another item failed.
  const alone = await run(STEPS, { copy: { 'muhammad-sammy.csharp': 'told' } });
  expect(alone.counts).toEqual({ installed: 2, failed: 0, told: 1 });
  expect(alone.calls).toEqual([
    'install ms-dotnettools.vscode-dotnet-runtime',
    'copy muhammad-sammy.csharp',
    'remove muhammad-sammy.csharp',
    'install nifty.nifty-dotnet',
  ]);
  const both = await run(STEPS, { copy: { 'muhammad-sammy.csharp': 'told' }, install: { 'nifty.nifty-dotnet': false } });
  expect(both.counts).toEqual({ installed: 1, failed: 1, told: 1 });
});

test('stops once the session ends, and still removes the copied file', async () => {
  const ended = await run(STEPS, {}, 'install muhammad-sammy.csharp');
  expect(ended.calls).toEqual([
    'install ms-dotnettools.vscode-dotnet-runtime',
    'copy muhammad-sammy.csharp',
    'install muhammad-sammy.csharp',
    'remove muhammad-sammy.csharp',
  ]);
});

test('a session that ends during the copy skips that install and still removes the file', async () => {
  const ended = await run(STEPS, {}, 'copy muhammad-sammy.csharp');
  expect(ended.calls).toEqual(['install ms-dotnettools.vscode-dotnet-runtime', 'copy muhammad-sammy.csharp', 'remove muhammad-sammy.csharp']);
});
