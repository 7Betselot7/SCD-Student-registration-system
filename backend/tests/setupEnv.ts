/**
 * Jest setup — runs before every test file.
 * Provides deterministic test fixtures so tests never depend on a local .env:
 *   - NODE_ENV=test
 *   - JWT_SECRET=fixed test-only value (never used outside tests)
 *   - UPLOAD_DIR=temp directory for document uploads (never backend/uploads)
 *   - CHAPA_* Test Mode fixtures: a fake test-scoped key + secret and a
 *     NON-ROUTABLE base URL so no test can ever reach the real Chapa API
 *     (missed mocks fail fast against chapa.test.invalid instead).
 */
import os from 'os';
import path from 'path';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'scd-jwt-test-fixture-secret-not-for-production';
// Tests that upload files write here instead of the real storage directory.
process.env.UPLOAD_DIR = path.join(os.tmpdir(), 'scd-test-uploads');

// Chapa Test Mode fixtures (synthetic, test-scoped — never real credentials).
process.env.CHAPA_PRIVATE_KEY = 'CHAPA_TEST_jest_fixture_key';
process.env.CHAPA_WEBHOOK_SECRET = 'chapa-webhook-test-fixture-secret';
process.env.CHAPA_BASE_URL = 'http://chapa.test.invalid';
// Absolute https:// URL — initiation (real assertChapaConfigured in the
// integration suites) rejects anything else; never routed to in tests.
process.env.CHAPA_RETURN_URL = 'https://scd-return.test/#/payment-return';
