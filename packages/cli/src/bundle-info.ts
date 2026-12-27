// What `sbuild run` says about the bundle it starts. The helper passes on what stands in the bundle's
// manifest, which whoever sealed it wrote: only a time and a commit ID in their exact forms get to the
// screen, and with a service to its journal, and anything else reads as unknown. The target's name is not
// among the fields (design 5.8, A5). None of this decides whether the bundle starts.

export interface BundleInfo {
  createdAt?: string;
  /** Empty when the clone had no commit yet. */
  commit?: string;
  dirty?: boolean;
  keyVersion?: number;
}

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})?$/;

/** As the sealing helper writes it (`toISOString`): no other text that Date.parse would take. */
function isTime(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
}

/** The `bundle` field of the helper's ready event, each part only if it has the form it should. */
export function bundleInfo(v: unknown): BundleInfo {
  const { createdAt, commit, dirty, keyVersion } = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  return {
    createdAt: isTime(createdAt) ? createdAt : undefined,
    commit: typeof commit === 'string' && COMMIT.test(commit) ? commit : undefined,
    dirty: typeof dirty === 'boolean' ? dirty : undefined,
    keyVersion: typeof keyVersion === 'number' && Number.isInteger(keyVersion) && keyVersion >= 0 && keyVersion <= 0xffffffff ? keyVersion : undefined,
  };
}

export function bundleLine(b: BundleInfo): string {
  const parts = [
    `만든 때 ${b.createdAt === undefined ? '모름' : `${b.createdAt.slice(0, 19)}Z`}`,
    `커밋 ${b.commit === undefined ? '모름' : b.commit === '' ? '없음' : b.commit.slice(0, 12)}`,
    b.dirty === undefined ? '변경 여부 모름' : `커밋하지 않은 변경 ${b.dirty ? '있음' : '없음'}`,
    `키 판 ${b.keyVersion ?? '모름'}`,
  ];
  return `봉인 파일 정보: ${parts.join(', ')}`;
}
