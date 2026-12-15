import { expect, test } from 'vitest';
import { bundleNotice, bundleToInstall, declinedNotice, installDeclined, installOutcome, languageBundle, missingItems, pulledAlong } from '../src/extension-bundles.js';

// M3-B design 5.2 and 5.5.

test("languageBundle lists each editor's extensions", () => {
  const go = { items: [{ id: 'golang.go', from: 'gallery' }], skipped: [] };
  expect(languageBundle('go', 'cursor', 'amd64')).toEqual(go);
  expect(languageBundle('go', 'code', 'amd64')).toEqual(go);
  const python = {
    items: [
      { id: 'detachhead.basedpyright', from: 'gallery' },
      { id: 'ms-python.debugpy', from: 'gallery' },
    ],
    skipped: [],
  };
  expect(languageBundle('python', 'cursor', 'amd64')).toEqual(python);
  expect(languageBundle('python', 'code', 'amd64')).toEqual(python);
  expect(languageBundle('rust', 'cursor', 'amd64')).toEqual({
    items: [
      { id: 'rust-lang.rust-analyzer', from: 'vsix', resource: 'rust-analyzer-linux-x64.vsix' },
      { id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' },
    ],
    skipped: [],
  });
  expect(languageBundle('rust', 'code', 'amd64')).toEqual({
    items: [
      { id: 'rust-lang.rust-analyzer', from: 'gallery' },
      { id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' },
    ],
    skipped: [],
  });
  const node = { items: [{ id: 'vitest.explorer', from: 'gallery' }], skipped: [] };
  expect(languageBundle('node', 'cursor', 'amd64')).toEqual(node);
  expect(languageBundle('node', 'code', 'amd64')).toEqual(node);
  expect(languageBundle('cpp', 'cursor', 'amd64')).toEqual(CPP_BUNDLE);
  expect(languageBundle('cpp', 'code', 'amd64')).toEqual(CPP_BUNDLE);
  expect(languageBundle('java', 'cursor', 'amd64')).toEqual(JAVA_BUNDLE);
  expect(languageBundle('java', 'code', 'amd64')).toEqual(JAVA_BUNDLE);
});

const JAVA_BUNDLE = {
  items: [
    { id: 'redhat.java', from: 'gallery' },
    { id: 'vscjava.vscode-java-debug', from: 'gallery' },
    { id: 'vscjava.vscode-java-test', from: 'gallery' },
  ],
  skipped: [],
};

test('Java gets the same bundle on any architecture', () => {
  // All three are marketplace extensions (Open VSX for Cursor), and the test extension's two dependencies are the
  // other two items, so nothing is pulled along (M5-B3 plan Global Constraints).
  for (const arch of ['arm64', undefined]) {
    expect(languageBundle('java', 'cursor', arch)).toEqual(JAVA_BUNDLE);
    expect(languageBundle('java', 'code', arch)).toEqual(JAVA_BUNDLE);
  }
});

const CSHARP_RUNTIME = 'ms-dotnettools.vscode-dotnet-runtime';

test('C# gets the fork from the marketplace in Cursor and as a pinned VSIX in VS Code', () => {
  // Open VSX has the fork for Cursor on every architecture. The VS Code marketplace does not have it, so VS Code
  // installs the pinned linux-x64 VSIX after its dependency, the .NET runtime extension, from the marketplace (the
  // server CLI's handling of a VSIX's dependencies was not measured; M5-B4 plan).
  const cursor = {
    items: [
      { id: 'muhammad-sammy.csharp', from: 'gallery' },
      { id: 'nifty.nifty-dotnet', from: 'gallery' },
    ],
    skipped: [],
  };
  for (const arch of ['amd64', 'arm64', undefined]) expect(languageBundle('csharp', 'cursor', arch)).toEqual(cursor);
  expect(languageBundle('csharp', 'code', 'amd64')).toEqual({
    items: [
      { id: CSHARP_RUNTIME, from: 'gallery' },
      { id: 'muhammad-sammy.csharp', from: 'vsix', resource: 'csharp-linux-x64.vsix' },
      { id: 'nifty.nifty-dotnet', from: 'gallery' },
    ],
    skipped: [],
  });
  // No VSIX for other architectures: the runtime extension is of no use without the fork, so it goes too.
  for (const arch of ['arm64', undefined]) {
    expect(languageBundle('csharp', 'code', arch)).toEqual({ items: [{ id: 'nifty.nifty-dotnet', from: 'gallery' }], skipped: ['muhammad-sammy.csharp'] });
  }
  // The fork depends on the runtime extension: Cursor's marketplace install brings it, VS Code installs it as an item.
  expect(pulledAlong('muhammad-sammy.csharp', 'cursor')).toEqual([CSHARP_RUNTIME]);
  expect(pulledAlong('muhammad-sammy.csharp', 'code')).toEqual([]);
});

const CPP_BUNDLE = {
  items: [
    { id: 'llvm-vs-code-extensions.vscode-clangd', from: 'gallery' },
    { id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' },
    { id: 'matepek.vscode-catch2-test-adapter', from: 'gallery' },
  ],
  skipped: [],
};

test('C/C++ gets the same bundle on any architecture', () => {
  // All three are marketplace extensions: nothing to skip, unlike Rust's pinned VSIX (M5-B2 plan, Review Focus 4).
  for (const arch of ['arm64', undefined]) {
    expect(languageBundle('cpp', 'cursor', arch)).toEqual(CPP_BUNDLE);
    expect(languageBundle('cpp', 'code', arch)).toEqual(CPP_BUNDLE);
  }
});

test('Node.js gets the same bundle on any architecture', () => {
  // vitest.explorer is a marketplace extension, not a pinned VSIX: nothing to skip (M5-B1 plan, Review Focus 5).
  const node = { items: [{ id: 'vitest.explorer', from: 'gallery' }], skipped: [] };
  for (const arch of ['arm64', undefined]) {
    expect(languageBundle('node', 'cursor', arch)).toEqual(node);
    expect(languageBundle('node', 'code', arch)).toEqual(node);
  }
});

test('Cursor skips the rust-analyzer VSIX on other architectures', () => {
  for (const arch of ['arm64', undefined]) {
    expect(languageBundle('rust', 'cursor', arch)).toEqual({
      items: [{ id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' }],
      skipped: ['rust-lang.rust-analyzer'],
    });
  }
  // VS Code takes rust-analyzer from the marketplace for any architecture.
  expect(languageBundle('rust', 'code', 'arm64').skipped).toEqual([]);
});

// M5-B4 Review Focus 3: the C# fork already in the shared extensions volume is not installed again, also as a VSIX.
test('a VSIX item already in the listing is not installed again', () => {
  const items = languageBundle('csharp', 'code', 'amd64').items;
  const listing = { code: 0, stdout: ['extensions.json', 'muhammad-sammy.csharp-11.10.5-ga83ff0cc93-linux-x64', ''].join('\n') };
  expect(bundleToInstall(listing, items)).toEqual([
    { id: 'ms-dotnettools.vscode-dotnet-runtime', from: 'gallery' },
    { id: 'nifty.nifty-dotnet', from: 'gallery' },
  ]);
});

test('missingItems uses the extension listing', () => {
  const items = languageBundle('go', 'cursor', 'amd64').items;
  expect(missingItems(['extensions.json', 'golang.go-0.58.0'].join('\n'), items)).toEqual([]);
  expect(missingItems('extensions.json\n', items)).toEqual(items);
  const rust = languageBundle('rust', 'cursor', 'amd64').items;
  expect(missingItems('rust-lang.rust-analyzer-0.4.3114-linux-x64\n', rust)).toEqual([{ id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' }]);
});

test('bundleNotice names pulled-along extensions', () => {
  const cursor = bundleNotice(languageBundle('python', 'cursor', 'amd64').items, 'cursor');
  for (const id of ['detachhead.basedpyright', 'ms-python.debugpy', 'ms-python.python', 'anysphere.cursorpyright']) expect(cursor).toContain(id);
  expect(cursor).toContain('신뢰');
  // VS Code installs through the editor server CLI, which asks nothing.
  expect(bundleNotice(languageBundle('go', 'code', 'amd64').items, 'code')).not.toContain('신뢰');
  expect(pulledAlong('ms-python.debugpy', 'cursor')).toEqual(['ms-python.python', 'anysphere.cursorpyright']);
  // M3-B Task 10 (B10): VS Code's ms-python.python brings its extension pack, Pylance and the environments extension.
  expect(pulledAlong('ms-python.debugpy', 'code')).toEqual(['ms-python.python', 'ms-python.vscode-pylance', 'ms-python.vscode-python-envs']);
  const code = bundleNotice(languageBundle('python', 'code', 'amd64').items, 'code');
  for (const id of ['ms-python.vscode-pylance', 'ms-python.vscode-python-envs']) expect(code).toContain(id);
  expect(pulledAlong('golang.go', 'cursor')).toEqual([]);
  expect(pulledAlong('vitest.explorer', 'cursor')).toEqual([]);
  expect(pulledAlong('vitest.explorer', 'code')).toEqual([]);
});

test('the install and decline notices do not promise a debugger or a language server', () => {
  // Node.js installs only the Testing view; TypeScript and the debugger are built into the editor (M5-B1 review).
  const notice = bundleNotice(languageBundle('node', 'cursor', 'amd64').items, 'cursor');
  expect(notice).toContain('vitest.explorer');
  expect(notice).toContain('평문 코드를 읽습니다');
  expect(notice).not.toMatch(/디버거|언어 서버/);
  expect(declinedNotice('vitest.explorer')).toBe(
    'SchrodingerBuild: vitest.explorer를 설치하지 않아 그 확장의 기능(디버그, 언어 기능, 시험 화면 등) 없이 편집을 계속합니다.',
  );
});

test('installDeclined is the cancellation the trust dialog causes, nothing else', () => {
  const canceled = new Error('Canceled');
  canceled.name = 'Canceled';
  expect(installDeclined(canceled)).toBe(true);
  expect(installDeclined(new Error('Server returned 503'))).toBe(false);
  expect(installDeclined(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))).toBe(false);
  expect(installDeclined('Canceled')).toBe(false);
  expect(installDeclined(undefined)).toBe(false);
});

// Grok review of PR #102.
test('bundleToInstall installs nothing when the listing failed: reinstalling by ID asks for trust again (S6)', () => {
  const items = languageBundle('go', 'cursor', 'amd64').items;
  expect(bundleToInstall({ code: 1, stdout: '' }, items)).toBe('listingFailed');
  expect(bundleToInstall({ code: -1, stdout: 'golang.go-0.58.0' }, items)).toBe('listingFailed');
  expect(bundleToInstall({ code: 0, stdout: 'extensions.json\n' }, items)).toEqual(items);
  expect(bundleToInstall({ code: 0, stdout: 'golang.go-0.58.0\n' }, items)).toEqual([]);
});

test('installOutcome stops the loop after a timeout: the timed-out install may still show its dialog', () => {
  const named = (name: string) => Object.assign(new Error('x'), { name });
  expect(installOutcome(named('Canceled'))).toBe('declined');
  expect(installOutcome(named('TimeoutError'))).toBe('timeout');
  expect(installOutcome(named('Error'))).toBe('failed');
  expect(installOutcome('text')).toBe('failed');
});
