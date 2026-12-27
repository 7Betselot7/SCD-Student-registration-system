/**
 * App shell — header (role-aware wordmark/main navigation with unread
 * badge, session controls) plus the page outlet.
 *
 * Owns the unread-count polling: one interval (30 s) plus a window-focus
 * refresh, shared with the notifications page through the unread store.
 *
 * Navigation (Task 12): students keep the Task 11 nav; registrars get
 * Review queue + Reports. The badge and Sign out are shared.
 */
import { useEffect, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthContext';
import { refreshUnreadCount, useUnreadCount } from '../hooks/unreadCount';
import { useHashRoute } from '../router';

const POLL_INTERVAL_MS = 30_000;

export default function AppShell({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const route = useHashRoute();
  const unread = useUnreadCount();
  const isRegistrar = user?.role === 'registrar';

  const onQueue = route.name === 'registrarQueue' || route.name === 'registrarApplication';
  const onApplications = route.name === 'applications' || route.name === 'application';
  const onProfile = route.name === 'profile';
  const onReports = route.name === 'registrarReports';
  const onNotifications = route.name === 'notifications';

  useEffect(() => {
    void refreshUnreadCount();
    const timer = window.setInterval(() => void refreshUnreadCount(), POLL_INTERVAL_MS);
    const onFocus = (): void => void refreshUnreadCount();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  return (
    <>
      <header className="app-header">
        <div className="app-header-inner">
          <a className="wordmark" href={isRegistrar ? '#/registrar' : '#/applications'}>
            Student Registration
          </a>
          <nav className="app-nav" aria-label="Main">
            {isRegistrar ? (
              <>
                <a href="#/registrar" aria-current={onQueue ? 'page' : undefined}>
                  Review queue
                </a>
                <a href="#/registrar/reports" aria-current={onReports ? 'page' : undefined}>
                  Reports
                </a>
              </>
            ) : (
              <>
                <a href="#/applications" aria-current={onApplications ? 'page' : undefined}>
                  Applications
                </a>
                <a href="#/profile" aria-current={onProfile ? 'page' : undefined}>
                  Profile
                </a>
              </>
            )}
            <a href="#/notifications" aria-current={onNotifications ? 'page' : undefined}>
              Notifications
              {unread > 0 ? (
                <span className="badge" aria-label={`${unread} unread`}>
                  {unread > 99 ? '99+' : unread}
                </span>
              ) : null}
            </a>
          </nav>
          <div className="app-user">
            <span className="app-user-name">{user?.name}</span>
            <button type="button" className="btn btn-header" onClick={logout}>
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="page">{children}</main>
    </>
  );
}
