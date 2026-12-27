/**
 * Notification list — GET /api/notifications (newest first), unread
 * emphasis, per-item mark-as-read (POST /api/notifications/:id/read),
 * bulk mark-all-as-read (POST /api/notifications/read-all, shown while
 * anything is unread) and a manual refresh. Items linked to an application
 * open its detail page — in the caller's own portal (student detail vs
 * registrar review, Task 12).
 */
import { useState } from 'react';
import { ApiError } from '../api/client';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '../api/notifications';
import { useAuth } from '../auth/AuthContext';
import { EmptyState, ErrorNotice, Loading } from '../components/Feedback';
import { refreshUnreadCount, useUnreadCount } from '../hooks/unreadCount';
import { useResource } from '../hooks/useResource';
import { formatDate } from '../format';

export default function NotificationsPage() {
  const { user } = useAuth();
  const isRegistrar = user?.role === 'registrar';
  const { data, error, reload } = useResource(async (signal) => {
    const result = await listNotifications(signal);
    return result.notifications;
  });
  const unread = useUnreadCount();
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [markAllNotice, setMarkAllNotice] = useState<string | null>(null);

  async function handleMarkRead(id: number): Promise<void> {
    setActionError(null);
    setMarkAllNotice(null);
    setBusyId(id);
    try {
      await markNotificationRead(id);
      reload();
      void refreshUnreadCount();
    } catch (err) {
      setActionError(
        err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
      );
    } finally {
      setBusyId(null);
    }
  }

  /** Bulk mark-read — caller-scoped and idempotent on the backend. */
  async function handleMarkAllRead(): Promise<void> {
    setActionError(null);
    setMarkAllNotice(null);
    setMarkingAll(true);
    try {
      const result = await markAllNotificationsRead();
      setMarkAllNotice(
        result.updated > 0
          ? `${result.updated} notification${result.updated === 1 ? '' : 's'} marked as read.`
          : 'Nothing was unread.',
      );
      reload();
      void refreshUnreadCount();
    } catch (err) {
      setActionError(
        err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
      );
    } finally {
      setMarkingAll(false);
    }
  }

  async function handleRefresh(): Promise<void> {
    setActionError(null);
    setMarkAllNotice(null);
    setRefreshing(true);
    try {
      reload();
      await refreshUnreadCount();
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <>
      <div className="page-title-row">
        <h1>Notifications</h1>
        <div className="title-actions">
          {unread > 0 ? (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void handleMarkAllRead()}
              disabled={markingAll || refreshing || busyId !== null}
            >
              {markingAll ? 'Marking…' : 'Mark all as read'}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleRefresh()}
            disabled={refreshing || markingAll}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {unread > 0 ? (
        <p className="info-notice" role="status">
          {unread} unread {unread === 1 ? 'notification' : 'notifications'}.
        </p>
      ) : null}
      {markAllNotice ? (
        <p className="info-notice" role="status">
          {markAllNotice}
        </p>
      ) : null}

      {actionError ? <ErrorNotice message={actionError} /> : null}
      {error && data === null ? <ErrorNotice message={error} onRetry={reload} /> : null}
      {data === null && error === null ? <Loading label="Loading notifications…" /> : null}

      {data !== null && data.length === 0 ? (
        <EmptyState
          title="No notifications yet"
          hint={
            isRegistrar
              ? 'New review requests and student resubmissions appear here.'
              : 'Updates about your applications — submissions, decisions and payments — appear here.'
          }
        />
      ) : null}

      {data !== null && data.length > 0 ? (
        <ul className="notif-list">
          {data.map((notification) => (
            <li
              key={notification.id}
              className={notification.isRead ? 'notif-row' : 'notif-row notif-unread'}
            >
              <div className="notif-body">
                <p className="notif-message">{notification.message}</p>
                <p className="notif-meta tabular">
                  {formatDate(notification.createdAt)}
                  {notification.applicationId !== null ? (
                    <>
                      {' · '}
                      <a
                        href={
                          isRegistrar
                            ? `#/registrar/applications/${notification.applicationId}`
                            : `#/applications/${notification.applicationId}`
                        }
                      >
                        Open application
                      </a>
                    </>
                  ) : null}
                </p>
              </div>
              {!notification.isRead ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => void handleMarkRead(notification.id)}
                  disabled={busyId !== null}
                >
                  {busyId === notification.id ? 'Marking…' : 'Mark as read'}
                </button>
              ) : (
                <span className="notif-read-label">Read</span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
