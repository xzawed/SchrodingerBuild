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

  async list(q: { limit: number; since?: Date }): Promise<Array<AuditEntry & { id: string; at: string }>> {
    const { rows } = await this.#pool.query<AuditRow>(
      `SELECT id::text AS id, at, user_id, project_id, action, result, ip, client, detail
         FROM audit_log
        WHERE $1::timestamptz IS NULL OR at >= $1
        ORDER BY at DESC, id DESC
        LIMIT $2`,
      [q.since ?? null, q.limit],
    );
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
