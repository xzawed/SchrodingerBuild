// Language extension bundles for the dev container (M3-B design 5.2, 5.5). No vscode: the tests load it.
import { BUILTIN_DEV_IMAGES } from '@sbuild/ext-protocol';
import { extensionInListing, type DevImage, type EditorKind } from './container.js';
import type { BuiltinDevImage } from '@sbuild/ext-protocol';
import { LANGUAGES, LANGUAGE_NAMES, LANGUAGE_TOOLS, LLDB_DAP_PATH, type BundleItem } from './languages.js';

export { RUST_ANALYZER_VSIX, type BundleItem } from './languages.js';

/** The language's bundle for this editor and container architecture (the entry in languages.ts). */
export function languageBundle(lang: DevImage, editor: EditorKind, arch: string | undefined): { items: BundleItem[]; skipped: string[] } {
  return LANGUAGES[lang].bundle(editor, arch);
}

/** Extensions the editor installs along with an item, named in the notice (the entries in languages.ts). */
export function pulledAlong(id: string, editor: EditorKind): string[] {
  for (const lang of BUILTIN_DEV_IMAGES) {
    const along = LANGUAGES[lang].pulledAlong[id];
    if (along !== undefined) return [...along[editor]];
  }
  return [];
}

/** Items not yet in the container's extensions folder (`listExtensionsScript` output). */
export function missingItems(listing: string, items: BundleItem[]): BundleItem[] {
  return items.filter((item) => !extensionInListing(listing, item.id));
}

/**
 * Declining Cursor's "Do you trust the publisher?" dialog rejects the install command with a cancellation error
 * named `Canceled` (M3-B Task 5 check, Cursor 3.29.9). Anything else is a failure.
 */
export function installDeclined(err: unknown): boolean {
  // The error crosses from the workbench into the extension host, so only its name is checked, not its class.
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'Canceled';
}

/**
 * What to install. A failed listing installs nothing: reinstalling an extension that is already there by ID makes
 * Cursor ask for trust again (spike S6, design 5.5).
 */
export function bundleToInstall(listing: { code: number; stdout: string }, items: BundleItem[]): BundleItem[] | 'listingFailed' {
  return listing.code === 0 ? missingItems(listing.stdout, items) : 'listingFailed';
}

/**
 * After a failed install. A timeout does not cancel the editor's install, which may still be waiting on its trust
 * dialog, so the loop stops there: one dialog at a time. A decline only covers that item's publisher.
 */
export function installOutcome(err: unknown): 'declined' | 'timeout' | 'failed' {
  if (installDeclined(err)) return 'declined';
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'TimeoutError' ? 'timeout' : 'failed';
}

/** One notice before the install: what gets installed, that it reads plaintext, and (Cursor) the trust question. */
export function bundleNotice(missing: BundleItem[], editor: EditorKind): string {
  const ids = missing.map((item) => item.id);
  const along = missing.flatMap((item) => pulledAlong(item.id, editor));
  const names = along.length > 0 ? `${ids.join(', ')}(함께 설치됨: ${along.join(', ')})` : ids.join(', ');
  const trust = editor === 'cursor' ? ' 편집기가 게시자를 신뢰할지 물으면 답해 주세요.' : '';
  // Not "debugger and language server": Node.js installs only its Testing view extension (M5-B1).
  return `SchrodingerBuild: 이 언어의 확장을 컨테이너에 설치합니다: ${names}. 이 확장들은 평문 코드를 읽습니다.${trust}`;
}

/** The notice after the user declines an install in the trust dialog (Cursor): editing goes on without that extension. */
export function declinedNotice(id: string): string {
  return `SchrodingerBuild: ${id}를 설치하지 않아 그 확장의 기능(디버그, 언어 기능, 시험 화면 등) 없이 편집을 계속합니다.`;
}

/** M8 design 5.4 and 5.10: the notices a Rust container can show about its debugger, each once per profile. */
export type RustDebugNotice = 'rustCodelldbLeftover' | 'rustDebugAdapterMissing';
/** Whether the image has the adapter that the shared `lldb-dap.executable-path` setting names. */
export type AdapterState = 'present' | 'absent' | 'unknown';

const CODELLDB = 'vadimcn.vscode-lldb';

/** Fixed script for `execScript`. It checks the setting's path, not PATH: the extension reads the setting first (M8 spike S2). */
export function rustAdapterScript(): string {
  return `if [ -x ${LLDB_DAP_PATH} ]; then echo present; else echo absent; fi`;
}

/** Only exit 0 with one known word is an answer: `docker exec` also exits 1 when the daemon fails. */
export function adapterState(result: { code: number; stdout: string }): AdapterState {
  if (result.code !== 0) return 'unknown';
  const answer = result.stdout.trim();
  return answer === 'present' || answer === 'absent' ? answer : 'unknown';
}

/**
 * Which notice to show, if any. An unknown adapter shows neither: no notice beats a wrong one. Without the adapter
 * only its notice shows, since removing CodeLLDB there takes away the only debugger left. A failed listing blocks only
 * the CodeLLDB notice. Other languages never show either: the volume is shared, and C/C++ may use CodeLLDB on purpose.
 */
export function rustDebugNotice(input: {
  lang: DevImage;
  listing: { code: number; stdout: string };
  adapter: AdapterState;
  shown: Record<RustDebugNotice, boolean>;
}): RustDebugNotice | undefined {
  const { lang, listing, adapter, shown } = input;
  if (lang !== 'rust' || adapter === 'unknown') return undefined;
  if (adapter === 'absent') return shown.rustDebugAdapterMissing ? undefined : 'rustDebugAdapterMissing';
  if (listing.code !== 0 || shown.rustCodelldbLeftover) return undefined;
  return extensionInListing(listing.stdout, CODELLDB) ? 'rustCodelldbLeftover' : undefined;
}

/** The design's texts. No path and no plaintext name. */
export const RUST_DEBUG_NOTICE_TEXT: Record<RustDebugNotice, string> = {
  rustCodelldbLeftover:
    'SchrodingerBuild: 컨테이너 확장 볼륨에 CodeLLDB(vadimcn.vscode-lldb)가 남아 있습니다. 이제 Rust 디버그는 lldb-dap을 씁니다. "type": "lldb" 실행 설정은 CodeLLDB가 있는 동안만 동작하고, CodeLLDB는 처음 쓸 때 인터넷에서 실행 파일을 받습니다. 쓰지 않으면 확장 보기에서 제거하세요.',
  rustDebugAdapterMissing:
    'SchrodingerBuild: 이 Rust 컨테이너 이미지에는 디버그 어댑터(lldb-dap)가 없어 Rust 디버그가 되지 않습니다. 바꾼 개발 이미지를 쓰면 지금 판의 sbuild-dev-rust를 바탕으로 다시 만드세요. 대상 환경이면 빌드 Dockerfile에 lldb-dap을 더하세요.',
};

/**
 * Fixed script for `/bin/sh -lc` (M13 design 5.8): the login shell's PATH, as the editor server sees it. A name counts
 * only as an executable regular file in a PATH folder, as execvp finds it: `command -v` also succeeds for an alias or
 * a function, and an alias over a real tool would hide it. A set path must be an executable regular file (-x alone is
 * true for a folder). One `missing <name>` line per absent tool; the names and paths are the fixed ones of
 * `LANGUAGE_TOOLS`.
 */
export function toolCheckScript(lang: BuiltinDevImage): string {
  const find = 'sbuild_tool() ( set -f; IFS=:; for d in $PATH; do [ -f "$d/$1" ] && [ -x "$d/$1" ] && exit 0; done; exit 1 )';
  const checks = LANGUAGE_TOOLS[lang].map((t) =>
    t.path === undefined
      ? `sbuild_tool ${t.name} || echo "missing ${t.name}"`
      : t.file === true
        ? `[ -f ${t.path} ] || echo "missing ${t.name}"`
        : `[ -f ${t.path} ] && [ -x ${t.path} ] || echo "missing ${t.name}"`,
  );
  return [find, ...checks].join('; ');
}

/**
 * The absent tools, in the list's order; undefined (no notice) unless docker and the script both answered: `docker
 * exec` exits 1 when the daemon fails too, and a line this language's list does not name is not an answer.
 */
export function parseToolCheck(result: { code: number; stdout: string }, lang: BuiltinDevImage): string[] | undefined {
  if (result.code !== 0) return undefined;
  const names = LANGUAGE_TOOLS[lang].map((t) => t.name);
  const missing = new Set<string>();
  for (const line of result.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '')) {
    const m = /^missing (\S+)$/.exec(line);
    if (m === null || !names.includes(m[1]!)) return undefined;
    missing.add(m[1]!);
  }
  return names.filter((n) => missing.has(n));
}

/** The notice: the language and the fixed names only. */
export function toolsNoticeText(lang: BuiltinDevImage, missing: readonly string[]): string {
  return `SchrodingerBuild: ${LANGUAGE_NAMES[lang]} 편집 기능에 쓰는 도구가 이미지에 없습니다: ${missing.join(', ')}. 대상 환경이면 빌드 Dockerfile에 더하세요.`;
}
