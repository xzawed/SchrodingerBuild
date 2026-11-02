import { REPO_ROOT, WORKSPACE_ROOT } from '@sbuild/ext-protocol';
import runFlags from './run-flags.json';

export type EditorKind = 'cursor' | 'code';
export type DevImage = 'go' | 'python';

export const ATTACHED_CONTAINER = 'attached-container';
export const DEV_IMAGE_LABEL = 'io.sbuild.dev-image';

export function editorKind(uriScheme: string): EditorKind {
  return uriScheme === 'cursor' ? 'cursor' : 'code';
}

/** The editor's extension that resolves `attached-container` windows. Neither editor ships it built in. */
export function containersExtensionId(k: EditorKind): string {
  return k === 'cursor' ? 'anysphere.remote-containers' : 'ms-vscode-remote.remote-containers';
}

/** What one periodic container check means: only a definite "not running" ends the session. */
export function containerCheckVerdict(running: boolean | undefined): 'alive' | 'gone' | 'unknown' {
  if (running === undefined) return 'unknown';
  return running ? 'alive' : 'gone';
}

export function serverDir(k: EditorKind): string {
  return k === 'cursor' ? '/root/.cursor-server' : '/root/.vscode-server';
}

const OBSOLETE_SEPARATOR = '--sbuild-obsolete--';

/** Fixed script: the folders of the server's extensions folder, then its `.obsolete` JSON (uninstalled, not yet removed). */
export function listExtensionsScript(k: EditorKind): string {
  const dir = `${serverDir(k)}/extensions`;
  return `ls ${dir}; echo ${OBSOLETE_SEPARATOR}; cat ${dir}/.obsolete 2>/dev/null; true`;
}

/** Output of `listExtensionsScript`: an installed extension is a `<publisher.name>-<version>` folder not marked obsolete. */
export function extensionInListing(output: string, id: string): boolean {
  const [listing = '', obsoleteText = ''] = output.split(OBSOLETE_SEPARATOR);
  let obsolete: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(obsoleteText.trim() || '{}');
    if (parsed !== null && typeof parsed === 'object') obsolete = parsed as Record<string, unknown>;
  } catch {
    // A broken file marks nothing.
  }
  const gone = new Set(Object.keys(obsolete).map((k) => k.toLowerCase()));
  const prefix = `${id.toLowerCase()}-`;
  return listing.split('\n').some((line) => {
    const entry = line.trim().toLowerCase();
    return entry.startsWith(prefix) && /^\d/.test(entry.slice(prefix.length)) && !gone.has(entry);
  });
}

export function containerName(cloneId: string): string {
  return `sbuild-${cloneId.replace(/-/g, '').toLowerCase().slice(0, 12)}`;
}

export function attachedContainerUri(name: string): string {
  const hex = Buffer.from(JSON.stringify({ containerName: `/${name}` }), 'utf8').toString('hex');
  return `vscode-remote://${ATTACHED_CONTAINER}+${hex}${WORKSPACE_ROOT}`;
}

export function containerNameFromAuthority(authority: string): string | undefined {
  const prefix = `${ATTACHED_CONTAINER}+`;
  if (!authority.startsWith(prefix)) return undefined;
  const hex = authority.slice(prefix.length);
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(hex, 'hex').toString('utf8'));
    const name = (parsed as { containerName?: unknown } | null)?.containerName;
    if (typeof name !== 'string' || !name.startsWith('/') || name.length < 2) return undefined;
    return name.slice(1);
  } catch {
    return undefined;
  }
}

export function imageTag(lang: DevImage, extVersion: string): string {
  return `sbuild-dev-${lang}:${extVersion}`;
}

export class UnsupportedRepoPathError extends Error {
  constructor() {
    super('repository path must not contain a comma, a double quote or a control character');
    this.name = 'UnsupportedRepoPathError';
  }
}

/** The only place the dev container run arguments are defined. No slot can carry a secret. */
export function runArgs(p: {
  name: string;
  image: string;
  projectId: string;
  cloneId: string;
  repoPath: string;
  kind: EditorKind;
}): string[] {
  // ',' separates --mount fields, '"' starts a CSV-quoted field and a line break ends the record.
  if (/[,"\x00-\x1f]/.test(p.repoPath)) throw new UnsupportedRepoPathError();
  const dir = serverDir(p.kind);
  return [
    'run',
    '-d',
    ...(runFlags as string[]),
    '--name',
    p.name,
    '--label',
    'io.sbuild=1',
    '--label',
    `io.sbuild.project=${p.projectId}`,
    '--label',
    `io.sbuild.clone=${p.cloneId}`,
    '--mount',
    `type=bind,source=${p.repoPath},target=${REPO_ROOT}`,
    '--mount',
    `type=volume,source=sbuild-${p.kind}-bin,target=${dir}/bin`,
    '--mount',
    `type=volume,source=sbuild-${p.kind}-ext,target=${dir}/extensions`,
    p.image,
  ];
}

export function machineSettings(): Record<string, unknown> {
  return {
    'files.autoSave': 'afterDelay',
    'files.autoSaveDelay': 1000,
    'workbench.localHistory.enabled': false,
    'go.toolsManagement.checkForUpdates': 'off',
    'go.toolsManagement.autoUpdate': false,
    // The default (fromEnvironment) asks ms-python.python for the interpreter and fails activation without it.
    'basedpyright.importStrategy': 'useBundled',
  };
}

/** Fixed `sh -c` script that writes stdin to the editor server's Machine settings (tmpfs, outside /workspace). */
export function machineSettingsScript(k: EditorKind): string {
  const dir = `${serverDir(k)}/data/Machine`;
  return `mkdir -p ${dir} && cat > ${dir}/settings.json`;
}

export function languageExtensionId(lang: DevImage): string {
  return lang === 'go' ? 'golang.go' : 'detachhead.basedpyright';
}
