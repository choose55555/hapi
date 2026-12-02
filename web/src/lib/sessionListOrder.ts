import type { SessionSummary } from '@/types/api'
import type { SessionListSort, SessionListStatus, SessionListView } from '@/hooks/useSessionListView'

type OrderFields = Pick<SessionSummary, 'id' | 'active' | 'createdAt' | 'lastUserMessageAt'>

/** Active sessions waiting on user decision/permission float to the very top. */
export function isSessionWaitingForDecision(
    session: Pick<SessionSummary, 'active' | 'pendingRequestsCount'>
): boolean {
    return Boolean(session.active && (session.pendingRequestsCount ?? 0) > 0)
}

/**
 * - last-message: the user's latest prompt, falling back to creation (the
 *   long-standing default, which agent output never reorders).
 * - created: newest sessions first.
 */
export function getSessionSortKey(session: OrderFields, sort: SessionListSort): number {
    return sort === 'created'
        ? session.createdAt ?? 0
        : session.lastUserMessageAt ?? session.createdAt ?? 0
}

export type SessionComparator = (a: SessionSummary, b: SessionSummary) => number

export function createSessionComparator(view: Pick<SessionListView, 'sort' | 'activeFirst'>): SessionComparator {
    return (a, b) => {
        if (view.activeFirst) {
            const aWaiting = isSessionWaitingForDecision(a)
            const bWaiting = isSessionWaitingForDecision(b)
            if (aWaiting !== bWaiting) return aWaiting ? -1 : 1
            if (a.active !== b.active) return a.active ? -1 : 1
        }
        return getSessionSortKey(b, view.sort) - getSessionSortKey(a, view.sort)
            || (b.createdAt ?? 0) - (a.createdAt ?? 0)
            || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    }
}

/**
 * Status filter. "Archived" means not connected: closed sessions and ones
 * whose CLI went away. The open session always stays visible so switching
 * the filter never yanks it out from under the user.
 */
export function filterSessionsByStatus<T extends Pick<SessionSummary, 'id' | 'active'>>(
    sessions: T[],
    status: SessionListStatus,
    selectedSessionId?: string | null
): T[] {
    if (status === 'all') return sessions
    const wantActive = status === 'active'
    return sessions.filter(session => session.active === wantActive || session.id === selectedSessionId)
}
