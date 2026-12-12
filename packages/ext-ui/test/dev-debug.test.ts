import { describe, expect, it } from 'vitest';
import { variableEquals, type DapSession } from '../src/dev-debug.js';

interface FakeScope {
  name: string;
  variablesReference: number;
  expensive?: boolean;
  variables: Array<{ name: string; value: string }>;
}

/** A debug session that answers `scopes` and `variables` from a fixed table, and records which scopes were read. */
function fakeSession(scopes: FakeScope[]): DapSession & { read: string[] } {
  const read: string[] = [];
  return {
    read,
    async customRequest(command: string, args?: unknown) {
      if (command === 'scopes') return { scopes: scopes.map(({ name, variablesReference, expensive }) => ({ name, variablesReference, expensive })) };
      if (command === 'variables') {
        const ref = (args as { variablesReference: number }).variablesReference;
        const scope = scopes.find((s) => s.variablesReference === ref);
        if (scope === undefined) throw new Error(`no scope ${ref}`);
        read.push(scope.name);
        return { variables: scope.variables };
      }
      throw new Error(`unexpected ${command}`);
    },
  };
}

const GLOBAL: FakeScope = { name: 'Global', variablesReference: 9, expensive: true, variables: [{ name: 'process', value: 'process {…}' }] };

describe('variableEquals', () => {
  it('finds the variable in a cheap scope without reading the expensive ones', async () => {
    const s = fakeSession([{ name: 'Local', variablesReference: 1, variables: [{ name: 'answer', value: '42' }] }, GLOBAL]);
    expect(await variableEquals(s, 7, 'answer', '42')).toEqual({ found: true, matches: true });
    expect(s.read).toEqual(['Local']);
  });

  it('finds a top-level const of an ES module in the Module scope that js-debug 1.140 marks expensive', async () => {
    // VS Code 1.150's js-debug sets `expensive` for type "module" as well as "global" (M5-B1 e2e). The editor still shows
    // the value when the user opens that scope, so the harness reads expensive scopes after the cheap ones.
    const s = fakeSession([
      { name: 'Local', variablesReference: 1, variables: [] },
      { name: 'Module', variablesReference: 2, expensive: true, variables: [{ name: 'answer', value: '42' }] },
      GLOBAL,
    ]);
    expect(await variableEquals(s, 7, 'answer', '42')).toEqual({ found: true, matches: true });
    expect(s.read).toEqual(['Local', 'Module']);
  });

  it('reads a cheap scope before an expensive one the adapter lists first', async () => {
    const s = fakeSession([
      { name: 'Shadow', variablesReference: 3, expensive: true, variables: [{ name: 'answer', value: '0' }] },
      { name: 'Local', variablesReference: 1, variables: [{ name: 'answer', value: '42' }] },
    ]);
    expect(await variableEquals(s, 7, 'answer', '42')).toEqual({ found: true, matches: true });
    expect(s.read).toEqual(['Local']);
  });

  it('reports a wrong value as found but not matching', async () => {
    const s = fakeSession([{ name: 'Local', variablesReference: 1, variables: [{ name: 'answer', value: '41' }] }]);
    expect(await variableEquals(s, 7, 'answer', '42')).toEqual({ found: true, matches: false });
  });

  it('reports a missing variable after reading every scope that has variables', async () => {
    const s = fakeSession([
      { name: 'Empty', variablesReference: 0, variables: [] },
      { name: 'Local', variablesReference: 1, variables: [{ name: 'other', value: '42' }] },
      GLOBAL,
    ]);
    expect(await variableEquals(s, 7, 'answer', '42')).toEqual({ found: false, matches: false });
    expect(s.read).toEqual(['Local', 'Global']);
  });
});
