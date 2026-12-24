/**
 * Status-history presentation helpers shared by the student detail page
 * and the registrar review page (one copy of the rules).
 */
import type { StatusHistoryEntry } from './types';

/** Newest matching history comment (history is oldest first). */
export function latestComment(entries: StatusHistoryEntry[], action: string): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.action === action && entry.comment) return entry.comment;
  }
  return null;
}
