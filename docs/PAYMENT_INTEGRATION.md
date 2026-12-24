# Payment Integration — Chapa API v2 Hosted Checkout (Test Mode)

The Payment Adapter component registers students after a **verified** fee
payment through [Chapa](https://chapa.co) **Test Mode only** — this project
never processes real money. This document describes the flow as implemented
in `backend/src/components/payments/`.

## 1. Configuration (all secrets stay in `.env`)

| Variable | Required | Purpose |
|----------|----------|---------|
| `CHAPA_PRIVATE_KEY` | for payments | Test Mode secret key (`CHAPA_TEST_…`). Read lazily; `CHAPA_LIVE_…` keys are **rejected**. Without it the backend still starts — initiation returns **503** before any local write. |
| `CHAPA_WEBHOOK_SECRET` | for webhooks | HMAC-SHA256 signing secret for `x-chapa-signature`. Without it webhooks answer **503** (Chapa keeps retrying). |
| `CHAPA_RETURN_URL` | for payments | Browser return URL; **must be an absolute `https://` URL** — there is **no default**. A missing/non-https value makes initiation fail safely with **503** (never silently `http://localhost:8080`). A `?payment=<id>` query is appended per attempt. See the tunnel setup below. |
| `CHAPA_BASE_URL` | no | API base, default `https://api.chapa.global` (tests override it to a non-routable host). |
| `PAYMENT_FEE_AMOUNT` | no | Fee in major units, default `5000` → sent to Chapa as `500000` minor units (cents). |
| `PAYMENT_FEE_CURRENCY` | no | Default `ETB`. |

Rules: `.env` is git-ignored; `.env.example` ships placeholders only; no
secret is ever logged, returned by an API, or embedded in the frontend.

### Local testing with an HTTPS tunnel

Chapa redirects the **student's browser** to `CHAPA_RETURN_URL` over the
public internet, so the URL must be a public **https://** address. Plain
`http://localhost…` values are rejected (initiation → 503) — never used
silently. For local testing:

```bash
ngrok http 8080        # or: cloudflared tunnel --url http://localhost:8080
# → e.g. https://abcd-12-34.ngrok-free.app
```

Then set (root `.env`, never commit) and restart the backend:

```
CHAPA_RETURN_URL=https://abcd-12-34.ngrok-free.app/#/payment-return
```

Also register the webhook in the Chapa Dashboard (Test Mode) as
`https://abcd-12-34.ngrok-free.app/api/webhooks/chapa` and set
`CHAPA_WEBHOOK_SECRET` from the same dashboard page. Without a tunnel the
backend still runs fully — only payment initiation is blocked (503).

## 2. Endpoints

| Method | Path | Auth | Role |
|--------|------|------|------|
| POST | `/api/applications/:applicationId/payments` | Bearer | student (owner) |
| POST | `/api/payments/:paymentId/verify` | Bearer | student (owner) |
| GET | `/api/applications/:applicationId/payments` | Bearer | owner student or any registrar |
| POST | `/api/webhooks/chapa` | `x-chapa-signature` HMAC | Chapa (no JWT) |

The public mock-result endpoint was **removed** once hosted-checkout
verification worked; historical mock payment rows are preserved untouched
(verify reports them as-is when they have no Chapa reference).

## 3. Lifecycle

```
approved
   │  POST …/payments            (server fee, unique merchant_reference,
   │                             Idempotency-Key; 503 if unconfigured)
   ▼
payment_pending ── checkoutUrl ──▶ browser redirects to Chapa hosted checkout
   │
   │  POST …/payments/:id/verify  (backend asks Chapa — never the browser)
   │  or webhook re-verification  or 60 s reconciliation sweep
   │
   ├─ SUCCESS     → confirmed → registered   (event: payment.confirmed)
   ├─ FAILED      → failed    → approved     (retry allowed; event: payment.failed)
   ├─ CANCELLED   → cancelled → approved     (retry allowed; event: payment.failed)
   ├─ PENDING / AUTH_NEEDED / NOT_FOUND      → stays pending, no writes
   └─ INCOMPLETE / BLOCKED → failed          → approved
```

Provider status → local status mapping lives in
`verification.ts` (`finalStatusFor`). `AUTH_NEEDED` keeps the attempt open —
the student resumes the **same** checkout URL from the payment panel
("Continue to Chapa checkout") or from `#/payment-return` ("Continue
authorization"). A retry (new attempt) is only possible after a **verified**
terminal failure returned the application to `approved`.

## 4. Initialization (`chapa.ts` → `initializeHosted`)

- `POST {CHAPA_BASE_URL}/v2/payments/hosted` with `Authorization: Bearer`,
  `Idempotency-Key` (same key when resuming an attempt), server-side amount
  in **minor units**, currency, unique `merchant_reference` (≤ 20 chars,
  derived from application + payment ids), `return_url`, `callback_url`
  (webhook), `customization`.
- Response validation: `checkoutUrl` must be http(s); reference captured.
- Error classes:
  - `ChapaUnavailableError` (401/403/429, timeouts, network) → **ambiguous**:
    the attempt stays `pending` without a URL; a retry resumes it with the
    same idempotency key (never a duplicate row — `uq_payments_one_pending`).
  - `ChapaRejectionError` (other 4xx) → definite refusal → payment
    `failed`, application reopened to `approved`, **502** to the caller.
- Order of operations in `service.initiate`: ownership (404) → config gate
  (503, before any write: credentials **and** an absolute `https://`
  `CHAPA_RETURN_URL`) → lazy recovery of a stuck `payment_pending` →
  resume-or-409 → approved gate (409) → create pending + attach refs →
  `changeStatus(approved → payment_pending)` → init (lease held) → attach
  `checkout_url` → release lease. No event is published at initiation.

## 5. Verification (`verification.ts` → `applyVerification`)

Shared by the verify endpoint, the webhook and the reconciliation sweep —
one code path, one set of rules:

1. **Ownership first** (404 for foreign payments), then provider verify.
   Amount and currency must match the local payment (minor units) — a
   mismatch is a conflict → **409**, never a silent accept.
2. **Amount rule (service fee aware).** Chapa's hosted checkout charges
   its own service fee ON TOP of the initialized amount and verify reports
   the GROSS customer amount with the fee itemised (`service_fee` /
   `serviceFeeMinor`) — established on the first live Test Mode
   transaction: `512500 − 12500 = 500000`, exactly the amount we
   initialized. The check therefore accepts **either** exact equality
   (fee excluded or zero) **or** an exact fee-inclusive match
   (`gross − fee === expected`). A reported fee must be a nonnegative
   integer that does not exceed the paid amount; any other combination is
   rejected with **409** — no tolerances. The local registration fee
   (`payments.amount`) is never overwritten with the gross total, and the
   fee split is audit-logged at finalization for reconciliation.
3. `SUCCESS` additionally requires matching amount + reference.
4. `PENDING` / `AUTH_NEEDED` / `NOT_FOUND` / unknown → `changed: false`,
   no writes (the payment simply is not finished yet).
5. Final statuses claim the pending operation with the fencing-token lease
   (`claimPendingOperation` — conditional `UPDATE … WHERE status='pending'`
   AND free lease): exactly one winner under concurrency; losers get **409**.
   The transition, payment row and outbox row commit **atomically**
   (`finalizeWithOutbox`), then the event is dispatched after the write.
6. Already-final + provider agrees → idempotent **200** (`changed: false`).
   Already-final + provider disagrees → **409** (manual review).
7. For final-but-unsynced rows, lazy `recoverOneById` runs **first** to
   finish any crash-interrupted application transition; recovery failures
   are logged, never masking the provider answer.
7. Outbox dispatch runs only when something changed (or recovery ran).

## 6. Webhook (`webhook.ts`)

- Raw body captured by Express (`req.rawBody`) **before** JSON parsing;
  the HMAC-SHA256 digest of that exact buffer is compared to
  `x-chapa-signature` in **constant time** before any parse — signature
  first, payload second. Missing/invalid signature → **401**.
- The payload is only a **hint**: every event re-runs the full verify +
  `applyVerification` flow against the Chapa API. Duplicate webhooks,
  out-of-order deliveries and forged-but-signed payloads therefore cannot
  move state twice — the second application is an idempotent no-op
  (`acknowledged`).
- `mode: "live"` → **403** (Test Mode only). Unknown event types →
  `ignored`. Missing secret or raw body → **503** (retryable); provider
  verify unavailable → **503**; conflicts → **409**; unknown reference →
  **404**. Success → **200** `{ status: processed | acknowledged | ignored }`.

## 7. Reconciliation sweep (`recovery.ts`)

Runs inside `runPaymentSweep` (once at boot + every 60 s): pending
payments with a Chapa reference, a **free lease** and age **> 60 s** are
re-verified with Chapa — this replaces a lost webhook or an ambiguous
initialization. **`NOT_FOUND` is ambiguous, not failure**: the reference
may simply not have propagated yet, so the payment **stays pending** and
the next sweep retries the **same** merchant reference (and the attempt's
idempotency key on any resume) — the application is never released for a
new attempt on `NOT_FOUND` alone. Only a verified terminal provider state
(`FAILED`, `CANCELLED`, `INCOMPLETE`, `BLOCKED`) fails the payment and
reopens the application. Provider problems are logged and
retried on the next sweep; lease races are skipped. Without credentials
the sweep is a NO-OP (it needs no return URL either).

## 8. Security summary

- Private key + webhook secret only server-side, env-only, lazy-read;
  backend starts without them (payments fail safely with 503).
- Live-mode keys and live webhook events are rejected by design.
- Amounts/currency/references are server-generated; request bodies are
  ignored on initiation; the browser return URL never carries a verdict.
- Webhook: raw-body HMAC, constant-time compare, signature before parse,
  no JWT.
- Registration requires an **independently verified** `SUCCESS` — no code
  path sets `registered` from a client-supplied value.

## 9. Tests (all Chapa calls mocked — no network in tests)

| Suite | Covers |
|-------|--------|
| `tests/payments.unit.test.ts` | init/verify happy paths and errors, status mapping, amount mismatch, invalid service fees (negative/non-integer), idempotency, config gate, webhook signature (valid/invalid/missing, live mode, raw body), route auth |
| `tests/payments.recovery.test.ts` | lease/fencing, outbox ack rules, sweep reconciliation, ambiguous `NOT_FOUND` stays pending (no coercion to failed) |
| `tests/payments.api.test.ts` | full HTTP contract incl. fee-inclusive amount (`512500 − 12500 = 500000`) accepted, inconsistent/excessive service fee rejected, concurrent verify `[200, 409]`, ambiguous-init retry with same idempotency key, webhook end-to-end |
| `tests/openapi.contract.test.ts` | `docs/openapi.yaml` declares all 29 operations incl. verify + webhook |
| `integration/payment-concurrency.test.ts` | real-DB concurrent initiation (partial unique index) and concurrent verify (conditional UPDATE) |
| `integration/payment-recovery.test.ts` | crash recovery, leases, outbox delivery, HTTP verify flow, lazy recovery |
| `integration/review-payment-flow.test.ts` | journey A: approve → hosted checkout → verify → registered |

Commands: `npm test` (DB-free), `npm run test:integration` (needs the
`scd-db` container), `npx tsc --noEmit`, `npm run build --prefix frontend`.
