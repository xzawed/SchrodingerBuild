/*
 * Whether the folder a local window just opened is a protected clone, before the user has pressed anything. No vscode:
 * the tests load it.
 *
 * A protected clone is edited without being trusted by the editor, so an untrusted folder is looked at too. But git
 * follows the settings of the folder it runs in, to other files and programs, and until the user starts something in an
 * untrusted folder no git runs in it: one plain file, `.git/config`, is read from outside (`projectIdInConfigFile`), and
 * the encrypted files tell by their headers. What the user then starts (editing, connecting, importing) reads the clone
 * as in a trusted folder.
 */
import { detectProtectedRepo, findEncryptedProjectId, projectIdInConfigFile, readSbuildConfig, type SbuildConfig } from './repo.js';

/**
 * Folders the look at the headers reads when a window opens: it runs for every folder, protected or not, and only the
 * files were counted. A protected clone has its encrypted files near the root; one found only deeper is still found by
 * the commands, which look in every folder.
 */
export const OPEN_SEARCH_MAX_FOLDERS = 200;

export interface OpenedClone {
  /** `projectId` only when the clone is connected; without one only its files say that it is protected. */
  config: Pick<SbuildConfig, 'projectId'>;
}

/** Undefined for a folder that is no protected clone. */
export async function detectOnOpen(
  root: string,
  opts: {
    /** `vscode.workspace.isTrusted` */
    trusted: boolean;
    /** A host folder outside the clone to run git in (the empty hooks folder); created if missing. */
    cwd: string;
  },
): Promise<OpenedClone | undefined> {
  let projectId: string | undefined;
  if (opts.trusted) {
    if ((await detectProtectedRepo(root, OPEN_SEARCH_MAX_FOLDERS).catch(() => undefined)) === undefined) return undefined;
    ({ projectId } = await readSbuildConfig(root).catch((): SbuildConfig => ({})));
  } else {
    projectId = await projectIdInConfigFile(root, opts.cwd);
    if (projectId === undefined && (await findEncryptedProjectId(root, OPEN_SEARCH_MAX_FOLDERS)) === undefined) return undefined;
  }
  return { config: projectId === undefined ? {} : { projectId } };
}
