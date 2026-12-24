/**
 * core/db — withTransaction behaviour (audit coverage for Task 3).
 * The `pg` module is mocked so no database is required; we assert that:
 *   - one dedicated client runs BEGIN → work → COMMIT,
 *   - the same client instance is handed to the callback,
 *   - the connection is ALWAYS released,
 *   - errors trigger ROLLBACK and are rethrown,
 *   - a failed COMMIT still attempts ROLLBACK before releasing.
 */
jest.mock('pg', () => {
  const client = {
    query: jest.fn(),
    release: jest.fn(),
  };
  const connect = jest.fn();
  class Pool {
    connect = connect;
    query = jest.fn();
    end = jest.fn();
  }
  return {
    Pool,
    types: { builtins: { INT8: 20 }, setTypeParser: jest.fn() },
    __client: client,
    __connect: connect,
  };
});

import { withTransaction } from '../src/core/db';

const pg = jest.requireMock('pg') as {
  __client: { query: jest.Mock; release: jest.Mock };
  __connect: jest.Mock;
};

function queryCalls(): string[] {
  return pg.__client.query.mock.calls.map((call) => String(call[0]));
}

beforeEach(() => {
  pg.__client.query.mockReset();
  pg.__client.query.mockResolvedValue({ rows: [], rowCount: 0 });
  pg.__client.release.mockReset();
  pg.__connect.mockReset();
  pg.__connect.mockResolvedValue(pg.__client);
});

describe('withTransaction (core/db)', () => {
  test('commits on success using one dedicated client, then releases it', async () => {
    const work = jest.fn().mockResolvedValue('the-result');

    const out = await withTransaction(work);

    expect(out).toBe('the-result');
    expect(pg.__connect).toHaveBeenCalledTimes(1); // single checkout
    expect(work).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledWith(pg.__client); // same client as BEGIN/COMMIT
    expect(queryCalls()).toEqual(['BEGIN', 'COMMIT']);
    expect(pg.__client.release).toHaveBeenCalledTimes(1);
  });

  test('rolls back, releases and rethrows when the callback fails', async () => {
    const boom = new Error('boom');
    const work = jest.fn().mockRejectedValue(boom);

    await expect(withTransaction(work)).rejects.toThrow('boom');

    expect(queryCalls()).toEqual(['BEGIN', 'ROLLBACK']);
    expect(pg.__client.release).toHaveBeenCalledTimes(1); // released despite the error
  });

  test('attempts ROLLBACK and still releases when COMMIT itself fails', async () => {
    pg.__client.query
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // BEGIN ok
      .mockRejectedValueOnce(new Error('commit failed')); // COMMIT fails

    await expect(withTransaction(async () => 'x')).rejects.toThrow('commit failed');

    expect(queryCalls()).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
    expect(pg.__client.release).toHaveBeenCalledTimes(1);
  });

  test('propagates a pool connection failure without releasing anything', async () => {
    pg.__connect.mockRejectedValue(new Error('pool exhausted'));

    await expect(withTransaction(async () => 1)).rejects.toThrow('pool exhausted');

    // No client was obtained, so nothing must be released and no BEGIN ran.
    expect(pg.__client.release).not.toHaveBeenCalled();
    expect(pg.__client.query).not.toHaveBeenCalled();
  });

  test('a failed ROLLBACK releases the client with an error but rethrows the original', async () => {
    const original = new Error('commit failed'); // the real transaction error
    const rollbackFailure = new Error('rollback failed'); // broken connection
    pg.__client.query
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // BEGIN ok
      .mockRejectedValueOnce(original) // COMMIT fails
      .mockRejectedValueOnce(rollbackFailure); // ROLLBACK also fails

    // Requirement: the ORIGINAL error reaches the caller, never the rollback one.
    await expect(withTransaction(async () => 'x')).rejects.toBe(original);

    expect(queryCalls()).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
    // The broken client is discarded (release receives the rollback error)…
    expect(pg.__client.release).toHaveBeenCalledTimes(1);
    expect(pg.__client.release).toHaveBeenCalledWith(rollbackFailure);
  });
});
