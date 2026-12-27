/**
 * Shared feedback components: loading, error, empty and inline notice
 * states. Every state a screen can be in has one canonical rendering here.
 */
import type { ReactNode } from 'react';

interface LoadingProps {
  label?: string;
}

export function Loading({ label = 'Loading…' }: LoadingProps) {
  return (
    <p className="loading" role="status">
      {label}
    </p>
  );
}

interface ErrorNoticeProps {
  message: string;
  onRetry?: () => void;
}

/** Error surfaced with role="alert" so screen readers announce it. */
export function ErrorNotice({ message, onRetry }: ErrorNoticeProps) {
  return (
    <div className="error-notice" role="alert">
      <p>{message}</p>
      {onRetry ? (
        <button type="button" className="btn btn-secondary" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

interface NoticeProps {
  message: string;
  tone?: 'info' | 'success';
}

/** Informational / success message (registration success, sandbox notes…). */
export function Notice({ message, tone = 'info' }: NoticeProps) {
  return (
    <p className={tone === 'success' ? 'success-notice' : 'info-notice'} role="status">
      {message}
    </p>
  );
}

interface EmptyStateProps {
  title: string;
  hint?: string;
  action?: ReactNode;
}

/** Empty list — an invitation to act, never a dead end. */
export function EmptyState({ title, hint, action }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <p className="empty-state-title">{title}</p>
      {hint ? <p>{hint}</p> : null}
      {action}
    </div>
  );
}
