import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { createSessionsRoutes } from '../web/routes/sessions'
import { createMessagesRoutes } from '../web/routes/messages'
import { createPermissionsRoutes } from '../web/routes/permissions'
import { registerTerminalHandlers } from '../socket/handlers/terminal'
import type { WebAppEnv } from '../web/middleware/auth'
import { SyncEngine } from './syncEngine'
import {
    AGY_MIRROR_SESSION_PREFIX,
    WORKBENCH_READONLY_MIRROR_CODE,
    WORKBENCH_READONLY_MIRROR_MESSAGE,
    WorkbenchAgyMirror,
    parseAgyTranscriptJsonl,
    redactMirrorSecrets,
} from './workbenchAgyMirror'

const tempDirs: string[] = []

function makeFixtureRoot() {
    const root = mkdtempSync(join(tmpdir(), 'hapi-agy-mirror-'))
    tempDirs.push(root)
    const windowBoardDir = join(root, 'window-board')
    const brainDir = join(root, 'brain')
    const dispatcherPath = join(root, 'dispatcher.json')
    mkdirSync(windowBoardDir, { recursive: true })
    mkdirSync(brainDir, { recursive: true })
    return { root, windowBoardDir, brainDir, dispatcherPath }
}

function writeTranscript(
    brainDir: string,
    uuid: string,
    lines: Array<Record<string, unknown>>,
    mtimeMs?: number
) {
    const logDir = join(brainDir, uuid, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const filePath = join(logDir, 'transcript.jsonl')
    const body = `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
    writeFileSync(filePath, body, 'utf8')
    if (typeof mtimeMs === 'number') {
        const dt = new Date(mtimeMs)
        utimesSync(filePath, dt, dt)
    }
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('WorkbenchAgyMirror discovery, state accuracy, and transcript folding', () => {
    const UUID_DISPATCH = '448f4a01-1831-439a-9746-6a5c7ad2a9f2'
    const UUID_RUNNING = '11111111-2222-4333-8444-555555555555'
    const UUID_BG = '22222222-3333-4444-8555-666666666666'
    const UUID_IDLE = '33333333-4444-4555-8666-777777777777'
    const UUID_OFFLINE = '44444444-5555-4666-8777-888888888888'
    const UUID_STALE = '55555555-6666-4777-8888-999999999999'
    const UUID_STALE_LOG = '55555555-6666-4777-8888-999999999990'
    const UUID_SAME_LABEL = '55555555-6666-4777-8888-999999999991'
    const UUID_NO_MACHINE = '55555555-6666-4777-8888-999999999992'
    const UUID_REVIEW = '66666666-7777-4888-8999-aaaaaaaaaaaa'
    const UUID_WORKER = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
    const UUID_CLAUDE = '88888888-9999-4aaa-8bbb-cccccccccccc'

    it('filters strictly to interactive local Antigravity work windows and maps honest states', () => {
        const { windowBoardDir, brainDir, dispatcherPath } = makeFixtureRoot()
        const nowMs = Date.now()
        const alivePids = new Set([1001, 1002, 1003, 1004, 1006, 1007, 1008])

        writeFileSync(dispatcherPath, JSON.stringify({
            window_label: 'common-agy-14f1',
            session_id: UUID_DISPATCH,
            machine: '1000HOURS',
            windows: {
                '1000HOURS': {
                    tool: 'antigravity',
                    machine: '1000HOURS',
                    window_label: 'common-agy-14f1',
                    session_id: UUID_DISPATCH,
                },
            },
        }), 'utf8')

        const writeBoard = (name: string, payload: Record<string, unknown>) => {
            writeFileSync(join(windowBoardDir, `${name}.json`), JSON.stringify(payload), 'utf8')
        }

        // 1. Dispatcher waiting for user decision
        writeBoard('dispatch', {
            backend: 'antigravity',
            mode: 'work',
            launcher_profile: 'work',
            permission_mode: 'ask',
            machine: '1000HOURS',
            session_id: UUID_DISPATCH,
            window_label: 'common-agy-14f1',
            zone: 'common',
            host_pid: 1001,
            updated_at: new Date(nowMs - 10_000).toISOString(),
            state: 'idle',
        })
        writeTranscript(brainDir, UUID_DISPATCH, [
            { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(nowMs - 40_000).toISOString(), content: '先核对许疃成果图' },
            {
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: new Date(nowMs - 25_000).toISOString(),
                tool_calls: [{ name: 'read_file', status: 'DONE', args: { Path: '"D:/xutuan/a.pdf"' } }],
            },
            {
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: new Date(nowMs - 10_000).toISOString(),
                model: 'gemini-4-neon',
                content: '已完成检查。\n需要你：确认是否现在发送到三人群。',
            },
        ], nowMs - 10_000)

        // 2. Running window (user prompt awaiting reply)
        writeBoard('running', {
            backend: 'antigravity',
            mode: 'work',
            launcher_profile: 'work',
            machine: '1000HOURS',
            session_id: UUID_RUNNING,
            display_name: '许疃高密度窗口',
            zone: 'xutuan',
            host_pid: 1002,
            updated_at: new Date(nowMs - 5_000).toISOString(),
            state: 'running',
        })
        writeTranscript(brainDir, UUID_RUNNING, [
            { author: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', timestamp: nowMs - 5_000, content: '跑一下全套检验' },
        ], nowMs - 5_000)

        // 3. Background watch window
        writeBoard('bg', {
            backend: 'antigravity',
            mode: 'work',
            machine: '1000HOURS',
            session_id: UUID_BG,
            zone: 'tender-common',
            host_pid: 1003,
            has_watch: true,
            updated_at: new Date(nowMs - 15_000).toISOString(),
            state: 'idle',
        })
        writeTranscript(brainDir, UUID_BG, [
            { author: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', timestamp: nowMs - 30_000, content: '盯住CI' },
            { author: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', timestamp: nowMs - 15_000, content: '已启动后台轮询。没有要你做的事。' },
        ], nowMs - 15_000)

        // 4. Genuine idle window
        writeBoard('idle', {
            backend: 'antigravity',
            mode: 'work',
            machine: '1000HOURS',
            session_id: UUID_IDLE,
            zone: 'common',
            host_pid: 1004,
            updated_at: new Date(nowMs - 20_000).toISOString(),
            state: 'idle',
        })
        writeTranscript(brainDir, UUID_IDLE, [
            { author: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', timestamp: nowMs - 30_000, content: '记一下进度' },
            { author: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', timestamp: nowMs - 20_000, content: '已记录完毕。没有要你做的事。' },
        ], nowMs - 20_000)

        // 5. Dead PID -> offline
        writeBoard('offline', {
            backend: 'antigravity',
            mode: 'work',
            machine: '1000HOURS',
            session_id: UUID_OFFLINE,
            zone: 'common',
            host_pid: 9999,
            updated_at: new Date(nowMs - 5_000).toISOString(),
            state: 'running',
        })

        // 6. Alive PID but missing transcript -> unconfirmable (NEVER fake idle!)
        writeBoard('stale', {
            backend: 'antigravity',
            mode: 'work',
            machine: '1000HOURS',
            session_id: UUID_STALE,
            zone: 'common',
            host_pid: 1006,
            updated_at: new Date(nowMs - 5_000).toISOString(),
            state: 'idle',
        })

        // 7. Alive PID with readable transcript, but BOTH board and transcript are stale beyond staleThresholdMs -> stale (NEVER fake idle!)
        const staleAt = nowMs - 20 * 60 * 1000
        writeBoard('stale-with-log', {
            backend: 'antigravity',
            mode: 'work',
            machine: '1000HOURS',
            session_id: UUID_STALE_LOG,
            zone: 'common',
            host_pid: 1007,
            updated_at: new Date(staleAt).toISOString(),
            state: 'idle',
        })
        writeTranscript(brainDir, UUID_STALE_LOG, [
            { author: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', timestamp: staleAt - 5_000, content: '旧问题' },
            { author: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', timestamp: staleAt, content: '旧回复。没有要你做的事。' },
        ], staleAt)

        // 8. Different session sharing dispatcher window_label must NOT inherit '调度窗口' title
        writeBoard('same-label', {
            backend: 'antigravity',
            mode: 'work',
            machine: '1000HOURS',
            session_id: UUID_SAME_LABEL,
            window_label: 'common-agy-14f1',
            zone: 'qinan',
            host_pid: 1008,
            updated_at: new Date(nowMs - 10_000).toISOString(),
            state: 'idle',
        })
        writeTranscript(brainDir, UUID_SAME_LABEL, [
            { author: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', timestamp: nowMs - 10_000, content: '查进度' },
            { author: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', timestamp: nowMs - 10_000, content: '已查。没有要你做的事。' },
        ], nowMs - 10_000)

        // Excluded entries (including missing machine)
        writeBoard('excluded-no-machine', {
            backend: 'antigravity',
            mode: 'work',
            session_id: UUID_NO_MACHINE,
            host_pid: 1001,
        })
        writeBoard('excluded-review', {
            backend: 'antigravity',
            mode: 'work',
            machine: '1000HOURS',
            launcher_profile: 'review',
            session_id: UUID_REVIEW,
            host_pid: 1001,
        })
        writeBoard('excluded-worker', {
            backend: 'antigravity',
            mode: 'work',
            machine: '1000HOURS',
            recovery_role: 'dispatch-worker',
            session_id: UUID_WORKER,
            host_pid: 1001,
        })
        writeBoard('excluded-claude', {
            backend: 'claude',
            mode: 'work',
            machine: '1000HOURS',
            session_id: UUID_CLAUDE,
            host_pid: 1001,
        })

        const mirror = new WorkbenchAgyMirror({
            enabled: true,
            windowBoardDir,
            dispatcherPath,
            brainDir,
            machineName: '1000HOURS',
            isPidAlive: (pid) => alivePids.has(pid),
            now: () => nowMs,
        })

        const sessions = mirror.listSessions('default')
        const byId = new Map(sessions.map((s) => [s.id, s]))

        expect(sessions).toHaveLength(8)
        expect(byId.has(`${AGY_MIRROR_SESSION_PREFIX}${UUID_NO_MACHINE}`)).toBe(false)
        expect(byId.has(`${AGY_MIRROR_SESSION_PREFIX}${UUID_REVIEW}`)).toBe(false)
        expect(byId.has(`${AGY_MIRROR_SESSION_PREFIX}${UUID_WORKER}`)).toBe(false)
        expect(byId.has(`${AGY_MIRROR_SESSION_PREFIX}${UUID_CLAUDE}`)).toBe(false)
        expect(mirror.listSessions('other-namespace')).toEqual([])
        expect(mirror.getSession(`${AGY_MIRROR_SESSION_PREFIX}${UUID_DISPATCH}`, 'other-namespace')).toBeUndefined()

        const dispatch = byId.get(`${AGY_MIRROR_SESSION_PREFIX}${UUID_DISPATCH}`)!
        expect(dispatch.metadata?.name).toBe('调度窗口')
        expect(dispatch.metadata?.flavor).toBe('agy')
        expect(dispatch.metadata?.readOnlyMirror).toBe(true)
        expect(dispatch.active).toBe(true)
        expect(dispatch.thinking).toBe(false)
        expect(Object.keys(dispatch.agentState?.requests ?? {})).toEqual(['agy-wait'])

        const running = byId.get(`${AGY_MIRROR_SESSION_PREFIX}${UUID_RUNNING}`)!
        expect(running.metadata?.name).toBe('许疃高密度窗口')
        expect(running.active).toBe(true)
        expect(running.thinking).toBe(true)

        const bg = byId.get(`${AGY_MIRROR_SESSION_PREFIX}${UUID_BG}`)!
        expect(bg.metadata?.name).toBe('标书工作区')
        expect(bg.active).toBe(true)
        expect(bg.thinking).toBe(false)
        expect(bg.backgroundTaskCount).toBe(1)

        const idle = byId.get(`${AGY_MIRROR_SESSION_PREFIX}${UUID_IDLE}`)!
        expect(idle.active).toBe(true)
        expect(idle.thinking).toBe(false)
        expect(idle.backgroundTaskCount).toBe(0)
        expect(idle.metadata?.lifecycleState).toBe('idle')

        const offline = byId.get(`${AGY_MIRROR_SESSION_PREFIX}${UUID_OFFLINE}`)!
        expect(offline.active).toBe(false)
        expect(offline.metadata?.mirrorStatusNote).toBe('已离线')

        const stale = byId.get(`${AGY_MIRROR_SESSION_PREFIX}${UUID_STALE}`)!
        expect(stale.active).toBe(false)
        expect(stale.metadata?.lifecycleState).toBe('stale')
        expect(stale.metadata?.mirrorStatusNote).toBe('状态不可确认（离线或过期）')

        const staleLog = byId.get(`${AGY_MIRROR_SESSION_PREFIX}${UUID_STALE_LOG}`)!
        expect(staleLog.active).toBe(false)
        expect(staleLog.metadata?.lifecycleState).toBe('stale')
        expect(staleLog.metadata?.mirrorStatusNote).toBe('状态不可确认（离线或过期）')

        const sameLabel = byId.get(`${AGY_MIRROR_SESSION_PREFIX}${UUID_SAME_LABEL}`)!
        expect(sameLabel.metadata?.name).toBe('祁南项目')

        const page = mirror.getMessagesPage(`${AGY_MIRROR_SESSION_PREFIX}${UUID_DISPATCH}`, { limit: 10 })
        expect(page.messages).toHaveLength(2)
        expect(page.page.direction).toBe('latest')
        expect(page.page.hasMore).toBe(false)
    })

    it('groups turns cleanly, emits 1-line tool summary + folded thinking block, and redacts secrets including JSON-quoted keys', () => {
        const raw = [
            JSON.stringify({
                author: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                timestamp: 1_700_000_000_000,
                content: '检查接口 Bearer secret_token_1234567890abcdef',
            }),
            JSON.stringify({
                author: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                timestamp: 1_700_000_001_000,
                tool_calls: [
                    { name: 'read_file', status: 'DONE', arguments: { Path: 'a.ts' } },
                    { name: 'run_command', status: 'DONE', arguments: { CommandLine: 'ghp_1234567890abcdefghij123456 {"token":"plain_raw_tok_98765"}' } },
                ],
            }),
            JSON.stringify({
                author: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                timestamp: 1_700_000_002_000,
                content: '检查完成，没有发现泄漏 api_key=supersecret999999 以及 {"api_key": "plain_json_secret_12345"}',
            }),
        ].join('\n')

        const parsed = parseAgyTranscriptJsonl(raw, 1_700_000_002_000, 'agy-mirror:test')
        expect(parsed.messages).toHaveLength(2)

        const userEnvelope = parsed.messages[0].content as { role: string; content: { text: string } }
        expect(userEnvelope.role).toBe('user')
        expect(userEnvelope.content.text).toContain('[已脱敏]')
        expect(userEnvelope.content.text).not.toContain('secret_token_1234567890abcdef')

        const agentEnvelope = parsed.messages[1].content as {
            role: string
            content: { type: string; data: { type: string; message: { content: Array<{ type: string; text?: string; thinking?: string }> } } }
        }
        expect(agentEnvelope.role).toBe('agent')
        const blocks = agentEnvelope.content.data.message.content
        const thinkingBlock = blocks.find((b) => b.type === 'thinking')
        const textBlock = blocks.find((b) => b.type === 'text')

        expect(thinkingBlock?.thinking).toContain('工具调用明细（2 步）')
        expect(thinkingBlock?.thinking).not.toContain('ghp_1234567890abcdefghij123456')
        expect(thinkingBlock?.thinking).not.toContain('plain_raw_tok_98765')
        expect(textBlock?.text).toContain('工具动作（共 2 步）：read_file、run_command（详情已折叠）')
        expect(textBlock?.text).toContain('检查完成')
        expect(textBlock?.text).not.toContain('supersecret999999')
        expect(textBlock?.text).not.toContain('plain_json_secret_12345')
        expect(redactMirrorSecrets('sk-abcdefghijklmnop1234')).toBe('[已脱敏]')
        expect(redactMirrorSecrets('{"password": "my_secret_pw_val"}')).toBe('{"password": "[已脱敏]"}')
        expect(redactMirrorSecrets('{"\\u0074oken": "unicode_secret_999", "\\u0061pi_key": "unicode_key_888"}')).toBe(
            '{"\\u0074oken": "[已脱敏]", "\\u0061pi_key": "[已脱敏]"}'
        )
        expect(redactMirrorSecrets('{"\\u{74}oken": "brace_unicode_secret", "\\x73ecret": "hex_secret_555"}')).toBe(
            '{"\\u{74}oken": "[已脱敏]", "\\x73ecret": "[已脱敏]"}'
        )
        expect(redactMirrorSecrets("{'\\u0073ecret': 'single_quoted_777'}")).toBe("{'\\u0073ecret': '[已脱敏]'}")
        expect(redactMirrorSecrets('{"payload": "{\\"\\\\u0074oken\\":\\"nested_unicode_666\\"}"}')).toBe(
            '{"payload": "{\\"\\\\u0074oken\\":\\"[已脱敏]\\"}"}'
        )
        expect(redactMirrorSecrets('{"payload": "{\\"\\\\u0074oken\\":\\"part1\\\\\\"part2_secret\\"}"}')).toBe(
            '{"payload": "{\\"\\\\u0074oken\\":\\"[已脱敏]\\"}"}'
        )
        expect(redactMirrorSecrets('log {\\"\\\\u0074oken\\":\\"raw1\\\\\\"raw2_leak\\"}')).toBe(
            'log {\\"\\\\u0074oken\\":\\"[已脱敏]\\"}'
        )
        expect(
            redactMirrorSecrets('{"\\u006eame": "visible_non_secret", "tokenizer": "cl100k_base", "token\\u0069zer": "cl100k_escaped", "total_tokens": 12000}')
        ).toBe('{"\\u006eame": "visible_non_secret", "tokenizer": "cl100k_base", "token\\u0069zer": "cl100k_escaped", "total_tokens": 12000}')
        expect(
            redactMirrorSecrets('{"payload": "{\\"token\\"\\u003a\\"colon_unicode_secret_321\\"}"}')
        ).toBe('{"payload": "{\\"token\\":\\"[已脱敏]\\"}"}')
        expect(
            redactMirrorSecrets('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----')
        ).toBe('[已脱敏]')

        const adversarial = '\\"'.repeat(15_001) + ' {"\\u0074oken": "tail_secret_123"}'
        const startedAt = Date.now()
        const adversarialOut = redactMirrorSecrets(adversarial)
        expect(Date.now() - startedAt).toBeLessThan(500)
        expect(adversarialOut).toContain('"[已脱敏]"')
        expect(adversarialOut).not.toContain('tail_secret_123')

        const unclosedScanChain = '\\"' + '\\\\\\"'.repeat(15_000) + ' {"\\u0074oken": "unclosed_chain_secret_222"}'
        const startedChainAt = Date.now()
        const unclosedChainOut = redactMirrorSecrets(unclosedScanChain)
        expect(Date.now() - startedChainAt).toBeLessThan(500)
        expect(unclosedChainOut).toContain('"[已脱敏]"')
        expect(unclosedChainOut).not.toContain('unclosed_chain_secret_222')

        const repeatUnclosedScan = ('\\"a' + '"b"').repeat(15_000) + ' {"\\u0074oken": "repeat_unclosed_secret_333"}'
        const startedRepeatAt = Date.now()
        const repeatUnclosedOut = redactMirrorSecrets(repeatUnclosedScan)
        expect(Date.now() - startedRepeatAt).toBeLessThan(500)
        expect(repeatUnclosedOut).toContain('"[已脱敏]"')
        expect(repeatUnclosedOut).not.toContain('repeat_unclosed_secret_333')

        const unclosedTripleBs = '\\\\\\"'.repeat(15_000) + ' {"\\u0074oken": "triple_bs_secret_444"}'
        const startedTripleAt = Date.now()
        const unclosedOut = redactMirrorSecrets(unclosedTripleBs)
        expect(Date.now() - startedTripleAt).toBeLessThan(500)
        expect(unclosedOut).toContain('"[已脱敏]"')
        expect(unclosedOut).not.toContain('triple_bs_secret_444')
    })
})

describe('WorkbenchAgyMirror strict server-side read-only enforcement', () => {
    const MIRROR_ID = `${AGY_MIRROR_SESSION_PREFIX}448f4a01-1831-439a-9746-6a5c7ad2a9f2`
    const ENCODED_MIRROR_ID = encodeURIComponent(MIRROR_ID)

    it('rejects every mutating HTTP request on mirror sessions with 403 while allowing GET', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const engine = () => {
            throw new Error('must not reach engine for mutating mirror requests')
        }
        app.route('/api', createSessionsRoutes(engine))
        app.route('/api', createMessagesRoutes(engine))
        app.route('/api', createPermissionsRoutes(engine))

        const mutatingRequests: Array<[string, string]> = [
            ['POST', `/api/sessions/${MIRROR_ID}/messages`],
            ['POST', `/api/sessions/${ENCODED_MIRROR_ID}/messages`],
            ['POST', `/api/sessions/${MIRROR_ID}/permissions/agy-wait/approve`],
            ['POST', `/api/sessions/${MIRROR_ID}/permissions/agy-wait/deny`],
            ['POST', `/api/sessions/${MIRROR_ID}/permission-mode`],
            ['POST', `/api/sessions/${MIRROR_ID}/model`],
            ['POST', `/api/sessions/${MIRROR_ID}/abort`],
            ['POST', `/api/sessions/${MIRROR_ID}/archive`],
            ['POST', `/api/sessions/${MIRROR_ID}/switch`],
            ['POST', `/api/sessions/${MIRROR_ID}/upload`],
            ['DELETE', `/api/sessions/${MIRROR_ID}`],
            ['PATCH', `/api/sessions/${MIRROR_ID}`],
            ['PUT', `/api/sessions/${MIRROR_ID}/read-state`],
        ]

        for (const [method, path] of mutatingRequests) {
            const res = await app.request(path, { method, body: '{}' })
            expect(res.status).toBe(403)
            expect(await res.json()).toEqual({
                error: WORKBENCH_READONLY_MIRROR_MESSAGE,
                code: WORKBENCH_READONLY_MIRROR_CODE,
            })
        }
    })

    it('rejects direct SyncEngine mutating calls for mirror session ids', async () => {
        const emptyReceiver = {}
        await expect(
            SyncEngine.prototype.sendMessage.call(emptyReceiver, MIRROR_ID, { text: 'hi' })
        ).rejects.toThrow(WORKBENCH_READONLY_MIRROR_MESSAGE)
        await expect(
            SyncEngine.prototype.approvePermission.call(emptyReceiver, MIRROR_ID, 'agy-wait')
        ).rejects.toThrow(WORKBENCH_READONLY_MIRROR_MESSAGE)
        await expect(
            SyncEngine.prototype.denyPermission.call(emptyReceiver, MIRROR_ID, 'agy-wait')
        ).rejects.toThrow(WORKBENCH_READONLY_MIRROR_MESSAGE)
        await expect(
            SyncEngine.prototype.applySessionConfig.call(emptyReceiver, MIRROR_ID, { permissionMode: 'default' })
        ).rejects.toThrow(WORKBENCH_READONLY_MIRROR_MESSAGE)
        await expect(
            SyncEngine.prototype.abortSession.call(emptyReceiver, MIRROR_ID)
        ).rejects.toThrow(WORKBENCH_READONLY_MIRROR_MESSAGE)
        await expect(
            SyncEngine.prototype.deleteSession.call(emptyReceiver, MIRROR_ID)
        ).rejects.toThrow(WORKBENCH_READONLY_MIRROR_MESSAGE)
        expect(() => SyncEngine.prototype.setSessionPinned.call(emptyReceiver, MIRROR_ID, true)).toThrow(
            WORKBENCH_READONLY_MIRROR_MESSAGE
        )
        expect(() => SyncEngine.prototype.setSessionPinMode.call(emptyReceiver, MIRROR_ID, 'global')).toThrow(
            WORKBENCH_READONLY_MIRROR_MESSAGE
        )
        expect(() =>
            SyncEngine.prototype.updateReadState.call(emptyReceiver, MIRROR_ID, 'default', {
                type: 'read',
                readRevision: 1,
                expectedVersion: 1,
            })
        ).toThrow(WORKBENCH_READONLY_MIRROR_MESSAGE)
        expect(() => SyncEngine.prototype.createScratchlistEntry.call(emptyReceiver, MIRROR_ID, 'draft')).toThrow(
            WORKBENCH_READONLY_MIRROR_MESSAGE
        )
        expect(() =>
            SyncEngine.prototype.updateScratchlistEntry.call(emptyReceiver, MIRROR_ID, 'e1', { text: 'edit' })
        ).toThrow(WORKBENCH_READONLY_MIRROR_MESSAGE)
        expect(() => SyncEngine.prototype.deleteScratchlistEntry.call(emptyReceiver, MIRROR_ID, 'e1')).toThrow(
            WORKBENCH_READONLY_MIRROR_MESSAGE
        )
    })

    it('rejects terminal socket creation and agent-terminal input for mirror sessions', () => {
        const handlers = new Map<string, (data: unknown) => void>()
        const emitted: Array<[string, unknown]> = []
        const forwarded: string[] = []
        const cli = { id: 'cli', data: { namespace: 'n' }, emit: (event: string) => forwarded.push(event) }
        const socket = {
            id: 'web',
            data: { namespace: 'n' },
            on: (event: string, fn: (data: unknown) => void) => handlers.set(event, fn),
            emit: (event: string, payload: unknown) => emitted.push([event, payload]),
            join: () => {},
            leave: () => {},
        }
        const registry = {
            get: () => ({ terminalId: 't', sessionId: MIRROR_ID, socketId: 'web', cliSocketId: 'cli' }),
            register: () => ({ terminalId: 't', sessionId: MIRROR_ID, socketId: 'web', cliSocketId: 'cli' }),
            markActivity: () => {},
            countForSocket: () => 0,
            countForSession: () => 0,
        }
        const deps = {
            io: {
                of: () => ({
                    sockets: new Map([['cli', cli]]),
                    adapter: { rooms: new Map([[`session:${MIRROR_ID}`, new Set(['cli'])]]) },
                }),
            },
            getSession: () => ({ active: true, namespace: 'n' }),
            terminalRegistry: registry,
            maxTerminalsPerSocket: 4,
            maxTerminalsPerSession: 4,
        }

        const prevNoShell = process.env.HAPI_WORKBENCH_NO_SHELL
        delete process.env.HAPI_WORKBENCH_NO_SHELL
        try {
            registerTerminalHandlers(
                socket as unknown as Parameters<typeof registerTerminalHandlers>[0],
                deps as unknown as Parameters<typeof registerTerminalHandlers>[1]
            )
            handlers.get('terminal:create')!({ sessionId: MIRROR_ID, terminalId: 't', cols: 80, rows: 24 })
            handlers.get('terminal:write')!({ terminalId: 't', data: 'dir\r' })
            handlers.get('agent-terminal:input')!({ sessionId: MIRROR_ID, data: 'y\r' })

            expect(forwarded).toEqual([])
            expect(emitted).toHaveLength(3)
            for (const [event, payload] of emitted) {
                expect(event).toBe('terminal:error')
                expect((payload as { message: string }).message).toBe(WORKBENCH_READONLY_MIRROR_MESSAGE)
            }
        } finally {
            if (prevNoShell === undefined) delete process.env.HAPI_WORKBENCH_NO_SHELL
            else process.env.HAPI_WORKBENCH_NO_SHELL = prevNoShell
        }
    })
})
