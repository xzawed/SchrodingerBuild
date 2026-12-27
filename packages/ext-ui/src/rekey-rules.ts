// Decisions on what WS.rekey and WS.importCode answer. No vscode, so the tests can load it.
import type { ImportCodeResult, RekeyResult } from '@sbuild/ext-protocol';

export type RekeyVerdict = 'complete' | 'incomplete';

/**
 * `rekey-complete` only when every file is on the lease's active version, except files of versions the
 * server destroyed: nobody can decrypt those, so they must not keep the project needing a rekey forever.
 */
export function rekeyVerdict(r: RekeyResult, p: { leaseVersion: number; destroyed: ReadonlySet<number> }): RekeyVerdict {
  if (r.failed !== 0 || r.newer !== 0 || r.changed !== 0 || r.missingVersions.length !== 0) return 'incomplete';
  if (r.version !== p.leaseVersion) return 'incomplete';
  if (r.unavailable > 0 && r.unavailableVersions.length === 0) return 'incomplete';
  return r.unavailableVersions.every((v) => p.destroyed.has(v)) ? 'complete' : 'incomplete';
}

/** Renewals of the server's rekey lease are at least this far apart, however short the lease is (1 s at the least). */
export const REKEY_RENEW_MIN_MS = 300;
/** And at most this far, however long it is. */
export const REKEY_RENEW_MAX_MS = 10 * 60_000;

/**
 * How often the lease is renewed while `WS.rekey` runs: at a third of the length the server gave (`expiresInSec`), so
 * one renewal can fail and the next still finds the lease alive.
 */
export function rekeyRenewMs(expiresInSec: number): number {
  return Math.max(REKEY_RENEW_MIN_MS, Math.min(REKEY_RENEW_MAX_MS, Math.floor((expiresInSec * 1000) / 3)));
}

/**
 * Calls `renew` every `everyMs`, one at a time, until `stop`. `stop` resolves once a call in flight has settled, so
 * none reaches the server after the completion or the release and takes the lease again. `renew` must not reject.
 */
export function keepRenewing(everyMs: number, renew: () => Promise<void>): { stop(): Promise<void> } {
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    running ??= renew().finally(() => (running = undefined));
  }, everyMs);
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isCounts = (v: unknown): v is number[] => Array.isArray(v) && v.every(isCount);

const REKEY_COUNTS = ['version', 'rewritten', 'current', 'unavailable', 'newer', 'changed', 'failed', 'skipped'] as const;

/** The workspace extension's answer, copied field by field; anything malformed is undefined. */
export function parseRekeyResult(v: unknown): RekeyResult | undefined {
  if (!isObj(v) || !REKEY_COUNTS.every((k) => isCount(v[k]))) return undefined;
  if (!isCounts(v.unavailableVersions) || !isCounts(v.missingVersions)) return undefined;
  const n = v as unknown as RekeyResult;
  return {
    version: n.version,
    rewritten: n.rewritten,
    current: n.current,
    unavailable: n.unavailable,
    unavailableVersions: [...n.unavailableVersions],
    newer: n.newer,
    changed: n.changed,
    failed: n.failed,
    missingVersions: [...n.missingVersions],
    skipped: n.skipped,
  };
}

const IMPORT_REASONS = ['no-session', 'no-source', 'not-empty', 'too-large', 'failed'] as const;
const IMPORT_COUNTS = ['files', 'bytes', 'ignored', 'skipped', 'issues'] as const;

const PREFIX = 'SchrodingerBuild: ';
const RUN_RULES =
  '먼저 호스트에서 git pull로 최신 상태를 받고, 끝날 때까지 git 명령을 실행하지 마세요. 끝나면 커밋하고 push해야 다른 멤버에게 반영됩니다.';

/** `behind`: commits the host clone lacks from its upstream, if known. */
export function rekeyConfirmText(rekeyRequired: boolean, behind: number | undefined): string {
  const pull = behind !== undefined && behind > 0 ? `이 클론은 upstream보다 ${behind}개 커밋 뒤처져 있습니다. 먼저 git pull 하세요. ` : '';
  const what = rekeyRequired
    ? '저장소의 모든 파일을 새 키로 다시 씁니다.'
    : '재암호화가 필요한 상태는 아닙니다. 병합 등으로 옛 키의 파일이 남았다면 다시 씁니다.';
  return `${PREFIX}${pull}${what} ${RUN_RULES}`;
}

export function rekeyDoneText(r: RekeyResult): string {
  const left = r.unavailable > 0 ? ` 파기된 키의 파일 ${r.unavailable}개는 다시 쓸 수 없어 그대로 두었습니다.` : '';
  return `${PREFIX}파일 ${r.rewritten}개를 새 키로 다시 썼습니다. 호스트에서 커밋하고 push하세요.${left}`;
}

export function rekeyIncompleteText(r: RekeyResult, leaseVersion: number): string {
  const counts = `다시 씀 ${r.rewritten}, 실패 ${r.failed}, 다시 쓰지 못함 ${r.unavailable}, 더 새로운 키 ${r.newer}, 그사이 바뀜 ${r.changed}`;
  let next = ' 작업 공간 알림을 확인하세요.';
  if (r.changed > 0) next = ' 재암호화 중 저장소가 바뀌었습니다. git 작업이 끝난 뒤 다시 실행하세요.';
  else if (r.version !== leaseVersion) next = ' 그사이 키가 바뀌었습니다. 다시 실행하세요.';
  return `${PREFIX}재암호화를 마치지 못했습니다(${counts}).${next}`;
}

export function importDoneText(r: { files: number; ignored: number; skipped: number; issues: number }): string {
  const issues = r.issues > 0 ? ' 저장소에 쓰지 못한 파일이 있습니다. 작업 공간 알림을 확인하세요(세션이 끝나면 사라집니다).' : '';
  return (
    `${PREFIX}파일 ${r.files}개를 암호화해 가져왔습니다. 무시 대상 ${r.ignored}개와 링크 등 ${r.skipped}개는 가져오지 않았습니다. ` +
    `호스트에서 커밋하고 push하세요.${issues}`
  );
}

export function parseImportResult(v: unknown): ImportCodeResult | undefined {
  if (!isObj(v)) return undefined;
  if (v.ok === false) {
    const reason = IMPORT_REASONS.find((r) => r === v.reason);
    return reason === undefined ? undefined : { ok: false, reason };
  }
  if (v.ok !== true || !IMPORT_COUNTS.every((k) => isCount(v[k]))) return undefined;
  const n = v as unknown as { files: number; bytes: number; ignored: number; skipped: number; issues: number };
  return { ok: true, files: n.files, bytes: n.bytes, ignored: n.ignored, skipped: n.skipped, issues: n.issues };
}
