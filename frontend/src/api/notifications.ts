/**
 * Notifications API — Notification component endpoints.
 * Notifications use camelCase DTOs and are always scoped to the caller
 * by the backend (JWT subject), never by request parameters.
 */
import { request } from './client';
import type { SafeNotification } from '../types';

export function listNotifications(signal?: AbortSignal): Promise<{ notifications: SafeNotification[] }> {
  return request<{ notifications: SafeNotification[] }>('/notifications', { signal });
}

export function fetchUnreadCount(signal?: AbortSignal): Promise<{ count: number }> {
  return request<{ count: number }>('/notifications/unread-count', { signal });
}

/** Mark one of the caller's notifications read (404 for foreign ids). */
export function markNotificationRead(id: number): Promise<{ notification: SafeNotification }> {
  return request<{ notification: SafeNotification }>(`/notifications/${id}/read`, {
    method: 'POST',
  });
}

/**
 * Mark EVERY unread notification of the caller read (POST /read-all).
 * Caller-scoped on the backend and idempotent — a repeat call returns
 * `updated: 0`.
 */
export function markAllNotificationsRead(): Promise<{ updated: number }> {
  return request<{ updated: number }>('/notifications/read-all', { method: 'POST' });
}
