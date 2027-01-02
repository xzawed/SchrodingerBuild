import pg from 'pg';

export interface DatabaseLimits {
  /** Opening a connection, and waiting for a free one. */
  connectMs?: number;
  /** One statement, with the time it waits for a lock. 0: no limit. */
  queryMs?: number;
}

export function createPool(databaseUrl: string, { connectMs = 10_000, queryMs = 60_000 }: DatabaseLimits = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: connectMs,
    // Counted here, not in the database: statement_timeout is a startup parameter, which a pooler in transaction
    // mode can refuse.
    query_timeout: queryMs,
    keepAlive: true,
  });
  // Without a listener, an idle client's connection error crashes the process.
  // Log only message/code: the error object references the client, which holds the password.
  pool.on('error', (err: Error & { code?: string }) => {
    console.error(`postgres idle client error: ${err.code ?? 'unknown'} ${err.message}`);
  });
  return pool;
}

// What pg fails a statement with after query_timeout. It has no code.
const isQueryTimeout = (err: unknown): err is Error => err instanceof Error && err.message === 'Query read timeout';

export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let brokenConnection: Error | undefined;
  // The pool listens on idle clients only. A connection lost in here also fails the statement in progress or
  // the next one, so the caller learns of it; without this listener the event would end the process as well.
  const onError = (err: Error): void => {
    brokenConnection ??= err;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (isQueryTimeout(err)) {
      // The database may still be running the statement, and a ROLLBACK would wait behind it for as long again.
      // The transaction ends when the database notices that the connection is gone.
      brokenConnection ??= err;
    } else {
      await client.query('ROLLBACK').catch((rollbackErr: Error) => {
        brokenConnection ??= rollbackErr;
      });
    }
    throw err;
  } finally {
    // The pool listens again before this listener goes.
    client.release(brokenConnection);
    client.off('error', onError);
  }
}
