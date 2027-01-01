import type pg from 'pg';

export interface AuditEntry {
  userId?: string;
  projectId?: string;
  action: string;
  result: 'ok' | 'denied' | 'error';
  ip?: string;
  client?: string;
  detail?: Record<string, unknown>;
}

interface AuditRow {
  id: string;
  at: Date;
  user_id: string | null;
  project_id: string | null;
  action: string;
  result: AuditEntry['result'];
  ip: string | null;
  client: string | null;
  detail: Record<string, unknown>;
}

/** `before` names a row that does not exist: a page from it would look like the end of the log. */
export class AuditRowNotFoundError extends Error {
  constructor() {
    super('no such audit id');
    this.name = 'AuditRowNotFoundError';
  }
}

export interface AuditQuery {
  limit: number;
  since?: Date;
  /** Only rows after this row in the list's order, so older ones. The row itself is left out. */
  before?: string;
  action?: string;
}

export class AuditService {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async record(e: AuditEntry, client?: pg.PoolClient): Promise<void> {
    await (client ?? this.#pool).query(
      `INSERT INTO audit_log (user_id, project_id, action, result, ip, client, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        e.userId ?? null,
        e.projectId ?? null,
        e.action,
        e.result,
        e.ip ?? null,
        e.client ?? null,
        JSON.stringify(e.detail ?? {}),
      ],
    );
  }

  // Newest first by (at, id). `at` is when the writing transaction started, so a higher id can have an
  // older time: `before` compares the pair, and the database looks the time up because the answer only
  // carries milliseconds. The ORDER BY names the table: a bare `id` would be the text column above.
  async list(q: AuditQuery): Promise<Array<AuditEntry & { id: string; at: string }>> {
    const { rows } = await this.#pool.query<AuditRow>(
      `SELECT id::text AS id, at, user_id, project_id, action, result, ip, client, detail
         FROM audit_log
        WHERE ($1::timestamptz IS NULL OR at >= $1)
          AND ($3::bigint IS NULL OR (at, id) < (SELECT b.at, b.id FROM audit_log b WHERE b.id = $3))
          AND ($4::text IS NULL OR action = $4)
        ORDER BY audit_log.at DESC, audit_log.id DESC
        LIMIT $2`,
      [q.since ?? null, q.limit, q.before ?? null, q.action ?? null],
    );
    if (rows.length === 0 && q.before !== undefined) {
      const { rowCount } = await this.#pool.query('SELECT 1 FROM audit_log WHERE id = $1', [q.before]);
      if (rowCount === 0) throw new AuditRowNotFoundError();
    }
    return rows.map((r) => ({
      id: r.id,
      at: r.at.toISOString(),
      ...(r.user_id !== null && { userId: r.user_id }),
      ...(r.project_id !== null && { projectId: r.project_id }),
      action: r.action,
      result: r.result,
      ...(r.ip !== null && { ip: r.ip }),
      ...(r.client !== null && { client: r.client }),
      detail: r.detail,
    }));
  }
}
