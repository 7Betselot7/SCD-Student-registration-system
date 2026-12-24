/**
 * Authentication Component — public API (the component's "ball" interface).
 * Other components import ONLY from this file (ARCHITECTURE §5).
 *
 * Provided interface:
 *   - authRouter   : POST /api/auth/register | POST /api/auth/login |
 *                    GET /api/auth/me | GET|PATCH /api/profile |
 *                    POST|GET /api/profile/image
 *   - verifyToken  : internal port  verifyToken(token) → { userId, role }
 *   - authenticate : Express middleware (valid JWT → req.user)
 *   - requireRole  : internal port  requireRole(...roles) → middleware
 *   - getUserIdsByRole : internal port  getUserIdsByRole(role) → user ids
 *     (Notification's registrar fan-out; injected in app.ts, never imported
 *     from the repository by other components)
 *   - getUserName : internal port  getUserName(userId) → display name or
 *     null (Payment Adapter receipts; name only, never email/password)
 *   - getProfileReadiness : internal port  getProfileReadiness(userId) →
 *     missing profile keys (submission gate readiness check)
 */
export { authRouter } from './routes';
export { verifyToken, getProfileReadiness, getUserName } from './service';
export { authenticate, requireRole } from './middleware';
export { findIdsByRole as getUserIdsByRole } from './repository';
export type { AuthUser, ProfileReadiness, Role, SafeProfile, SafeUser } from './types';
