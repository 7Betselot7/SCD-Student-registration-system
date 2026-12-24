/**
 * Registration screen — POST /api/auth/register.
 *
 * Mandatory correction A: the register response is `{ user }` with NO
 * token, so NO session is created here. On success the student sees a
 * confirmation and is redirected to the login page; a session starts only
 * after a successful login.
 */
import { useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { navigate } from '../router';

export default function RegisterPage() {
  const { register, setNotice } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await register({ name: name.trim(), email: email.trim(), password });
      // Success: message + redirect to login. No token exists → no session.
      setNotice('Account created. Sign in to continue.');
      navigate('#/login');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.');
      setSubmitting(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <h1>Create student account</h1>
        <p className="auth-subtitle">Register to start an application.</p>

        {error ? (
          <div className="error-notice" role="alert">
            <p>{error}</p>
          </div>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)}>
          <div className="field">
            <label htmlFor="register-name">Full name</label>
            <input
              id="register-name"
              type="text"
              name="name"
              autoComplete="name"
              required
              maxLength={255}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="register-email">Email</label>
            <input
              id="register-email"
              type="email"
              name="email"
              autoComplete="username"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="register-password">Password</label>
            <input
              id="register-password"
              type="password"
              name="password"
              autoComplete="new-password"
              required
              minLength={8}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <p className="field-hint">At least 8 characters.</p>
          </div>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Creating account…' : 'Create account'}
          </button>
        </form>

        <p className="auth-switch">
          Already registered?{' '}
          <a href="#/login">Sign in</a>
        </p>
      </div>
    </div>
  );
}
