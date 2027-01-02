import { expect, test } from 'vitest';
import {
  RUST_DEBUG_NOTICE_TEXT,
  adapterState,
  bundleNotice,
  bundleToInstall,
  declinedNotice,
  installDeclined,
  installOutcome,
  languageBundle,
  missingItems,
  parseToolCheck,
  pulledAlong,
  rustAdapterScript,
  rustDebugNotice,
  toolCheckScript,
  toolsNoticeText,
  type RustDebugNotice,
} from '../src/extension-bundles.js';
import { LLDB_DAP_PATH } from '../src/languages.js';
import { MESSAGE_IDS } from '../src/prompt-ids.js';
import { toolsNoticeKey } from '../src/state-keys.js';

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

test('Cursor skips the rust-analyzer VSIX where none is pinned', () => {
  for (const arch of ['riscv64', undefined]) {
    expect(languageBundle('rust', 'cursor', arch)).toEqual({
      items: [{ id: 'llvm-vs-code-extensions.lldb-dap', from: 'gallery' }],
      skipped: ['rust-lang.rust-analyzer'],
    });
  }
  expect(languageBundle('rust', 'cursor', 'arm64').skipped).toEqual([]);
  // VS Code takes rust-analyzer from the marketplace for any architecture.
  expect(languageBundle('rust', 'code', 'riscv64').skipped).toEqual([]);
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

// M8 design 5.4 and 5.10: the leftover-CodeLLDB notice and the missing-adapter notice of a Rust container.
const SEP = '--sbuild-obsolete--';
const WITH = `vadimcn.vscode-lldb-1.11.4\nllvm-vs-code-extensions.lldb-dap-0.4.1\n${SEP}\n`;
const OBSOLETE_ONLY = `vadimcn.vscode-lldb-1.11.4\nllvm-vs-code-extensions.lldb-dap-0.4.1\n${SEP}\n{"vadimcn.vscode-lldb-1.11.4":true}\n`;
const WITHOUT = `llvm-vs-code-extensions.lldb-dap-0.4.1\n${SEP}\n`;
const none: Record<RustDebugNotice, boolean> = { rustCodelldbLeftover: false, rustDebugAdapterMissing: false };
const ok = (stdout: string) => ({ code: 0, stdout });

test('rust with the adapter and CodeLLDB in the listing gets the CodeLLDB notice', () => {
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITH), adapter: 'present', shown: none })).toBe('rustCodelldbLeftover');
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITHOUT), adapter: 'present', shown: none })).toBeUndefined();
});

test('a CodeLLDB marked obsolete does not count', () => {
  expect(rustDebugNotice({ lang: 'rust', listing: ok(OBSOLETE_ONLY), adapter: 'present', shown: none })).toBeUndefined();
});

test('nothing to install still gets the notice', () => {
  // lldb-dap came with C/C++ and rust-analyzer is there too: the bundle installs nothing, the notice is still decided.
  const full = `rust-lang.rust-analyzer-0.3.3154-linux-x64\n${WITH}`;
  for (const editor of ['code', 'cursor'] as const) {
    expect(bundleToInstall(ok(full), languageBundle('rust', editor, 'amd64').items)).toEqual([]);
  }
  expect(rustDebugNotice({ lang: 'rust', listing: ok(full), adapter: 'present', shown: none })).toBe('rustCodelldbLeftover');
});

test('other languages never get either notice', () => {
  for (const lang of ['go', 'python', 'node', 'cpp', 'java', 'csharp'] as const) {
    expect(rustDebugNotice({ lang, listing: ok(WITH), adapter: 'absent', shown: none })).toBeUndefined();
    expect(rustDebugNotice({ lang, listing: ok(WITH), adapter: 'present', shown: none })).toBeUndefined();
  }
});

test('a failed listing blocks only the CodeLLDB notice', () => {
  const failed = { code: 1, stdout: '' };
  expect(rustDebugNotice({ lang: 'rust', listing: failed, adapter: 'present', shown: none })).toBeUndefined();
  expect(rustDebugNotice({ lang: 'rust', listing: { code: -1, stdout: WITH }, adapter: 'present', shown: none })).toBeUndefined();
  expect(rustDebugNotice({ lang: 'rust', listing: failed, adapter: 'absent', shown: none })).toBe('rustDebugAdapterMissing');
});

test('no adapter: the adapter notice and never the CodeLLDB one', () => {
  // Removing CodeLLDB there would take away the only debugger left (design 5.10).
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITH), adapter: 'absent', shown: none })).toBe('rustDebugAdapterMissing');
  const adapterShown = { ...none, rustDebugAdapterMissing: true };
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITH), adapter: 'absent', shown: adapterShown })).toBeUndefined();
});

test('an unknown adapter check shows nothing', () => {
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITH), adapter: 'unknown', shown: none })).toBeUndefined();
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITHOUT), adapter: 'unknown', shown: none })).toBeUndefined();
});

test('each notice keeps its own record', () => {
  const leftoverShown = { rustCodelldbLeftover: true, rustDebugAdapterMissing: false };
  const adapterShown = { rustCodelldbLeftover: false, rustDebugAdapterMissing: true };
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITH), adapter: 'absent', shown: leftoverShown })).toBe('rustDebugAdapterMissing');
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITH), adapter: 'present', shown: adapterShown })).toBe('rustCodelldbLeftover');
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITH), adapter: 'present', shown: leftoverShown })).toBeUndefined();
  expect(rustDebugNotice({ lang: 'rust', listing: ok(WITH), adapter: 'absent', shown: adapterShown })).toBeUndefined();
});

test('adapterState reads only a clean answer', () => {
  expect(adapterState({ code: 0, stdout: 'present\n' })).toBe('present');
  expect(adapterState({ code: 0, stdout: 'absent\n' })).toBe('absent');
  expect(adapterState({ code: 1, stdout: '' })).toBe('unknown');
  expect(adapterState({ code: -1, stdout: '' })).toBe('unknown');
  expect(adapterState({ code: 0, stdout: 'x' })).toBe('unknown');
  // `docker exec` exits 1 on a daemon error too: a non-zero exit is never read as "absent".
  expect(adapterState({ code: 1, stdout: 'absent\n' })).toBe('unknown');
  expect(adapterState({ code: 0, stdout: 'present\nabsent\n' })).toBe('unknown');
});

test('rustAdapterScript checks LLDB_DAP_PATH', () => {
  expect(rustAdapterScript()).toBe(`if [ -x ${LLDB_DAP_PATH} ]; then echo present; else echo absent; fi`);
});

test('the notice texts name no path', () => {
  for (const text of Object.values(RUST_DEBUG_NOTICE_TEXT)) expect(text).not.toContain('/');
  const leftover = RUST_DEBUG_NOTICE_TEXT.rustCodelldbLeftover;
  for (const part of ['vadimcn.vscode-lldb', '"type": "lldb"', '제거']) expect(leftover).toContain(part);
  const missing = RUST_DEBUG_NOTICE_TEXT.rustDebugAdapterMissing;
  for (const part of ['sbuild-dev-rust', '다시 만드세요']) expect(missing).toContain(part);
});

test('both notice ids are message ids the dev log keeps', () => {
  for (const id of ['rustCodelldbLeftover', 'rustDebugAdapterMissing'] satisfies RustDebugNotice[]) {
    expect(MESSAGE_IDS as readonly string[]).toContain(id);
    expect(id.length).toBeLessThan(32);
  }
});

// M13 design 5.8: the language tool notice.
test('the script reads the login shell', () => {
  // The caller runs it as `/bin/sh -lc`: tools by name on the login shell's PATH, set paths at the path. A name counts
  // only as an executable file in a PATH folder, as the editor server's execvp finds it: `command -v` also succeeds for
  // an alias or a function, and an alias over a real tool would hide it.
  const FIND = 'sbuild_tool() ( set -f; IFS=:; for d in $PATH; do [ -f "$d/$1" ] && [ -x "$d/$1" ] && exit 0; done; exit 1 )';
  expect(toolCheckScript('go')).toBe(
    `${FIND}; sbuild_tool go || echo "missing go"; sbuild_tool gopls || echo "missing gopls"; sbuild_tool dlv || echo "missing dlv"`,
  );
  // A folder is not a tool: -x alone is true for one.
  const cpp = toolCheckScript('cpp');
  expect(cpp).toContain('[ -f /usr/bin/clangd ] && [ -x /usr/bin/clangd ] || echo "missing clangd"');
  expect(cpp).toContain(`[ -f ${LLDB_DAP_PATH} ] && [ -x ${LLDB_DAP_PATH} ] || echo "missing lldb-dap"`);
  expect(toolCheckScript('rust')).toContain('[ -f /usr/local/share/sbuild-rust-lldb/lldb_lookup.py ] || echo "missing sbuild-rust-lldb"');
});

test('tool check output', () => {
  expect(parseToolCheck({ code: 0, stdout: 'missing gopls\n' }, 'go')).toEqual(['gopls']);
  expect(parseToolCheck({ code: 0, stdout: 'missing dlv\r\nmissing go\n' }, 'go')).toEqual(['go', 'dlv']);
  expect(parseToolCheck({ code: 0, stdout: '' }, 'go')).toEqual([]);
  expect(parseToolCheck({ code: 0, stdout: '\n' }, 'python')).toEqual([]);
  // No answer, no notice.
  expect(parseToolCheck({ code: 1, stdout: '' }, 'go')).toBeUndefined();
  expect(parseToolCheck({ code: 0, stdout: 'missing cargo\n' }, 'go')).toBeUndefined();
  expect(parseToolCheck({ code: 0, stdout: 'welcome to the image\n' }, 'go')).toBeUndefined();
  expect(parseToolCheck({ code: 0, stdout: 'missing /home/me/secret\n' }, 'go')).toBeUndefined();
});

test('tool notice has fixed names only', () => {
  expect(toolsNoticeText('cpp', ['clangd', 'lldb-dap'])).toBe(
    'SchrodingerBuild: C/C++ 편집 기능에 쓰는 도구가 이미지에 없습니다: clangd, lldb-dap. 대상 환경이면 빌드 Dockerfile에 더하세요.',
  );
  expect(toolsNoticeText('go', ['gopls'])).toContain('대상 환경이면 빌드 Dockerfile에 더하세요');
  expect(toolsNoticeKey('go', ['go', 'dlv'])).toBe('sbuild.noticeShown/languageToolsMissing/go/go,dlv');
  expect(MESSAGE_IDS as readonly string[]).toContain('languageToolsMissing');
  expect(RUST_DEBUG_NOTICE_TEXT.rustDebugAdapterMissing).toMatch(/대상 환경이면 빌드 Dockerfile에 lldb-dap을 더하세요\.$/);
});
