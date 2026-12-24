/**
 * Health endpoint — provided by core (infrastructure), not a business component.
 * 200 when the API and database are reachable, 503 when the database is down
 * (usable directly as a Docker healthcheck in a later task).
 */
import { Router } from 'express';
import { ping } from '../core/db';

export const healthRouter = Router();

healthRouter.get('/api/health', async (_req, res) => {
  try {
    await ping();
    res.json({
      status: 'ok',
      database: 'up',
      time: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({
      status: 'degraded',
      database: 'down',
      time: new Date().toISOString(),
    });
  }
});
