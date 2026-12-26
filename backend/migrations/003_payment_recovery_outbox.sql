-- ===========================================================================
-- Task 7 (reliability round) — payment/application crash recovery +
-- transactional outbox for `payment.confirmed`.
--
-- ADDITIVE ONLY: no existing column, constraint or row is modified except
-- the one-time backfill below (documented, not a runtime rule).
--
-- 1. payments recovery bookkeeping (fencing-token operation lease):
--      app_synced_at         — set when the payment's application transition
--                              has been confirmed by Application Management
--                              (or verified already at the target status).
--                              NULL = "still needs application sync".
--      recovery_token / recovery_lease_until — shared fencing-token lease
--                              used by BOTH the mock-gateway path and the
--                              recovery sweep so only one worker can operate
--                              on a payment at a time. Every write is
--                              conditional on the current token.
--
-- 2. Backfill: rows already final (confirmed/failed/cancelled) predate this
--    migration, so their application transition already happened under the
--    old code path — mark them synced once, here, so the recovery sweep does
--    not re-drive them. This is a migration backfill, NOT a runtime rule;
--    the runtime rule is always "sync after the transition succeeds".
--
-- 3. payment_outbox — transactional outbox: the `payment.confirmed` event
--    row is INSERTed in the SAME transaction as the payment's conditional
--    pending → confirmed UPDATE. Delivery is at-least-once: rows are retried
--    with backoff until every current subscriber has acknowledged via
--    eventBus.publishAck() (subscribed > 0 AND acked === subscribed).
--
-- 4. payment_recovery_issues — payments whose application could NOT be
--    synced (unexpected application status / missing application) are
--    recorded here instead of being silently discarded; they are excluded
--    from further automatic attempts and remain visible for inspection.
-- ===========================================================================

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS app_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recovery_token UUID,
  ADD COLUMN IF NOT EXISTS recovery_lease_until TIMESTAMPTZ;

-- One-time backfill (see header): legacy final rows are already synced.
UPDATE payments
   SET app_synced_at = now()
 WHERE status <> 'pending'
   AND app_synced_at IS NULL;

-- ---------------------------------------------------------------------------
-- Transactional outbox for payment.confirmed (at-least-once delivery).
-- payment_id is UNIQUE: at most one outbox row per payment (created in the
-- same transaction as the payment's finalisation, only for `confirmed`).
-- ON DELETE CASCADE: integration tests / cleanup that delete a payment row
-- remove its outbox and issue rows automatically.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_outbox (
  id                   BIGSERIAL PRIMARY KEY,
  payment_id           BIGINT NOT NULL UNIQUE
                         REFERENCES payments (id) ON DELETE CASCADE,
  event_name           TEXT NOT NULL,
  payload              JSONB NOT NULL,
  delivered_at         TIMESTAMPTZ,
  attempts             INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  next_attempt_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivery_lease_until TIMESTAMPTZ,
  delivery_token       UUID,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Sweep index: only undelivered rows are ever scanned.
CREATE INDEX IF NOT EXISTS idx_payment_outbox_undelivered
  ON payment_outbox (next_attempt_at)
  WHERE delivered_at IS NULL;

-- ---------------------------------------------------------------------------
-- Recovery issues: a final payment whose application could not be brought to
-- its target status. One row per payment (ON CONFLICT DO NOTHING keeps the
-- first, original failure detail).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_recovery_issues (
  payment_id      BIGINT PRIMARY KEY
                    REFERENCES payments (id) ON DELETE CASCADE,
  application_id  BIGINT NOT NULL,
  payment_status  payment_status NOT NULL,
  app_status      TEXT NOT NULL,
  detail          TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
