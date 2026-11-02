import { expect, test } from 'vitest';
import {
  attachedContainerUri,
  containerCheckVerdict,
  containerName,
  containerNameFromAuthority,
  containersExtensionId,
  editorKind,
  extensionInListing,
  imageTag,
  listExtensionsScript,
  machineSettings,
  runArgs,
  serverDir,
} from '../src/container.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const CLONE = '01234567-89ab-4cde-8f01-23456789abcd';

test('attachedContainerUri hex-encodes {"containerName":"/name"} and round-trips through containerNameFromAuthority', () => {
  const name = 'sbuild-0123456789ab';
  // {"containerName":"/sbuild-0123456789ab"} byte by byte
  const hex = '7b22636f6e7461696e65724e616d65223a222f736275696c642d303132333435363738396162227d';
  const uri = attachedContainerUri(name);
  expect(uri).toBe(`vscode-remote://attached-container+${hex}/workspace`);
  expect(containerNameFromAuthority(`attached-container+${hex}`)).toBe(name);

  expect(containerNameFromAuthority('ssh-remote+host')).toBeUndefined();
  expect(containerNameFromAuthority('attached-container+zz')).toBeUndefined();
  expect(containerNameFromAuthority(`attached-container+${Buffer.from('{"containerName":"x"}').toString('hex')}`)).toBeUndefined();
});

test('runArgs matches the fixed layout and has no env, no ports and no secret-shaped values', () => {
  const repoPath = 'D:\\Source\\my-repo';
  const args = runArgs({
    name: 'sbuild-0123456789ab',
    image: 'sbuild-dev-go:0.1.0',
    projectId: PROJECT,
    cloneId: CLONE,
    repoPath,
    kind: 'cursor',
  });
  expect(args).toEqual([
    'run', '-d',
    '--rm', '--read-only',
    '--tmpfs', '/workspace:exec,size=2g',
    '--tmpfs', '/root:exec,size=2g',
    '--tmpfs', '/tmp:exec,size=1g',
    '--tmpfs', '/run/sbuild:size=1m',
    '--name', 'sbuild-0123456789ab',
    '--label', 'io.sbuild=1',
    '--label', `io.sbuild.project=${PROJECT}`,
    '--label', `io.sbuild.clone=${CLONE}`,
    '--mount', `type=bind,source=${repoPath},target=/repo`,
    '--mount', 'type=volume,source=sbuild-cursor-bin,target=/root/.cursor-server/bin',
    '--mount', 'type=volume,source=sbuild-cursor-ext,target=/root/.cursor-server/extensions',
    'sbuild-dev-go:0.1.0',
  ]);

  const code = runArgs({ name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', kind: 'code' });
  expect(code).toContain('type=volume,source=sbuild-code-bin,target=/root/.vscode-server/bin');
  expect(code).toContain('type=volume,source=sbuild-code-ext,target=/root/.vscode-server/extensions');

  for (const a of [...args, ...code]) {
    expect(['-e', '--env', '--env-file', '-p', '--publish', '-P', '--publish-all']).not.toContain(a);
    expect(a.startsWith('--env')).toBe(false);
    expect(a.startsWith('--publish')).toBe(false);
    expect(a).not.toMatch(/(^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}([^A-Za-z0-9_-]|$)/);
    expect(a).not.toMatch(/(^|[^A-Za-z0-9+/])[A-Za-z0-9+/]{43}=([^A-Za-z0-9+/=]|$)/);
  }
});

test('runArgs rejects a repoPath with a comma or a double quote', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, kind: 'cursor' as const };
  expect(() => runArgs({ ...base, repoPath: 'D:\\a,b\\repo' })).toThrow();
  expect(() => runArgs({ ...base, repoPath: 'D:\\a"b\\repo' })).toThrow();
  expect(() => runArgs({ ...base, repoPath: '/home/u/a\nb' })).toThrow();
  expect(() => runArgs({ ...base, repoPath: '/home/u/a\tb' })).toThrow();
  expect(() => runArgs({ ...base, repoPath: 'D:\\a b\\repo' })).not.toThrow();
});

test('containerName is stable per clone', () => {
  expect(containerName(CLONE)).toBe('sbuild-0123456789ab');
  expect(containerName(CLONE)).toBe(containerName(CLONE));
  expect(containerName('fedcba98-7654-4321-8fed-cba987654321')).not.toBe(containerName(CLONE));
  expect(containerName(CLONE)).toMatch(/^sbuild-[0-9a-f]{12}$/);
});

test('editorKind and serverDir', () => {
  expect(editorKind('cursor')).toBe('cursor');
  expect(editorKind('vscode')).toBe('code');
  expect(editorKind('vscode-insiders')).toBe('code');
  expect(serverDir('cursor')).toBe('/root/.cursor-server');
  expect(serverDir('code')).toBe('/root/.vscode-server');
  expect(imageTag('go', '0.1.0')).toBe('sbuild-dev-go:0.1.0');
  expect(imageTag('python', '0.1.0')).toBe('sbuild-dev-python:0.1.0');
});

test('containersExtensionId maps each editor to its attached-container extension', () => {
  expect(containersExtensionId(editorKind('cursor'))).toBe('anysphere.remote-containers');
  expect(containersExtensionId(editorKind('vscode'))).toBe('ms-vscode-remote.remote-containers');
  expect(containersExtensionId(editorKind('vscode-insiders'))).toBe('ms-vscode-remote.remote-containers');
});

test('containerCheckVerdict ends only on a definite "not running"', () => {
  expect(containerCheckVerdict(true)).toBe('alive');
  expect(containerCheckVerdict(false)).toBe('gone');
  expect(containerCheckVerdict(undefined)).toBe('unknown');
});

test('machineSettings has the three autosave values from design 7', () => {
  const s = machineSettings();
  expect(s['files.autoSave']).toBe('afterDelay');
  expect(s['files.autoSaveDelay']).toBe(1000);
  expect(s['workbench.localHistory.enabled']).toBe(false);
  expect(s).toEqual({
    'files.autoSave': 'afterDelay',
    'files.autoSaveDelay': 1000,
    'workbench.localHistory.enabled': false,
    'go.toolsManagement.checkForUpdates': 'off',
    'go.toolsManagement.autoUpdate': false,
    'basedpyright.importStrategy': 'useBundled',
  });
});

test('extensionInListing finds <id>-<version> folders only', () => {
  const listing = ['extensions.json', 'sbuild.sbuild-workspace-0.1.0', 'golang.go-0.58.0', '.obsolete', ''].join('\n');
  expect(extensionInListing(listing, 'golang.go')).toBe(true);
  expect(extensionInListing(listing, 'detachhead.basedpyright')).toBe(false);
  expect(extensionInListing('detachhead.basedpyright-1.40.2-linux-x64\n', 'detachhead.basedpyright')).toBe(true);
  expect(extensionInListing('Golang.Go-0.58.0\r\n', 'golang.go')).toBe(true);
  // Another extension whose name merely starts with the ID.
  expect(extensionInListing('golang.go-nightly-2026.1.1\n', 'golang.go')).toBe(false);
});

test('extensionInListing skips folders the server marked obsolete', () => {
  const script = listExtensionsScript('cursor');
  expect(script).toContain('ls /root/.cursor-server/extensions;');
  expect(script).toContain('cat /root/.cursor-server/extensions/.obsolete');
  const separator = /echo (\S+);/.exec(script)![1]!;
  const out = (obsolete: string) => `golang.go-0.58.0-universal\n${separator}\n${obsolete}`;
  expect(extensionInListing(out(''), 'golang.go')).toBe(true);
  expect(extensionInListing(out('{"golang.go-0.58.0-universal":true}'), 'golang.go')).toBe(false);
  expect(extensionInListing(out('{"other.ext-1.0.0":true}'), 'golang.go')).toBe(true);
  expect(extensionInListing(out('not json'), 'golang.go')).toBe(true);
});
