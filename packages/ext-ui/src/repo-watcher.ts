import { normalizeRepoEvent } from './repo-events.js';
import { watchSteadily, type Watch } from './rewatch.js';

const BATCH_MS = 200;
/** Past this many paths in one batch a full rescan is cheaper than the list. */
const MAX_PATHS = 500;

/**
 * Watches the host clone recursively and hands repo-relative paths to `send` in 200 ms batches.
 * `['']` asks for a full rescan (no file name from the platform, too many paths, a watcher that broke or is back).
 */
export function watchRepo(clonePath: string, send: (repoRels: string[]) => void, log: (line: string) => void, watch?: Watch): { dispose(): void } {
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const flush = () => {
    timer = undefined;
    if (closed || pending.size === 0) return;
    const rels = pending.has('') || pending.size > MAX_PATHS ? [''] : [...pending];
    pending.clear();
    try {
      send(rels);
    } catch {
      // The next batch or the periodic rescan in the container catches up.
    }
  };
  const add = (rel: string) => {
    pending.add(rel);
    timer ??= setTimeout(flush, BATCH_MS);
  };

  // Without a host watcher the container still rescans the repository periodically.
  const watcher = watchSteadily({
    path: clonePath,
    recursive: true,
    what: 'repository',
    onEvent: (_event, filename) => {
      const rel = normalizeRepoEvent(typeof filename === 'string' ? filename : null);
      if (rel !== undefined) add(rel);
    },
    onGap: () => add(''),
    log,
    watch,
  });

  return {
    dispose() {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      pending.clear();
      watcher.dispose();
    },
  };
}
