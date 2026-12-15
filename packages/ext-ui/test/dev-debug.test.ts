import { describe, expect, it } from 'vitest';
import { valueEquals, variableEquals, type DapSession } from '../src/dev-debug.js';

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

// M8 Task 4 (R3): a child of a variable, read by name, for values the Rust display scripts show as children.
type TreeVar = { name: string; value: string; variablesReference?: number };

/** Scopes, and the children of every variablesReference above them; records each `variables` request. */
function treeSession(scopes: Array<{ variablesReference: number; expensive?: boolean }>, children: Record<number, TreeVar[]>): DapSession & { asked: number[] } {
  const asked: number[] = [];
  return {
    asked,
    async customRequest(command: string, args?: unknown) {
      if (command === 'scopes') return { scopes };
      if (command === 'variables') {
        const ref = (args as { variablesReference: number }).variablesReference;
        asked.push(ref);
        const vars = children[ref];
        if (vars === undefined) throw new Error(`no variables ${ref}`);
        return { variables: vars };
      }
      throw new Error(`unexpected ${command}`);
    },
  };
}

describe('valueEquals', () => {
  const LOCAL = [{ variablesReference: 1 }];
  const tree = () =>
    treeSession(LOCAL, {
      1: [
        { name: 'text', value: '"m3b-text"' },
        { name: 'numbers', value: 'size=2', variablesReference: 9 },
        { name: 'answer', value: '42', variablesReference: 0 },
      ],
      9: [
        { name: '[0]', value: '6' },
        { name: '[1]', value: '7' },
      ],
    });

  it('valueEquals reads a child by name', async () => {
    expect(await valueEquals(tree(), 7, 'numbers', '[1]', '7')).toEqual({ found: true, matches: true });
    expect(await valueEquals(tree(), 7, 'numbers', '[1]', '8')).toEqual({ found: true, matches: false });
    // Without a child it compares the variable itself, as variableEquals does.
    expect(await valueEquals(tree(), 7, 'text', undefined, '"m3b-text"')).toEqual({ found: true, matches: true });
  });

  it('a missing child is not found', async () => {
    expect(await valueEquals(tree(), 7, 'numbers', '[5]', '7')).toEqual({ found: false, matches: false });
    expect(await valueEquals(tree(), 7, 'missing', '[0]', '7')).toEqual({ found: false, matches: false });
    // A variable without children: no request for reference 0.
    const s = tree();
    expect(await valueEquals(s, 7, 'answer', '[0]', '42')).toEqual({ found: false, matches: false });
    expect(s.asked).toEqual([1]);
    const plain = tree();
    expect(await valueEquals(plain, 7, 'text', '[0]', 'x')).toEqual({ found: false, matches: false });
    expect(plain.asked).toEqual([1]);
  });

  it('the first scope that has the variable decides, cheap before expensive', async () => {
    const scopes = [{ variablesReference: 2, expensive: true }, { variablesReference: 1 }];
    const kids = { 9: [{ name: '[1]', value: '7' }], 8: [{ name: '[1]', value: '8' }] };
    const both = treeSession(scopes, { 1: [{ name: 'numbers', value: 'size=2', variablesReference: 9 }], 2: [{ name: 'numbers', value: 'size=2', variablesReference: 8 }], ...kids });
    expect(await valueEquals(both, 7, 'numbers', '[1]', '7')).toEqual({ found: true, matches: true });
    expect(both.asked).toEqual([1, 9]);
    // The cheap one has no children: not found, and the shadowed expensive one is not read.
    const shadow = treeSession(scopes, { 1: [{ name: 'numbers', value: '0', variablesReference: 0 }], 2: [{ name: 'numbers', value: 'size=2', variablesReference: 8 }], ...kids });
    expect(await valueEquals(shadow, 7, 'numbers', '[1]', '8')).toEqual({ found: false, matches: false });
    expect(shadow.asked).toEqual([1]);
    // Only in the expensive scope: found there.
    const late = treeSession(scopes, { 1: [], 2: [{ name: 'numbers', value: 'size=2', variablesReference: 8 }], ...kids });
    expect(await valueEquals(late, 7, 'numbers', '[1]', '8')).toEqual({ found: true, matches: true });
    expect(late.asked).toEqual([1, 2, 8]);
  });

  it('variableEquals is unchanged', async () => {
    expect(await variableEquals(tree(), 7, 'text', '"m3b-text"')).toEqual({ found: true, matches: true });
    expect(await variableEquals(tree(), 7, 'numbers', 'size=2')).toEqual({ found: true, matches: true });
  });
});
