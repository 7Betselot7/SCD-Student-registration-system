/**
 * Dependency-free hash routing (Task 11 decision — no router library).
 *
 * Routes:
 *   #/login, #/register            — auth screens (guest only)
 *   #/profile                     — student profile completion (Stage 1)
 *   #/applications                 — student application list
 *   #/applications/:id             — student application detail
 *   #/payment-return?payment=:id   — Chapa return → backend verification
 *   #/payment-receipt/:id          — persistent payment receipt (both roles)
 *   #/registrar                    — registrar review queue (registrar home)
 *   #/registrar/applications/:id   — registrar application review
 *   #/registrar/reports            — registrar reports (summary + Excel)
 *   #/notifications                — notification list (both roles)
 *
 * Hash routes work with the Vite dev proxy and need no server-side SPA
 * fallback, and they give back/forward navigation for free.
 *
 * Role rules (Task 12): the two portals share this SPA but are separated
 * by namespace — student pages live at /applications, registrar pages at
 * /registrar. `isRouteAllowed` is the single allow-list consulted by the
 * guard in App.tsx.
 */
import type { Role } from './types';
import { useEffect, useState } from 'react';

export type Route =
  | { name: 'login' }
  | { name: 'register' }
  | { name: 'profile' }
  | { name: 'applications' }
  | { name: 'application'; id: number }
  | { name: 'registrarQueue' }
  | { name: 'registrarApplication'; id: number }
  | { name: 'registrarReports' }
  | { name: 'notifications' }
  | { name: 'paymentReturn'; paymentId: number }
  | { name: 'paymentReceipt'; paymentId: number }
  | { name: 'notFound' };

/** Parse the current (or any) location hash into a route object. */
export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, '');
  // Hash routes may carry a query string (Chapa return: #/payment-return?payment=5).
  const queryIndex = raw.indexOf('?');
  const path = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const queryString = queryIndex >= 0 ? raw.slice(queryIndex + 1) : '';
  const segments = path.split('/').filter((segment) => segment.length > 0);

  // Empty hash → default landing; the route guard sends guests to login.
  if (segments.length === 0) return { name: 'applications' };

  const [first, second, third] = segments;

  if (segments.length === 1) {
    if (first === 'login') return { name: 'login' };
    if (first === 'register') return { name: 'register' };
    if (first === 'profile') return { name: 'profile' };
    if (first === 'applications') return { name: 'applications' };
    if (first === 'registrar') return { name: 'registrarQueue' };
    if (first === 'notifications') return { name: 'notifications' };
    if (first === 'payment-return') {
      // Backend appends ?payment=<id>; an invalid/missing id is not a route.
      const params = new URLSearchParams(queryString);
      const paymentId = Number(params.get('payment'));
      if (Number.isSafeInteger(paymentId) && paymentId > 0) {
        return { name: 'paymentReturn', paymentId };
      }
      return { name: 'notFound' };
    }
    return { name: 'notFound' };
  }

  // segments.length === 2
  if (segments.length === 2) {
    if (first === 'applications') {
      const id = Number(second);
      if (Number.isSafeInteger(id) && id > 0) return { name: 'application', id };
      return { name: 'notFound' };
    }
    if (first === 'payment-receipt') {
      // #/payment-receipt/:paymentId — a positive integer id is required.
      const id = Number(second);
      if (Number.isSafeInteger(id) && id > 0) return { name: 'paymentReceipt', paymentId: id };
      return { name: 'notFound' };
    }
    if (first === 'registrar' && second === 'reports') return { name: 'registrarReports' };
    return { name: 'notFound' };
  }

  // segments.length === 3 → #/registrar/applications/:id
  if (segments.length === 3) {
    if (first === 'registrar' && second === 'applications') {
      const id = Number(third);
      if (Number.isSafeInteger(id) && id > 0) return { name: 'registrarApplication', id };
    }
    return { name: 'notFound' };
  }

  return { name: 'notFound' };
}

/** Programmatic navigation. Same-hash targets are a no-op. */
export function navigate(to: string): void {
  const target = to.startsWith('#') ? to : `#${to}`;
  if (window.location.hash !== target) {
    window.location.hash = target;
  }
}

/** React hook: the current route, re-rendered on hashchange. */
export function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));

  useEffect(() => {
    const onChange = (): void => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  return route;
}

/** True for the shared login/register screens (guest-only). */
export function isAuthRoute(route: Route): boolean {
  return route.name === 'login' || route.name === 'register';
}

/** The landing page for a role (used after login and by the guards). */
export function homeForRole(role: Role): string {
  return role === 'registrar' ? '#/registrar' : '#/applications';
}

/**
 * Single allow-list for authenticated routes by role. `notifications`,
 * `paymentReceipt` and `notFound` are shared; everything else belongs to
 * exactly one portal.
 */
export function isRouteAllowed(route: Route, role: Role): boolean {
  switch (route.name) {
    case 'login':
    case 'register':
      return false; // auth screens redirect once authenticated
    case 'notifications':
    case 'paymentReceipt':
    case 'notFound':
      return true; // shared
    case 'profile':
    case 'applications':
    case 'application':
    case 'paymentReturn':
      return role === 'student';
    case 'registrarQueue':
    case 'registrarApplication':
    case 'registrarReports':
      return role === 'registrar';
  }
}
