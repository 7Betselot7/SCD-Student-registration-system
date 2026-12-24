/**
 * Central environment configuration (shared core infrastructure).
 *
 * Secrets are read from environment variables only — nothing sensitive is
 * hardcoded in source. The DATABASE_URL fallback matches the local
 * docker-compose defaults so the project runs out of the box in development;
 * production deployments must set DATABASE_URL explicitly.
 */
import dotenv from 'dotenv';
import path from 'path';

// Load the repository-root .env when running from backend/, then any backend/.env.
// dotenv never overwrites variables that are already set (real env wins).
dotenv.config({ path: path.resolve(process.cwd(), '../.env') });
dotenv.config();

function buildDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const user = process.env.POSTGRES_USER ?? 'scd';
  const password = process.env.POSTGRES_PASSWORD ?? 'scd_local_dev';
  const host = process.env.POSTGRES_HOST ?? 'localhost';
  const port = process.env.POSTGRES_PORT ?? '5432';
  const db = process.env.POSTGRES_DB ?? 'scd_db';
  return `postgresql://${user}:${password}@${host}:${port}/${db}`;
}

/**
 * Synthetic demonstration fee for the mock Payment Adapter (Task 7).
 * This is NOT a real university fee and no real money is ever processed;
 * the Payment Adapter generates fake transaction ids locally.
 * Override for demos with PAYMENT_FEE_AMOUNT / PAYMENT_FEE_CURRENCY.
 * Invalid values fail fast at startup instead of silently charging a
 * different amount than the operator configured.
 */
function parsePaymentFeeAmount(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 5000; // ETB demo default
  const value = Number(raw);
  const twoDecimals = /^\d+(\.\d{1,2})?$/.test(raw.trim());
  if (!Number.isFinite(value) || value <= 0 || !twoDecimals || value >= 1e8) {
    throw new Error(
      'PAYMENT_FEE_AMOUNT must be a positive amount with at most 2 decimals ' +
        '(e.g. 5000 or 5000.50)',
    );
  }
  return value;
}

function parsePaymentFeeCurrency(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return 'ETB'; // ISO-4217 demo default
  const value = raw.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(value)) {
    throw new Error('PAYMENT_FEE_CURRENCY must be a 3-letter ISO-4217 code (e.g. ETB)');
  }
  return value;
}

/**
 * Chapa Test Mode base URL. Overridable for tests/mocks; never points at a
 * live-mode endpoint by default. Trailing slash stripped.
 */
function parseChapaBaseUrl(raw: string | undefined): string {
  const value = (raw ?? 'https://api.chapa.global').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/i.test(value)) {
    throw new Error('CHAPA_BASE_URL must be an http(s) URL (e.g. https://api.chapa.global)');
  }
  return value;
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: buildDatabaseUrl(),
  /**
   * JWT signing secret — read lazily from the environment so scripts that do
   * not issue tokens (e.g. migrations, registrar seed) still work without it.
   * The server entry point touches it at startup to fail fast when missing.
   */
  get jwtSecret(): string {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      throw new Error(
        'JWT_SECRET is not set. Generate one (e.g. `openssl rand -hex 32`) and add it to your .env file.',
      );
    }
    return secret;
  },
  /**
   * Directory where application documents are stored on disk. Overridable via
   * UPLOAD_DIR (tests point it at a temp directory); the default resolves to
   * <cwd>/uploads, which is git-ignored and never served statically.
   */
  uploadDir: process.env.UPLOAD_DIR ?? path.resolve(process.cwd(), 'uploads'),
  /**
   * Mock Payment Adapter fee (synthetic demonstration amount, never a real
   * university fee). Read once at startup; clients can never supply amount
   * or currency — see components/payments.
   */
  paymentFeeAmount: parsePaymentFeeAmount(process.env.PAYMENT_FEE_AMOUNT),
  paymentFeeCurrency: parsePaymentFeeCurrency(process.env.PAYMENT_FEE_CURRENCY),
  /**
   * Chapa Test Mode credentials — read LAZILY so the backend starts, runs
   * migrations and runs tests without them; payment operations then fail
   * safely with a useful 503 instead of crashing at boot.
   *
   * Test Mode ONLY (project rule: never process real money): keys must be
   * `CHAPA_TEST_…`; `CHAPA_LIVE_…` keys are rejected outright.
   */
  get chapaPrivateKey(): string {
    const key = process.env.CHAPA_PRIVATE_KEY?.trim();
    if (!key) {
      throw new Error(
        'CHAPA_PRIVATE_KEY is not set. Add a Chapa Test Mode key (CHAPA_TEST_…) to your .env file — ' +
          'payment initiation fails safely without it.',
      );
    }
    if (key.startsWith('CHAPA_LIVE_')) {
      throw new Error(
        'CHAPA_PRIVATE_KEY is a LIVE key (CHAPA_LIVE_…). This project uses Chapa Test Mode only ' +
          'and never processes real money — replace it with a CHAPA_TEST_… key.',
      );
    }
    if (!key.startsWith('CHAPA_TEST_')) {
      throw new Error(
        'CHAPA_PRIVATE_KEY must be a Chapa Test Mode key with the CHAPA_TEST_ prefix.',
      );
    }
    return key;
  },
  /** Webhook signing secret (HMAC-SHA256 over the raw body). Test Mode. */
  get chapaWebhookSecret(): string {
    const secret = process.env.CHAPA_WEBHOOK_SECRET?.trim();
    if (!secret) {
      throw new Error(
        'CHAPA_WEBHOOK_SECRET is not set. Add the Chapa Test Mode webhook secret to your .env file — ' +
          'webhooks are rejected (503) without it so Chapa keeps retrying.',
      );
    }
    return secret;
  },
  /**
   * Browser return URL after hosted checkout (the frontend payment-return
   * route). A `?payment=<id>` query is appended per attempt. Read LAZILY
   * and intentionally WITHOUT a default: an empty or non-https value makes
   * initiation fail safely with 503 (chapa.assertChapaConfigured) so a
   * plain-http localhost URL is never silently used as the Chapa return
   * URL — configure an https tunnel URL for local testing.
   */
  get chapaReturnUrl(): string {
    return (process.env.CHAPA_RETURN_URL ?? '').trim();
  },
  /** Chapa API base URL (Test Mode default; overridable for tests). */
  chapaBaseUrl: parseChapaBaseUrl(process.env.CHAPA_BASE_URL),
} as const;
