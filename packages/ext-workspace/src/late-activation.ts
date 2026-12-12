// Starting extensions that missed their workspaceContains event, once WS.start or import has filled /workspace.
//
// The extension host checks `workspaceContains:` activation events when it starts and when workspace folders change, not
// when files appear. In an sbuild container the folder is still empty then: the engine unpacks /workspace only after
// sbuild-ui calls WS.start. An extension that declares nothing else (vitest.explorer) therefore never started in any
// session after the one that installed it, and the test view stayed empty (M5-B1 e2e). This repeats the host's check
// against the filled folder. Kept free of `vscode` so it can be tested.

/** What this module reads from a `vscode.Extension`. */
export interface ExtensionView {
  id: string;
  isActive: boolean;
  activationEvents: readonly string[];
}

const PREFIX = 'workspaceContains:';

/**
 * Left out of the glob search. The host's own check follows search.exclude and ignore files, whose defaults leave out
 * node_modules; without this a dependency's config file could start an extension the project does not use.
 */
export const GLOB_EXCLUDE = '**/node_modules/**';

/** The string entries of a manifest's `activationEvents`. */
export function activationEventsOf(packageJSON: unknown): string[] {
  const events = (packageJSON as { activationEvents?: unknown } | undefined)?.activationEvents;
  return Array.isArray(events) ? events.filter((e): e is string => typeof e === 'string') : [];
}

/** True when the host would search for the pattern as a glob; otherwise it is a path relative to the folder. */
export function isGlobPattern(pattern: string): boolean {
  return /[*?{}[\]]/.test(pattern);
}

/**
 * IDs of the inactive extensions, other than `selfId`, that have a `workspaceContains:` pattern `exists` finds, in the
 * order given. Each distinct pattern is checked once; a check that throws counts as not found.
 */
export async function extensionsToActivate(
  extensions: readonly ExtensionView[],
  selfId: string,
  exists: (pattern: string) => Promise<boolean>,
): Promise<string[]> {
  const checked = new Map<string, Promise<boolean>>();
  const check = (pattern: string): Promise<boolean> => {
    let found = checked.get(pattern);
    if (found === undefined) {
      found = exists(pattern).catch(() => false);
      checked.set(pattern, found);
    }
    return found;
  };
  const self = selfId.toLowerCase();
  const result: string[] = [];
  for (const ext of extensions) {
    if (ext.isActive || ext.id.toLowerCase() === self) continue;
    for (const event of ext.activationEvents) {
      if (!event.startsWith(PREFIX) || event.length === PREFIX.length) continue;
      if (await check(event.slice(PREFIX.length))) {
        result.push(ext.id);
        break;
      }
    }
  }
  return result;
}
