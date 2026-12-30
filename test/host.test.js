import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function event(type, data, time) {
  return { type, data, time }
}

test('host replays top-level state, applies live decisions, and cleans up', () => {
  const previous = process.env.DSH_ORB_DISABLE_UI
  process.env.DSH_ORB_DISABLE_UI = '1'
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-activity-orb-test-'))
  try {
    const rootSession = {
      id: 'root-session',
      header: { cwd: 'C:\\work\\demo' },
      snapshotEvents: () => [
        event('turn/start', { turn: 1 }, 1_000),
        event('user/message', {
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'deploy it' }],
        }, 1_100),
        event('approval/asked', {
          id: 'approval-1',
          toolName: 'pwsh',
          callId: 'call-1',
        }, 1_200),
      ],
    }
    const childSession = {
      id: 'child-session',
      header: { origin: 'subagent', delegationDepth: 1 },
      snapshotEvents: () => [],
    }
    const listeners = new Map()
    const disposers = []
    const ctx = {
      sessions: { list: () => [rootSession, childSession] },
      on(name, listener) {
        listeners.set(name, listener)
      },
      get(name) {
        if (name === 'sessionTitle') {
          return { get: () => ({ title: 'Host title' }) }
        }
        return undefined
      },
      effect(factory) {
        const dispose = factory()
        disposers.push(dispose)
      },
    }

    apply(ctx, { lang: 'zh', activityDetails: true, stateDir })

    const runs = readdirSync(stateDir).filter((name) => name.startsWith('run-'))
    assert.equal(runs.length, 1)
    const statePath = join(stateDir, runs[0], 'state.json')
    let snapshot = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.equal(snapshot.art, 'wait')
    assert.equal(snapshot.status, 'approval')
    assert.equal(snapshot.title, 'Host title')
    assert.equal(snapshot.rows.length, 2)

    listeners.get('session/event')(childSession, event('user/message', {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'child update' }],
    }, 1_300))
    snapshot = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.equal(snapshot.status, 'approval')

    listeners.get('session/event')(rootSession, event('approval/decided', {
      id: 'approval-1',
      outcome: 'allowed-once',
    }, 1_400))
    snapshot = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.equal(snapshot.art, 'think')
    assert.equal(snapshot.status, 'thinking')
    assert.equal(readdirSync(stateDir).filter((name) => name.startsWith('run-')).length, 1)

    for (const dispose of disposers) dispose()
    assert.deepEqual(readdirSync(stateDir), [])
  } finally {
    if (previous === undefined) delete process.env.DSH_ORB_DISABLE_UI
    else process.env.DSH_ORB_DISABLE_UI = previous
    rmSync(stateDir, { recursive: true, force: true })
  }
})
