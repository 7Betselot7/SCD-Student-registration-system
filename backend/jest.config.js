/** Jest configuration — unit tests live in backend/tests/*.test.ts */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  // Runs before each test file: fixes NODE_ENV/JWT_SECRET test fixtures so
  // tests never depend on a developer's local .env file.
  setupFiles: ['<rootDir>/tests/setupEnv.ts'],
  clearMocks: true,
  verbose: true,
};
