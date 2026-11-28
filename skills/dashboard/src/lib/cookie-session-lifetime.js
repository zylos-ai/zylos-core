const SESSION_ABSOLUTE_MS = 86_400_000;
const SESSION_IDLE_MS = 3_600_000;
export const REMEMBER_ABSOLUTE_MS = 30 * 86_400_000;
export const REMEMBER_IDLE_MS = 7 * 86_400_000;

export function isCookieSessionActive(session, now) {
  const absoluteMs = session.remember ? REMEMBER_ABSOLUTE_MS : SESSION_ABSOLUTE_MS;
  const idleMs = session.remember ? REMEMBER_IDLE_MS : SESSION_IDLE_MS;
  return now - session.created_at <= absoluteMs && now - session.last_activity_at <= idleMs;
}
