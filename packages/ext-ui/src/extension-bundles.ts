// Language extension bundles for the dev container (M3-B design 5.2, 5.5). No vscode: the tests load it.
import { BUILTIN_DEV_IMAGES } from '@sbuild/ext-protocol';
import { extensionInListing, type DevImage, type EditorKind } from './container.js';
import { LANGUAGES, type BundleItem } from './languages.js';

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
