// Debug-adapter reads for the e2e harness (`debugRun`), kept free of `vscode` so they can be tested.

/** The part of `vscode.DebugSession` these reads use. */
export interface DapSession {
  customRequest(command: string, args?: unknown): PromiseLike<unknown>;
}

interface DapScope {
  variablesReference: number;
  expensive?: boolean;
}

/**
 * Compared in memory; the value itself never leaves this function.
 * Reads the cheap scopes first, then the expensive ones in the adapter's order: js-debug 1.140 (VS Code 1.150) marks an
 * ES module's scope expensive, and a top-level `const` of a `.ts` file run by Node lives there (M5-B1 e2e). The editor
 * shows that scope to the user on request, so its variables count.
 */
export async function variableEquals(session: DapSession, frameId: number, name: string, expect: string): Promise<{ found: boolean; matches: boolean }> {
  const scopes = (await session.customRequest('scopes', { frameId })) as { scopes?: DapScope[] };
  const all = (scopes.scopes ?? []).filter((s) => s.variablesReference > 0);
  const ordered = [...all.filter((s) => s.expensive !== true), ...all.filter((s) => s.expensive === true)];
  for (const scope of ordered) {
    const vars = (await session.customRequest('variables', { variablesReference: scope.variablesReference })) as {
      variables?: Array<{ name?: string; value?: string }>;
    };
    const v = vars.variables?.find((x) => x.name === name);
    if (v !== undefined) return { found: true, matches: v.value === expect };
  }
  return { found: false, matches: false };
}
