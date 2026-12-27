-- ===========================================================================
-- Stage 2 — Chapa Test Mode (Hosted Checkout v2) support for the Payment
-- Adapter component.
--
-- ADDITIVE ONLY: no existing column, constraint or row is modified. The
-- historical mock payments (MOCK-TX-…, tx_id set, chapa columns NULL) stay
-- untouched and keep working (they are all final rows).
--
-- 1. merchant_reference — our idempotent reference passed to Chapa at init
--    (≤ 20 characters, unique across non-null rows). Generated server-side
--    as `scd<applicationId>-<paymentId>` (fits the 20-char limit for the
--    whole project id range). Used to find our payment on verify/webhook.
--
-- 2. idempotency_key — the Chapa Idempotency-Key header value for the init
--    call. REUSED verbatim when the student retries an ambiguous init
--    (timeout / network error), so Chapa deduplicates the checkout instead
--    of creating a second one. Partial unique index over non-null values
--    only — historical rows never carry one.
--
-- 3. checkout_url — hosted-checkout URL returned by Chapa. Persisted so the
--    student can resume an abandoned checkout and so a re-init after an
--    ambiguous failure keeps the SAME attempt (same refs).
--
-- 4. chapa_reference — provider-side payment reference, filled in when a
--    verify/webhook response reveals it (informational; tx_id is set to the
--    processor reference on confirmation).
-- ===========================================================================

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS merchant_reference VARCHAR(20),
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS checkout_url TEXT,
  ADD COLUMN IF NOT EXISTS chapa_reference VARCHAR(100);

-- At most one row per merchant_reference / idempotency key (NULLs free).
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_merchant_reference
  ON payments (merchant_reference)
  WHERE merchant_reference IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_idempotency_key
  ON payments (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Webhook lookup: payments are found by merchant_reference.
CREATE INDEX IF NOT EXISTS idx_payments_merchant_reference
  ON payments (merchant_reference)
  WHERE merchant_reference IS NOT NULL;

-- Reconciliation sweep: pending payments that carry provider references.
CREATE INDEX IF NOT EXISTS idx_payments_pending_chapa
  ON payments (id)
  WHERE status = 'pending' AND chapa_reference IS NOT NULL;
