/**
 * Login screen — the ONLY way to establish an authenticated session
 * (POST /api/auth/login returns `{ token, user }`).
 *
 * Failed logins surface the backend's message (401 "Invalid email or
 * password") as a form error; because the request is unauthenticated it
 * can never trigger the session-expired path (mandatory correction B).
 * The notice slot carries session expiry / registration success messages.
 */
import { useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { Notice } from '../components/Feedback';

export default function LoginPage() {
  const { login, notice, setNotice } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      await login(email.trim(), password);
      // Session established → login() navigates (role home, or #/profile
      // when a student's onboarding is unfinished).
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.');
      setSubmitting(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <h1>Sign in</h1>
        <p className="auth-subtitle">Student Registration — Addis Ababa Science and Technology University</p>
        <p className="auth-subtitle">Students and registrars sign in here.</p>

        {notice ? <Notice message={notice} /> : null}
        {error ? (
          <div className="error-notice" role="alert">
            <p>{error}</p>
          </div>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)}>
          <div className="field">
            <label htmlFor="login-email">Email</label>
            <input
              id="login-email"
              type="email"
              name="email"
              autoComplete="username"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              name="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Signing in…' : 'Sign in'}
          </button>
        </form>

        <p className="auth-switch">
          No account yet?{' '}
          <a
            href="#/register"
            onClick={() => setNotice(null)}
          >
            Create a student account
          </a>
        </p>
      </div>
    </div>
  );
}
