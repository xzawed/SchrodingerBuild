// Clone check during the session (roadmap W8, M4 design 12). No vscode: the tests load it.
//
// Before M7, code in the container could plant a plaintext `.gitattributes` in the host clone through the writable /repo
// mount, and a `git add` the user runs on the host during the session follows it. Since M7 /repo is read-only (M7 design
// 5.9) and this scan is the backstop for a broken boundary. The end check (M3-B design 5.12) finds
// such an entry only after that commit. This runs the same scanner against the same baseline on an interval and warns
// with a count. It never writes the baseline or the clone's trust record, and the end check still runs as before.
import { newForeignCount, type CloneScan } from './clone-check.js';
import { END_CLONE_SCAN_TIMEOUT_MS } from './end-rules.js';
import { safeErrorName } from './notices.js';

export const SESSION_SCAN_INTERVAL_MS = 30_000;
/** Same as the end check. A walk past it reports `timeout` and keeps nothing it found. */
export const SESSION_SCAN_TIMEOUT_MS = END_CLONE_SCAN_TIMEOUT_MS;

/** Counts only: never a path, a name or a digest. */
export function sessionScanNotice(count: number | undefined): {
  id: 'cloneForeignEntriesMidSession';
  severity: 'warn';
  text: string;
} {
  const n = count === undefined ? '몇 개' : `${count}개`;
  return {
    id: 'cloneForeignEntriesMidSession',
    severity: 'warn',
    text: `SchrodingerBuild: 편집 중에 저장소 폴더에 암호문이 아닌 항목이 ${n} 새로 생기거나 바뀌었습니다. 편집 세션 중에 생긴 것입니다. 직접 만든 것이 아니면 확인하세요. 세션이 끝날 때까지 호스트에서 이 저장소로 git add나 git commit을 하지 마세요. 세션이 끝날 때 다시 묻습니다.`,
  };
}

export interface SessionScanDeps {
  /** One walk of the clone; throws when the clone root cannot be listed (`scanClone`). */
  scan(): Promise<CloneScan>;
  /** The session record's baseline, as the end check uses it. */
  baseline: readonly string[] | 'unknown';
  notify(count: number | undefined): void;
  /** Fixed phrases and numbers only. */
  log(line: string): void;
  now?: () => number;
}

export class SessionScan {
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private running = false;
  /** Digests outside the baseline that a notice already covered. */
  private readonly notified = new Set<string>();
  private incompleteNotified = false;
  private firstOkLogged = false;
  /** The kind of the last silent result, so a run of them logs once. */
  private quiet: 'timeout' | 'failed' | undefined;
  private readonly baseline: ReadonlySet<string> | 'unknown';

  constructor(private readonly deps: SessionScanDeps) {
    this.baseline = deps.baseline === 'unknown' ? 'unknown' : new Set(deps.baseline);
  }

  start(): void {
    if (this.timer !== undefined || this.stopped) return;
    this.timer = setInterval(() => void this.tick(), SESSION_SCAN_INTERVAL_MS);
  }

  /** A walk still running finishes on its own (`scanClone` cannot be cancelled); its result is dropped. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    const now = this.deps.now ?? (() => performance.now());
    const startedAt = now();
    try {
      let scan: CloneScan;
      try {
        scan = await this.deps.scan();
      } catch (err) {
        if (!this.stopped) this.silent('failed', `session clone scan failed: ${safeErrorName(err)}`);
        return;
      }
      if (this.stopped) return;
      this.judge(scan, Math.round(now() - startedAt));
    } finally {
      this.running = false;
    }
  }

  private judge(scan: CloneScan, ms: number): void {
    if (scan.kind === 'timeout') {
      this.silent('timeout', `session clone scan: timeout after ${ms} ms`);
      return;
    }
    this.quiet = undefined;
    if (scan.kind === 'incomplete') {
      if (this.incompleteNotified) return;
      this.incompleteNotified = true;
      this.deps.log('session clone scan: incomplete');
      this.deps.notify(undefined);
      return;
    }
    if (!this.firstOkLogged) {
      this.firstOkLogged = true;
      this.deps.log(`session clone scan: first ok in ${ms} ms, ${scan.foreign.length} foreign`);
    }
    const { baseline } = this;
    const outside = baseline === 'unknown' ? scan.foreign : scan.foreign.filter((d) => !baseline.has(d));
    if (!outside.some((d) => !this.notified.has(d))) return;
    for (const d of outside) this.notified.add(d);
    const count = newForeignCount(this.deps.baseline, scan.foreign);
    this.deps.log(`session clone scan: ${count} new foreign entries`);
    this.deps.notify(count);
  }

  private silent(kind: 'timeout' | 'failed', line: string): void {
    if (this.quiet === kind) return;
    this.quiet = kind;
    this.deps.log(line);
  }
}
