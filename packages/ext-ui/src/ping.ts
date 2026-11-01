export type PingVerdict = 'ok' | 'lost' | 'wait';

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
