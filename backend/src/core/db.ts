/**
 * PostgreSQL access (shared core infrastructure).
 *
 * One pool for the whole process; each logical component will run its own
 * queries through its own repository — this module only owns the connection.
 */
import { Pool, PoolClient, QueryResultRow, types } from 'pg';
import { config } from './config';

// BIGSERIAL (int8) is returned as a string by default — parse it as a number
// so all component repositories can rely on `id: number`.
// Safety: JavaScript numbers cannot represent every int8 exactly. Values
// outside the safe-integer range would silently round, so we refuse them
// with a descriptive error instead of returning corrupted IDs.
types.setTypeParser(types.builtins.INT8, (value: string) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(
      `PostgreSQL INT8 value "${value}" exceeds JavaScript's safe integer range ` +
        `(±${Number.MAX_SAFE_INTEGER}); refusing to return a rounded value.`,
    );
  }
  return parsed;
});

export const pool = new Pool({
  connectionString: config.databaseUrl,
  // Fail fast when the database is down instead of hanging requests.
  connectionTimeoutMillis: 5000,
});

/** Run a parameterized SQL query. */
export async function query<R extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[],
) {
  return pool.query<R>(text, params);
}

/**
 * Run `fn` inside one transaction: COMMIT on success, ROLLBACK on error.
 * Needed when several rows must land atomically (e.g. Application Management
 * writes the application row and its history row together).
 *
 * The original transaction error is always what the caller receives — a
 * failed ROLLBACK never replaces it. The client is released on every path;
 * when ROLLBACK itself fails the connection is broken, so that failure is
 * passed to `client.release(err)` and the pool discards the client instead
 * of returning it for reuse.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // Remember the broken-connection failure for release() below. It is
      // deliberately NOT thrown: the original transaction error must win.
      releaseError =
        rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err; // original error always reaches the caller
  } finally {
    // Always release. A rollback failure means the client is broken — pass
    // the error so pg discards it; otherwise return it for normal reuse.
    if (releaseError) {
      client.release(releaseError);
    } else {
      client.release();
    }
  }
}

/** Cheap connectivity probe used by the health endpoint. */
export async function ping(): Promise<void> {
  await pool.query('SELECT 1');
}

/** Close the pool (used by tests and graceful shutdown). */
export async function closePool(): Promise<void> {
  await pool.end();
}
