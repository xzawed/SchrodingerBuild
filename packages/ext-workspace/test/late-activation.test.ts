import { describe, expect, it } from 'vitest';
import { activateLate, activationEventsOf, isGlobPattern, type ExtensionView, type LateActivationDeps } from '../src/late-activation.js';

const SELF = 'sbuild.sbuild-workspace';

const VITEST: ExtensionView = {
  id: 'vitest.explorer',
  isActive: false,
  activationEvents: ['workspaceContains:**/*{vite,vitest}*.config*.{ts,js,mjs,cjs,cts,mts}', 'workspaceContains:node_modules/.bin/vitest'],
};

/** Deps over a fixed set of existing patterns, recording every check and activation. */
function deps(extensions: ExtensionView[], present: readonly string[], over: Partial<LateActivationDeps> = {}) {
  const checked: string[] = [];
  const activated: string[] = [];
  const d: LateActivationDeps = {
    extensions,
    selfId: SELF,
    exists: async (p) => {
      checked.push(p);
      return present.includes(p);
    },
    activate: async (id) => {
      activated.push(id);
    },
    running: () => true,
    ...over,
  };
  return { d, checked, activated };
}

describe('activateLate', () => {
  it('activates an inactive extension whose workspaceContains pattern now exists', async () => {
    // vitest.explorer declares only workspaceContains; the extension host checked it while /workspace was still empty.
    const { d, activated } = deps([VITEST], ['**/*{vite,vitest}*.config*.{ts,js,mjs,cjs,cts,mts}']);
    expect(await activateLate(d)).toEqual(['vitest.explorer']);
    expect(activated).toEqual(['vitest.explorer']);
  });

  it('activates on a later pattern when the first does not exist, and stops checking at the first that does', async () => {
    const three: ExtensionView = { ...VITEST, activationEvents: ['workspaceContains:a', 'workspaceContains:b', 'workspaceContains:c'] };
    const { d, checked, activated } = deps([three], ['b', 'c']);
    await activateLate(d);
    expect(checked).toEqual(['a', 'b']);
    expect(activated).toEqual(['vitest.explorer']);
  });

  it('leaves an extension alone when none of its patterns exist', async () => {
    const { d, activated } = deps([VITEST], []);
    expect(await activateLate(d)).toEqual([]);
    expect(activated).toEqual([]);
  });

  it('skips active extensions, this extension, and extensions without workspaceContains, without checking their patterns', async () => {
    const { d, checked, activated } = deps(
      [
        { id: 'already.active', isActive: true, activationEvents: ['workspaceContains:x'] },
        { id: 'Sbuild.Sbuild-Workspace', isActive: false, activationEvents: ['workspaceContains:x'] },
        { id: 'on.language', isActive: false, activationEvents: ['onLanguage:typescript', 'workspaceContains:'] },
      ],
      ['x'],
    );
    expect(await activateLate(d)).toEqual([]);
    expect(checked).toEqual([]);
    expect(activated).toEqual([]);
  });

  it('checks a pattern shared by several extensions once and starts them in order', async () => {
    const { d, checked, activated } = deps(
      [
        { id: 'b.second', isActive: false, activationEvents: ['workspaceContains:package.json'] },
        { id: 'a.first', isActive: false, activationEvents: ['workspaceContains:package.json'] },
      ],
      ['package.json'],
    );
    await activateLate(d);
    expect(checked).toEqual(['package.json']);
    expect(activated).toEqual(['b.second', 'a.first']);
  });

  it('treats a check that rejects or throws synchronously as absent', async () => {
    const rejecting = deps([VITEST], [], {
      exists: async () => {
        throw new Error('search failed');
      },
    });
    expect(await activateLate(rejecting.d)).toEqual([]);
    const throwing = deps([VITEST], [], {
      exists: () => {
        throw new Error('search failed');
      },
    });
    expect(await activateLate(throwing.d)).toEqual([]);
  });

  it('goes on to the next extension when an activation fails', async () => {
    const two: ExtensionView[] = [
      { id: 'fails.first', isActive: false, activationEvents: ['workspaceContains:x'] },
      { id: 'then.second', isActive: false, activationEvents: ['workspaceContains:x'] },
    ];
    const attempted: string[] = [];
    const { d } = deps(two, ['x'], {
      activate: async (id) => {
        attempted.push(id);
        if (id === 'fails.first') throw new Error('activation failed');
      },
    });
    expect(await activateLate(d)).toEqual(['fails.first', 'then.second']);
    expect(attempted).toEqual(['fails.first', 'then.second']);
  });

  it('does not wait for an activation: one that never settles holds back none of the later ones', async () => {
    const three: ExtensionView[] = [
      { id: 'never.settles', isActive: false, activationEvents: ['workspaceContains:x'] },
      { id: 'throws.at.once', isActive: false, activationEvents: ['workspaceContains:y'] },
      { id: 'then.third', isActive: false, activationEvents: ['workspaceContains:z'] },
    ];
    const started: string[] = [];
    const { d, checked } = deps(three, ['x', 'y', 'z'], {
      activate: (id) => {
        started.push(id);
        if (id === 'throws.at.once') throw new Error('activation failed');
        return id === 'never.settles' ? new Promise<void>(() => {}) : Promise.resolve();
      },
    });
    const done = await Promise.race([activateLate(d), new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 1_000))]);
    expect(done).toEqual(['never.settles', 'throws.at.once', 'then.third']);
    expect(started).toEqual(['never.settles', 'throws.at.once', 'then.third']);
    expect(checked).toEqual(['x', 'y', 'z']);
  });

  it('stops when the session ends: no further checks or activations', async () => {
    let live = true;
    const two: ExtensionView[] = [
      { id: 'first.ext', isActive: false, activationEvents: ['workspaceContains:x'] },
      { id: 'second.ext', isActive: false, activationEvents: ['workspaceContains:y'] },
    ];
    const { d, checked, activated } = deps(two, ['x', 'y'], {
      running: () => live,
      activate: async (id) => {
        activated.push(id);
        live = false; // WS.stop or the ping deadline arrives while the first extension starts
      },
    });
    expect(await activateLate(d)).toEqual(['first.ext']);
    expect(checked).toEqual(['x']);
    expect(activated).toEqual(['first.ext']);
  });

  it('does not activate when the session ended during the check', async () => {
    let live = true;
    const { d, activated } = deps([VITEST], [], {
      running: () => live,
      exists: async () => {
        live = false;
        return true;
      },
    });
    expect(await activateLate(d)).toEqual([]);
    expect(activated).toEqual([]);
  });
});

describe('activationEventsOf', () => {
  it('keeps the string entries of activationEvents', () => {
    expect(activationEventsOf({ activationEvents: ['workspaceContains:a', 3, null, 'onLanguage:go'] })).toEqual(['workspaceContains:a', 'onLanguage:go']);
  });

  it('is empty for a manifest without a list', () => {
    expect(activationEventsOf({})).toEqual([]);
    expect(activationEventsOf({ activationEvents: 'workspaceContains:a' })).toEqual([]);
    expect(activationEventsOf(undefined)).toEqual([]);
  });
});

describe('isGlobPattern', () => {
  it('is a glob only with * or ?, as in the remote extension host', () => {
    expect(isGlobPattern('**/*{vite,vitest}*.config*.{ts,js}')).toBe(true);
    expect(isGlobPattern('src/?.ts')).toBe(true);
    // The host checks these as literal paths, so a file named a.json or vitest.config.ts does not start the extension.
    expect(isGlobPattern('[ab].json')).toBe(false);
    expect(isGlobPattern('vitest.config.{ts,js}')).toBe(false);
    expect(isGlobPattern('node_modules/.bin/vitest')).toBe(false);
    expect(isGlobPattern('Cargo.toml')).toBe(false);
  });
});
