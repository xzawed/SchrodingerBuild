import type pg from 'pg';
import type { Config } from '../config.js';

/** A dead token is still answered with its reason (expired, used, revoked) for this long after it expired. */
export const EXPIRED_ROW_DAYS = 30;
const DEFAULT_BATCH_SIZE = 1000;

// Left out on purpose: deploy_credentials (disabling a user rotates the keys of every project they ever
// made one for), data_keys and master_keys (without them nothing encrypted under them opens again).
const EXPIRING = {
  // A family shares one expiry, so a token that a reuse could still revoke is never missing.
  refresh_tokens: 't.expires_at < now() - make_interval(days => $1)',
  build_tokens: 't.expires_at < now() - make_interval(days => $1)',
  account_links: 't.expires_at < now() - make_interval(days => $1)',
  // Deleting a session that a project still names as its rekey lease writes the project's row (ON DELETE
  // SET NULL). Disabling a user locks projects rows before session rows, so the two could wait for each
  // other. At most one such session per project stays, until its lease is released or taken over.
  edit_sessions: `t.expires_at < now() - make_interval(days => $1)
             AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.rekey_lease_session = t.id)`,
};
const AUDIT_ROWS = 't.at < now() - make_interval(days => $1)';

export interface CleanupOptions {
  /** Checked between two steps: once aborted, the run ends after the step in progress. */
  signal?: AbortSignal;
  batchSize?: number;
  /** Told about a table that could not be finished; the run goes on with the next one. Without it, the run throws. */
  onError?: (table: string, err: unknown) => void;
}

// Every step is one statement and so one short transaction. It skips rows that others hold and takes no
// other lock, so it never waits for a row: it cannot be part of a deadlock, and servers that clean up at
// the same time just take different rows.
export class CleanupService {
  readonly #pool: pg.Pool;
  readonly #cfg: Pick<Config, 'auditRetentionDays'>;

  constructor(pool: pg.Pool, cfg: Pick<Config, 'auditRetentionDays'>) {
    this.#pool = pool;
    this.#cfg = cfg;
  }

  /** Deletes what is due and returns the number of rows per table it got to, also of one that then failed. */
  async run(opts: CleanupOptions = {}): Promise<Record<string, number>> {
    const { signal, batchSize = DEFAULT_BATCH_SIZE, onError } = opts;
    const { auditRetentionDays } = this.#cfg;
    const due: Array<[table: string, where: string, days: number]> = Object.entries(EXPIRING).map(
      ([table, where]) => [table, where, EXPIRED_ROW_DAYS],
    );
    if (auditRetentionDays !== undefined) due.push(['audit_log', AUDIT_ROWS, auditRetentionDays]);

    const deleted: Record<string, number> = {};
    for (const [table, where, days] of due) {
      if (signal?.aborted) break;
      deleted[table] = 0;
      try {
        let rows: number;
        do {
          rows = await this.#step(table, where, days, batchSize);
          deleted[table] += rows;
        } while (rows === batchSize && !signal?.aborted);
      } catch (err) {
        if (!onError) throw err;
        onError(table, err);
      }
    }
    return deleted;
  }

  async #step(table: string, where: string, days: number, batchSize: number): Promise<number> {
    // ARRAY(...) is evaluated once; as a plain IN, the planner may run the LIMIT again and delete more.
    const { rowCount } = await this.#pool.query(
      `DELETE FROM ${table} WHERE id = ANY(ARRAY(
         SELECT t.id FROM ${table} t
         WHERE ${where}
         LIMIT $2 FOR UPDATE OF t SKIP LOCKED))`,
      [days, batchSize],
    );
    return rowCount ?? 0;
  }
}
