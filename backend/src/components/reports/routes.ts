/**
 * Report Management Component — HTTP routes (provided interface part).
 *
 *   GET /api/reports/applications.xlsx?status=&fromDate=&toDate=
 *       → .xlsx export (fixed filename `applications-report.xlsx`)
 *   GET /api/reports/summary?status=&fromDate=&toDate=
 *       → JSON counts by status
 *
 * Both endpoints are registrar-only: `authenticate` (401 without a token)
 * then `requireRole('registrar')` (403 for students) — same middleware
 * pattern as Review/Payments.
 *
 * Query handling here is TRANSPORT-LEVEL ONLY (ARCHITECTURE §2.7):
 *   - only `status`, `fromDate`, `toDate` are read; other params ignored
 *   - an empty string is treated as absent
 *   - a repeated/array value (?status=a&status=b) is a 400
 * Semantic validation (status enum, date format, fromDate <= toDate) and
 * date-only → full-UTC-day expansion belong to the Applications
 * `getReportRows()` port and are NOT duplicated here.
 */
import { Router, type Request } from 'express';
import { AppError, asyncHandler } from '../../core/errors';
import { authenticate, requireRole } from '../auth';
import { getSummary, getWorkbook } from './service';
import type { ReportQuery } from './types';

export const reportsRouter = Router();

const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** Fixed, server-generated filename — never derived from user input. */
const XLSX_FILENAME = 'applications-report.xlsx';

/**
 * Read one optional query param: absent/empty → undefined, repeated or
 * non-string value → 400. No semantic validation (owned by Applications).
 */
function readParam(
  req: Request,
  name: keyof ReportQuery,
): string | undefined {
  const raw = req.query[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new AppError(`${name} must be provided at most once`, 400);
  }
  return raw === '' ? undefined : raw;
}

/** Assemble the raw filter query from the request (transport parsing only). */
function parseReportQuery(req: Request): ReportQuery {
  const query: ReportQuery = {};
  const status = readParam(req, 'status');
  const fromDate = readParam(req, 'fromDate');
  const toDate = readParam(req, 'toDate');
  if (status !== undefined) query.status = status;
  if (fromDate !== undefined) query.fromDate = fromDate;
  if (toDate !== undefined) query.toDate = toDate;
  return query;
}

reportsRouter.get(
  '/api/reports/applications.xlsx',
  authenticate,
  requireRole('registrar'),
  asyncHandler(async (req, res) => {
    const buffer = await getWorkbook(parseReportQuery(req));
    res
      .status(200)
      .contentType(XLSX_CONTENT_TYPE)
      .set('Content-Disposition', `attachment; filename="${XLSX_FILENAME}"`)
      .set('Content-Length', String(buffer.length))
      .send(buffer);
  }),
);

reportsRouter.get(
  '/api/reports/summary',
  authenticate,
  requireRole('registrar'),
  asyncHandler(async (req, res) => {
    res.json(await getSummary(parseReportQuery(req)));
  }),
);
