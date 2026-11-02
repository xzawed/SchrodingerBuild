/** Commands the workspace extension (in the container) exposes to the UI extension (on the host). */
export const WS = {
  // () => string (package.json version). The UI reinstalls the workspace extension only when this differs
  // from the bundled version, so any change to these commands needs a new sbuild-workspace version.
  version: 'sbuild.ws.version',
  scanVersions: 'sbuild.ws.scanVersions', // ({ projectId }) => number[]
  start: 'sbuild.ws.start', // (...StartArgs) => StartResult
  ping: 'sbuild.ws.ping', // () => PingResult
  addKeys: 'sbuild.ws.addKeys', // (...AddKeysArgs) => void
  repoChanged: 'sbuild.ws.repoChanged', // (RepoChangedArgs) => void
  stop: 'sbuild.ws.stop', // () => void
} as const;

export const WS_EXTENSION_ID = 'sbuild.sbuild-workspace';

/** Sent as `Uint8Array`; arrives on the other side as `ArrayBuffer`. */
export type KeyBytes = Uint8Array | ArrayBuffer;

/*
 * Binary wire rule (measured in both editors): a command argument that crosses to the other extension
 * host keeps its bytes in both Cursor and VS Code only as a top-level argument. Cursor also keeps them in
 * array elements; VS Code 1.144 does not. Plain objects are JSON-serialized as they are, so a Uint8Array
 * inside one arrives as {"0":..,"1":..}. Every key therefore travels as its own top-level argument;
 * objects carry metadata only.
 */

export interface VersionedKey {
  version: number;
  key: KeyBytes;
}

export interface ScanVersionsArgs {
  projectId: string;
}

export interface StartMeta {
  projectId: string;
  activeVersion: number;
  /** `versions[i]` is the version of `keys[i]`; includes `activeVersion`, no repeats. */
  versions: number[];
}

export type StartArgs = [meta: StartMeta, nameKey: KeyBytes, ...keys: KeyBytes[]];

export function encodeStartArgs(p: {
  projectId: string;
  activeVersion: number;
  nameKey: KeyBytes;
  keys: readonly VersionedKey[];
}): StartArgs {
  return [
    { projectId: p.projectId, activeVersion: p.activeVersion, versions: p.keys.map((k) => k.version) },
    p.nameKey,
    ...p.keys.map((k) => k.key),
  ];
}

/** Counts only: no plaintext paths cross back to the UI extension. */
export interface StartResult {
  files: number;
  pendingVersions: number[];
  issues: number;
}

export interface PingResult {
  pendingVersions: number[];
  issues: number;
  engineStopped: boolean;
}

export interface AddKeysMeta {
  /** `versions[i]` is the version of `keys[i]`, no repeats. */
  versions: number[];
  activeVersion?: number;
  /** Versions the server answered with 404 or 410. */
  unavailable?: number[];
}

export type AddKeysArgs = [meta: AddKeysMeta, ...keys: KeyBytes[]];

export function encodeAddKeysArgs(p: {
  keys: readonly VersionedKey[];
  activeVersion?: number;
  unavailable?: readonly number[];
}): AddKeysArgs {
  const meta: AddKeysMeta = { versions: p.keys.map((k) => k.version) };
  if (p.activeVersion !== undefined) meta.activeVersion = p.activeVersion;
  if (p.unavailable !== undefined) meta.unavailable = [...p.unavailable];
  return [meta, ...p.keys.map((k) => k.key)];
}

export interface RepoChangedArgs {
  /** Repo-relative paths with `/` separators; `''` means the whole repo. */
  repoRels: string[];
}

export const REPO_ROOT = '/repo';
export const WORKSPACE_ROOT = '/workspace';
export const ALIVE_FILE = '/run/sbuild/alive';
export const PING_DEADLINE_MS = 290_000;
