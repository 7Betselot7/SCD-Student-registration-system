/**
 * Application root: authentication provider + hash-route guards.
 *
 * Guards (single place, effect-driven so status/role changes re-evaluate):
 * - booting        → full-screen "checking session" state
 * - guest          → only /login and /register are reachable
 * - authenticated  → auth screens redirect to the role home; each role may
 *                    only open its own portal namespace (student:
 *                    /applications, registrar: /registrar); /notifications
 *                    and not-found are shared
 */
import { useEffect } from 'react';
import { AuthProvider, useAuth } from './auth/AuthContext';
import AppShell from './components/AppShell';
import { Loading } from './components/Feedback';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import ProfilePage from './pages/ProfilePage';
import ApplicationsPage from './pages/ApplicationsPage';
import ApplicationDetailPage from './pages/ApplicationDetailPage';
import NotificationsPage from './pages/NotificationsPage';
import RegistrarQueuePage from './pages/RegistrarQueuePage';
import RegistrarApplicationDetailPage from './pages/RegistrarApplicationDetailPage';
import RegistrarReportsPage from './pages/RegistrarReportsPage';
import PaymentReturnPage from './pages/PaymentReturnPage';
import PaymentReceiptPage from './pages/PaymentReceiptPage';
import {
  homeForRole,
  isAuthRoute,
  isRouteAllowed,
  navigate,
  useHashRoute,
} from './router';

function RouteView() {
  const route = useHashRoute();
  const { status, user, profileComplete } = useAuth();
  const role = user?.role ?? null;

  // Redirects react to status/route/role changes (including session expiry).
  useEffect(() => {
    if (status === 'booting' || status === 'guest') {
      if (status === 'guest' && !isAuthRoute(route)) navigate('#/login');
      return;
    }
    // authenticated
    if (isAuthRoute(route)) {
      // Stage 1: an incomplete student goes straight to onboarding even if
      // this effect still sees the pre-navigation login hash (hashchange
      // lands asynchronously after login() chose its target).
      const incompleteStudent = role === 'student' && !profileComplete;
      navigate(incompleteStudent ? '#/profile' : homeForRole(user?.role ?? 'student'));
      return;
    }
    if (role !== null && !isRouteAllowed(route, role)) {
      navigate(homeForRole(role));
      return;
    }
    // Stage 1: a KNOWN incomplete student profile must finish onboarding
    // before the application screens. Boot and login await the profile
    // fetch, so this is normally already decided at first paint; the flag
    // still fails open (null profile = true) when the fetch FAILED, so a
    // temporary error never traps the student — the backend submission
    // gate is the authority anyway.
    if (
      role === 'student' &&
      !profileComplete &&
      (route.name === 'applications' || route.name === 'application')
    ) {
      navigate('#/profile');
    }
  }, [status, route, role, user, profileComplete]);

  if (status === 'booting') {
    return (
      <div className="boot-screen">
        <Loading label="Checking your session…" />
      </div>
    );
  }

  if (status === 'guest') {
    // The guard effect redirects any other route to login.
    if (route.name === 'login') return <LoginPage />;
    if (route.name === 'register') return <RegisterPage />;
    return null;
  }

  // authenticated — the guard effect redirects disallowed routes.
  if (isAuthRoute(route)) return null;
  if (role !== null && !isRouteAllowed(route, role)) return null;

  return (
    <AppShell>
      {route.name === 'profile' ? <ProfilePage /> : null}
      {route.name === 'applications' ? <ApplicationsPage /> : null}
      {/* key={id}: a route change between two details must remount so the
          resources refetch and per-application state (notices) resets. */}
      {route.name === 'application' ? <ApplicationDetailPage key={route.id} id={route.id} /> : null}
      {route.name === 'registrarQueue' ? <RegistrarQueuePage /> : null}
      {route.name === 'registrarApplication' ? (
        <RegistrarApplicationDetailPage key={route.id} id={route.id} />
      ) : null}
      {route.name === 'registrarReports' ? <RegistrarReportsPage /> : null}
      {route.name === 'notifications' ? <NotificationsPage /> : null}
      {route.name === 'paymentReturn' ? (
        <PaymentReturnPage key={route.paymentId} paymentId={route.paymentId} />
      ) : null}
      {route.name === 'paymentReceipt' ? (
        <PaymentReceiptPage key={route.paymentId} paymentId={route.paymentId} />
      ) : null}
      {route.name === 'notFound' ? (
        <div className="empty-state">
          <p className="empty-state-title">Page not found</p>
          <p>
            <a href={homeForRole(user?.role ?? 'student')}>Go back</a>
          </p>
        </div>
      ) : null}
    </AppShell>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <RouteView />
    </AuthProvider>
  );
}
