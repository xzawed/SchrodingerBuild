// globalState keys. Values stored under them never hold secrets.
import type { BuiltinDevImage } from '@sbuild/ext-protocol';
import type { RustDebugNotice } from './extension-bundles.js';

export function normalizeClonePath(clonePath: string): string {
  return clonePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export const ACTIVE_PREFIX = 'sbuild.active/';

export const activeKey = (containerName: string) => `${ACTIVE_PREFIX}${containerName}`;
export const noticeKey = (clonePath: string) => `sbuild.notice/${normalizeClonePath(clonePath)}`;
export const installAttemptsKey = (containerName: string) => `sbuild.installAttempts/${containerName}`;
/** Epoch ms when this profile's container window on that container last closed. */
export const detachedKey = (containerName: string) => `sbuild.detached/${containerName}`;
export const detectNoticeKey = (clonePath: string) => `sbuild.detected/${normalizeClonePath(clonePath)}`;
/** M8 design 5.4 and 5.10: `true` once that notice was shown in this profile. One record per notice. */
export const noticeShownKey = (id: RustDebugNotice) => `sbuild.noticeShown/${id}`;

/** Once per profile, language and set of missing tools (M13 design 5.8): fixed names only. */
export const toolsNoticeKey = (lang: BuiltinDevImage, missing: readonly string[]) =>
  `sbuild.noticeShown/languageToolsMissing/${lang}/${missing.join(',')}`;

/** Workspace trust offer (`workspace-trust.ts`): the editor start it was last shown in, or that it must not be shown again. */
export const workspaceTrustAskedKey = 'sbuild.workspaceTrustAsked';
/** `true` once the note that this clone need not be trusted was shown. */
export const folderTrustedNoticeKey = (clonePath: string) => `sbuild.folderTrusted/${normalizeClonePath(clonePath)}`;
/** The editor configuration of the clone's root the user confirmed: one SHA-256 hex digest, never a name. */
export const editorConfigSeenKey = (clonePath: string) => `sbuild.editorConfigSeen/${normalizeClonePath(clonePath)}`;
/** The editor start in which the user closed the notice about configuration that could not be read in full. */
export const editorConfigUnreadKey = (clonePath: string) => `sbuild.editorConfigUnread/${normalizeClonePath(clonePath)}`;

/** `true` once this profile confirmed sending a login of that project to that server (`login.ts`). */
export const serverConfirmedKey = (projectId: string, origin: string) => `sbuild.serverConfirmed/${projectId}/${origin}`;

/** SecretStorage key of the edit session token. */
export const editSessionSecretKey = (projectId: string, cloneId: string) => `sbuild.editSession/${projectId}/${cloneId}`;

/** Stored under `activeKey` while a dev container runs. */
export interface ActiveRecord {
  projectId: string;
  cloneId: string;
  clonePath: string;
  kind: 'cursor' | 'code';
  server: string;
  /** The container has an import source at /import; the container window imports it once. */
  importPending?: true;
  /** M3-B design 5.12: foreign entries in the clone when editing started (SHA-256 hex only, never a name). */
  cloneBaseline?: string[] | 'unknown';
  /** How many foreign entries the baseline took in that were new since the clone's last check: the container window says so. */
  foreignAdopted?: number;
}

/** Above this many foreign entries the baseline is not kept: every foreign entry then counts as new. */
export const MAX_CLONE_BASELINE = 1000;
const DIGEST = /^[0-9a-f]{64}$/;

function parseCloneBaseline(value: unknown): string[] | 'unknown' {
  if (Array.isArray(value) && value.length <= MAX_CLONE_BASELINE && value.every((d) => typeof d === 'string' && DIGEST.test(d))) {
    return value as string[];
  }
  return 'unknown';
}

/** M3-B design 5.12: the clone's baseline across sessions, and whether the clone was found clean since it was set. */
export const cloneTrustKey = (cloneId: string) => `sbuild.cloneTrust/${cloneId}`;
export interface CloneTrust {
  baseline: string[] | 'unknown';
  trusted: boolean;
  /** The folder that wrote it: a copy made with `.git` shares the clone ID (see `cloneTrustFor`). */
  clonePath: string;
}

/** Absent means no history. Anything malformed reads as not trusted, with an unknown baseline (fail closed). */
export function parseCloneTrust(value: unknown): CloneTrust | undefined {
  if (value === undefined) return undefined;
  const untrusted: CloneTrust = { baseline: 'unknown', trusted: false, clonePath: '' };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return untrusted;
  const v = value as { baseline?: unknown; trusted?: unknown; clonePath?: unknown };
  if (typeof v.trusted !== 'boolean' || typeof v.clonePath !== 'string') return untrusted;
  const baseline = parseCloneBaseline(v.baseline);
  if (baseline === 'unknown' && v.baseline !== 'unknown') return untrusted;
  return { baseline, trusted: v.trusted, clonePath: v.clonePath };
}

/** The record as it applies to this folder: one another folder with the same clone ID wrote is not trusted here. */
export function cloneTrustFor(stored: CloneTrust | undefined, clonePath: string): CloneTrust | undefined {
  if (stored === undefined) return undefined;
  if (normalizeClonePath(stored.clonePath) !== normalizeClonePath(clonePath)) return { baseline: 'unknown', trusted: false, clonePath };
  return stored;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseActiveRecord(value: unknown): ActiveRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const str = (x: unknown): x is string => typeof x === 'string' && x !== '';
  if (!str(v.projectId) || !str(v.cloneId) || !str(v.clonePath) || !str(v.server)) return undefined;
  if (!UUID.test(v.projectId) || !UUID.test(v.cloneId)) return undefined;
  if (v.kind !== 'cursor' && v.kind !== 'code') return undefined;
  return {
    projectId: v.projectId,
    cloneId: v.cloneId,
    clonePath: v.clonePath,
    kind: v.kind,
    server: v.server,
    ...(v.importPending === true ? { importPending: true as const } : {}),
    ...(v.cloneBaseline !== undefined ? { cloneBaseline: parseCloneBaseline(v.cloneBaseline) } : {}),
    ...(Number.isSafeInteger(v.foreignAdopted) && (v.foreignAdopted as number) > 0 ? { foreignAdopted: v.foreignAdopted as number } : {}),
  };
}
