/*
 * What the editor shows after a merge with conflict markers was written (M4 design 6.5). The engine writes the file on
 * the disk; an editor that had it open reads it again on its own, but later, and not while it holds unsaved text. Until
 * then the user would edit the text from before the merge. No editor API here; git-scm.ts gives the document.
 */

/** The merged file's open document, as it is at each call. */
export interface MergedDocument {
  /** Undefined when the file is not open. */
  text(): string | undefined;
  dirty(): boolean;
  /** Whether it is in the active editor: the editor's revert command works on that one. */
  active(): boolean;
  /** The file's text on the disk; undefined when it does not read. */
  disk(): Promise<string | undefined>;
  /** Moves the focus into the active editor. */
  focus(): Promise<unknown>;
  /**
   * Reads the active editor's file from the disk again. Only with the focus there: while the list of open editors has
   * it, the command takes the files chosen in that list and drops their unsaved text.
   */
  revert(): Promise<unknown>;
  /** Settles as soon as its text changes, or after `ms`. */
  changed(ms: number): Promise<void>;
}

/** `unsaved`: the editor holds other, unsaved text. `old-text`: it still shows another text than the disk. */
export type MergeViewOutcome = 'shown' | 'unsaved' | 'old-text';

/** The waits between looks: the editor's own reload comes within them, or a revert is tried again. */
export const MERGE_VIEW_WAITS_MS: readonly number[] = [100, 400, 1_000];

/** The editor leaves a BOM out and gives the whole text one line end. */
const shown = (text: string): string => text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');

/**
 * Sees to it that the open document has the merged text. A clean document that differs from the disk is read again; one
 * with unsaved text is left as it is.
 */
export async function showsMerged(doc: MergedDocument): Promise<MergeViewOutcome> {
  for (let look = 0; ; look++) {
    const disk = await doc.disk();
    const loaded = (): boolean => {
      const text = doc.text();
      return disk === undefined || text === undefined || shown(text) === shown(disk);
    };
    if (loaded()) return 'shown';
    if (doc.dirty()) return 'unsaved';
    if (look === MERGE_VIEW_WAITS_MS.length) return 'old-text';
    if (doc.active()) {
      const focused = await doc.focus().then(
        () => true,
        () => false,
      );
      // Nothing is awaited from here to the revert: text typed until now counts as unsaved.
      if (loaded()) return 'shown';
      if (doc.dirty()) return 'unsaved';
      if (focused && doc.active()) {
        await doc.revert().catch(() => {});
        // Looked at right when the text can have come: what the user types on top of it later is not unsaved old text.
        if (loaded()) return 'shown';
      }
    }
    await doc.changed(MERGE_VIEW_WAITS_MS[look]);
    if (loaded()) return 'shown';
  }
}

/** The container window's line when the editor does not show the merge. */
export function mergeViewNotice(outcome: MergeViewOutcome, plainRel: string): string | undefined {
  switch (outcome) {
    case 'unsaved':
      return `SchrodingerBuild: ${plainRel}에 충돌 표시를 썼지만 편집기에는 저장하지 않은 다른 내용이 있습니다. 그대로 저장하면 합친 내용이 덮이니, 파일을 되돌려(Revert File) 다시 읽은 뒤 고치세요.`;
    case 'old-text':
      return `SchrodingerBuild: ${plainRel}에 충돌 표시를 썼지만 편집기가 아직 옛 내용을 보입니다. 파일을 닫았다가 다시 연 뒤 고치세요.`;
    default:
      return undefined;
  }
}
