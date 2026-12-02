import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { createSessionComparator, isSessionWaitingForDecision } from '@/lib/sessionListOrder'
import { groupSessionsByDirectory, getRunningSectionBucketKeys } from './SessionList'
import { sessionRowStatus, sessionRowVisibleText } from './sessionRowFourState'
import { SessionRowSummary } from './SessionRowSummary'

afterEach(() => cleanup())

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 's1',
        active: true,
        thinking: false,
        activeAt: 1000,
        updatedAt: 1000,
        createdAt: 1000,
        lastUserMessageAt: 1000,
        metadata: { path: '/work/common', name: '普通会话', flavor: 'claude' },
        metadataVersion: 1,
        agentStateVersion: 1,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        model: null,
        effort: null,
        ...overrides,
    }
}

describe('Mobile waiting-for-decision pinning and Antigravity mirror UI', () => {
    it('pins active waiting sessions above running and idle sessions when activeFirst is enabled', () => {
        const runningNew = makeSummary({ id: 'running-new', active: true, thinking: true, lastUserMessageAt: 9000 })
        const waitingOld = makeSummary({
            id: 'agy-mirror:448f4a01-1831-439a-9746-6a5c7ad2a9f2',
            active: true,
            thinking: false,
            pendingRequestsCount: 1,
            pendingRequestKinds: ['input'],
            lastUserMessageAt: 1000,
            metadata: { path: '/work/common', name: '调度窗口', flavor: 'agy', readOnlyMirror: true },
        })
        const idleMid = makeSummary({ id: 'idle-mid', active: true, thinking: false, lastUserMessageAt: 5000 })
        const offline = makeSummary({ id: 'offline', active: false, lastUserMessageAt: 9999 })

        expect(isSessionWaitingForDecision(waitingOld)).toBe(true)
        expect(isSessionWaitingForDecision(runningNew)).toBe(false)

        const sortedActiveFirst = [offline, runningNew, idleMid, waitingOld].sort(
            createSessionComparator({ sort: 'last-message', activeFirst: true })
        )
        expect(sortedActiveFirst.map((s) => s.id)).toEqual([
            waitingOld.id,
            'running-new',
            'idle-mid',
            'offline',
        ])

        // Legacy default order (activeFirst: false) keeps original recency order untouched.
        const sortedLegacy = [waitingOld, runningNew].sort(
            createSessionComparator({ sort: 'last-message', activeFirst: false })
        )
        expect(sortedLegacy.map((s) => s.id)).toEqual(['running-new', waitingOld.id])
        expect(getRunningSectionBucketKeys(true)).toEqual(['pending', 'working'])
        expect(getRunningSectionBucketKeys(false)).toEqual(['working', 'pending'])
    })

    it('promotes directory groups containing a waiting session when activeFirst is enabled', () => {
        const newerGroupRunning = makeSummary({
            id: 'g-new',
            active: true,
            thinking: true,
            lastUserMessageAt: 9000,
            metadata: { path: '/proj/newer', name: '运行中项目', flavor: 'claude' },
        })
        const olderGroupWaiting = makeSummary({
            id: 'g-wait',
            active: true,
            thinking: false,
            pendingRequestsCount: 1,
            lastUserMessageAt: 1000,
            metadata: { path: '/proj/older', name: '等你拍板项目', flavor: 'agy', readOnlyMirror: true },
        })

        const groups = groupSessionsByDirectory(
            [newerGroupRunning, olderGroupWaiting],
            { sort: 'last-message', activeFirst: true }
        )
        expect(groups.map((g) => g.directory)).toEqual(['/proj/older', '/proj/newer'])
    })

    it('shows honest mirror status text without changing ordinary Claude session labels', () => {
        // Ordinary Claude session labels remain unchanged.
        expect(sessionRowStatus({ active: true, thinking: false, pendingRequestsCount: 1, inRunningSection: false }).titleStatus).toBe('等待')
        expect(sessionRowStatus({ active: true, thinking: true, inRunningSection: false }).titleStatus).toBe('运行')
        expect(sessionRowStatus({ active: false, thinking: false, inRunningSection: false }).titleStatus).toBe('离线')

        // Antigravity read-only mirror labels.
        expect(sessionRowStatus({ active: true, thinking: false, pendingRequestsCount: 1, readOnlyMirror: true, inRunningSection: false }).titleStatus).toBe('等你拍板')
        expect(sessionRowStatus({ active: true, thinking: true, readOnlyMirror: true, inRunningSection: false }).titleStatus).toBe('运行中')
        expect(sessionRowStatus({ active: true, thinking: false, backgroundTaskCount: 1, readOnlyMirror: true, inRunningSection: false }).titleStatus).toBe('后台任务')
        expect(sessionRowStatus({ active: true, thinking: false, readOnlyMirror: true, inRunningSection: false }).titleStatus).toBe('空闲')
        expect(sessionRowStatus({
            active: false,
            thinking: false,
            lifecycleState: 'stale',
            readOnlyMirror: true,
            mirrorStatusNote: '状态不可确认（离线或过期）',
            inRunningSection: false,
        }).titleStatus).toBe('状态不可确认（离线或过期）')
        expect(sessionRowVisibleText({
            active: false,
            thinking: false,
            lifecycleState: 'offline',
            readOnlyMirror: true,
            mirrorStatusNote: '已离线',
            inRunningSection: false,
        }).text).toBe('已离线')
    })

    it('renders AGY and 只读 pills for Antigravity mirror rows and omits them for Claude rows', () => {
        const agySession = makeSummary({
            id: 'agy-mirror:448f4a01-1831-439a-9746-6a5c7ad2a9f2',
            active: true,
            thinking: false,
            pendingRequestsCount: 1,
            pendingRequestKinds: ['input'],
            metadata: { path: '/work/common', name: '调度窗口', flavor: 'agy', readOnlyMirror: true },
        })
        const { unmount } = render(
            <I18nProvider>
                <SessionRowSummary session={agySession} showDetailedStatus={true} />
            </I18nProvider>
        )
        expect(screen.getByTestId('session-agy-badge').textContent).toBe('AGY')
        expect(screen.getByTestId('session-readonly-badge').textContent).toBe('只读')
        expect(screen.getByText('等你拍板')).toBeTruthy()
        unmount()

        const claudeSession = makeSummary({
            id: 'claude-normal',
            metadata: { path: '/work/common', name: '普通Claude', flavor: 'claude' },
        })
        const { unmount: unmountClaude } = render(
            <I18nProvider>
                <SessionRowSummary session={claudeSession} showDetailedStatus={true} />
            </I18nProvider>
        )
        expect(screen.queryByTestId('session-agy-badge')).toBeNull()
        expect(screen.queryByTestId('session-readonly-badge')).toBeNull()
        unmountClaude()

        // Ordinary non-mirror Antigravity session should not show mirror-only AGY/只读 pills.
        const normalAgySession = makeSummary({
            id: 'agy-normal',
            metadata: { path: '/work/common', name: '普通AGY', flavor: 'agy' },
        })
        render(
            <I18nProvider>
                <SessionRowSummary session={normalAgySession} showDetailedStatus={true} />
            </I18nProvider>
        )
        expect(screen.queryByTestId('session-agy-badge')).toBeNull()
        expect(screen.queryByTestId('session-readonly-badge')).toBeNull()
    })
})
