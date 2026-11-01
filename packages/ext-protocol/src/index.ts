/** Commands the workspace extension (in the container) exposes to the UI extension (on the host). */
export const WS = {
  version: 'sbuild.ws.version', // () => string (package.json version)
  scanVersions: 'sbuild.ws.scanVersions', // ({ projectId }) => number[]
  start: 'sbuild.ws.start', // (StartArgs) => StartResult
  ping: 'sbuild.ws.ping', // () => PingResult
  addKeys: 'sbuild.ws.addKeys', // (AddKeysArgs) => void
  repoChanged: 'sbuild.ws.repoChanged', // (RepoChangedArgs) => void
  stop: 'sbuild.ws.stop', // () => void
} as const;

export const WS_EXTENSION_ID = 'sbuild.sbuild-workspace';

/** Sent as `Uint8Array`; arrives on the other side as `ArrayBuffer`. */
export type KeyBytes = Uint8Array | ArrayBuffer;

export interface ScanVersionsArgs {
  projectId: string;
}

export interface StartArgs {
  projectId: string;
  nameKey: KeyBytes;
  activeVersion: number;
  /** Includes `activeVersion`. */
  keys: Array<{ version: number; key: KeyBytes }>;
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

export interface AddKeysArgs {
  keys: Array<{ version: number; key: KeyBytes }>;
  activeVersion?: number;
  /** Versions the server answered with 404 or 410. */
  unavailable?: number[];
}

export interface RepoChangedArgs {
  /** Repo-relative paths with `/` separators; `''` means the whole repo. */
  repoRels: string[];
}

export const REPO_ROOT = '/repo';
export const WORKSPACE_ROOT = '/workspace';
export const ALIVE_FILE = '/run/sbuild/alive';
export const PING_DEADLINE_MS = 290_000;
