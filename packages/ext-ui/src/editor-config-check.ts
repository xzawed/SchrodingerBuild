// Editor configuration in the root of a protected clone. No vscode: the tests load it.
//
// A clone holds ciphertext, but git carries a plaintext file next to it like any other. The editors follow the entries
// below on this PC when the folder is opened, so the local window says once per content that they are there. A member may
// keep such files on purpose: the user confirms them, and is asked again only when they change. The folder is already
// open by then, at every opening; workspace trust is what holds the editor back (`workspace-trust.ts`).
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { scanClone, type CloneScan } from './clone-check.js';

/**
 * Entries, by their path from the clone's root, that an editor of this product follows by itself, or the container
 * extension it needs:
 * - `.vscode`: tasks, settings and launch configurations (both editors), MCP servers (VS Code).
 * - `.cursor`: Cursor's project hooks, MCP servers and rules.
 * - The settings files of `.claude`: project hooks for Cursor (3.31.15) and VS Code (1.151.1). Not the rest of that
 *   folder, which can be large and changes often.
 * - `.github/hooks`: VS Code's project hooks (1.151.1). Not the rest of `.github`, which teams keep in plaintext.
 * - `.devcontainer`, `.devcontainer.json`: the container extension offers to reopen the folder with them.
 * Everything else in plaintext is only counted, by the clone check (`clone-check.ts`).
 */
export const EDITOR_CONFIG_ENTRIES = [
  '.vscode',
  '.cursor',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.github/hooks',
  '.devcontainer',
  '.devcontainer.json',
] as const;

/** The whole look, also when a read never answers. It runs beside the activation, which does not wait for it. */
export const EDITOR_CONFIG_LOOK_TIMEOUT_MS = 3_000;

/** `known`: the content was read in full, so the user can confirm it. */
export function editorConfigText(known: boolean): string {
  const next = known ? '확인하면 내용이 바뀔 때 다시 알립니다.' : '내용을 다 읽지 못해 편집기를 다시 시작한 뒤에 다시 알립니다.';
  return `이 저장소 폴더의 맨 위에 암호화되지 않은 편집기 설정이 있습니다. 이 PC의 편집기가 폴더를 열 때 그 설정과 작업을 따를 수 있습니다. 직접 두었거나 팀이 일부러 둔 것이 아니면 살펴보세요. ${next}`;
}

/** `digest`: SHA-256 hex over the entries' kinds, paths and contents. Undefined when they could not all be read in time. */
export type EditorConfigLook = { present: false } | { present: true; digest: string | undefined };

/** A listed entry and what is below it count; the folders above one are only walked through. */
function pick(rel: string): 'count' | 'enter' | 'skip' {
  const path = rel.toLowerCase();
  if (EDITOR_CONFIG_ENTRIES.some((entry) => path === entry || path.startsWith(`${entry}/`))) return 'count';
  return EDITOR_CONFIG_ENTRIES.some((entry) => entry.startsWith(`${path}/`)) ? 'enter' : 'skip';
}

/**
 * Links are not followed, and a link counts with its target's name. Files over the clone check's limit count by size.
 * The names are looked up as the editor would, so another case of one counts where the file system folds case. At the
 * limit the content is unknown; when not even the names could be looked up, there is nothing to say.
 */
export async function lookForEditorConfig(root: string, opts: { deadlineMs: number; now?: () => number }): Promise<EditorConfigLook> {
  let late: EditorConfigLook = { present: false };
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, opts.deadlineMs);
  }).then(() => late);
  const look = readEditorConfig(root, opts, () => {
    late = { present: true, digest: undefined };
  });
  try {
    return await Promise.race([look, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function readEditorConfig(root: string, opts: { deadlineMs: number; now?: () => number }, found: () => void): Promise<EditorConfigLook> {
  const there = await Promise.all(
    EDITOR_CONFIG_ENTRIES.map((name) =>
      lstat(join(root, name)).then(
        () => true,
        () => false,
      ),
    ),
  );
  if (!there.includes(true)) return { present: false };
  found();
  let scan: CloneScan | undefined;
  try {
    scan = await scanClone(root, { ...opts, pick });
  } catch {
    // The root cannot be listed: the entries are there, and what they hold is unknown.
  }
  // Nothing counted: the file system took a listed name for an entry that is spelled in another way.
  if (scan?.kind !== 'ok' || scan.foreign.length === 0) return { present: true, digest: undefined };
  return { present: true, digest: createHash('sha256').update(scan.foreign.join('\n')).digest('hex') };
}

/**
 * `seen` is stored under `editorConfigSeenKey`, `unreadRun` under `editorConfigUnreadKey`; `editorRun` is this editor start
 * (`trustNotice`). Content that is not known cannot have been confirmed: it is told once per editor start.
 */
export function asksAboutEditorConfig(look: EditorConfigLook, p: { seen: unknown; unreadRun: unknown; editorRun: string }): boolean {
  if (!look.present) return false;
  return look.digest === undefined ? p.unreadRun !== p.editorRun : p.seen !== look.digest;
}
