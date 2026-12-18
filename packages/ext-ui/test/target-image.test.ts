import { expect, test } from 'vitest';
import { devCacheTarget, planTargetTmpfs } from '../src/container.js';

const EDITOR = ['/workspace', '/repo', '/drafts', '/ignored', '/outbox', '/import', '/run/sbuild', '/root/.cursor-server', '/root/.vscode-server'];
const SYSTEM = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/usr', '/etc', '/proc', '/sys', '/dev', '/run', '/boot'];

function plan(caches: string[], writable: string[] = [], devCaches: Parameters<typeof planTargetTmpfs>[0]['devCaches'] = []) {
  return planTargetTmpfs({ caches, writable, devCaches });
}

// M13 design 5.7: a target tmpfs at, under or above an editor mount or a system folder would hide it.
test('editor mounts and system folders clash, above or below', () => {
  for (const base of [...EDITOR, ...SYSTEM]) {
    expect(plan([base])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
    expect(plan([`${base}/x`])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
    expect(plan([], [base])).toEqual({ kind: 'clash', at: 'build.writable[0]' });
    expect(plan([], [`${base}/x/y`])).toEqual({ kind: 'clash', at: 'build.writable[0]' });
  }
  expect(plan(['/usr/local/cargo'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  // Above an editor mount: /run is a system folder, /root/.vscode-server's parent /root is refused by isMountPath.
  expect(plan(['/cache/a', '/run'])).toEqual({ kind: 'clash', at: 'build.caches[1]' });
  // /root/.cache is beside /root/.vscode-server, not above it.
  expect(plan(['/root/.cache'])).toEqual({ kind: 'ok', tmpfs: [] });
  expect(plan(['/root/.vscode-server/x'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  // Segment by segment: /usrx and /workspaces are neither /usr nor /workspace.
  expect(plan(['/usrx', '/workspaces/a'])).toEqual({ kind: 'ok', tmpfs: ['/usrx', '/workspaces/a'] });
  // The first clash in caches, then writable, names the place.
  expect(plan(['/cache/a'], ['/cache/b', '/etc/x'])).toEqual({ kind: 'clash', at: 'build.writable[1]' });
});

test('a dev.caches path clashes before the /root skip', () => {
  const mod = devCacheTarget('go-modules');
  expect(mod).toBe('/root/go/pkg/mod');
  expect(plan([mod], [], ['go-modules'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  expect(plan(['/root/go'], [], ['go-modules'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  expect(plan([`${mod}/x`], [], ['go-modules'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  // Without that cache, the same paths are under /root and get no tmpfs of their own.
  expect(plan([mod, '/root/go'])).toEqual({ kind: 'ok', tmpfs: [] });
  // The parser refuses these (isMountPath), but the function still answers clash.
  for (const path of ['/', '/root', '/tmp', 'relative', '/cache/../usr', '/cache/./a', '', '/cache/a:ro']) {
    expect(plan([path])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  }
});

test('paths under /root or /tmp that do not clash are skipped', () => {
  expect(plan(['/root/.cache/x', '/tmp/build'])).toEqual({ kind: 'ok', tmpfs: [] });
  expect(plan(['/root/.cache/x', '/cache/a'], ['/tmp/build'])).toEqual({ kind: 'ok', tmpfs: ['/cache/a'] });
});

test('a path in both caches and writable mounts once', () => {
  expect(plan(['/cache/a'], ['/cache/a'])).toEqual({ kind: 'ok', tmpfs: ['/cache/a'] });
});

test('order is kept', () => {
  expect(plan(['/cache/b', '/cache/a'], ['/srv/out'])).toEqual({ kind: 'ok', tmpfs: ['/cache/b', '/cache/a', '/srv/out'] });
});
