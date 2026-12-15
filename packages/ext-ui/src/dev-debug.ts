// Debug-adapter reads for the e2e harness (`debugRun`, `debugValues`), kept free of `vscode` so they can be tested.

/** The part of `vscode.DebugSession` these reads use. */
export interface DapSession {
  customRequest(command: string, args?: unknown): PromiseLike<unknown>;
}

interface DapScope {
  variablesReference: number;
  expensive?: boolean;
}

interface DapVariable {
  name?: string;
  value?: string;
  variablesReference?: number;
}

async function variablesOf(session: DapSession, variablesReference: number): Promise<DapVariable[]> {
  const r = (await session.customRequest('variables', { variablesReference })) as { variables?: DapVariable[] };
  return r.variables ?? [];
}

/**
 * `variable`, or its child named `child` (`[1]` of a vector, a field), equals `expect`. Compared in memory; the value
 * itself never leaves this function. The first scope that has `variable` decides, as the editor shows that one (a
 * shadowed name further down is not read). A variable without children (`variablesReference` 0) has no child to
 * find, and no request is sent for it.
 * Reads the cheap scopes first, then the expensive ones in the adapter's order: js-debug 1.140 (VS Code 1.150) marks an
 * ES module's scope expensive, and a top-level `const` of a `.ts` file run by Node lives there (M5-B1 e2e). The editor
 * shows that scope to the user on request, so its variables count.
 */
export async function valueEquals(
  session: DapSession,
  frameId: number,
  variable: string,
  child: string | undefined,
  expect: string,
): Promise<{ found: boolean; matches: boolean }> {
  const scopes = (await session.customRequest('scopes', { frameId })) as { scopes?: DapScope[] };
  const all = (scopes.scopes ?? []).filter((s) => s.variablesReference > 0);
  const ordered = [...all.filter((s) => s.expensive !== true), ...all.filter((s) => s.expensive === true)];
  for (const scope of ordered) {
    const v = (await variablesOf(session, scope.variablesReference)).find((x) => x.name === variable);
    if (v === undefined) continue;
    if (child === undefined) return { found: true, matches: v.value === expect };
    const ref = v.variablesReference ?? 0;
    if (!(ref > 0)) return { found: false, matches: false };
    const c = (await variablesOf(session, ref)).find((x) => x.name === child);
    return c === undefined ? { found: false, matches: false } : { found: true, matches: c.value === expect };
  }
  return { found: false, matches: false };
}

/** `valueEquals` without a child. */
export async function variableEquals(session: DapSession, frameId: number, name: string, expect: string): Promise<{ found: boolean; matches: boolean }> {
  return valueEquals(session, frameId, name, undefined, expect);
}
