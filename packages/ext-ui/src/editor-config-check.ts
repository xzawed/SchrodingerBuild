// Editor configuration in the root of a protected clone. No vscode: the tests load it.
//
// A clone holds ciphertext, but git carries a plaintext file next to it like any other. The editors follow the entries
// below on this PC when the folder is opened, so the local window says once per content that they are there. A member may
// keep such files on purpose: the user confirms them, and is asked again only when they change. The folder is already
// open by then; workspace trust is what holds the editor back (`workspace-trust.ts`).
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { scanClone, type CloneScan } from './clone-check.js';

/**
 * Root entries an editor of this product follows by itself, or the container extension it needs:
 * - `.vscode`: tasks, settings and launch configurations (both editors), MCP servers (VS Code).
 * - `.cursor`: Cursor's project hooks, MCP servers and rules.
 * - `.claude`: its settings files are a second source of project hooks for Cursor (3.31.15).
 * - `.devcontainer`, `.devcontainer.json`: the container extension offers to reopen the folder with them.
 * Everything else in plaintext is only counted, by the clone check (`clone-check.ts`).
 */
export const EDITOR_CONFIG_ENTRIES = ['.vscode', '.cursor', '.claude', '.devcontainer', '.devcontainer.json'] as const;

/** The whole look, reads included. It runs beside the activation, which does not wait for it. */
export const EDITOR_CONFIG_LOOK_TIMEOUT_MS = 3_000;

/** `known`: the content was read in full, so the user can confirm it. */
export function editorConfigText(known: boolean): string {
  const next = known ? '확인하면 내용이 바뀔 때 다시 알립니다.' : '내용을 다 읽지 못해 이 폴더를 열 때마다 알립니다.';
  return `이 저장소 폴더의 맨 위에 암호화되지 않은 편집기 설정이 있습니다. 이 PC의 편집기가 폴더를 열 때 그 설정과 작업을 따를 수 있습니다. 직접 두었거나 팀이 일부러 둔 것이 아니면 살펴보세요. ${next}`;
}

/** `digest`: SHA-256 hex over the entries' kinds, paths and contents. Undefined when they could not all be read in time. */
export type EditorConfigLook = { present: false } | { present: true; digest: string | undefined };

const LISTED: ReadonlySet<string> = new Set(EDITOR_CONFIG_ENTRIES);

/**
 * Links are not followed, and a link counts with its target's name. Files over the clone check's limit count by size.
 * The names are looked up as the editor would, so another case of one counts where the file system folds case.
 */
export async function lookForEditorConfig(root: string, opts: { deadlineMs: number; now?: () => number }): Promise<EditorConfigLook> {
  const there = await Promise.all(
    EDITOR_CONFIG_ENTRIES.map((name) =>
      lstat(join(root, name)).then(
        () => true,
        () => false,
      ),
    ),
  );
  if (!there.includes(true)) return { present: false };
  let scan: CloneScan | undefined;
  try {
    scan = await scanClone(root, { ...opts, rootEntry: (name) => LISTED.has(name.toLowerCase()) });
  } catch {
    // The root cannot be listed: the entries are there, and what they hold is unknown.
  }
  if (scan?.kind !== 'ok') return { present: true, digest: undefined };
  if (scan.foreign.length === 0) return { present: false };
  return { present: true, digest: createHash('sha256').update(scan.foreign.join('\n')).digest('hex') };
}

/** `seen` is stored under `editorConfigSeenKey`. Content that is not known cannot have been confirmed. */
export function asksAboutEditorConfig(look: EditorConfigLook, seen: unknown): boolean {
  return look.present && (look.digest === undefined || look.digest !== seen);
}
