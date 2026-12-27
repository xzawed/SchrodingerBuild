// The BuildKit build records a measurement leaves (they keep each Dockerfile), for the drivers' `clean` commands.

/**
 * Removes the build records `ours` accepts, judged by the text of `docker buildx history inspect`, and returns how many,
 * and whether each request was answered (`complete`): otherwise records of ours may remain.
 * One by one: `--all` would take every other project's records too. `history ls` gives the newest 50 only, so it looks
 * again until a pass removes nothing. A record behind 50 records that stay is not seen
 * (docs/operations/plaintext-locations.md).
 *
 * @param {(...args: string[]) => Promise<string>} docker runs docker and gives its standard output; rejects on failure
 * @param {(inspect: string) => boolean} ours
 */
export async function removeBuildRecords(docker, ours) {
  const history = (...args) => docker('buildx', 'history', ...args);
  const judged = new Set();
  let removed = 0;
  let stuck = false;
  for (;;) {
    const listed = await history('ls', '--format', '{{.Ref}}').catch(() => undefined);
    if (listed === undefined) return { removed, complete: false };
    let now = 0;
    let unknown = false;
    for (const ref of listed.split('\n').filter((r) => r !== '' && !judged.has(r))) {
      const text = await history('inspect', ref).catch(() => undefined);
      // Not judged: the next pass asks again.
      if (text === undefined) {
        unknown = true;
        continue;
      }
      judged.add(ref);
      if (!ours(text)) continue;
      if (await history('rm', ref).then(() => true, () => false)) now += 1;
      else stuck = true;
    }
    if (now === 0) return { removed, complete: !unknown && !stuck };
    removed += now;
  }
}

/** For the drivers' last line. */
export function buildRecordsText({ removed, complete }) {
  return `${removed} build record(s)${complete ? '' : ' (more may remain: docker refused or did not answer)'}`;
}
