import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_ROWS,
  approvalId,
  buildSnapshot,
  createTracker,
  isTrackedSession,
  reduceEvent,
  statusAfterTurn,
  statusOf,
  subagentLabel,
  turnEndKind,
} from '../src/state.js'

function trackerFor(header = {}, now = 1_000) {
  return createTracker({ id: 'session-1', header }, now)
}

function event(type, data, time) {
  return { type, data, time }
}

function applyAll(tracker, events, options = {}) {
  for (const item of events) reduceEvent(tracker, item, { lang: 'zh', activityDetails: true, ...options })
  return tracker
}

test('approval events pair by id even when approval/asked carries a callId', () => {
  const tracker = trackerFor()
  reduceEvent(tracker, event('turn/start', { turn: 1 }, 1_100))
  reduceEvent(tracker, event('approval/asked', {
    id: 'approval-1',
    toolName: 'pwsh',
    callId: 'call-1',
  }, 1_200))

  assert.equal(approvalId({ id: 'approval-1', callId: 'call-1' }), 'approval-1')
  assert.equal(statusOf(tracker), 'approval')
  assert.deepEqual([...tracker.approvals.keys()], ['approval-1'])

  reduceEvent(tracker, event('approval/decided', { id: 'approval-1', outcome: 'allowed-once' }, 1_300))
  assert.equal(statusOf(tracker), 'thinking')
  assert.equal(tracker.approvals.size, 0)
})

test('legacy approval identifier fallbacks still pair', () => {
  const tracker = trackerFor()
  reduceEvent(tracker, event('turn/start', { turn: 1 }, 1_100))
  reduceEvent(tracker, event('approval/asked', { requestId: 'legacy-1', toolName: 'pwsh' }, 1_200))
  assert.equal(statusOf(tracker), 'approval')
  reduceEvent(tracker, event('approval/decided', { requestId: 'legacy-1' }, 1_300))
  assert.equal(statusOf(tracker), 'thinking')
})

test('question, approval and parallel tool priority resolves in order', () => {
  const tracker = trackerFor()
  applyAll(tracker, [
    event('turn/start', { turn: 1 }, 1_000),
    event('tool/call', { callId: 'q1', name: 'ask_user_question', arguments: '{}' }, 1_100),
  ])
  assert.equal(statusOf(tracker), 'waiting')

  applyAll(tracker, [event('tool/call', { callId: 't1', name: 'pwsh', arguments: '{"command":"dir"}' }, 1_200)])
  assert.equal(statusOf(tracker), 'waiting')

  applyAll(tracker, [event('approval/asked', { id: 'a1', toolName: 'pwsh', callId: 't1' }, 1_300)])
  assert.equal(statusOf(tracker), 'approval')
  applyAll(tracker, [event('approval/decided', { id: 'a1', outcome: 'rejected' }, 1_400)])
  assert.equal(statusOf(tracker), 'waiting')

  applyAll(tracker, [event('tool/result', {
    message: { role: 'tool', source: { kind: 'tool', callId: 'q1' }, isError: false },
  }, 1_500)])
  assert.equal(statusOf(tracker), 'tool')

  applyAll(tracker, [event('tool/result', {
    message: { role: 'tool', source: { kind: 'tool', callId: 't1' }, isError: true },
    error: { name: 'ToolError', code: 'FAILED' },
  }, 1_600)])
  assert.equal(statusOf(tracker), 'thinking')
  assert.match(tracker.rows[0].detail, /✓ 400ms/)
  assert.match(tracker.rows[1].detail, /✕ 400ms/)
})

test('standalone compaction restores the previous status and records its outcome', () => {
  const tracker = trackerFor()
  applyAll(tracker, [
    event('turn/start', { turn: 1 }, 1_000),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 1_400),
  ])
  assert.equal(statusOf(tracker), 'done')

  applyAll(tracker, [event('compaction/start', { compactionId: 'c1', turn: null }, 2_000)])
  assert.equal(statusOf(tracker), 'thinking')
  applyAll(tracker, [event('compaction/end', { compactionId: 'c1', turn: null }, 3_000)])
  assert.equal(statusOf(tracker), 'done')
  assert.equal(tracker.rows.at(-1).detail, '完成')

  applyAll(tracker, [
    event('compaction/start', { compactionId: 'c2', turn: null }, 4_000),
    event('compaction/end', { compactionId: 'c2', turn: null, error: 'summary failed' }, 5_000),
  ])
  assert.equal(statusOf(tracker), 'error')
  assert.match(tracker.rows.at(-1).detail, /^失败：summary failed/)
})

test('compaction inside an open turn returns to thinking', () => {
  const tracker = trackerFor()
  applyAll(tracker, [
    event('turn/start', { turn: 2 }, 1_000),
    event('compaction/start', { compactionId: 'c1', turn: 2 }, 2_000),
    event('compaction/end', { compactionId: 'c1', turn: 2 }, 3_000),
  ])
  assert.equal(statusOf(tracker), 'thinking')
})

test('turn/end reasons map to explicit statuses', () => {
  const cases = [
    ['completed', 'done'],
    ['aborted', 'idle'],
    ['interrupted', 'idle'],
    ['forked', 'idle'],
    ['blocked', 'error'],
    ['max-tokens', 'error'],
    ['error', 'error'],
    ['future-reason', 'error'],
  ]
  for (const [kind, expected] of cases) {
    assert.equal(statusAfterTurn({ kind }), expected, kind)
    assert.equal(statusAfterTurn(kind), expected, `string ${kind}`)
    assert.equal(turnEndKind({ kind }), kind)
  }
  assert.equal(turnEndKind(undefined), 'completed')

  const tracker = trackerFor()
  applyAll(tracker, [
    event('turn/start', { turn: 1 }, 1_000),
    event('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'X', message: 'boom' } } }, 1_500),
  ])
  assert.equal(statusOf(tracker), 'error')
  assert.equal(tracker.rows.at(-1).detail, 'boom')
})

test('current subagent descriptor label is preferred over legacy fields', () => {
  assert.equal(subagentLabel({ version: 3, mode: 'one-shot', provider: 'p', label: 'worker' }), 'worker')
  assert.equal(subagentLabel({ name: 'old-worker' }), 'old-worker')
  assert.equal(subagentLabel({ description: 'old-description' }), 'old-description')

  const tracker = trackerFor()
  applyAll(tracker, [event('subagent/descriptor', {
    version: 3,
    mode: 'continuable',
    provider: 'in-process',
    label: 'reviewer',
  }, 1_000)])
  assert.equal(tracker.rows.at(-1).detail, 'reviewer')
})

test('live feeding and startup replay produce the same snapshot', () => {
  const events = [
    event('turn/start', { turn: 1 }, 1_000),
    event('user/message', {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'check status' }],
    }, 1_100),
    event('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'reasoning', text: 'look first' }] },
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    }, 1_200),
    event('tool/call', { callId: 't1', name: 'pwsh', arguments: '{"command":"Get-Date"}' }, 1_300),
    event('approval/asked', { id: 'a1', toolName: 'pwsh', callId: 't1' }, 1_400),
    event('approval/decided', { id: 'a1', outcome: 'allowed-once' }, 1_500),
    event('tool/result', {
      message: { role: 'tool', source: { kind: 'tool', callId: 't1' }, isError: false },
    }, 2_800),
    event('assistant/message', {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    }, 2_900),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3_000),
  ]

  const live = applyAll(trackerFor({}, 1_000), events)
  const replayed = applyAll(trackerFor({}, 9_000), events)
  assert.deepEqual(
    buildSnapshot(live, { runId: 'run-1', lang: 'zh', activityDetails: true, now: 10_000 }),
    buildSnapshot(replayed, { runId: 'run-1', lang: 'zh', activityDetails: true, now: 10_000 }),
  )
  assert.match(replayed.rows.find((row) => row.label === '运行命令').detail, /1\.5s/)
})

test('default snapshots keep only face and run metadata', () => {
  const tracker = trackerFor()
  reduceEvent(tracker, event('turn/start', { turn: 1 }, 1_000))
  reduceEvent(tracker, event('user/message', {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'secret' }],
  }, 1_100))
  const snapshot = buildSnapshot(tracker, {
    runId: 'run-1',
    lang: 'zh',
    activityDetails: false,
    now: 1_200,
  })
  assert.deepEqual(snapshot, { v: 1, runId: 'run-1', art: 'think' })
  assert.equal(JSON.stringify(snapshot).includes('secret'), false)
})

test('token details fall back to input plus output when totalTokens is absent', () => {
  const tracker = trackerFor()
  applyAll(tracker, [
    event('turn/start', { turn: 1 }, 1_000),
    event('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      usage: { inputTokens: 1_200, outputTokens: 300 },
    }, 1_200),
  ])
  const snapshot = buildSnapshot(tracker, {
    runId: 'run-1',
    lang: 'en',
    activityDetails: true,
    now: 1_300,
  })
  assert.match(snapshot.meta, /1\.5k tok/)
})

test('activity feed stays bounded and subagent sessions are excluded', () => {
  const tracker = trackerFor()
  for (let index = 0; index < MAX_ROWS + 5; index++) {
    applyAll(tracker, [event('user/message', {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: `message ${index}` }],
    }, 1_000 + index)])
  }
  assert.equal(tracker.rows.length, MAX_ROWS)

  assert.equal(isTrackedSession({ header: {} }), true)
  assert.equal(isTrackedSession({ header: { origin: 'side' } }), true)
  assert.equal(isTrackedSession({ header: { origin: 'rewind' } }), true)
  assert.equal(isTrackedSession({ header: { origin: 'subagent' } }), false)
  assert.equal(isTrackedSession({ header: { delegationDepth: 1 } }), false)
  assert.equal(isTrackedSession({}), true)
  assert.equal(isTrackedSession(null), true)
})
