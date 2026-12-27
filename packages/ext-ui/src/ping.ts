export type PingVerdict = 'ok' | 'lost' | 'wait';

/** How often the container window pings the workspace extension, and how long it waits for each answer. */
export const PING_MS = 30_000;
export const PING_TIMEOUT_MS = 20_000;
/** Unanswered pings in a row that end the session as workspace_lost. */
export const PING_FAILURES_BEFORE_LOST = 3;

const isHeaderVersion = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0xffffffff;

/**
 * What a `WS.ping` answer (undefined when the call failed or timed out) means for the session.
 * Pings run from just before `WS.start` so the alive file keeps moving during the initial load;
 * until `WS.start` settles, its own result decides, so a failed or stopped ping only waits.
 */
export function judgePing(result: unknown, startInFlight: boolean): { verdict: PingVerdict; pendingVersions: number[] } {
  const r = result as { engineStopped?: unknown; pendingVersions?: unknown } | null | undefined;
  const healthy = typeof r === 'object' && r !== null && r.engineStopped === false;
  if (!healthy) return { verdict: startInFlight ? 'wait' : 'lost', pendingVersions: [] };
  if (startInFlight) return { verdict: 'wait', pendingVersions: [] };
  const pending = Array.isArray(r.pendingVersions) ? r.pendingVersions.filter(isHeaderVersion) : [];
  return { verdict: 'ok', pendingVersions: pending };
}

/**
 * Counts unanswered pings in a row: 'ok' resets the count and 'wait' keeps it. A 'lost' verdict adds
 * one and ends the session at PING_FAILURES_BEFORE_LOST, or at once when the workspace did answer
 * (its engine stopped, or the answer is malformed): waiting does not bring that back.
 */
export function countPingFailure(
  failures: number,
  verdict: PingVerdict,
  answered: boolean,
): { failures: number; lost: boolean } {
  if (verdict === 'ok') return { failures: 0, lost: false };
  if (verdict === 'wait') return { failures, lost: false };
  const next = failures + 1;
  return { failures: next, lost: answered || next >= PING_FAILURES_BEFORE_LOST };
}

/** One ping's effect on the session: `result` is the answer, undefined when the call got none. */
export function pingStep(
  result: unknown,
  startInFlight: boolean,
  failures: number,
): { verdict: PingVerdict; pendingVersions: number[]; failures: number; lost: boolean } {
  const judged = judgePing(result, startInFlight);
  return { ...judged, ...countPingFailure(failures, judged.verdict, result !== undefined) };
}

/**
 * The unanswered pings in a row of one window, by the order they were sent. An answer may come after its ping was
 * already counted as unanswered: a minimized window's timers run once a minute, and calls between the two extension
 * hosts pass through that window. A late healthy answer clears the failures up to its own ping and no later one: the
 * container's alive file moved when that ping arrived, so what another window concludes from the file's age
 * (LIVE_PING_AGE_SEC) still holds.
 */
export class PingRun {
  private last = 0;
  private lastHealthy = 0;
  private missed: number[] = [];

  /** Call when a ping goes out; the number goes back into `step`. */
  sent(): number {
    return ++this.last;
  }

  /**
   * A ping's answer, on time or late, or undefined once when its time is over. An unhealthy answer that a later ping's
   * healthy one has overtaken says nothing about now.
   */
  step(ping: number, result: unknown, startInFlight: boolean): ReturnType<typeof pingStep> {
    const step = pingStep(result, startInFlight, this.missed.length);
    if (step.verdict === 'wait') return step;
    if (step.verdict === 'ok') {
      this.lastHealthy = Math.max(this.lastHealthy, ping);
      this.missed = this.missed.filter((m) => m > ping);
      return { ...step, failures: this.missed.length };
    }
    if (ping < this.lastHealthy) return { verdict: 'wait', pendingVersions: [], failures: this.missed.length, lost: false };
    this.missed.push(ping);
    return step;
  }
}
