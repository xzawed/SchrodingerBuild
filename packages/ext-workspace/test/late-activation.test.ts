import { describe, expect, it } from 'vitest';
import { activationEventsOf, extensionsToActivate, isGlobPattern, type ExtensionView } from '../src/late-activation.js';

const SELF = 'sbuild.sbuild-workspace';

/** `exists` over a fixed set of patterns, recording each call. */
function existsOver(present: readonly string[]): ((p: string) => Promise<boolean>) & { calls: string[] } {
  const calls: string[] = [];
  const fn = async (p: string) => {
    calls.push(p);
    return present.includes(p);
  };
  return Object.assign(fn, { calls });
}

const VITEST: ExtensionView = {
  id: 'vitest.explorer',
  isActive: false,
  activationEvents: ['workspaceContains:**/*{vite,vitest}*.config*.{ts,js,mjs,cjs,cts,mts}', 'workspaceContains:node_modules/.bin/vitest'],
};

describe('extensionsToActivate', () => {
  it('activates an inactive extension whose workspaceContains pattern now exists', async () => {
    // vitest.explorer declares only workspaceContains; the extension host checked it while /workspace was still empty.
    const exists = existsOver(['**/*{vite,vitest}*.config*.{ts,js,mjs,cjs,cts,mts}']);
    expect(await extensionsToActivate([VITEST], SELF, exists)).toEqual(['vitest.explorer']);
  });

  it('activates on a later pattern when the first does not exist, and stops checking at the first that does', async () => {
    const three: ExtensionView = { ...VITEST, activationEvents: ['workspaceContains:a', 'workspaceContains:b', 'workspaceContains:c'] };
    const exists = existsOver(['b', 'c']);
    expect(await extensionsToActivate([three], SELF, exists)).toEqual(['vitest.explorer']);
    expect(exists.calls).toEqual(['a', 'b']);
  });

  it('leaves an extension alone when none of its patterns exist', async () => {
    expect(await extensionsToActivate([VITEST], SELF, existsOver([]))).toEqual([]);
  });

  it('skips active extensions, this extension, and extensions without workspaceContains, without checking their patterns', async () => {
    const exists = existsOver(['x']);
    const exts: ExtensionView[] = [
      { id: 'already.active', isActive: true, activationEvents: ['workspaceContains:x'] },
      { id: 'Sbuild.Sbuild-Workspace', isActive: false, activationEvents: ['workspaceContains:x'] },
      { id: 'on.language', isActive: false, activationEvents: ['onLanguage:typescript', 'workspaceContains:'] },
    ];
    expect(await extensionsToActivate(exts, SELF, exists)).toEqual([]);
    expect(exists.calls).toEqual([]);
  });

  it('checks a pattern shared by several extensions once and keeps their order', async () => {
    const exists = existsOver(['package.json']);
    const exts: ExtensionView[] = [
      { id: 'b.second', isActive: false, activationEvents: ['workspaceContains:package.json'] },
      { id: 'a.first', isActive: false, activationEvents: ['workspaceContains:package.json'] },
    ];
    expect(await extensionsToActivate(exts, SELF, exists)).toEqual(['b.second', 'a.first']);
    expect(exists.calls).toEqual(['package.json']);
  });

  it('treats a pattern whose check throws as absent', async () => {
    const exists = async () => {
      throw new Error('search failed');
    };
    expect(await extensionsToActivate([VITEST], SELF, exists)).toEqual([]);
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
  it('tells a glob from a path relative to the folder', () => {
    expect(isGlobPattern('**/*{vite,vitest}*.config*.{ts,js}')).toBe(true);
    expect(isGlobPattern('src/?.ts')).toBe(true);
    expect(isGlobPattern('[ab].json')).toBe(true);
    expect(isGlobPattern('node_modules/.bin/vitest')).toBe(false);
    expect(isGlobPattern('Cargo.toml')).toBe(false);
  });
});
