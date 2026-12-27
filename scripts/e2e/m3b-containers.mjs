// The dev container a clone's session left behind, for `m3b.mjs cleanup`. It takes `docker` as an argument, so the tests
// run without one.

/** A host folder for comparing: `/` separators, lower case, no trailing slash, and a drive letter for Docker Desktop's mount of it. */
const place = (path) =>
  path
    .replaceAll('\\', '/')
    .toLowerCase()
    .replace(/\/+$/, '')
    .replace(/^\/(?:run\/desktop\/mnt\/host|host_mnt)\/([a-z])(?=\/|$)/, '$1:');

/**
 * Both must hold: the `io.sbuild.clone` label (the clone's own ID when it is known) and a `/repo` bind mount of that very
 * folder. The label alone would also match a worktree or a copy of the clone, which share its ID.
 *
 * @param {any} inspect one object of `docker container inspect`
 * @param {{ dirs: string[], cloneId: string | undefined }} clone `dirs`: the folder, by each path it is known under
 */
export function isCloneContainer(inspect, { dirs, cloneId }) {
  const label = inspect?.Config?.Labels?.['io.sbuild.clone'];
  if (typeof label !== 'string' || (cloneId !== undefined && label.toLowerCase() !== cloneId)) return false;
  const repo = (inspect.Mounts ?? []).filter((m) => m.Type === 'bind' && m.Destination === '/repo');
  return repo.length === 1 && dirs.some((dir) => place(dir) === place(String(repo[0].Source)));
}

/**
 * Removes the clone's containers, running or not. Rejects when docker does not list containers: that is not "none left".
 * `elsewhere` counts those with the clone's own ID and another `/repo`, a worktree's for example: they stay.
 *
 * @param {(...args: string[]) => Promise<string>} docker runs docker and gives its standard output; rejects on failure
 * @param {{ dirs: string[], cloneId: string | undefined }} clone
 */
export async function removeCloneContainers(docker, clone) {
  const ids = (await docker('ps', '-aq', '--filter', 'label=io.sbuild.clone')).split(/\s+/).filter(Boolean);
  const result = { removed: 0, left: 0, elsewhere: 0 };
  for (const id of ids) {
    // One that ended meanwhile is gone (`--rm`): nothing to remove.
    const text = await docker('container', 'inspect', id).catch(() => undefined);
    if (text === undefined) continue;
    const [inspect] = JSON.parse(text);
    if (!isCloneContainer(inspect, clone)) {
      if (clone.cloneId !== undefined && String(inspect?.Config?.Labels?.['io.sbuild.clone']).toLowerCase() === clone.cloneId) result.elsewhere += 1;
      continue;
    }
    if (await docker('rm', '-f', id).then(() => true, () => false)) result.removed += 1;
    else result.left += 1;
  }
  return result;
}
