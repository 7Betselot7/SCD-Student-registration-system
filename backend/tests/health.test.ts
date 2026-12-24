/**
 * Route test for GET /api/health (Supertest against the Express app).
 * The database module is mocked so the test runs without PostgreSQL;
 * real database connectivity is verified separately against Docker
 * (see the task completion report).
 */
import request from 'supertest';

jest.mock('../src/core/db', () => ({
  ping: jest.fn(),
  query: jest.fn(),
  pool: {},
  closePool: jest.fn(),
}));

import { createApp } from '../src/app';
import { ping } from '../src/core/db';

const app = createApp();
const pingMock = ping as jest.Mock;

describe('GET /api/health', () => {
  test('returns 200 with database up when ping succeeds', async () => {
    pingMock.mockResolvedValue(undefined);

    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', database: 'up' });
    expect(typeof res.body.time).toBe('string');
    expect(pingMock).toHaveBeenCalledTimes(1);
  });

  test('returns 503 with database down when ping fails', async () => {
    pingMock.mockRejectedValue(new Error('connection refused'));

    const res = await request(app).get('/api/health');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'degraded', database: 'down' });
  });

  test('unknown routes return 404 JSON from the centralized handler', async () => {
    const res = await request(app).get('/api/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('error');
  });
});
