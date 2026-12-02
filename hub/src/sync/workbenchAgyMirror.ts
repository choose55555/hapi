import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { isAbsolute, join, parse, relative, resolve } from 'node:path'
import { HTTPException } from 'hono/http-exception'
import type { MiddlewareHandler } from 'hono'
import type { MessagesResponse } from '@hapi/protocol/apiTypes'
import type { DecryptedMessage, Session } from '@hapi/protocol/types'
import type { WebAppEnv } from '../web/middleware/auth'

export const AGY_MIRROR_SESSION_PREFIX = 'agy-mirror:'
export const WORKBENCH_READONLY_MIRROR_CODE = 'workbench_readonly_mirror'
export const WORKBENCH_READONLY_MIRROR_MESSAGE = '本机 Antigravity 一期只读镜像仅支持查看，不支持从手机发送消息、审批权限、改配置或控制终端。'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_STALE_THRESHOLD_MS = 10 * 60 * 1000
const DEFAULT_RUNNING_RECENCY_MS = 2 * 60 * 1000
const DEFAULT_MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024
const MAX_BOARD_JSON_BYTES = 256 * 1024
const MAX_VISIBLE_TEXT_CHARS = 8000
const MAX_FOLDED_DETAIL_CHARS = 3500
const MAX_USER_TEXT_CHARS = 4000

const ZONE_DISPLAY_NAMES: Record<string, string> = {
    common: '通用工作区',
    xutuan: '许疃项目',
    'tender-common': '标书工作区',
    qinan: '祁南项目',
    paner: '潘二项目',
}

const EXCLUDED_ROLE_TOKENS = ['dispatch', 'worker', 'review', 'duty', 'probe']
const WAITING_BOARD_STATES = new Set(['waiting', 'needs_user', 'waiting_input', 'pending', 'awaiting_user'])
const RUNNING_BOARD_STATES = new Set(['running', 'thinking', 'working', 'busy'])

const WAITING_TEXT_CUES = [
    '需要你：',
    '等你拍板',
    '请拍板',
    '请确认',
    '待你决定',
    '待你拍板',
    '请你确认',
]

const NOT_WAITING_TEXT_CUES = [
    '没有要你做的事',
]

export function isAgyMirrorSessionId(sessionId: string | null | undefined): boolean {
    return typeof sessionId === 'string' && sessionId.startsWith(AGY_MIRROR_SESSION_PREFIX)
}

export function extractAgyMirrorUuid(sessionId: string): string | null {
    if (!isAgyMirrorSessionId(sessionId)) return null
    const raw = sessionId.slice(AGY_MIRROR_SESSION_PREFIX.length)
    return UUID_PATTERN.test(raw) ? raw.toLowerCase() : null
}

export function assertNotAgyMirrorSession(sessionId: string | null | undefined): void {
    if (isAgyMirrorSessionId(sessionId)) {
        throw new HTTPException(403, {
            message: WORKBENCH_READONLY_MIRROR_MESSAGE,
            res: new Response(
                JSON.stringify({
                    error: WORKBENCH_READONLY_MIRROR_MESSAGE,
                    code: WORKBENCH_READONLY_MIRROR_CODE,
                }),
                {
                    status: 403,
                    headers: { 'content-type': 'application/json' },
                }
            ),
        })
    }
}

function extractSessionIdFromPath(path: string): string | null {
    const match = /\/sessions\/([^/]+)/.exec(path)
    if (!match) return null
    const raw = match[1]
    if (isAgyMirrorSessionId(raw)) return raw
    try {
        const decoded = decodeURIComponent(raw)
        return isAgyMirrorSessionId(decoded) ? decoded : null
    } catch {
        return null
    }
}

/**
 * Rejects every non-read-only HTTP method targeting a mirrored Antigravity session.
 * GET / HEAD remain allowed for viewing the session and its messages.
 */
export const workbenchAgyMirrorReadOnlyMiddleware: MiddlewareHandler<WebAppEnv> = async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
        const mirrorId = extractSessionIdFromPath(c.req.path)
        if (mirrorId) {
            assertNotAgyMirrorSession(mirrorId)
        }
    }
    await next()
}

const SENSITIVE_KEY_WORDS = new Set([
    'token',
    'secret',
    'password',
    'passwd',
    'passphrase',
    'authorization',
    'cookie',
    'apikey',
    'accesstoken',
    'refreshtoken',
    'authtoken',
    'sessiontoken',
    'clientsecret',
    'privatekey',
    'credential',
    'credentials',
])

const SENSITIVE_KEY_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['api', 'key'],
    ['private', 'key'],
    ['access', 'key'],
    ['secret', 'key'],
    ['auth', 'key'],
]

function decodeQuotedKeyEscapes(rawKey: string): string {
    let decoded = rawKey
    for (let pass = 0; pass < 2; pass += 1) {
        const next = decoded
            .replace(/\\\\/g, '\\')
            .replace(/\\(["'/])/g, '$1')
            .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (match, hex: string) => {
                const cp = Number.parseInt(hex, 16)
                return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match
            })
            .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
                String.fromCharCode(Number.parseInt(hex, 16))
            )
            .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) =>
                String.fromCharCode(Number.parseInt(hex, 16))
            )
        if (next === decoded) break
        decoded = next
    }
    return decoded
}

function splitIdentifierWords(key: string): string[] {
    return key
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
}

function isSensitiveWordList(words: string[]): boolean {
    for (let i = 0; i < words.length; i += 1) {
        if (SENSITIVE_KEY_WORDS.has(words[i])) return true
        if (i + 1 < words.length) {
            for (const [first, second] of SENSITIVE_KEY_PAIRS) {
                if (words[i] === first && words[i + 1] === second) return true
            }
        }
    }
    return false
}

function isSensitiveQuotedKey(rawKey: string): boolean {
    const decoded = decodeQuotedKeyEscapes(rawKey)
    return isSensitiveWordList(splitIdentifierWords(decoded))
}

function scanQuotedStringEnd(text: string, start: number, quote: '"' | "'"): number {
    let j = start + 1
    while (j < text.length) {
        const ch = text[j]
        if (ch === '\\') {
            j += 2
            continue
        }
        if (ch === quote) return j
        j += 1
    }
    return -1
}

function scanEscapedDoubleQuotedEnd(text: string, start: number): { end: number; reached: number } {
    let j = start + 2
    while (j < text.length) {
        const ch = text[j]
        if (ch === '\\') {
            let bs = 0
            while (j + bs < text.length && text[j + bs] === '\\') {
                bs += 1
            }
            if (j + bs < text.length && text[j + bs] === '"') {
                const mod = bs % 4
                if (mod === 1) return { end: j + bs, reached: j + bs }
                if (mod === 3) {
                    j += bs + 1
                    continue
                }
                return { end: -1, reached: j + bs }
            }
            j += bs
            continue
        }
        if (ch === '"') return { end: -1, reached: j }
        j += 1
    }
    return { end: -1, reached: text.length }
}

function skipWs(text: string, pos: number): number {
    let p = pos
    while (p < text.length) {
        const code = text.charCodeAt(p)
        if (code === 32 || code === 9 || code === 10 || code === 13) {
            p += 1
        } else {
            break
        }
    }
    return p
}

function tryRedactEmbeddedJsonString(rawToken: string, depth: number): string | null {
    if (depth >= 3) return null
    if (
        !rawToken.includes(':')
        && !rawToken.includes('=')
        && !rawToken.includes('\\u')
        && !rawToken.includes('PRIVATE KEY')
    ) {
        return null
    }
    try {
        const parsed = JSON.parse(rawToken)
        if (typeof parsed !== 'string') return null
        const redacted = redactMirrorSecretsDepth(parsed, depth + 1)
        if (redacted === parsed) return null
        return JSON.stringify(redacted)
    } catch {
        return null
    }
}

function redactQuotedKeyValues(text: string, depth: number): string {
    const out: string[] = []
    let i = 0
    let noDoubleQuote = false
    let noSingleQuote = false
    let escapedNoCloseUntil = -1

    while (i < text.length) {
        const ch = text[i]

        if ((ch === '"' && !noDoubleQuote) || (ch === "'" && !noSingleQuote)) {
            const quote = ch as '"' | "'"
            const endKey = scanQuotedStringEnd(text, i, quote)
            if (endKey === -1) {
                if (quote === '"') noDoubleQuote = true
                else noSingleQuote = true
                out.push(ch)
                i += 1
                continue
            }

            const afterKey = skipWs(text, endKey + 1)
            if (afterKey < text.length && text[afterKey] === ':') {
                const valStart = skipWs(text, afterKey + 1)
                if (valStart < text.length && text[valStart] === quote) {
                    const endVal = scanQuotedStringEnd(text, valStart, quote)
                    if (endVal !== -1) {
                        const rawKey = text.slice(i + 1, endKey)
                        if (isSensitiveQuotedKey(rawKey)) {
                            out.push(text.slice(i, valStart + 1), '[已脱敏]', quote)
                            i = endVal + 1
                            continue
                        }
                        if (quote === '"') {
                            const embedded = tryRedactEmbeddedJsonString(text.slice(valStart, endVal + 1), depth)
                            if (embedded !== null) {
                                out.push(text.slice(i, valStart), embedded)
                                i = endVal + 1
                                continue
                            }
                        }
                        out.push(text.slice(i, endVal + 1))
                        i = endVal + 1
                        continue
                    }
                }
            }

            if (quote === '"') {
                const embedded = tryRedactEmbeddedJsonString(text.slice(i, endKey + 1), depth)
                if (embedded !== null) {
                    out.push(embedded)
                    i = endKey + 1
                    continue
                }
            }
            out.push(text.slice(i, endKey + 1))
            i = endKey + 1
            continue
        }

        if (ch === '\\') {
            let bs = 0
            while (i + bs < text.length && text[i + bs] === '\\') {
                bs += 1
            }
            if (bs % 4 === 1 && i + bs < text.length && text[i + bs] === '"') {
                const startQuote = i + bs - 1
                if (startQuote >= escapedNoCloseUntil) {
                    const keyScan = scanEscapedDoubleQuotedEnd(text, startQuote)
                    if (keyScan.end !== -1) {
                        const endKey = keyScan.end
                        const afterKey = skipWs(text, endKey + 1)
                        if (afterKey < text.length && text[afterKey] === ':') {
                            const valStart = skipWs(text, afterKey + 1)
                            if (
                                valStart + 1 < text.length
                                && text[valStart] === '\\'
                                && text[valStart + 1] === '"'
                                && valStart >= escapedNoCloseUntil
                            ) {
                                const valScan = scanEscapedDoubleQuotedEnd(text, valStart)
                                if (valScan.end !== -1) {
                                    const endVal = valScan.end
                                    const rawKey = text.slice(startQuote + 2, endKey - 1)
                                    if (isSensitiveQuotedKey(rawKey)) {
                                        out.push(text.slice(i, valStart + 2), '[已脱敏]\\"')
                                        i = endVal + 1
                                        continue
                                    }
                                    out.push(text.slice(i, endVal + 1))
                                    i = endVal + 1
                                    continue
                                }
                                if (valScan.reached > escapedNoCloseUntil) {
                                    escapedNoCloseUntil = valScan.reached
                                }
                            }
                        }
                        out.push(text.slice(i, endKey + 1))
                        i = endKey + 1
                        continue
                    }
                    if (keyScan.reached > escapedNoCloseUntil) {
                        escapedNoCloseUntil = keyScan.reached
                    }
                }
            }
            if (
                bs % 2 === 1
                && i + bs < text.length
                && (text[i + bs] === '"' || text[i + bs] === "'")
            ) {
                out.push(text.slice(i, i + bs + 1))
                i += bs + 1
                continue
            }
            out.push(text.slice(i, i + bs))
            i += bs
            continue
        }

        out.push(ch)
        i += 1
    }

    return out.join('')
}

function redactMirrorSecretsDepth(text: string, depth: number): string {
    const quotedRedacted = redactQuotedKeyValues(text, depth)
    return quotedRedacted
        .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[已脱敏]')
        .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[已脱敏]')
        .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[已脱敏]')
        .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[已脱敏]')
        .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[已脱敏]')
        .replace(/\bxai-[A-Za-z0-9_-]{16,}\b/g, '[已脱敏]')
        .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[已脱敏]')
        .replace(
            /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token|authorization|cookie)\s*[:=]\s*)(["']?)[^\s"',;]{4,}\2/gi,
            '$1[已脱敏]'
        )
}

export function redactMirrorSecrets(text: string): string {
    return redactMirrorSecretsDepth(text, 0)
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
}

function asString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseTimestampMs(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value)
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Date.parse(value)
        if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    return null
}

function hasNoSymlinkAncestors(targetPath: string): boolean {
    const resolved = resolve(targetPath)
    const { root } = parse(resolved)
    const rel = relative(root, resolved)
    const parts = rel.split(/[\\/]+/).filter(Boolean)
    let cur = root
    for (let i = 0; i < parts.length; i += 1) {
        cur = join(cur, parts[i])
        try {
            const st = lstatSync(cur)
            if (st.isSymbolicLink()) return false
        } catch {
            return false
        }
    }
    return true
}

function isSafeNonSymlinkFile(filePath: string): boolean {
    try {
        if (!hasNoSymlinkAncestors(filePath)) return false
        const st = lstatSync(filePath)
        return !st.isSymbolicLink() && st.isFile()
    } catch {
        return false
    }
}

function isSafeNonSymlinkDir(dirPath: string): boolean {
    try {
        if (!hasNoSymlinkAncestors(dirPath)) return false
        const st = lstatSync(dirPath)
        return !st.isSymbolicLink() && st.isDirectory()
    } catch {
        return false
    }
}

function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
    const rel = relative(resolve(rootDir), resolve(candidatePath))
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function hasNoSymlinkBetween(rootDir: string, targetFile: string): boolean {
    const resolvedRoot = resolve(rootDir)
    const resolvedTarget = resolve(targetFile)
    if (!isPathInsideRoot(resolvedRoot, resolvedTarget)) return false
    if (!isSafeNonSymlinkDir(resolvedRoot)) return false
    const rel = relative(resolvedRoot, resolvedTarget)
    const parts = rel.split(/[\\/]+/).filter(Boolean)
    let cur = resolvedRoot
    for (let i = 0; i < parts.length; i += 1) {
        cur = join(cur, parts[i])
        try {
            const st = lstatSync(cur)
            if (st.isSymbolicLink()) return false
            if (i < parts.length - 1 && !st.isDirectory()) return false
            if (i === parts.length - 1 && !st.isFile()) return false
        } catch {
            return false
        }
    }
    return true
}

function readBoundedUtf8(filePath: string, maxBytes: number): { text: string; truncated: boolean; mtimeMs: number } | null {
    if (!isSafeNonSymlinkFile(filePath)) return null
    let fd: number | null = null
    try {
        const st = statSync(filePath)
        const size = st.size
        if (size <= 0) {
            return { text: '', truncated: false, mtimeMs: st.mtimeMs }
        }
        const readBytes = Math.min(size, maxBytes)
        const offset = size > maxBytes ? size - maxBytes : 0
        const buf = Buffer.allocUnsafe(readBytes)
        fd = openSync(filePath, 'r')
        const bytesRead = readSync(fd, buf, 0, readBytes, offset)
        let text = buf.subarray(0, bytesRead).toString('utf8')
        if (offset > 0) {
            const firstNewline = text.indexOf('\n')
            if (firstNewline >= 0) {
                text = text.slice(firstNewline + 1)
            }
        }
        return { text, truncated: offset > 0, mtimeMs: st.mtimeMs }
    } catch {
        return null
    } finally {
        if (fd !== null) {
            try {
                closeSync(fd)
            } catch {
                // ignore close errors
            }
        }
    }
}

function defaultIsPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        return code === 'EPERM'
    }
}

function truncateText(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text
    return `${text.slice(0, maxChars)}\n…（内容较长，已截断）`
}

function cleanUserInputText(raw: string): string {
    let text = raw
        .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '[上下文摘要已折叠]')
        .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
        .trim()
    if (!text) text = '（空消息）'
    return truncateText(redactMirrorSecrets(text), MAX_USER_TEXT_CHARS)
}

function cleanAssistantText(raw: string): string {
    return truncateText(redactMirrorSecrets(raw.trim()), MAX_VISIBLE_TEXT_CHARS)
}

type ToolCallSummary = {
    name: string
    status: string
    summary: string
}

type ParsedTranscript = {
    messages: DecryptedMessage[]
    lastUserMessageAt: number | undefined
    lastEventAt: number | null
    hasOpenAskQuestion: boolean
    hasRunningStep: boolean
    hasBackgroundRunningStep: boolean
    awaitingAssistantReply: boolean
    lastFinalAssistantText: string | null
    lastModel: string | null
    mtimeMs: number
}

function summarizeToolCall(rawCall: unknown): ToolCallSummary | null {
    const rec = asRecord(rawCall)
    if (!rec) return null
    const name = asString(rec.name) ?? asString(rec.tool) ?? asString(rec.type) ?? 'tool'
    const status = asString(rec.status) ?? 'DONE'
    const args = asRecord(rec.arguments) ?? asRecord(rec.args) ?? asRecord(rec.input)
    let hint = ''
    if (args) {
        const candidate = asString(args.toolSummary)
            ?? asString(args.Description)
            ?? asString(args.Path)
            ?? asString(args.path)
            ?? asString(args.CommandLine)
            ?? asString(args.command)
            ?? asString(args.query)
        if (candidate) {
            let cleaned = candidate
            if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
                try {
                    const unwrapped = JSON.parse(cleaned)
                    if (typeof unwrapped === 'string') cleaned = unwrapped
                } catch {
                    cleaned = cleaned.slice(1, -1)
                }
            }
            hint = redactMirrorSecrets(cleaned).replace(/\s+/g, ' ').slice(0, 80)
        }
    }
    return {
        name,
        status,
        summary: hint ? `${name}: ${hint}` : name,
    }
}

function buildToolOneLineSummary(toolCalls: readonly ToolCallSummary[]): string | null {
    if (toolCalls.length === 0) return null
    const uniqueNames: string[] = []
    for (const call of toolCalls) {
        if (!uniqueNames.includes(call.name)) uniqueNames.push(call.name)
    }
    const preview = uniqueNames.slice(0, 4).join('、')
    const more = uniqueNames.length > 4 ? ` 等 ${uniqueNames.length} 类` : ''
    return `> 工具动作（共 ${toolCalls.length} 步）：${preview}${more}（详情已折叠）`
}

export function parseAgyTranscriptJsonl(
    rawText: string,
    mtimeMs: number,
    sessionPrefix: string
): ParsedTranscript {
    const lines = rawText.split(/\r?\n/)
    type AgentSegment = {
        agentAt: number
        toolCalls: ToolCallSummary[]
        finalText: string | null
        errorTexts: string[]
        systemNotes: string[]
        hasOpenAskQuestion: boolean
        hasRunningStep: boolean
        hasBackgroundRunning: boolean
        model: string | null
    }

    type TurnAccumulator = {
        userText: string | null
        userAt: number
        segments: AgentSegment[]
        activeSegment: AgentSegment | null
    }

    const turns: TurnAccumulator[] = []
    let currentTurn: TurnAccumulator | null = null
    let lastTs = Math.max(1, Math.round(mtimeMs))
    let lastEventAt: number | null = null
    let lastModel: string | null = null

    const createSegment = (ts: number): AgentSegment => ({
        agentAt: ts,
        toolCalls: [],
        finalText: null,
        errorTexts: [],
        systemNotes: [],
        hasOpenAskQuestion: false,
        hasRunningStep: false,
        hasBackgroundRunning: false,
        model: null,
    })

    const ensureTurn = (ts: number): TurnAccumulator => {
        if (!currentTurn) {
            currentTurn = {
                userText: null,
                userAt: ts,
                segments: [],
                activeSegment: null,
            }
            turns.push(currentTurn)
        }
        return currentTurn
    }

    const ensureSegment = (turn: TurnAccumulator, ts: number): AgentSegment => {
        if (!turn.activeSegment) {
            turn.activeSegment = createSegment(ts)
            turn.segments.push(turn.activeSegment)
        }
        return turn.activeSegment
    }

    for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        let parsed: unknown
        try {
            parsed = JSON.parse(trimmed)
        } catch {
            continue
        }
        const entry = asRecord(parsed)
        if (!entry) continue

        const author = (asString(entry.source) ?? asString(entry.author) ?? asString(entry.role) ?? '').toUpperCase()
        const type = (asString(entry.type) ?? '').toUpperCase()
        const status = (asString(entry.status) ?? 'DONE').toUpperCase()
        const ts = parseTimestampMs(entry.timestamp ?? entry.created_at ?? entry.createdAt ?? entry.updated_at) ?? lastTs
        const monotonicTs = Math.max(lastTs, ts)
        lastTs = monotonicTs
        lastEventAt = monotonicTs

        const model = asString(entry.model)
        if (model) lastModel = model

        if (author === 'USER_EXPLICIT' || type === 'USER_INPUT' || author === 'USER') {
            const rawContent = asString(entry.content) ?? asString(entry.text) ?? ''
            currentTurn = {
                userText: cleanUserInputText(rawContent),
                userAt: monotonicTs,
                segments: [],
                activeSegment: null,
            }
            turns.push(currentTurn)
            continue
        }

        if (author === 'MODEL' || author === 'ASSISTANT') {
            const turn = ensureTurn(monotonicTs)
            const seg = ensureSegment(turn, monotonicTs)
            seg.agentAt = monotonicTs
            if (model) seg.model = model

            const toolCallsRaw = Array.isArray(entry.tool_calls) ? entry.tool_calls : []
            for (const rawCall of toolCallsRaw) {
                const summary = summarizeToolCall(rawCall)
                if (!summary) continue
                seg.toolCalls.push(summary)
                if (summary.name.toLowerCase().includes('ask_question')) {
                    if (status === 'RUNNING' || summary.status.toUpperCase() === 'RUNNING') {
                        seg.hasOpenAskQuestion = true
                    }
                }
            }

            const rawContent = asString(entry.content)
            if (status === 'ERROR') {
                if (rawContent) {
                    seg.errorTexts.push(redactMirrorSecrets(rawContent).slice(0, 600))
                }
                seg.hasRunningStep = false
            } else if (status === 'RUNNING') {
                seg.hasRunningStep = true
                if (rawContent && /background|daemon|watch/i.test(rawContent)) {
                    seg.hasBackgroundRunning = true
                }
            } else {
                // DONE
                if (type === 'PLANNER_RESPONSE' || type === '' || type === 'FINAL_RESPONSE') {
                    if (rawContent) {
                        seg.finalText = cleanAssistantText(rawContent)
                        seg.hasRunningStep = false
                        seg.hasOpenAskQuestion = false
                        // Close this reply segment so reactive wakeups render as their own clean bubble.
                        turn.activeSegment = null
                    } else if (toolCallsRaw.length > 0) {
                        seg.hasRunningStep = true
                    }
                } else if (rawContent) {
                    seg.systemNotes.push(`[${type}] ${redactMirrorSecrets(rawContent).slice(0, 240)}`)
                }
            }
            continue
        }

        if (author === 'SYSTEM' || author === 'SYSTEM_SDK') {
            if (type === 'CHECKPOINT' || type === 'SYSTEM_MESSAGE') continue
            const rawContent = asString(entry.content)
            if (rawContent && currentTurn?.activeSegment) {
                const note = redactMirrorSecrets(rawContent).replace(/\s+/g, ' ').slice(0, 200)
                if (note && !note.includes('constitution-fingerprint')) {
                    currentTurn.activeSegment.systemNotes.push(`[系统] ${note}`)
                }
            }
        }
    }

    const messages: DecryptedMessage[] = []
    let seq = 0
    let lastUserMessageAt: number | undefined

    for (let i = 0; i < turns.length; i += 1) {
        const turn = turns[i]
        if (turn.userText !== null) {
            seq += 1
            lastUserMessageAt = turn.userAt
            messages.push({
                id: `${sessionPrefix}:u:${seq}`,
                seq,
                localId: null,
                createdAt: turn.userAt,
                invokedAt: turn.userAt,
                scheduledAt: null,
                content: {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: turn.userText,
                    },
                },
            })
        }

        for (const seg of turn.segments) {
            const hasAgentActivity = seg.finalText !== null
                || seg.toolCalls.length > 0
                || seg.errorTexts.length > 0
                || seg.hasRunningStep
            if (!hasAgentActivity) continue

            const visibleParts: string[] = []
            const toolHeader = buildToolOneLineSummary(seg.toolCalls)
            if (toolHeader) visibleParts.push(toolHeader)

            if (seg.finalText !== null) {
                visibleParts.push(seg.finalText)
            } else if (seg.errorTexts.length > 0) {
                visibleParts.push(`执行出错：${seg.errorTexts[seg.errorTexts.length - 1]}`)
            } else if (seg.toolCalls.length > 0) {
                const lastTool = seg.toolCalls[seg.toolCalls.length - 1]
                visibleParts.push(`正在执行中（最近动作：${lastTool.summary}）`)
            } else {
                visibleParts.push('正在处理中…')
            }

            const foldedLines: string[] = []
            if (seg.toolCalls.length > 0) {
                foldedLines.push(`工具调用明细（${seg.toolCalls.length} 步）：`)
                for (let k = 0; k < Math.min(seg.toolCalls.length, 30); k += 1) {
                    const call = seg.toolCalls[k]
                    foldedLines.push(`${k + 1}. [${call.status}] ${call.summary}`)
                }
                if (seg.toolCalls.length > 30) {
                    foldedLines.push(`…其余 ${seg.toolCalls.length - 30} 步已省略`)
                }
            }
            if (seg.errorTexts.length > 0) {
                foldedLines.push('错误摘要：')
                for (const err of seg.errorTexts.slice(-3)) {
                    foldedLines.push(`- ${err}`)
                }
            }
            if (seg.systemNotes.length > 0) {
                foldedLines.push('过程提示：')
                for (const note of seg.systemNotes.slice(-5)) {
                    foldedLines.push(`- ${note}`)
                }
            }

            const contentBlocks: Array<{ type: 'text'; text: string } | { type: 'thinking'; thinking: string }> = []
            if (foldedLines.length > 0) {
                contentBlocks.push({
                    type: 'thinking',
                    thinking: redactMirrorSecrets(truncateText(foldedLines.join('\n'), MAX_FOLDED_DETAIL_CHARS)),
                })
            }
            contentBlocks.push({
                type: 'text',
                text: redactMirrorSecrets(visibleParts.join('\n\n')),
            })

            seq += 1
            const agentTs = Math.max(seg.agentAt, turn.userAt)
            messages.push({
                id: `${sessionPrefix}:a:${seq}`,
                seq,
                localId: null,
                createdAt: agentTs,
                invokedAt: null,
                scheduledAt: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            uuid: `${sessionPrefix}:a:${seq}`,
                            message: {
                                role: 'assistant',
                                content: contentBlocks,
                            },
                        },
                    },
                },
            })
        }
    }

    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null
    const lastSeg = lastTurn && lastTurn.segments.length > 0
        ? lastTurn.segments[lastTurn.segments.length - 1]
        : null
    const lastFinalAssistantText = lastSeg?.finalText ?? null
    const awaitingAssistantReply = Boolean(
        lastTurn
        && (
            (lastTurn.userText !== null && lastTurn.segments.length === 0)
            || (lastSeg !== null && lastSeg.finalText === null && lastSeg.errorTexts.length === 0)
        )
    )

    return {
        messages,
        lastUserMessageAt,
        lastEventAt,
        hasOpenAskQuestion: Boolean(lastSeg?.hasOpenAskQuestion),
        hasRunningStep: Boolean(lastSeg?.hasRunningStep),
        hasBackgroundRunningStep: Boolean(lastSeg?.hasBackgroundRunning),
        awaitingAssistantReply,
        lastFinalAssistantText,
        lastModel,
        mtimeMs,
    }
}

type DispatcherIdentity = {
    sessionIds: Set<string>
}

type WindowBoardRecord = {
    uuid: string
    windowLabel: string | null
    displayName: string | null
    zone: string | null
    cwd: string | null
    hostPid: number | null
    updatedAtMs: number
    startedAtMs: number
    boardState: string | null
    hasWatch: boolean
    closedCleanly: boolean
    machine: string | null
    model: string | null
}

export type WorkbenchAgyMirrorOptions = {
    enabled?: boolean
    windowBoardDir?: string
    dispatcherPath?: string
    brainDir?: string
    machineName?: string
    namespace?: string
    staleThresholdMs?: number
    runningRecencyMs?: number
    maxTranscriptBytes?: number
    isPidAlive?: (pid: number) => boolean
    now?: () => number
}

function defaultEnabled(options?: WorkbenchAgyMirrorOptions): boolean {
    if (typeof options?.enabled === 'boolean') return options.enabled
    const raw = process.env.HAPI_WORKBENCH_AGY_MIRROR_ENABLED?.trim().toLowerCase()
    if (raw === '0' || raw === 'false') return false
    if (raw === '1' || raw === 'true') return true
    if (options?.windowBoardDir || process.env.HAPI_WORKBENCH_AGY_MIRROR_WINDOW_BOARD_DIR) return true
    return process.platform === 'win32'
}

function hasDecisionCue(text: string | null): boolean {
    if (!text) return false
    for (const neg of NOT_WAITING_TEXT_CUES) {
        if (text.includes(neg)) return false
    }
    return WAITING_TEXT_CUES.some((cue) => text.includes(cue))
}

function isExcludedRole(value: string | null): boolean {
    if (!value) return false
    const lower = value.toLowerCase()
    return EXCLUDED_ROLE_TOKENS.some((token) => lower.includes(token))
}

export class WorkbenchAgyMirror {
    private readonly enabled: boolean
    private readonly windowBoardDir: string
    private readonly dispatcherPath: string
    private readonly brainDir: string
    private readonly machineName: string
    private readonly allowedNamespace: string
    private readonly staleThresholdMs: number
    private readonly runningRecencyMs: number
    private readonly maxTranscriptBytes: number
    private readonly isPidAlive: (pid: number) => boolean
    private readonly now: () => number

    constructor(options?: WorkbenchAgyMirrorOptions) {
        this.enabled = defaultEnabled(options)
        const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
        this.windowBoardDir = options?.windowBoardDir
            ?? process.env.HAPI_WORKBENCH_AGY_MIRROR_WINDOW_BOARD_DIR
            ?? join(localAppData, 'SeismicAIWorkbench', 'window-board')
        this.dispatcherPath = options?.dispatcherPath
            ?? process.env.HAPI_WORKBENCH_AGY_MIRROR_DISPATCHER_PATH
            ?? join(localAppData, 'SeismicAIWorkbench', 'dispatcher.json')
        this.brainDir = options?.brainDir
            ?? process.env.HAPI_WORKBENCH_AGY_MIRROR_BRAIN_DIR
            ?? join(homedir(), '.gemini', 'antigravity-cli', 'brain')
        this.machineName = options?.machineName
            ?? process.env.HAPI_WORKBENCH_AGY_MIRROR_MACHINE_NAME
            ?? process.env.COMPUTERNAME
            ?? hostname()
        this.allowedNamespace = (
            options?.namespace
            ?? process.env.HAPI_WORKBENCH_AGY_MIRROR_NAMESPACE
            ?? 'default'
        ).trim() || 'default'
        this.staleThresholdMs = options?.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS
        this.runningRecencyMs = options?.runningRecencyMs ?? DEFAULT_RUNNING_RECENCY_MS
        this.maxTranscriptBytes = options?.maxTranscriptBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES
        this.isPidAlive = options?.isPidAlive ?? defaultIsPidAlive
        this.now = options?.now ?? Date.now
    }

    getAllowedNamespace(): string {
        return this.allowedNamespace
    }

    isNamespaceAllowed(namespace: string): boolean {
        return namespace === this.allowedNamespace
    }

    private readDispatcherIdentity(): DispatcherIdentity {
        const sessionIds = new Set<string>()
        const raw = readBoundedUtf8(this.dispatcherPath, MAX_BOARD_JSON_BYTES)
        if (!raw || !raw.text.trim()) return { sessionIds }
        let parsed: unknown
        try {
            parsed = JSON.parse(raw.text)
        } catch {
            return { sessionIds }
        }
        const root = asRecord(parsed)
        if (!root) return { sessionIds }

        const acceptEntry = (entry: Record<string, unknown>) => {
            const tool = asString(entry.tool)?.toLowerCase()
            if (tool && tool !== 'antigravity') return
            const machine = asString(entry.machine)
            if (!machine || machine.toLowerCase() !== this.machineName.toLowerCase()) return
            const sid = asString(entry.session_id)
            if (sid && UUID_PATTERN.test(sid)) sessionIds.add(sid.toLowerCase())
        }

        acceptEntry(root)
        const windows = root.windows
        if (Array.isArray(windows)) {
            for (const item of windows) {
                const rec = asRecord(item)
                if (rec) acceptEntry(rec)
            }
        } else {
            const windowsObj = asRecord(windows)
            if (windowsObj) {
                for (const item of Object.values(windowsObj)) {
                    const rec = asRecord(item)
                    if (rec) acceptEntry(rec)
                }
            }
        }
        return { sessionIds }
    }

    private readBoardRecords(): WindowBoardRecord[] {
        if (!this.enabled) return []
        if (!isSafeNonSymlinkDir(this.windowBoardDir)) return []

        let entries: string[]
        try {
            entries = readdirSync(this.windowBoardDir)
        } catch {
            return []
        }

        const byUuid = new Map<string, WindowBoardRecord>()

        for (const name of entries) {
            if (!name.toLowerCase().endsWith('.json')) continue
            const filePath = join(this.windowBoardDir, name)
            const read = readBoundedUtf8(filePath, MAX_BOARD_JSON_BYTES)
            if (!read || !read.text.trim()) continue

            let parsed: unknown
            try {
                parsed = JSON.parse(read.text)
            } catch {
                continue
            }
            const rec = asRecord(parsed)
            if (!rec) continue

            const backend = asString(rec.backend)?.toLowerCase()
            if (backend !== 'antigravity') continue

            const mode = asString(rec.mode)?.toLowerCase()
            if (mode !== 'work') continue

            const launcherProfile = asString(rec.launcher_profile)?.toLowerCase()
            if (launcherProfile && launcherProfile !== 'work') continue

            const permissionMode = asString(rec.permission_mode)?.toLowerCase()
            if (permissionMode === 'plan') continue

            const recoveryRole = asString(rec.recovery_role)
            if (isExcludedRole(recoveryRole)) continue

            const windowLabel = asString(rec.window_label)
            if (windowLabel && isExcludedRole(windowLabel)) continue

            const machine = asString(rec.machine)
            if (!machine || machine.toLowerCase() !== this.machineName.toLowerCase()) continue

            const rawUuid = asString(rec.session_id)
                ?? asString(rec.native_session_id)
                ?? asString(rec.loaded_session_id)
            if (!rawUuid || !UUID_PATTERN.test(rawUuid)) continue
            const uuid = rawUuid.toLowerCase()

            const hostPidNum = asNumber(rec.host_pid)
            const hostPid = hostPidNum !== null && Number.isInteger(hostPidNum) && hostPidNum > 0
                ? hostPidNum
                : null

            const updatedAtMs = parseTimestampMs(rec.updated_at) ?? Math.round(read.mtimeMs)
            const startedAtMs = parseTimestampMs(rec.host_started_at ?? rec.started_at ?? rec.created_at) ?? updatedAtMs

            const candidate: WindowBoardRecord = {
                uuid,
                windowLabel,
                displayName: asString(rec.display_name),
                zone: asString(rec.zone),
                cwd: asString(rec.cwd) ?? asString(rec.workspace) ?? asString(rec.project_root),
                hostPid,
                updatedAtMs,
                startedAtMs,
                boardState: asString(rec.state)?.toLowerCase() ?? null,
                hasWatch: rec.has_watch === true,
                closedCleanly: rec.closed_cleanly === true,
                machine,
                model: asString(rec.model),
            }

            const existing = byUuid.get(uuid)
            if (!existing) {
                byUuid.set(uuid, candidate)
            } else {
                const existingAlive = existing.hostPid !== null && !existing.closedCleanly && this.isPidAlive(existing.hostPid)
                const candidateAlive = candidate.hostPid !== null && !candidate.closedCleanly && this.isPidAlive(candidate.hostPid)
                if ((candidateAlive && !existingAlive) || (candidateAlive === existingAlive && candidate.updatedAtMs >= existing.updatedAtMs)) {
                    byUuid.set(uuid, candidate)
                }
            }
        }

        return Array.from(byUuid.values())
    }

    private resolveTranscriptPath(uuid: string): string | null {
        if (!UUID_PATTERN.test(uuid)) return null
        const candidate = join(this.brainDir, uuid, '.system_generated', 'logs', 'transcript.jsonl')
        if (!existsSync(candidate)) return null
        if (!hasNoSymlinkBetween(this.brainDir, candidate)) return null
        return candidate
    }

    private loadTranscript(uuid: string): ParsedTranscript | null {
        const transcriptPath = this.resolveTranscriptPath(uuid)
        if (!transcriptPath) return null
        const read = readBoundedUtf8(transcriptPath, this.maxTranscriptBytes)
        if (!read) return null
        return parseAgyTranscriptJsonl(read.text, read.mtimeMs, `${AGY_MIRROR_SESSION_PREFIX}${uuid}`)
    }

    private resolveDisplayTitle(record: WindowBoardRecord, dispatcher: DispatcherIdentity): string {
        if (dispatcher.sessionIds.has(record.uuid)) {
            return '调度窗口'
        }
        if (record.displayName) return record.displayName
        const zoneKey = record.zone?.toLowerCase()
        if (zoneKey && ZONE_DISPLAY_NAMES[zoneKey]) {
            return ZONE_DISPLAY_NAMES[zoneKey]
        }
        return record.windowLabel ?? `Antigravity (${record.uuid.slice(0, 8)})`
    }

    private buildSession(
        record: WindowBoardRecord,
        namespace: string,
        dispatcher: DispatcherIdentity,
        transcript: ParsedTranscript | null
    ): Session {
        const nowMs = this.now()
        const sessionId = `${AGY_MIRROR_SESSION_PREFIX}${record.uuid}`
        const title = this.resolveDisplayTitle(record, dispatcher)
        const pidKnown = record.hostPid !== null
        const pidAlive = pidKnown && !record.closedCleanly ? this.isPidAlive(record.hostPid!) : false
        const transcriptReadable = transcript !== null
        const latestActivityMs = Math.max(
            record.updatedAtMs,
            transcript?.lastEventAt ?? 0,
            transcript?.mtimeMs ?? 0
        )
        const recencyAgeMs = Math.max(0, nowMs - latestActivityMs)

        let active = false
        let thinking = false
        let backgroundTaskCount = 0
        let lifecycleState = 'offline'
        let mirrorStatusNote: string | undefined
        let requests: NonNullable<Session['agentState']>['requests']

        if (record.closedCleanly || (pidKnown && !pidAlive)) {
            active = false
            thinking = false
            lifecycleState = 'offline'
            mirrorStatusNote = '已离线'
        } else if (!pidAlive || !transcriptReadable || recencyAgeMs > this.staleThresholdMs) {
            // Honest boundary: PID unconfirmed, transcript unreadable, or both board & transcript stale -> never fake idle.
            active = false
            thinking = false
            lifecycleState = 'stale'
            mirrorStatusNote = '状态不可确认（离线或过期）'
        } else {
            active = true
            lifecycleState = 'running'
            const isWaiting = Boolean(
                (record.boardState && WAITING_BOARD_STATES.has(record.boardState))
                || transcript.hasOpenAskQuestion
                || (!transcript.awaitingAssistantReply && hasDecisionCue(transcript.lastFinalAssistantText))
            )
            const isRunning = !isWaiting && Boolean(
                transcript.awaitingAssistantReply
                || (transcript.hasRunningStep && recencyAgeMs <= this.runningRecencyMs)
                || (record.boardState && RUNNING_BOARD_STATES.has(record.boardState) && recencyAgeMs <= this.runningRecencyMs)
            )
            const isBackground = !isWaiting && !isRunning && Boolean(
                record.hasWatch
                || record.boardState === 'background'
                || transcript.hasBackgroundRunningStep
            )

            if (isWaiting) {
                thinking = false
                requests = {
                    'agy-wait': {
                        tool: 'AskUserQuestion',
                        arguments: { reason: '等你拍板' },
                        createdAt: latestActivityMs,
                    },
                }
            } else if (isRunning) {
                thinking = true
            } else if (isBackground) {
                thinking = false
                backgroundTaskCount = 1
            } else {
                thinking = false
                lifecycleState = 'idle'
            }
        }

        const pathValue = record.cwd ?? (record.zone ? `workbench:${record.zone}` : 'Antigravity')
        const updatedAt = Math.max(record.startedAtMs, latestActivityMs)

        return {
            id: sessionId,
            namespace,
            seq: transcript?.messages.length ?? 0,
            createdAt: record.startedAtMs,
            updatedAt,
            active,
            activeAt: active ? updatedAt : 0,
            hasConversationContent: (transcript?.messages.length ?? 0) > 0,
            lastUserMessageAt: transcript?.lastUserMessageAt ?? record.startedAtMs,
            metadata: {
                path: pathValue,
                host: this.machineName,
                name: title,
                titleLocked: true,
                flavor: 'agy',
                agySessionId: record.uuid,
                machineId: `local-agy:${this.machineName}`,
                hostPid: record.hostPid ?? undefined,
                lifecycleState,
                readOnlyMirror: true,
                ...(mirrorStatusNote ? { mirrorStatusNote } : {}),
            },
            metadataVersion: 1,
            agentState: {
                controlledByUser: false,
                ...(requests ? { requests } : {}),
            },
            agentStateVersion: 1,
            thinking,
            thinkingAt: thinking ? updatedAt : 0,
            backgroundTaskCount,
            model: transcript?.lastModel ?? record.model ?? null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null,
        }
    }

    listSessions(namespace: string): Session[] {
        if (!this.enabled || !this.isNamespaceAllowed(namespace)) return []
        const records = this.readBoardRecords()
        if (records.length === 0) return []
        const dispatcher = this.readDispatcherIdentity()
        return records.map((record) => {
            const transcript = this.loadTranscript(record.uuid)
            return this.buildSession(record, namespace, dispatcher, transcript)
        })
    }

    getSession(sessionId: string, namespace: string): Session | undefined {
        if (!this.enabled || !this.isNamespaceAllowed(namespace)) return undefined
        const uuid = extractAgyMirrorUuid(sessionId)
        if (!uuid) return undefined
        const records = this.readBoardRecords()
        const match = records.find((r) => r.uuid === uuid)
        if (!match) return undefined
        const dispatcher = this.readDispatcherIdentity()
        const transcript = this.loadTranscript(uuid)
        return this.buildSession(match, namespace, dispatcher, transcript)
    }

    getMessagesPage(
        sessionId: string,
        options: {
            limit: number
            before?: { at: number; seq: number } | null
            after?: { at: number; seq: number } | null
            until?: { at: number; seq: number } | null
            epoch?: number | null
        }
    ): MessagesResponse {
        const limit = Math.min(200, Math.max(1, Math.floor(options.limit || 50)))
        const uuid = extractAgyMirrorUuid(sessionId)
        const transcript = this.enabled && uuid ? this.loadTranscript(uuid) : null
        const all = transcript?.messages ?? []
        const head = all.length > 0 ? all[all.length - 1] : null

        const comparePos = (msg: DecryptedMessage, cursor: { at: number; seq: number }): number => {
            if (msg.createdAt !== cursor.at) return msg.createdAt - cursor.at
            return (msg.seq ?? 0) - cursor.seq
        }

        let direction: 'latest' | 'before' | 'after' = 'latest'
        let slice: DecryptedMessage[] = []
        let hasMore = false

        if (options.before) {
            direction = 'before'
            const older = all.filter((m) => comparePos(m, options.before!) < 0)
            hasMore = older.length > limit
            slice = hasMore ? older.slice(older.length - limit) : older
        } else if (options.after) {
            direction = 'after'
            let newer = all.filter((m) => comparePos(m, options.after!) > 0)
            if (options.until) {
                newer = newer.filter((m) => comparePos(m, options.until!) <= 0)
            }
            hasMore = newer.length > limit
            slice = hasMore ? newer.slice(0, limit) : newer
        } else {
            direction = 'latest'
            hasMore = all.length > limit
            slice = hasMore ? all.slice(all.length - limit) : all
        }

        const first = slice.length > 0 ? slice[0] : null
        const last = slice.length > 0 ? slice[slice.length - 1] : null

        return {
            messages: slice,
            page: {
                direction,
                limit,
                epoch: 1,
                reset: false,
                nextBeforeSeq: first ? (first.seq ?? null) : null,
                nextBeforeAt: first ? first.createdAt : null,
                nextAfterSeq: last ? (last.seq ?? null) : null,
                nextAfterAt: last ? last.createdAt : null,
                snapshotHeadSeq: head ? (head.seq ?? null) : null,
                snapshotHeadAt: head ? head.createdAt : null,
                hasMore,
            },
        }
    }
}
