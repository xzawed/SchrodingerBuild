// Language extension bundles for the dev container (M3-B design 5.2, 5.5). No vscode: the tests load it.
import { extensionInListing, type DevImage, type EditorKind } from './container.js';

export type BundleItem = { id: string; from: 'gallery' } | { id: string; from: 'vsix'; resource: string };

/** The pinned rust-analyzer VSIX for Cursor, in the extension's resources (`pinned-resources.json`). */
export const RUST_ANALYZER_VSIX = 'rust-analyzer-linux-x64.vsix';
const RUST_ANALYZER = 'rust-lang.rust-analyzer';
const CODELLDB = 'vadimcn.vscode-lldb';

/**
 * Cursor's marketplace lags the VS Code engine: rust-analyzer from 0.3.3121 (stable) and 0.4.3115 (nightly) needs
 * VS Code ^1.144, so Cursor gets the last compatible stable release as a pinned linux-x64 VSIX (0.4.x builds are
 * nightlies). Other architectures get none (not measurable here). Only missing IDs are installed, so a new pin does
 * not replace a rust-analyzer already in a container extensions volume.
 */
export function languageBundle(lang: DevImage, editor: EditorKind, arch: string | undefined): { items: BundleItem[]; skipped: string[] } {
  switch (lang) {
    case 'go':
      return { items: [{ id: 'golang.go', from: 'gallery' }], skipped: [] };
    case 'python':
      return {
        items: [
          { id: 'detachhead.basedpyright', from: 'gallery' },
          { id: 'ms-python.debugpy', from: 'gallery' },
        ],
        skipped: [],
      };
    case 'rust': {
      const codelldb: BundleItem = { id: CODELLDB, from: 'gallery' };
      if (editor === 'code') return { items: [{ id: RUST_ANALYZER, from: 'gallery' }, codelldb], skipped: [] };
      if (arch !== 'amd64') return { items: [codelldb], skipped: [RUST_ANALYZER] };
      return { items: [{ id: RUST_ANALYZER, from: 'vsix', resource: RUST_ANALYZER_VSIX }, codelldb], skipped: [] };
    }
  }
}

/**
 * Extensions the editor installs along with an item, named in the notice: M3-B spike S1 for Cursor, Task 10 (B10) for
 * VS Code, whose ms-python.python brings its extension pack.
 */
export function pulledAlong(id: string, editor: EditorKind): string[] {
  if (id !== 'ms-python.debugpy') return [];
  return editor === 'cursor'
    ? ['ms-python.python', 'anysphere.cursorpyright']
    : ['ms-python.python', 'ms-python.vscode-pylance', 'ms-python.vscode-python-envs'];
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
  return `SchrodingerBuild: 이 언어의 디버거·언어 서버 확장을 컨테이너에 설치합니다: ${names}. 이 확장들은 평문 코드를 읽습니다.${trust}`;
}
