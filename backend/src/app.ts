/**
 * Express application assembly.
 * Separation of concerns: routes live in src/routes/, shared infrastructure in
 * src/core/; this module only wires middleware in the correct order.
 * Business-component routers are registered here as they are built (later tasks).
 *
 * This module is also the composition root for required-interface injection
 * (ARCHITECTURE §5): the Notification component's registrar fan-out port
 * (`getUserIdsByRole`) is passed in here — components never import each
 * other's repositories. EventBus subscribers are registered before any
 * route can fire an event (and before src/index.ts runs the payment sweep).
 */
import express from 'express';
import { healthRouter } from './routes/health';
import { authRouter, getUserIdsByRole } from './components/auth';
import { applicationsRouter } from './components/applications';
import { documentsRouter } from './components/documents';
import { reviewRouter } from './components/review';
import { paymentsRouter, chapaWebhookRouter } from './components/payments';
import { notificationsRouter, subscribeNotificationHandlers } from './components/notifications';
import { reportsRouter } from './components/reports';
import { createSubmissionGateRouter } from './submissionGate';
import { eventBus } from './core/eventBus';
import { errorHandler, notFoundHandler } from './core/errors';

export function createApp(): express.Express {
  const app = express();

  // JSON body parsing. The verify hook ALSO keeps the raw bytes on
  // req.rawBody — the Chapa webhook must HMAC-sign the exact raw body
  // (express.json re-serializes req.body, which would break signatures).
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  // --- EventBus subscribers first: no event may fire before they exist ---
  subscribeNotificationHandlers(eventBus, { getUserIdsByRole });

  // --- component / core routers (grows with each task) ---
  app.use(healthRouter);
  app.use(authRouter);
  // Submission readiness gate (profile + documents + catalogue program)
  // runs BEFORE the Applications routes for submit/resubmit only.
  app.use(createSubmissionGateRouter());
  app.use(applicationsRouter);
  app.use(documentsRouter);
  app.use(reviewRouter);
  app.use(paymentsRouter);
  // Chapa webhook: HMAC signature instead of JWT (see components/payments/webhook.ts).
  app.use(chapaWebhookRouter);
  app.use(notificationsRouter);
  app.use(reportsRouter);

  // --- centralized error handling (must be last) ---
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
