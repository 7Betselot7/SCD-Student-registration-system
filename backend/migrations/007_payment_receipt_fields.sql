-- ===========================================================================
-- Persistent payment receipts (Feature 2) — ADDITIVE ONLY.
--
-- 1. service_fee_minor — Chapa's verified service fee for the transaction
--    (integer cents) as reported by GET /v2/payments/{ref}/verify in
--    `data.service_fee`. Persisted at finalization so a receipt can show
--    the fee split forever: the local registration amount (payments.amount)
--    is NEVER overwritten with the provider's gross total.
--
-- 2. payment_method — provider-reported payment method (`data.payment_method`,
--    e.g. telebirr / card) when the verify response carries one.
--
-- Both columns are NULL for historical mock payments (no Chapa attempt)
-- and for attempts finalized before this migration.
--
-- 3. Backfill for payment 801 — the first confirmed Test Mode transaction
--    (merchant_reference scd1230-801). Its verified provider answer was
--    captured during the amount-verification investigation:
--      data.status=SUCCESS, data.amount=512500, data.service_fee=12500,
--      data.chapa_reference=HCVi3ZQVq3fd, data.payment_method="" (none)
--    (512500 − 12500 = 500000 = the amount we initialized — see
--    docs/PAYMENT_INTEGRATION.md §5). The columns did not exist when the
--    sweep finalized the row, so the verified values are restored here.
--    Guarded: only that exact confirmed row, only when still unset, and it
--    changes NO amount, status or application data.
-- ===========================================================================

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS service_fee_minor INTEGER,
  ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50);

ALTER TABLE payments
  ADD CONSTRAINT payments_service_fee_minor_check
  CHECK (service_fee_minor IS NULL OR service_fee_minor >= 0);

UPDATE payments
   SET service_fee_minor = 12500,
       chapa_reference = 'HCVi3ZQVq3fd'
 WHERE id = 801
   AND merchant_reference = 'scd1230-801'
   AND status = 'confirmed'
   AND chapa_reference IS NULL
   AND service_fee_minor IS NULL;
