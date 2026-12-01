/**
 * dsh-activity-orb — host half.
 *
 * Subscribes to the session log feed, derives a compact "what is the agent doing
 * right now" snapshot for the most recently active session, writes it to a small
 * JSON file, and keeps a native desktop orb (`native/orb.ps1`) alive as the
 * always-on-top viewer.
 *
 * The renderer never talks to DSH: it only reads `state.json` and draws it.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The session store is the only hard dependency; the title service is read
// through ctx.get() so this plugin also activates in profiles that omit it.
export const inject = ['sessions']

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
const ORB_SCRIPT = join(PKG_DIR, 'native', 'orb.ps1')
const POWERSHELL = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
)

/** Ring buffer size of the activity feed. */
const MAX_ROWS = 16
/** Coalesced write delay after an event. */
const FLUSH_MS = 60
/** Retry failed writes and refresh the opt-in elapsed time. */
const HEARTBEAT_MS = 1000

const STATES = {
  thinking: { zh: '思考中', en: 'Thinking', art: 'think', accent: '#8FB0FF' },
  tool: { zh: '运行命令', en: 'Running', art: 'running', accent: '#5EEAD4' },
  waiting: { zh: '等你回答', en: 'Your answer', art: 'wait', accent: '#FB923C' },
  approval: { zh: '等你授权', en: 'Approval', art: 'wait', accent: '#FB923C' },
  done: { zh: '本轮完成', en: 'Turn done', art: 'done', accent: '#4ADE80' },
  error: { zh: '出错', en: 'Error', art: 'error', accent: '#F87171' },
  idle: { zh: '空闲', en: 'Idle', art: 'idle', accent: '#94A3B8' },
}

const ROW_COLOR = {
  think: '#8FB0FF',
  reply: '#A5B4FC',
  tool: '#5EEAD4',
  fail: '#F87171',
  context: '#C084FC',
  user: '#FBBF24',
  done: '#4ADE80',
  error: '#F87171',
  wait: '#FB923C',
  compact: '#60A5FA',
  subagent: '#F472B6',
  info: '#94A3B8',
}

/** Friendly labels for the tools this build knows; unknown tools show their own name. */
const TOOL_LABEL = {
  pwsh: { zh: '运行命令', en: 'Command' },
  bash: { zh: '运行命令', en: 'Command' },
  read: { zh: '读取文件', en: 'Read file' },
  write: { zh: '写入文件', en: 'Write file' },
  edit: { zh: '编辑文件', en: 'Edit file' },
  glob: { zh: '查找文件', en: 'Find files' },
  grep: { zh: '搜索内容', en: 'Search' },
  web_search: { zh: '联网搜索', en: 'Web search' },
  web_fetch: { zh: '抓取网页', en: 'Fetch page' },
  todo_write: { zh: '更新待办', en: 'Update todos' },
  ask_user_question: { zh: '询问用户', en: 'Ask user' },
  skill: { zh: '加载技能', en: 'Load skill' },
  present: { zh: '交付文件', en: 'Present' },
  generate_image: { zh: '生成图片', en: 'Generate image' },
  edit_image: { zh: '编辑图片', en: 'Edit image' },
  vision: { zh: '识别图片', en: 'Read image' },
}

/** Argument keys worth surfacing as the one-line detail, in priority order. */
const ARG_KEYS = ['description', 'command', 'query', 'path', 'file_path', 'pattern', 'url', 'prompt', 'text']

function fmtDur(ms) {
  const value = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (value < 1000) return `${Math.round(value)}ms`
  const seconds = value / 1000
  if (seconds < 60) return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`
}

function fmtTokens(count) {
  if (!Number.isFinite(count) || count <= 0) return ''
  if (count < 1000) return String(count)
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`
  return `${(count / 1_000_000).toFixed(1)}M`
}

function fmtClock(time) {
  const date = new Date(time)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function clip(text, limit) {
  if (typeof text !== 'string') return ''
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length <= limit ? oneLine : `${oneLine.slice(0, limit - 1)}…`
}

/** Concatenate the text blocks of a message, in order. */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** First reasoning block of an assistant message, if it produced one. */
function reasoningOf(content) {
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
      return block.text
    }
  }
  return ''
}

function argSummary(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      for (const key of ARG_KEYS) {
        if (typeof parsed[key] === 'string' && parsed[key].length > 0) return clip(parsed[key], 96)
      }
    }
  } catch {
    /* raw arguments are not required to be valid JSON yet */
  }
  return clip(raw, 96)
}

function writeAtomic(file, text) {
  const temp = `${file}.tmp`
  writeFileSync(temp, text, 'utf8')
  renameSync(temp, file)
}

function setPending(pending, id, value) {
  pending.set(id == null ? Symbol() : String(id), value)
}

function takePending(pending, id) {
  let key = id == null ? undefined : String(id)
  if (!pending.has(key) && pending.size === 1) {
    const onlyKey = pending.keys().next().value
    if (key === undefined || typeof onlyKey === 'symbol') key = onlyKey
  }
  const value = pending.get(key)
  pending.delete(key)
  return value
}

function approvalId(data) {
  return data.approvalId ?? data.requestId ?? data.callId ?? data.id
}

function statusOf(tracker) {
  if (tracker === null) return 'idle'
  if (tracker.approvals.size > 0) return 'approval'
  for (const call of tracker.calls.values()) {
    if (call.waiting) return 'waiting'
  }
  if (tracker.calls.size > 0) return 'tool'
  return tracker.status
}

/**
 * @param ctx - plugin context.
 * @param config - row config from `cordis.patch.yml`.
 */
export function apply(ctx, config = {}) {
  const lang = config.lang === 'en' ? 'en' : 'zh'
  const T = (zh, en) => (lang === 'en' ? en : zh)
  const activityDetails = config.activityDetails === true
  const stateDir = resolve(config.stateDir
    || join(process.env.LOCALAPPDATA || tmpdir(), 'dsh-activity-orb'))
  const runId = randomUUID()
  const runDir = join(stateDir, `run-${runId}`)
  const statePath = join(runDir, 'state.json')
  const runnerPath = join(runDir, 'runner.json')
  const windowPath = join(stateDir, 'window.json')

  /** @type {Map<string, ReturnType<typeof createTracker>>} */
  const trackers = new Map()
  let focusId = null
  let lastPayload
  let lastArt
  let flushTimer = null
  let retry = false
  let companionStarted = false
  let child = null
  let disposed = false

  function createTracker(session) {
    const cwd = activityDetails && typeof session?.header?.cwd === 'string' ? session.header.cwd : ''
    return {
      id: String(session.id),
      workspace: cwd ? basename(cwd) : '',
      title: '',
      fallbackTitle: '',
      status: 'idle',
      turn: 0,
      step: 0,
      tokens: 0,
      turnStartAt: 0,
      turnEndAt: 0,
      lastAt: Date.now(),
      rows: [],
      calls: new Map(),
      approvals: new Map(),
    }
  }

  function trackerFor(session) {
    const id = String(session.id)
    let tracker = trackers.get(id)
    if (tracker === undefined) {
      tracker = createTracker(session)
      trackers.set(id, tracker)
      if (activityDetails) seedTitle(tracker, session)
    }
    return tracker
  }

  function seedTitle(tracker, session) {
    try {
      const title = ctx.get('sessionTitle')?.get?.(session)?.title
      if (typeof title === 'string' && title.length > 0) tracker.title = title
    } catch {
      /* the title service is optional; a missing title only affects the header line */
    }
  }

  function row(kind, label, detail) {
    const at = Date.now()
    return { kind, label, detail, time: fmtClock(at), color: ROW_COLOR[kind] ?? ROW_COLOR.info, at }
  }

  function pushRow(tracker, entry) {
    tracker.rows.push(entry)
    if (tracker.rows.length > MAX_ROWS) tracker.rows.splice(0, tracker.rows.length - MAX_ROWS)
    return entry
  }

  function handleEvent(tracker, event) {
    const data = event.data ?? {}
    tracker.lastAt = typeof event.time === 'number' ? event.time : Date.now()
    // A tracker created mid-turn never saw its turn/start, so take the position
    // from whichever event carries it.
    if (typeof data.turn === 'number') tracker.turn = data.turn
    if (typeof data.step === 'number') tracker.step = data.step

    switch (event.type) {
      case 'turn/start': {
        tracker.calls.clear()
        tracker.approvals.clear()
        tracker.turn = data.turn ?? tracker.turn
        tracker.step = 0
        tracker.turnStartAt = tracker.lastAt
        tracker.turnEndAt = 0
        tracker.status = 'thinking'
        break
      }
      case 'step/start': {
        tracker.step = data.step ?? tracker.step
        if (tracker.status === 'idle' || tracker.status === 'done' || tracker.status === 'error') {
          tracker.status = 'thinking'
        }
        break
      }
      case 'step/end':
        break
      case 'user/message': {
        tracker.status = 'thinking'
        if (!activityDetails) break
        const source = data.source && typeof data.source === 'object' ? data.source : {}
        const kind = typeof source.kind === 'string' ? source.kind : 'user'
        const text = textOf(data.content)
        if (kind === 'user') {
          pushRow(tracker, row('user', T('提问', 'Prompt'), clip(text, 110)))
          if (tracker.fallbackTitle.length === 0) tracker.fallbackTitle = clip(text, 28)
        } else {
          const form = typeof source.form === 'string' ? source.form : ''
          let detail = kind
          if (form === 'notice' && typeof source.summary === 'string') {
            detail = `${kind} · ${clip(source.summary, 96)}`
          } else if (text.length > 0) {
            detail = `${kind} · ${clip(text, 96)}`
          }
          pushRow(tracker, row('context', T('上下文注入', 'Context'), detail))
        }
        break
      }
      case 'assistant/message': {
        tracker.status = 'thinking'
        if (!activityDetails) break
        const message = data.message ?? {}
        const reasoning = reasoningOf(message.content)
        if (reasoning.length > 0) {
          pushRow(tracker, row('think', T('思考', 'Thinking'), clip(reasoning, 110)))
        }
        const text = textOf(message.content)
        if (text.length > 0) {
          pushRow(tracker, row('reply', T('回复', 'Reply'), clip(text, 110)))
        }
        const usage = data.usage
        if (usage && typeof usage === 'object') {
          const total = usage.totalTokens ?? usage.total
          if (typeof total === 'number') tracker.tokens += total
        }
        break
      }
      case 'tool/call': {
        const name = typeof data.name === 'string' ? data.name : 'tool'
        const waiting = name === 'ask_user_question'
        const entry = activityDetails
          ? pushRow(tracker, row(waiting ? 'wait' : 'tool', TOOL_LABEL[name]?.[lang] ?? name, argSummary(data.arguments)))
          : undefined
        setPending(tracker.calls, data.callId, { waiting, entry })
        tracker.status = 'thinking'
        break
      }
      case 'tool/result': {
        const callId = data.message?.source?.callId ?? data.callId
        const entry = takePending(tracker.calls, callId)?.entry
        if (entry !== undefined) {
          const failed = data.message?.isError === true || data.error != null
          const spent = Date.now() - entry.at
          entry.detail = `${entry.detail}${entry.detail ? ' · ' : ''}${failed ? '✕' : '✓'} ${fmtDur(spent)}`
          if (failed) entry.color = ROW_COLOR.fail
        }
        break
      }
      case 'approval/asked':
        if (activityDetails) {
          pushRow(tracker, row('wait', T('等待授权', 'Approval'), clip(data.toolName ?? data.name ?? '', 96)))
        }
        setPending(tracker.approvals, approvalId(data), true)
        tracker.status = 'thinking'
        break
      case 'approval/decided':
        takePending(tracker.approvals, approvalId(data))
        break
      case 'turn/end': {
        const reason = typeof data.reason === 'object' && data.reason !== null
          ? data.reason.kind
          : data.reason ?? 'completed'
        tracker.calls.clear()
        tracker.approvals.clear()
        tracker.turnEndAt = Date.now()
        if (reason === 'completed') {
          tracker.status = 'done'
        } else if (reason === 'aborted') {
          tracker.status = 'idle'
        } else {
          tracker.status = 'error'
        }
        if (!activityDetails) break
        const spent = tracker.turnStartAt > 0 ? tracker.turnEndAt - tracker.turnStartAt : 0
        if (reason === 'completed') {
          const duration = fmtDur(spent)
          pushRow(tracker, row('done', T('已完成', 'Completed'), T(`用时 ${duration}`, `took ${duration}`)))
        } else if (reason === 'aborted') {
          pushRow(tracker, row('error', T('已中止', 'Aborted'), fmtDur(spent)))
        } else {
          pushRow(tracker, row('error', T('出错', 'Error'), clip(String(reason), 96)))
        }
        break
      }
      case 'session/title':
        if (activityDetails && typeof data.title === 'string' && data.title.length > 0) {
          tracker.title = data.title
        }
        break
      case 'compaction/start':
        if (activityDetails) pushRow(tracker, row('compact', T('压缩上下文', 'Compacting'), ''))
        tracker.status = 'thinking'
        break
      case 'subagent/descriptor': {
        if (!activityDetails) break
        const name = data.name ?? data.description ?? data.kind ?? ''
        pushRow(tracker, row('subagent', T('子代理', 'Subagent'), clip(String(name), 96)))
        break
      }
      case 'compaction/end': {
        if (!activityDetails) break
        const entry = tracker.rows.findLast?.((item) => item.kind === 'compact')
        if (entry !== undefined) entry.detail = T('完成', 'done')
        break
      }
      default:
        break
    }
  }

  function focusTracker() {
    if (focusId !== null) {
      const tracker = trackers.get(focusId)
      if (tracker !== undefined) return tracker
    }
    let newest = null
    for (const tracker of trackers.values()) {
      if (newest === null || tracker.lastAt > newest.lastAt) newest = tracker
    }
    return newest
  }

  function metaLine(tracker) {
    const parts = []
    if (tracker.workspace) parts.push(tracker.workspace)
    parts.push(T(`轮 ${tracker.turn} 步 ${tracker.step}`, `turn ${tracker.turn} · step ${tracker.step}`))
    const elapsed = tracker.turnEndAt > 0 && tracker.turnStartAt > 0
      ? tracker.turnEndAt - tracker.turnStartAt
      : tracker.turnStartAt > 0 ? Date.now() - tracker.turnStartAt : 0
    if (elapsed > 0) parts.push(fmtDur(elapsed))
    const tokens = fmtTokens(tracker.tokens)
    if (tokens.length > 0) parts.push(`${tokens} tok`)
    return parts.join(' · ')
  }

  function buildState(tracker) {
    const status = statusOf(tracker)
    const state = STATES[status]
    const base = { v: 1, runId, art: state.art }
    if (!activityDetails) return base
    const title = tracker === null
      ? T('等待会话', 'Waiting for a session')
      : tracker.title || tracker.fallbackTitle || T('未命名会话', 'Untitled session')
    const rows = tracker?.rows.map(({ label, detail, time, color }) => ({ label, detail, time, color })).reverse() ?? []
    return {
      ...base,
      online: true,
      status,
      statusText: state[lang],
      accent: state.accent,
      title: clip(title, 40),
      meta: tracker === null ? '' : metaLine(tracker),
      rows,
    }
  }

  function flush() {
    cancelFlush()
    if (disposed) return
    try {
      const state = buildState(focusTracker())
      const payload = JSON.stringify(state)
      if (payload !== lastPayload) {
        if (lastPayload === undefined) mkdirSync(runDir, { recursive: true })
        writeAtomic(statePath, JSON.stringify({ ...state, ts: Date.now() }))
        lastPayload = payload
        lastArt = state.art
      }
      startCompanion()
      retry = false
    } catch {
      /* a transient write failure only delays the next heartbeat */
      retry = true
    }
  }

  function cancelFlush() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  /**
   * Coalesce opt-in row updates while writing a new face immediately.
   */
  function scheduleFlush() {
    if (disposed) return
    const art = STATES[statusOf(focusTracker())].art
    if (art !== lastArt) {
      flush()
      return
    }
    if (!activityDetails || flushTimer !== null) return
    flushTimer = setTimeout(flush, FLUSH_MS)
    flushTimer.unref?.()
  }

  function startCompanion() {
    if (companionStarted) return
    if (process.platform !== 'win32' || !existsSync(ORB_SCRIPT) || !existsSync(POWERSHELL)) {
      companionStarted = true
      return
    }
    writeAtomic(runnerPath, JSON.stringify({ runId, pid: process.pid }))
    companionStarted = true
    let logFd
    try {
      logFd = openSync(join(stateDir, 'orb.log'), 'a')
    } catch {
      /* missing log access should not prevent the UI from opening */
    }
    try {
      child = spawn(
        POWERSHELL,
        [
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-ExecutionPolicy', 'Bypass',
          '-File', ORB_SCRIPT,
          '-StatePath', statePath,
          '-RunnerPath', runnerPath,
          '-WindowPath', windowPath,
          '-RunId', runId,
        ],
        { windowsHide: true, stdio: ['ignore', 'ignore', logFd ?? 'ignore'] },
      )
      child.on('error', () => { child = null })
      child.on('exit', () => { child = null })
    } catch {
      child = null
    } finally {
      if (logFd !== undefined) closeSync(logFd)
    }
  }

  ctx.on('session/created', (session) => {
    try {
      const tracker = trackerFor(session)
      focusId = tracker.id
      scheduleFlush()
    } catch {
      /* a malformed session must never break the feed */
    }
  })

  ctx.on('session/event', (session, event) => {
    try {
      const tracker = trackerFor(session)
      focusId = tracker.id
      handleEvent(tracker, event)
      scheduleFlush()
    } catch {
      /* an unexpected payload must never break the feed */
    }
  })

  ctx.on('session/disposed', (session) => {
    const id = String(session.id)
    trackers.delete(id)
    if (focusId === id) focusId = null
    scheduleFlush()
  })

  // Seed trackers for sessions that already exist when the plugin loads.
  try {
    for (const session of ctx.sessions.list()) trackerFor(session)
  } catch {
    /* the store is always present, but never assume during early boot */
  }

  const heartbeat = setInterval(() => {
    if (retry || activityDetails) flush()
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  ctx.effect(() => () => {
    disposed = true
    clearInterval(heartbeat)
    cancelFlush()
    if (child !== null) {
      try {
        child.kill()
      } catch {
        /* the orb may have exited on its own */
      }
      child = null
    }
    for (const path of [runnerPath, statePath, `${runnerPath}.tmp`, `${statePath}.tmp`]) {
      try {
        unlinkSync(path)
      } catch {
        /* a failed startup may not have created every file */
      }
    }
    try {
      rmdirSync(runDir)
    } catch {
      /* this run's directory may already be gone */
    }
  })

  flush()
}
