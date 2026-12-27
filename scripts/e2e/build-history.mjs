// The BuildKit build records a measurement leaves (they keep each Dockerfile), for the drivers' `clean` commands.

/**
 * Removes the build records `ours` accepts, judged by the text of `docker buildx history inspect`, and returns how many.
 * One by one: `--all` would take every other project's records too. `history ls` gives the newest 50 only, so it looks
 * again until a pass removes nothing. A record behind 50 records that stay is not seen
 * (docs/operations/plaintext-locations.md).
 *
 * @param {(...args: string[]) => Promise<string>} docker runs docker and gives its standard output; rejects on failure
 * @param {(inspect: string) => boolean} ours
 */
export async function removeBuildRecords(docker, ours) {
  const history = (...args) => docker('buildx', 'history', ...args);
  const seen = new Set();
  let removed = 0;
  for (;;) {
    const listed = (await history('ls', '--format', '{{.Ref}}').catch(() => '')).split('\n').filter((ref) => ref !== '' && !seen.has(ref));
    let now = 0;
    for (const ref of listed) {
      seen.add(ref);
      if (!ours(await history('inspect', ref).catch(() => ''))) continue;
      if (await history('rm', ref).then(() => true, () => false)) now += 1;
    }
    if (now === 0) return removed;
    removed += now;
  }
}
