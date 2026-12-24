/**
 * Authentication context — the single owner of the JWT session.
 *
 * Security decisions (Task 11, mandatory corrections):
 * - Registration returns `{ user }` with NO token: a session is created
 *   ONLY after login returns `{ token, user }`. Nothing session-shaped is
 *   persisted from the registration response.
 * - The JWT is the ONLY value persisted (localStorage key `scd.session.v1`);
 *   passwords are never stored anywhere.
 * - 401 handling is centralized in api/client.ts: only requests that sent
 *   a bearer token can trigger the session-expired path, so failed login or
 *   registration never clears a session or redirects.
 * - The token is never logged and never included in error messages.
 * - localStorage-backed JWTs are vulnerable to XSS — see
 *   docs/reports/TASK-11-STUDENT-FRONTEND.md ("Security decisions").
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { setAuthToken, setSessionExpiredHandler } from '../api/client';
import * as authApi from '../api/auth';
import { homeForRole, navigate } from '../router';
import { resetUnreadCount } from '../hooks/unreadCount';
import type { ProfileEnvelope, SafeUser } from '../types';

/** Versioned storage key (the only client-side session artifact). */
const STORAGE_KEY = 'scd.session.v1';

const SESSION_EXPIRED_NOTICE = 'Your session has expired. Please sign in again.';

type AuthStatus = 'booting' | 'guest' | 'authenticated';

interface AuthContextValue {
  status: AuthStatus;
  user: SafeUser | null;
  /**
   * Stage 1: the student's profile envelope. null = not loaded yet (or
   * the fetch failed — the guard below then fails open and the backend
   * submission gate remains the authority).
   */
  profile: ProfileEnvelope | null;
  /**
   * Profile-completion flag for the route guard. Fail-open: unknown
   * (null) counts as complete so a failed profile fetch never traps the
   * student (no lockout on temporary errors); a *known* incomplete
   * profile redirects to #/profile. Boot and login AWAIT the profile
   * fetch, so the first authenticated route is decided with full
   * knowledge — only a fetch failure leaves the flag unknown.
   */
  profileComplete: boolean;
  /**
   * Re-fetch /api/profile (students). Resolves with the fresh envelope,
   * or null when the fetch failed — callers treat null as "unknown" and
   * fail open, so a temporary error never locks anyone out.
   */
  refreshProfile: () => Promise<ProfileEnvelope | null>;
  /** Apply a fresh envelope returned by PATCH/upload without a refetch. */
  applyProfile: (envelope: ProfileEnvelope) => void;
  /** One-shot message for the login page (expiry, registration success…). */
  notice: string | null;
  setNotice: (message: string | null) => void;
  login: (email: string, password: string) => Promise<SafeUser>;
  register: (input: { name: string; email: string; password: string }) => Promise<SafeUser>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** Drop the persisted session and the in-memory token (never the password). */
function clearStoredSession(): void {
  localStorage.removeItem(STORAGE_KEY);
  setAuthToken(null);
  // Reset the shared unread badge so a later account never inherits it.
  resetUnreadCount();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('booting');
  const [user, setUser] = useState<SafeUser | null>(null);
  const [profile, setProfile] = useState<ProfileEnvelope | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** Stage 1: fetch the profile for students (fail-open on failure). */
  const refreshProfile = useCallback(async (): Promise<ProfileEnvelope | null> => {
    try {
      const envelope = await authApi.fetchProfile();
      setProfile(envelope);
      return envelope;
    } catch {
      // Temporary network/server failure: profile stays null → the guard
      // fails open (no authentication lockout) and the backend submission
      // gate still enforces readiness. The Profile page offers a retry.
      return null;
    }
  }, []);

  /** Apply an envelope returned by PATCH /api/profile or the image upload. */
  const applyProfile = useCallback((envelope: ProfileEnvelope): void => {
    setProfile(envelope);
  }, []);

  // Registered BEFORE the boot effect so a 401 during restore is handled.
  useEffect(() => {
    setSessionExpiredHandler(() => {
      clearStoredSession();
      setUser(null);
      setProfile(null);
      setStatus('guest');
      setNotice(SESSION_EXPIRED_NOTICE);
      navigate('#/login');
    });
    return () => setSessionExpiredHandler(null);
  }, []);

  // Restore a persisted session on boot by validating the token with /me.
  useEffect(() => {
    let cancelled = false;
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === null) {
      setStatus('guest');
      return () => {
        cancelled = true;
      };
    }
    setAuthToken(stored);
    authApi
      .fetchMe()
      .then(async ({ user: me }) => {
        if (cancelled) return;
        // Both roles are supported (Task 12): the guard in App.tsx routes
        // each role into its own portal namespace.
        setUser(me);
        // Stage 1: students load their profile BEFORE the session becomes
        // visible, so the first route already knows whether onboarding is
        // finished (incomplete → #/profile, no flash of the applications
        // screen). A failed fetch leaves profile null → fail open.
        if (me.role === 'student') await refreshProfile();
        if (cancelled) return;
        setStatus('authenticated');
      })
      .catch(() => {
        if (cancelled) return;
        // A 401 already ran the session-expired path (its notice is kept).
        // Any other failure leaves no usable identity → login screen.
        clearStoredSession();
        setNotice((previous) => previous ?? 'Your session could not be restored. Please sign in again.');
        setStatus('guest');
      });
    return () => {
      cancelled = true;
    };
  }, [refreshProfile]);

  /**
   * Establish a session. The backend is the only authority: a token from
   * POST /api/auth/login is the single input to an authenticated session.
   * Both roles sign in here (Task 12); each lands in its own portal.
   * Stage 1: for students the profile fetch is AWAITED before the first
   * navigation, so an incomplete profile lands directly on #/profile.
   * A failed fetch keeps profile null → the student goes to the role
   * home anyway (fail-open: temporary errors must not lock anyone out;
   * the backend submission gate still blocks an actual submit).
   */
  const login = useCallback(
    async (email: string, password: string): Promise<SafeUser> => {
      const result = await authApi.login({ email, password });
      localStorage.setItem(STORAGE_KEY, result.token);
      setAuthToken(result.token);
      setUser(result.user);
      setProfile(null);
      setNotice(null);
      let target = homeForRole(result.user.role);
      if (result.user.role === 'student') {
        const envelope = await refreshProfile();
        if (envelope !== null && !envelope.readiness.complete) {
          target = '#/profile';
        }
      }
      setStatus('authenticated');
      navigate(target);
      return result.user;
    },
    [refreshProfile],
  );

  /**
   * Register a student. The response is `{ user }` only — no token exists,
   * so NO session is created here; the caller redirects to the login page.
   */
  const register = useCallback(
    async (input: { name: string; email: string; password: string }): Promise<SafeUser> => {
      const { user: created } = await authApi.register(input);
      return created;
    },
    [],
  );

  const logout = useCallback(() => {
    clearStoredSession();
    setUser(null);
    setProfile(null);
    setStatus('guest');
    setNotice(null);
    navigate('#/login');
  }, []);

  const profileComplete = profile === null || profile.readiness.complete;

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      profile,
      profileComplete,
      refreshProfile,
      applyProfile,
      notice,
      setNotice,
      login,
      register,
      logout,
    }),
    [status, user, profile, profileComplete, refreshProfile, applyProfile, notice, login, register, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (context === null) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}
