// globalState keys. Values stored under them never hold secrets.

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
  };
}
