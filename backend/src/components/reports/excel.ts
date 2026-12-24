/**
 * Report Management Component — workbook construction (pure, in-process).
 *
 * `buildApplicationsWorkbook` maps `ApplicationRow` values (returned by the
 * Applications read port) into a single-sheet .xlsx buffer with ExcelJS.
 * It performs NO validation and NO data access — the caller supplies rows.
 *
 * Columns are exactly the seven `ApplicationRow` fields; student names/emails
 * are deliberately absent (Reports never reads Auth's `users` table).
 * Security: the filename is fixed server-side and ExcelJS writes plain
 * strings as string cells (verified: a value like "=1+1" round-trips as a
 * string, not a formula), so program_name cannot inject formulas.
 */
import ExcelJS from 'exceljs';
import type { ApplicationRow } from '../applications';

/** Display headers, in export order (the seven ApplicationRow fields). */
export const REPORT_HEADERS = [
  'ID',
  'Student ID',
  'Program Name',
  'Status',
  'Submitted At',
  'Created At',
  'Updated At',
] as const;

const SHEET_NAME = 'Applications';

/** Date field → ISO string; null/undefined → empty cell (e.g. submitted_at). */
function isoOrEmpty(value: Date | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * Build the applications export workbook.
 * Empty `rows` still produce a valid workbook containing only the header row.
 */
export async function buildApplicationsWorkbook(
  rows: ApplicationRow[],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(SHEET_NAME);

  // Header row: bold, frozen, auto-filtered for direct use in Excel.
  sheet.addRow([...REPORT_HEADERS]);
  const header = sheet.getRow(1);
  header.font = { bold: true };
  sheet.views = [{ state: 'frozen', xSplit: 0, ySplit: 1 }];
  sheet.autoFilter = { from: 'A1', to: `G1` };

  for (const row of rows) {
    sheet.addRow([
      row.id,
      row.student_id,
      row.program_name,
      row.status,
      isoOrEmpty(row.submitted_at),
      isoOrEmpty(row.created_at),
      isoOrEmpty(row.updated_at),
    ]);
  }

  // Sensible column widths (content is short; the header is the widest label).
  const widths = [10, 12, 32, 20, 24, 24, 24];
  widths.forEach((w, i) => {
    sheet.getColumn(i + 1).width = w;
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
