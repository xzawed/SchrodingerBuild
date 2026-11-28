import type { DockerPort } from './docker.js';

/** A tmpfs volume younger than this may belong to a CLI that has not attached its helper yet. */
const SWEEP_AGE_S = 600;
const VOLUME_NAME = /^sbuild-(build|run)-[0-9a-f]{12}$/;
const SECONDS = /^[0-9]{1,15}$/;

/**
 * The start-up cleanup of design 5.9: this project's build and run (tmpfs) volumes that no container
 * uses and that were made more than 600 s ago. Cache volumes are never touched, and neither is any
 * container: a guard ends its own, and another CLI's build or app is not ours to stop. A volume left
 * here is an empty object, since a tmpfs loses its content when its last container goes (S1).
 */
export async function sweep(docker: DockerPort, projectId: string, nowSec: number): Promise<{ removed: number }> {
  // Names only from the listing (a name cannot hold a newline); the labels then come as JSON, so a label
  // value with a newline cannot make up a second record.
  const listed = await docker
    .run(['volume', 'ls', '-q', '--filter', 'label=io.sbuild=1', '--filter', `label=io.sbuild.project=${projectId}`])
    .catch(() => undefined);
  if (listed === undefined || listed.code !== 0) return { removed: 0 };
  const names = listed.stdout.split('\n').map((n) => n.trim()).filter((n) => VOLUME_NAME.test(n));
  if (names.length === 0) return { removed: 0 };
  const inspected = await docker.run(['volume', 'inspect', ...names]).catch(() => undefined);
  if (inspected === undefined || inspected.code !== 0) return { removed: 0 };
  let volumes: { Name?: unknown; Labels?: Record<string, unknown> | null }[];
  try {
    volumes = JSON.parse(inspected.stdout) as typeof volumes;
  } catch {
    return { removed: 0 };
  }
  let removed = 0;
  for (const v of Array.isArray(volumes) ? volumes : []) {
    const name = typeof v.Name === 'string' ? v.Name : '';
    const labels = v.Labels ?? {};
    const kind = labels['io.sbuild.kind'];
    const created = labels['io.sbuild.created'];
    if (!VOLUME_NAME.test(name) || labels['io.sbuild.project'] !== projectId || (kind !== 'build' && kind !== 'run')) continue;
    // An empty or odd creation time is not old: the volume may be another CLI's, just made.
    if (typeof created !== 'string' || !SECONDS.test(created) || nowSec - Number(created) <= SWEEP_AGE_S) continue;
    const users = await docker.run(['ps', '-a', '--filter', `volume=${name}`, '--format', '{{.ID}}']);
    if (users.code !== 0 || users.stdout.trim() !== '') continue;
    if ((await docker.run(['volume', 'rm', name])).code === 0) removed++;
  }
  return { removed };
}
