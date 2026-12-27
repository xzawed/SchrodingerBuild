// VS Code installs a language bundle with the editor server CLI in the container, item by item (M3-B design 5.5).
// A VSIX item (the C# fork, M5 language design 7) is first copied into the container. No vscode: the tests load it.
import type { BundleItem } from './languages.js';

/** Where a language VSIX is copied before the server CLI installs it. Removed after each install. */
export const LANG_VSIX_IN_CONTAINER = '/tmp/sbuild-lang.vsix';
/** docker exec's timeout for one install; `timeout` inside the container stops the CLI 5 s earlier. */
export const LANGUAGE_CLI_TIMEOUT_MS = 90_000;
/** Copying a language VSIX (the C# fork is 82 MB) gets its own limit. */
export const LANGUAGE_VSIX_COPY_TIMEOUT_MS = 120_000;

/**
 * docker exec's timeout for the install of the workspace extension's own VSIX, a local file. The setup refreshes the
 * container's alive file meanwhile, so this limit, and `timeout` inside the container 5 s earlier, ends an install that
 * hangs: well below ALIVE_TIMEOUT_SEC (container.ts).
 */
export const WORKSPACE_CLI_TIMEOUT_MS = 120_000;
/** The same for copying that VSIX (under 1 MB) into the container. */
export const WORKSPACE_COPY_TIMEOUT_MS = 60_000;

/** Reads the VSIX from stdin into `vsix`, a fixed path in the container; `timeout` as in `CliStep.copyScript`. */
export function workspaceCopyScript(vsix: string): string {
  return `timeout ${WORKSPACE_COPY_TIMEOUT_MS / 1000 - 5} cat > ${vsix}`;
}

/** The server CLI command that installs the workspace extension from `vsix`, a file in the container. */
export function workspaceCliArgs(serverDir: string, vsix: string): string[] {
  return ['timeout', String(WORKSPACE_CLI_TIMEOUT_MS / 1000 - 5), `${serverDir}/bin/code-server`, '--install-extension', vsix, '--force'];
}

/**
 * `copyScript` reads the VSIX from stdin into `copyTo`. docker exec's timeout only stops the client, so `timeout`
 * also stops `cat` in the container, before that limit: a copy still writing could otherwise outlive the `rm -f`.
 */
export type CliStep =
  | { kind: 'gallery'; id: string; argv: string[] }
  | { kind: 'vsix'; id: string; resource: string; copyTo: string; copyScript: string; argv: string[] };

/** The server CLI commands for the items, in bundle order. `serverDir` is the VS Code server folder. */
export function serverCliSteps(items: BundleItem[], serverDir: string): CliStep[] {
  const cli = ['timeout', String(LANGUAGE_CLI_TIMEOUT_MS / 1000 - 5), `${serverDir}/bin/code-server`, '--install-extension'];
  const copyScript = `timeout ${LANGUAGE_VSIX_COPY_TIMEOUT_MS / 1000 - 5} cat > ${LANG_VSIX_IN_CONTAINER}`;
  return items.map((item) =>
    item.from === 'gallery'
      ? { kind: 'gallery', id: item.id, argv: [...cli, item.id] }
      : {
          kind: 'vsix',
          id: item.id,
          resource: item.resource,
          copyTo: LANG_VSIX_IN_CONTAINER,
          copyScript,
          argv: [...cli, LANG_VSIX_IN_CONTAINER, '--force'],
        },
  );
}

export interface CliStepRunner {
  /** Copies the VSIX of a `vsix` step to its `copyTo`; false when that failed, `'told'` when the user knows why. */
  copy(step: Extract<CliStep, { kind: 'vsix' }>): Promise<boolean | 'told'>;
  /** Runs the step's `argv`; false when the install failed. */
  install(step: CliStep): Promise<boolean>;
  /** Removes the copied VSIX, after the install or a failed copy. */
  remove(step: Extract<CliStep, { kind: 'vsix' }>): Promise<void>;
}

/**
 * Runs the steps one at a time. A failed copy or install counts one failure (`told`: the user knows already) and the next item still runs, so one
 * missing extension does not cost the others. Stops before the next step once `ended()` is true, and before the
 * install of a VSIX whose copy outlasted the session; the copied file is removed either way.
 */
export async function runServerCliSteps(steps: CliStep[], runner: CliStepRunner, ended: () => boolean): Promise<{ installed: number; failed: number; told: number }> {
  let installed = 0;
  let failed = 0;
  let told = 0;
  for (const step of steps) {
    if (ended()) break;
    let ok: boolean | 'told';
    if (step.kind === 'vsix') {
      try {
        ok = await runner.copy(step);
        if (ok === true && ended()) break;
        if (ok === true) ok = await runner.install(step);
      } finally {
        await runner.remove(step);
      }
    } else {
      ok = await runner.install(step);
    }
    if (ok === 'told') told++;
    else if (ok) installed++;
    else failed++;
  }
  return { installed, failed, told };
}
