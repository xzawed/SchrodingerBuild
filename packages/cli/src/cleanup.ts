import type { DockerPort } from './docker.js';

/** A tmpfs volume younger than this may belong to a CLI that has not attached its helper yet. */
const SWEEP_AGE_S = 600;
const VOLUME_NAME = /^sbuild-(build|run)-[0-9a-f]{12}$/;

/**
 * The start-up cleanup of design 5.9: this project's build and run (tmpfs) volumes that no container
 * uses and that were made more than 600 s ago. Cache volumes are never touched, and neither is any
 * container: a guard ends its own, and another CLI's build or app is not ours to stop. A volume left
 * here is an empty object, since a tmpfs loses its content when its last container goes (S1).
 */
export async function sweep(docker: DockerPort, projectId: string, nowSec: number): Promise<{ removed: number }> {
  const listed = await docker
    .run([
      'volume',
      'ls',
      '--filter',
      'label=io.sbuild=1',
      '--filter',
      `label=io.sbuild.project=${projectId}`,
      '--format',
      '{{.Name}}\t{{.Label "io.sbuild.kind"}}\t{{.Label "io.sbuild.created"}}',
    ])
    .catch(() => undefined);
  if (listed === undefined || listed.code !== 0) return { removed: 0 };
  let removed = 0;
  for (const line of listed.stdout.split('\n')) {
    const [name = '', kind, created] = line.trim().split('\t');
    if ((kind !== 'build' && kind !== 'run') || !VOLUME_NAME.test(name)) continue;
    const createdSec = Number(created);
    if (!Number.isSafeInteger(createdSec) || nowSec - createdSec <= SWEEP_AGE_S) continue;
    const users = await docker.run(['ps', '-a', '--filter', `volume=${name}`, '--format', '{{.ID}}']);
    if (users.code !== 0 || users.stdout.trim() !== '') continue;
    if ((await docker.run(['volume', 'rm', name])).code === 0) removed++;
  }
  return { removed };
}
