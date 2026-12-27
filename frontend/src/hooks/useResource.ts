/**
 * Minimal data-fetching hook: loads on mount, aborts on unmount or
 * reload, and exposes { data, error, reload }.
 *
 * Pattern notes (react-best-practices): the fetcher lives in a ref so the
 * effect depends only on the reload counter (no identity churn), every
 * request is abortable, and stale responses are ignored via `cancelled`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

export interface ResourceState<T> {
  /** null until the first successful load. */
  data: T | null;
  /** Last fetch error (kept even alongside stale data). */
  error: string | null;
  reload: () => void;
}

export function useResource<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
): ResourceState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    fetcherRef
      .current(controller.signal)
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled || isAbort(err)) return;
        setError(err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.');
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [version]);

  const reload = useCallback(() => setVersion((value) => value + 1), []);

  return { data, error, reload };
}
