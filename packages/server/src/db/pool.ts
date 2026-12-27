import pg from 'pg';

export function createPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  // Without a listener, an idle client's connection error crashes the process.
  // Log only message/code: the error object references the client, which holds the password.
  pool.on('error', (err: Error & { code?: string }) => {
    console.error(`postgres idle client error: ${err.code ?? 'unknown'} ${err.message}`);
  });
  return pool;
}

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
    await client.query('ROLLBACK').catch((rollbackErr: Error) => {
      brokenConnection ??= rollbackErr;
    });
    throw err;
  } finally {
    // The pool listens again before this listener goes.
    client.release(brokenConnection);
    client.off('error', onError);
  }
}
