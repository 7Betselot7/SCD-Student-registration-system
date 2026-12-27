-- ===========================================================================
-- Task 7 — Payment Adapter lifecycle support
--
-- 1. 'cancelled': the mock gateway can cancel a pending payment; the initial
--    enum only had pending/confirmed/failed. (Synthetic sandbox payments —
--    no real money.)
--
-- 2. uq_payments_one_pending: at most ONE active pending payment per
--    application. Enforced by the database so two concurrent initiation
--    requests cannot both insert a pending row (the loser gets unique-
--    violation 23505, translated to HTTP 409 by the Payment Adapter).
--    Partial index: confirmed/failed/cancelled rows do not count, which
--    keeps retry-after-failure possible.
--
-- Note: ALTER TYPE ... ADD VALUE runs inside the migration runner's
-- transaction — supported on PostgreSQL 12+ (project uses postgres:16).
-- The new value is only used by later statements/queries, not in this file.
-- ===========================================================================

ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'cancelled';

CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_one_pending
  ON payments (application_id)
  WHERE status = 'pending';
