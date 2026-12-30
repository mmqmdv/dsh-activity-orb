/**
 * Pure session-event -> orb-state reducer shared by the host plugin and tests.
 *
 * Nothing in this module touches Cordis, the filesystem, timers, or child
 * processes. All event-driven timestamps come from the committed session log,
 * so replaying an existing session produces the same state as observing it
 * live.
 */

/** Ring buffer size of the activity feed. */
export const MAX_ROWS = 16

export const STATES = {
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

/** Friendly labels for tools known to this build; unknown tools show their own name. */
const TOOL_LABEL = {
  pwsh: { zh: '运行命令', en: 'Command' },
  bash: { zh: '运行命令', en: 'Command' },
  read: { zh: '读取文件', en: 'Read file' },
  write: { zh: '写入文件', en: 'Write file' },
  edit: { zh: '编辑文件', en: 'Edit file' },
  apply_patch: { zh: '修改文件', en: 'Patch files' },
  glob: { zh: '查找文件', en: 'Find files' },
  grep: { zh: '搜索内容', en: 'Search' },
  web_search: { zh: '联网搜索', en: 'Web search' },
  web_fetch: { zh: '抓取网页', en: 'Fetch page' },
  todo_write: { zh: '更新待办', en: 'Update todos' },
  ask_user_question: { zh: '询问用户', en: 'Ask user' },
  skill: { zh: '加载技能', en: 'Load skill' },
  present: { zh: '交付文件', en: 'Present' },
  read_image: { zh: '识别图片', en: 'Read image' },
  cua_run_code: { zh: '操作电脑', en: 'Computer use' },
  terminal_open: { zh: '打开终端', en: 'Open terminal' },
  terminal_send: { zh: '输入终端', en: 'Type in terminal' },
  terminal_read: { zh: '读取终端', en: 'Read terminal' },
  terminal_list: { zh: '终端列表', en: 'List terminals' },
  job_output: { zh: '读取任务', en: 'Read job' },
  job_list: { zh: '任务列表', en: 'List jobs' },
  job_kill: { zh: '终止任务', en: 'Stop job' },
  subagent: { zh: '委派子代理', en: 'Delegate' },
  subagent_fork: { zh: '分叉子代理', en: 'Fork subagent' },
  send_message: { zh: '发送消息', en: 'Send message' },
  schedule_create: { zh: '创建定时任务', en: 'Schedule task' },
  schedule_edit: { zh: '调整定时任务', en: 'Edit task' },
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

/**
 * DSH 0.4 pairs approval/asked and approval/decided by `id`. Older event
 * shapes used other names, so keep them only as fallbacks. `callId` is last:
 * approval/decided never carries it, so preferring it leaves approvals stuck.
 */
export function approvalId(data) {
  return data.id ?? data.approvalId ?? data.requestId ?? data.callId
}

export function turnEndKind(reason) {
  if (typeof reason === 'string' && reason.length > 0) return reason
  if (reason && typeof reason === 'object' && typeof reason.kind === 'string') return reason.kind
  return 'completed'
}

export function statusAfterTurn(reason) {
  switch (turnEndKind(reason)) {
    case 'completed':
      return 'done'
    case 'aborted':
    case 'interrupted':
    case 'forked':
      return 'idle'
    default:
      return 'error'
  }
}

export function subagentLabel(data) {
  if (!data || typeof data !== 'object') return ''
  const value = data.label ?? data.name ?? data.description ?? data.provider ?? data.kind ?? data.mode ?? ''
  return typeof value === 'string' ? value : ''
}

/** Subagent children run inside their own Sessions; the orb follows top-level sessions. */
export function isTrackedSession(session) {
  const header = session?.header ?? {}
  return header.origin !== 'subagent'
    && !(typeof header.delegationDepth === 'number' && header.delegationDepth > 0)
}

export function createTracker(session, now = Date.now()) {
  const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : ''
  const workspace = cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '' : ''
  return {
    id: String(session.id),
    workspace,
    title: '',
    fallbackTitle: '',
    status: 'idle',
    turn: 0,
    step: 0,
    tokens: 0,
    turnStartAt: 0,
    turnEndAt: 0,
    lastAt: now,
    rows: [],
    calls: new Map(),
    approvals: new Map(),
    compactions: [],
  }
}

function pushRow(tracker, entry) {
  tracker.rows.push(entry)
  if (tracker.rows.length > MAX_ROWS) tracker.rows.splice(0, tracker.rows.length - MAX_ROWS)
  return entry
}

function rowAt(kind, label, detail, at) {
  return {
    kind,
    label,
    detail,
    time: fmtClock(at),
    color: ROW_COLOR[kind] ?? ROW_COLOR.info,
    at,
  }
}

function popCompaction(tracker, id) {
  if (id != null) {
    const key = String(id)
    for (let index = tracker.compactions.length - 1; index >= 0; index--) {
      if (tracker.compactions[index].id === key) {
        return tracker.compactions.splice(index, 1)[0]
      }
    }
  }
  return tracker.compactions.pop()
}

function completeCompaction(tracker, data, T) {
  const entry = popCompaction(tracker, data.compactionId)
  const failed = data.error != null && data.error !== ''
  if (entry !== undefined) {
    tracker.status = failed ? 'error' : entry.priorStatus
    if (entry.row !== undefined) {
      if (failed) {
        entry.row.detail = clip(`${T('失败：', 'Failed: ')}${String(data.error)}`, 96)
        entry.row.color = ROW_COLOR.fail
      } else {
        entry.row.detail = T('完成', 'done')
      }
    }
    return
  }
  if (failed) {
    tracker.status = 'error'
    return
  }
  if (tracker.rows.length > 0) {
    for (let index = tracker.rows.length - 1; index >= 0; index--) {
      if (tracker.rows[index].kind === 'compact') {
        tracker.rows[index].detail = T('完成', 'done')
        break
      }
    }
  }
}

function turnEndRow(tracker, reason, spent, T) {
  const kind = turnEndKind(reason)
  const duration = fmtDur(spent)
  switch (kind) {
    case 'completed':
      return rowAt('done', T('已完成', 'Completed'), T(`用时 ${duration}`, `took ${duration}`), tracker.turnEndAt)
    case 'aborted':
      return rowAt('error', T('已中止', 'Aborted'), duration, tracker.turnEndAt)
    case 'interrupted':
      return rowAt('error', T('已中断', 'Interrupted'), duration, tracker.turnEndAt)
    case 'forked':
      return rowAt('info', T('已分叉', 'Forked'), duration, tracker.turnEndAt)
    case 'blocked':
      return rowAt('error', T('已阻止', 'Blocked'), duration, tracker.turnEndAt)
    case 'max-tokens':
      return rowAt('error', T('输出超限', 'Max tokens'), duration, tracker.turnEndAt)
    case 'error': {
      const message = reason && typeof reason === 'object' && reason.error && typeof reason.error.message === 'string'
        ? reason.error.message
        : 'Error'
      return rowAt('error', T('出错', 'Error'), clip(message, 96), tracker.turnEndAt)
    }
    default:
      return rowAt('error', T('出错', 'Error'), clip(String(kind), 96), tracker.turnEndAt)
  }
}

/**
 * Apply one committed Session event to a tracker in place.
 *
 * @param tracker mutable derived state from createTracker().
 * @param event committed SessionEvent envelope.
 * @param options language and opt-in detail collection.
 */
export function reduceEvent(tracker, event, { lang = 'zh', activityDetails = false } = {}) {
  const data = event.data ?? {}
  const T = (zh, en) => (lang === 'en' ? en : zh)
  const at = typeof event.time === 'number' ? event.time : tracker.lastAt
  tracker.lastAt = at

  // A tracker created mid-turn never saw its turn/start, so take the position
  // from whichever event carries it. `null` compaction turns are left alone.
  if (typeof data.turn === 'number') tracker.turn = data.turn
  if (typeof data.step === 'number') tracker.step = data.step

  switch (event.type) {
    case 'turn/start': {
      tracker.calls.clear()
      tracker.approvals.clear()
      tracker.compactions = []
      tracker.turn = data.turn ?? tracker.turn
      tracker.step = 0
      tracker.turnStartAt = at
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
        pushRow(tracker, rowAt('user', T('提问', 'Prompt'), clip(text, 110), at))
        if (tracker.fallbackTitle.length === 0) tracker.fallbackTitle = clip(text, 28)
      } else {
        const form = typeof source.form === 'string' ? source.form : ''
        let detail = kind
        if (form === 'notice' && typeof source.summary === 'string') {
          detail = `${kind} · ${clip(source.summary, 96)}`
        } else if (text.length > 0) {
          detail = `${kind} · ${clip(text, 96)}`
        }
        pushRow(tracker, rowAt('context', T('上下文注入', 'Context'), detail, at))
      }
      break
    }
    case 'assistant/message': {
      tracker.status = 'thinking'
      if (!activityDetails) break
      const message = data.message ?? {}
      const reasoning = reasoningOf(message.content)
      if (reasoning.length > 0) {
        pushRow(tracker, rowAt('think', T('思考', 'Thinking'), clip(reasoning, 110), at))
      }
      const text = textOf(message.content)
      if (text.length > 0) {
        pushRow(tracker, rowAt('reply', T('回复', 'Reply'), clip(text, 110), at))
      }
      const usage = data.usage
      if (usage && typeof usage === 'object') {
        const input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
        const output = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0
        const total = usage.totalTokens ?? usage.total ?? (input + output)
        if (typeof total === 'number') tracker.tokens += total
      }
      break
    }
    case 'tool/call': {
      const name = typeof data.name === 'string' ? data.name : 'tool'
      const waiting = name === 'ask_user_question'
      const entry = activityDetails
        ? pushRow(tracker, rowAt(waiting ? 'wait' : 'tool', TOOL_LABEL[name]?.[lang] ?? name, argSummary(data.arguments), at))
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
        const spent = Math.max(0, at - entry.at)
        entry.detail = `${entry.detail}${entry.detail ? ' · ' : ''}${failed ? '✕' : '✓'} ${fmtDur(spent)}`
        if (failed) entry.color = ROW_COLOR.fail
      }
      break
    }
    case 'approval/asked':
      if (activityDetails) {
        pushRow(tracker, rowAt('wait', T('等待授权', 'Approval'), clip(data.toolName ?? data.name ?? '', 96), at))
      }
      setPending(tracker.approvals, approvalId(data), true)
      tracker.status = 'thinking'
      break
    case 'approval/decided':
      takePending(tracker.approvals, approvalId(data))
      break
    case 'turn/end': {
      const reason = data.reason ?? 'completed'
      tracker.calls.clear()
      tracker.approvals.clear()
      tracker.compactions = []
      tracker.turnEndAt = at
      tracker.status = statusAfterTurn(reason)
      if (activityDetails) {
        const spent = tracker.turnStartAt > 0 ? Math.max(0, tracker.turnEndAt - tracker.turnStartAt) : 0
        pushRow(tracker, turnEndRow(tracker, reason, spent, T))
      }
      break
    }
    case 'session/title':
      if (activityDetails && typeof data.title === 'string' && data.title.length > 0) {
        tracker.title = data.title
      }
      break
    case 'compaction/start': {
      const row = activityDetails
        ? pushRow(tracker, rowAt('compact', T('压缩上下文', 'Compacting'), '', at))
        : undefined
      tracker.compactions.push({
        id: data.compactionId == null ? null : String(data.compactionId),
        priorStatus: tracker.status,
        row,
      })
      tracker.status = 'thinking'
      break
    }
    case 'compaction/end':
      completeCompaction(tracker, data, T)
      break
    case 'subagent/descriptor':
      if (activityDetails) {
        pushRow(tracker, rowAt('subagent', T('子代理', 'Subagent'), clip(subagentLabel(data), 96), at))
      }
      break
    default:
      break
  }
}

export function statusOf(tracker) {
  if (tracker === null || tracker === undefined) return 'idle'
  if (tracker.approvals.size > 0) return 'approval'
  for (const call of tracker.calls.values()) {
    if (call.waiting) return 'waiting'
  }
  if (tracker.calls.size > 0) return 'tool'
  return tracker.status in STATES ? tracker.status : 'idle'
}

function metaLine(tracker, T, now) {
  const parts = []
  if (tracker.workspace) parts.push(tracker.workspace)
  parts.push(T(`轮 ${tracker.turn} 步 ${tracker.step}`, `turn ${tracker.turn} · step ${tracker.step}`))
  const elapsed = tracker.turnEndAt > 0 && tracker.turnStartAt > 0
    ? tracker.turnEndAt - tracker.turnStartAt
    : tracker.turnStartAt > 0 ? Math.max(0, now - tracker.turnStartAt) : 0
  if (elapsed > 0) parts.push(fmtDur(elapsed))
  const tokens = fmtTokens(tracker.tokens)
  if (tokens.length > 0) parts.push(`${tokens} tok`)
  return parts.join(' · ')
}

export function buildSnapshot(tracker, { runId, lang = 'zh', activityDetails = false, now = Date.now() }) {
  const T = (zh, en) => (lang === 'en' ? en : zh)
  const status = statusOf(tracker)
  const state = STATES[status]
  const base = { v: 1, runId, art: state.art }
  if (!activityDetails) return base
  const title = tracker === null || tracker === undefined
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
    meta: tracker === null || tracker === undefined ? '' : metaLine(tracker, T, now),
    rows,
  }
}
