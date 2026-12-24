/**
 * Jest configuration for PostgreSQL integration tests.
 *
 * These tests exercise the REAL database (conditional UPDATE / transactions)
 * and therefore need the local `scd-db` container running. They are kept
 * separate from `npm test` (jest.config.js → tests/ only), which must stay
 * green without any database.
 *
 * Run with:  npm run test:integration
 */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/integration'],
  // Reuse the same test fixtures as the ordinary suite (JWT_SECRET etc.).
  setupFiles: ['<rootDir>/tests/setupEnv.ts'],
  clearMocks: true,
  verbose: true,
  // Real I/O (bcrypt + PostgreSQL round-trips + an HTTP race).
  testTimeout: 30000,
};
