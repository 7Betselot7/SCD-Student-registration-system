/**
 * Unread-notification count — a tiny external store so the header badge
 * and the notifications page share ONE source of truth (no duplicate
 * pollers, no prop drilling). Polling lives in AppShell (mounted once
 * per authenticated session); mark-read triggers an explicit refresh.
 */
import { useSyncExternalStore } from 'react';
import { fetchUnreadCount } from '../api/notifications';

let count = 0;
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): number {
  return count;
}

/** Re-read the server count (silent on failure — the badge is non-critical). */
export async function refreshUnreadCount(): Promise<void> {
  try {
    const result = await fetchUnreadCount();
    if (result.count !== count) {
      count = result.count;
      emit();
    }
  } catch {
    // Ignore: connectivity problems surface on the pages themselves.
  }
}

/** Current unread count, kept in sync across all subscribers. */
export function useUnreadCount(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Zero the store (session cleared / account switched — no stale badge). */
export function resetUnreadCount(): void {
  if (count !== 0) {
    count = 0;
    emit();
  }
}
