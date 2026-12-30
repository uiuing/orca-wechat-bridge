import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Runtime } from './runtime.ts'
import { fresh } from './idle.ts'
import type { Page } from '../orca/turn.ts'
import { Link, Expired } from '../ilink/client.ts'
const bot = { id: 'id', name: 'Demo Bot', folderWorkspaceId: 'f', agent: 'sample' }
async function setup(fn: (r: Runtime) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'wx-check-'))
  const r = new Runtime(dir)
  r.bridge.client.bots = async () => [bot]
  r.bridge.client.chats = async () => [
    { id: 'a', home: false, closed: false, lastActivityAt: 1, title: 'Demo' }
  ]
  try {
    await fn(r)
  } finally {
    await r.stop()
    await rm(dir, { recursive: true, force: true })
  }
}
test('timer rechecks desktop activity, latest usage, and working state', () =>
  setup(async (r) => {
    r.state.enabled = true
    assert.equal(r.state.config.idleCompaction.enabled, true)
    const profile = r.bridge.client
    let n = 0
    const page = (size: number, working: boolean, now: number): Page => ({
      working,
      fence: 1,
      items: [],
      latestTurn: {
        turn: {
          turnId: 'latest',
          state: 'completed',
          completedAt: now,
          contextUsage: { used: size ? { kind: 'report', usedTokens: size } : { kind: 'unknown' } }
        }
      }
    })
    let latest = page(0, false, 0)
    profile.history = async () => latest
    profile.compact = async (_id, _signal, check) => {
      assert.ok(check?.(latest))
      n++
    }
    const compacted = page(12000, false, 1)
    compacted.latestTurn!.turn.turnId = 'compact:recent'
    compacted.latestTurn!.turn.outcome = 'success'
    for (const status of [
      compacted,
      page(0, false, 1),
      page(250000, false, 1),
      page(300000, true, 1),
      page(400000, false, Date.now()),
      page(400000, false, 1)
    ]) {
      latest = status
      const b = (r.state.bindings.id = fresh('a', 'Demo'))
      b.last = Date.now() - 4000000
      b.turns = 1
      r.bridge.arm('id')
      await delay(35)
      if (
        status.latestTurn?.turn.contextUsage?.used?.usedTokens === 400000 &&
        status.latestTurn.turn.completedAt === 1
      ) {
        assert.equal(n, 1)
        assert.equal(b.turns, 0)
        assert.ok(b.compactAt > 0)
      } else assert.equal(n, 0)
      if (status === compacted) assert.equal(b.turns, 0)
      r.bridge.clock.stop()
    }
  }))
test('drain keeps accepted work, polling stays asynchronous, cursor durable before dispatch', () =>
  setup(async (r) => {
    const original = Link.prototype.updates
    let calls = 0,
      complete!: () => void,
      ready!: () => void
    const started = new Promise<void>((resolve) => {
      ready = resolve
    })
    const hold = new Promise<void>((resolve) => {
      complete = resolve
    })
    let handled = 0
    try {
      r.state.credentials = { token: 'placeholder', bot: 'sample', owner: 'owner' }
      Link.prototype.updates = async (_cursor, s) => {
        calls++
        if (calls === 1)
          return {
            get_updates_buf: 'cursor',
            msgs: ['one', 'two'].map((message_id) => ({
              message_id,
              from_user_id: 'owner',
              message_type: 1,
              item_list: [{ type: 1, text_item: { text: 'ok' } }]
            }))
          }
        ready()
        return new Promise((_, reject) =>
          s.addEventListener('abort', () => reject(s.reason), { once: true })
        )
      }
      r.bridge.handle = async () => {
        assert.equal(JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8')).cursor, 'cursor')
        handled++
        await hold
      }
      await r.start()
      await started
      await r.stop(true)
      assert.equal(r.mode, 'draining')
      complete()
      await delay(60)
      assert.equal(handled, 2)
      assert.equal(r.state.pending.length, 0)
      assert.equal(r.mode, 'paused')
      assert.equal(calls, 2)
    } finally {
      complete()
      Link.prototype.updates = original
    }
  }))
test('expired receiver disables restart, alerts once in host language', () =>
  setup(async (r) => {
    const original = Link.prototype.updates
    const alerts: string[] = []
    r.notify = (text) => alerts.push(text)
    r.hostLanguage = 'en-US'
    r.state.credentials = { token: 'placeholder', bot: 'sample', owner: 'owner' }
    try {
      Link.prototype.updates = async () => {
        throw new Expired()
      }
      await r.start()
      await delay(25)
      assert.equal(r.mode, 'expired')
      assert.equal(r.state.enabled, false)
      r.expire()
      assert.equal(alerts.length, 1)
      assert.match(alerts[0], /expired/)
    } finally {
      Link.prototype.updates = original
    }
  }))
