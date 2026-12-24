/**
 * Server entry point — reliability sweeps first, then the HTTP listener.
 *
 * Startup order matters: createApp() wires ALL EventBus subscribers (so a
 * subscription exists before any event can be dispatched), then one payment
 * sweep finishes any crash-leftover application transitions and delivers
 * pending `payment.confirmed` outbox rows, then a lightweight timer repeats
 * the same sweep every 60s (unref()'d so it never keeps the process alive).
 * Sweep failures are logged and never prevent the server from listening —
 * the next sweep retries.
 */
import { createApp } from './app';
import { config } from './core/config';
import { runPaymentSweep } from './components/payments';

const SWEEP_INTERVAL_MS = 60_000;

const app = createApp();

async function start(): Promise<void> {
  // 1. One sweep before accepting traffic (subscriptions are already wired
  //    by createApp() above).
  await runPaymentSweep();

  // 2. Periodic sweep — fire-and-forget, never fatal, never holds the exit.
  const timer = setInterval(() => {
    void runPaymentSweep();
  }, SWEEP_INTERVAL_MS);
  timer.unref();

  // 3. HTTP listener.
  app.listen(config.port, () => {
    console.log(`SCD backend API listening on http://localhost:${config.port}`);
    console.log(`Health check: http://localhost:${config.port}/api/health`);
  });
}

void start();
