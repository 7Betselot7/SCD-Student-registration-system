/**
 * Registrar seed — collision policy and password policy.
 * core/db is mocked so no PostgreSQL is required: we verify exactly which
 * SQL runs (SELECT only vs INSERT) for each account scenario.
 */
jest.mock('../src/core/db', () => ({
  query: jest.fn(),
  pool: { end: jest.fn() },
}));

import { query } from '../src/core/db';
import { readSeedCredentials, seedRegistrar } from '../scripts/seed-registrar';

const mockedQuery = query as unknown as jest.Mock;

const validEnv: NodeJS.ProcessEnv = {
  SEED_REGISTRAR_EMAIL: 'registrar@example.edu',
  SEED_REGISTRAR_PASSWORD: 'Registrar-Pass1!',
};

function pgResult(rows: unknown[], rowCount: number) {
  return { command: '', rowCount, oid: 0, rows, fields: [] } as any;
}

describe('seedRegistrar collision handling', () => {
  beforeEach(() => {
    mockedQuery.mockReset();
  });

  test('creates a registrar when no account exists', async () => {
    mockedQuery
      .mockResolvedValueOnce(pgResult([], 0)) // SELECT → no account
      .mockResolvedValueOnce(pgResult([], 1)); // INSERT → 1 row

    const result = await seedRegistrar(validEnv);

    expect(result).toEqual({
      created: true,
      email: 'registrar@example.edu',
      status: 'created',
    });
    const insert = mockedQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT'));
    expect(insert).toBeDefined();
    expect(String(insert![0])).toContain("'registrar'"); // role is hardcoded in SQL
    expect(String(insert![0])).toContain('ON CONFLICT');
  });

  test('existing registrar → reports already exists without modifying it', async () => {
    mockedQuery.mockResolvedValueOnce(pgResult([{ role: 'registrar' }], 1));

    const result = await seedRegistrar(validEnv);

    expect(result).toEqual({
      created: false,
      email: 'registrar@example.edu',
      status: 'already_registrar',
    });
    // Only the inspection SELECT ran — no INSERT/UPDATE touched the row.
    expect(mockedQuery).toHaveBeenCalledTimes(1);
    expect(String(mockedQuery.mock.calls[0][0])).toContain('SELECT');
  });

  test('existing student → refuses with a clear error, never promotes', async () => {
    mockedQuery.mockResolvedValueOnce(pgResult([{ role: 'student' }], 1));

    await expect(seedRegistrar(validEnv)).rejects.toThrow(/never promoted or modified/);
    // Inspection only — no INSERT and no role UPDATE ever executed.
    expect(mockedQuery).toHaveBeenCalledTimes(1);
    expect(String(mockedQuery.mock.calls[0][0])).toContain('SELECT');
  });

  test('lost insert race → re-applies the same policy', async () => {
    mockedQuery
      .mockResolvedValueOnce(pgResult([], 0)) // SELECT → none
      .mockResolvedValueOnce(pgResult([], 0)) // INSERT lost the race (0 rows)
      .mockResolvedValueOnce(pgResult([{ role: 'registrar' }], 1)); // re-SELECT

    const result = await seedRegistrar(validEnv);

    expect(result.status).toBe('already_registrar');
    expect(result.created).toBe(false);
  });
});

describe('seed password policy', () => {
  test('refuses a password shorter than 8 characters before any DB access', () => {
    expect(() =>
      readSeedCredentials({ ...validEnv, SEED_REGISTRAR_PASSWORD: 'short' }),
    ).toThrow(/at least 8 characters/);
  });

  test('refuses a password longer than 72 UTF-8 bytes before any DB access', () => {
    expect(() =>
      readSeedCredentials({ ...validEnv, SEED_REGISTRAR_PASSWORD: 'a'.repeat(73) }),
    ).toThrow(/72 UTF-8 bytes/);
    // Multi-byte characters: 40 × 'é' = 80 UTF-8 bytes even though it is
    // only 40 characters long.
    expect(() =>
      readSeedCredentials({ ...validEnv, SEED_REGISTRAR_PASSWORD: 'é'.repeat(40) }),
    ).toThrow(/72 UTF-8 bytes/);
  });
});
