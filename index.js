/**
 * dsh-activity-orb — host half.
 *
 * Subscribes to the session log feed, derives a compact "what is the agent doing
 * right now" snapshot for the most recently active top-level session, writes it
 * to a small JSON file, and keeps a native desktop orb (`native/orb.ps1`) alive
 * as the always-on-top viewer. The reducer and snapshot builder live in
 * `src/state.js` so they can be tested without Cordis or a desktop window.
 *
 * The renderer never talks to DSH: it only reads `state.json` and draws it.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  STATES,
  buildSnapshot,
  createTracker,
  isTrackedSession,
  reduceEvent,
  statusOf,
} from './src/state.js'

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

/** Coalesced write delay after an event. */
const FLUSH_MS = 60
/** Retry failed writes and refresh the opt-in elapsed time. */
const HEARTBEAT_MS = 1000

function writeAtomic(file, text) {
  const temp = `${file}.tmp`
  writeFileSync(temp, text, 'utf8')
  renameSync(temp, file)
}

/**
 * @param ctx - plugin context.
 * @param config - row config from `cordis.patch.yml`.
 */
export function apply(ctx, config = {}) {
  const lang = config.lang === 'en' ? 'en' : 'zh'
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

  function seedTitle(tracker, session) {
    try {
      const title = ctx.get('sessionTitle')?.get?.(session)?.title
      if (typeof title === 'string' && title.length > 0) tracker.title = title
    } catch {
      /* the title service is optional; a missing title only affects the header line */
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

  function flush() {
    cancelFlush()
    if (disposed) return
    try {
      const state = buildSnapshot(focusTracker(), { runId, lang, activityDetails })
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
    if (process.env.DSH_ORB_DISABLE_UI === '1'
      || process.platform !== 'win32'
      || !existsSync(ORB_SCRIPT)
      || !existsSync(POWERSHELL)) {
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
          '-Lang', lang,
          '-ExePath', process.execPath,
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
      if (!isTrackedSession(session)) return
      const tracker = trackerFor(session)
      focusId = tracker.id
      scheduleFlush()
    } catch {
      /* a malformed session must never break the feed */
    }
  })

  ctx.on('session/event', (session, event) => {
    try {
      if (!isTrackedSession(session)) return
      const tracker = trackerFor(session)
      focusId = tracker.id
      reduceEvent(tracker, event, { lang, activityDetails })
      scheduleFlush()
    } catch {
      /* an unexpected payload must never break the feed */
    }
  })

  ctx.on('session/disposed', (session) => {
    const id = String(session.id)
    const removed = trackers.delete(id)
    if (focusId === id) focusId = null
    if (removed) scheduleFlush()
  })

  // Seed trackers for top-level sessions that already exist when the plugin
  // loads. Replaying their committed log restores an in-flight turn (and the
  // opt-in feed) instead of showing an empty or idle orb until the next event.
  try {
    for (const session of ctx.sessions.list()) {
      if (!isTrackedSession(session)) continue
      const tracker = trackerFor(session)
      try {
        if (typeof session.snapshotEvents === 'function') {
          for (const event of session.snapshotEvents()) {
            reduceEvent(tracker, event, { lang, activityDetails })
          }
        }
      } catch {
        /* keep the tracker seeded from the session even if old log replay fails */
      }
    }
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
