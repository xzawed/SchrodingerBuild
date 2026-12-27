// Starting extensions that missed their workspaceContains event, once WS.start or import has filled /workspace.
//
// The extension host checks `workspaceContains:` activation events when it starts and when workspace folders change, not
// when files appear. In an sbuild container the folder is still empty then: the engine unpacks /workspace only after
// sbuild-ui calls WS.start. An extension that declares nothing else (vitest.explorer) therefore never started in any
// session after the one that installed it, and the test view stayed empty (M5-B1 e2e). This repeats the host's check
// against the filled folder. Kept free of `vscode` so it can be tested.
//
// It follows the remote host's check (VS Code 1.150 extensionHostProcess.js): a pattern with `*` or `?` is searched, any
// other is a path under the folder; a search gives up after 7 s. Unlike the host, the search cannot follow ignore files
// or the user's search.exclude (no public API does); it leaves out the default search.exclude folders. The difference
// goes one way only: an extension can start when only ignored or excluded files match.

/** What this module reads from a `vscode.Extension`. */
export interface ExtensionView {
  id: string;
  isActive: boolean;
  activationEvents: readonly string[];
}

export interface LateActivationDeps {
  extensions: readonly ExtensionView[];
  /** This extension's ID; never activated here. */
  selfId: string;
  /** Whether the pattern matches in the workspace folder. A check that throws or rejects counts as no match. */
  exists(pattern: string): Promise<boolean>;
  /** Starts the extension. Its end is not waited for, and a failure is the extension's own to report. */
  activate(id: string): Promise<void>;
  /** False once the session that filled the folder has ended or locked; nothing further is checked or started. */
  running(): boolean;
}

const PREFIX = 'workspaceContains:';

/** Left out of the glob search: the folders of the default search.exclude that the host's check follows. */
export const GLOB_EXCLUDE = '{**/node_modules/**,**/bower_components/**}';

/** The host's limit for one glob search; past it the pattern counts as not found. */
export const GLOB_TIMEOUT_MS = 7_000;

/** The string entries of a manifest's `activationEvents`. */
export function activationEventsOf(packageJSON: unknown): string[] {
  const events = (packageJSON as { activationEvents?: unknown } | undefined)?.activationEvents;
  return Array.isArray(events) ? events.filter((e): e is string => typeof e === 'string') : [];
}

/** True when the host searches for the pattern; otherwise it checks a path relative to the folder. */
export function isGlobPattern(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?');
}

/**
 * Starts, in the order given, each inactive extension other than `selfId` that has a `workspaceContains:` pattern
 * `exists` finds. Each distinct pattern is checked once. Returns the IDs it started; their activations may still run.
 */
export async function activateLate(deps: LateActivationDeps): Promise<string[]> {
  const checked = new Map<string, Promise<boolean>>();
  const check = (pattern: string): Promise<boolean> => {
    let found = checked.get(pattern);
    if (found === undefined) {
      found = Promise.resolve()
        .then(() => deps.exists(pattern))
        .catch(() => false);
      checked.set(pattern, found);
    }
    return found;
  };
  const self = deps.selfId.toLowerCase();
  const tried: string[] = [];
  for (const ext of deps.extensions) {
    if (ext.isActive || ext.id.toLowerCase() === self) continue;
    for (const event of ext.activationEvents) {
      if (!event.startsWith(PREFIX) || event.length === PREFIX.length) continue;
      if (!deps.running()) return tried;
      if (!(await check(event.slice(PREFIX.length)))) continue;
      if (!deps.running()) return tried;
      tried.push(ext.id);
      // Not awaited: an `activate()` that never settles must not hold back the extensions after it.
      void (async () => deps.activate(ext.id))().catch(() => undefined);
      break;
    }
  }
  return tried;
}
