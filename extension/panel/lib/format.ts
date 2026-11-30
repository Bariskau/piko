import type { Session, ProviderId } from '../types.ts';
type SessionFilter = { projectId?: string | null; provider?: ProviderId | 'all'; query?: string };
export function relativeTime(iso: string, now = Date.now()) {
  const seconds = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' min ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' h ago';
  if (seconds < 172800) return 'yesterday';
  if (seconds < 604800) return Math.floor(seconds / 86400) + ' days ago';
  return new Date(iso).toLocaleDateString();
}

export function sessionTime(session: Pick<Session, 'updatedAt' | 'createdAt'>) {
  return Date.parse(session.updatedAt || session.createdAt) || 0;
}

// Keeps the given order; filterSessions also sorts newest first.
export function matchSessions(
  sessions: readonly Session[],
  { projectId, provider = 'all', query = '' }: SessionFilter,
) {
  const q = query.trim().toLowerCase();
  return sessions.filter(
    (s) =>
      (!projectId || s.projectId === projectId) &&
      (provider === 'all' || s.provider === provider) &&
      (!q || (s.title || '').toLowerCase().includes(q)),
  );
}

export function filterSessions(sessions: readonly Session[], options: SessionFilter) {
  return matchSessions(sessions, options).sort((a, b) => sessionTime(b) - sessionTime(a));
}

export function safeImage(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/.test(value);
}
