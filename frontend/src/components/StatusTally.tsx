/**
 * Status tally — one strip of per-status counts (plus an All cell).
 *
 * Two modes, one visual:
 * - interactive (queue): cells are toggle buttons (aria-pressed) that set
 *   the active status filter; `null` = all statuses.
 * - static (reports): plain cells showing the server summary counts.
 *
 * Counts are presentation data only — the backend remains the authority
 * for what each status means.
 */
import type { ApplicationStatus } from '../types';
import { STATUS_LABELS, STATUS_ORDER } from './StatusBadge';

interface StatusTallyProps {
  counts: Record<ApplicationStatus, number>;
  total: number;
  /** Interactive mode only: currently active filter (null = all). */
  active?: ApplicationStatus | null;
  /** Interactive mode only: called with the chosen status (or null = all). */
  onSelect?: (status: ApplicationStatus | null) => void;
}

export default function StatusTally({ counts, total, active, onSelect }: StatusTallyProps) {
  const interactive = onSelect !== undefined;

  return (
    <div
      className="tally"
      role={interactive ? 'group' : undefined}
      aria-label={interactive ? 'Filter by status' : 'Status counts'}
    >
      {interactive ? (
        <button
          type="button"
          className="tally-cell tally-total"
          aria-pressed={active === null || active === undefined}
          onClick={() => onSelect(null)}
        >
          <span className="tally-count tabular">{total}</span>
          <span className="tally-label">All</span>
        </button>
      ) : (
        <div className="tally-cell tally-total">
          <span className="tally-count tabular">{total}</span>
          <span className="tally-label">All</span>
        </div>
      )}

      {STATUS_ORDER.map((status) => {
        const content = (
          <>
            <span className="tally-count tabular">{counts[status] ?? 0}</span>
            <span className="tally-label">{STATUS_LABELS[status]}</span>
          </>
        );
        if (!interactive) {
          return (
            <div key={status} className="tally-cell">
              {content}
            </div>
          );
        }
        return (
          <button
            key={status}
            type="button"
            className="tally-cell"
            data-status={status}
            aria-pressed={active === status}
            onClick={() => onSelect?.(status)}
          >
            {content}
          </button>
        );
      })}
    </div>
  );
}
