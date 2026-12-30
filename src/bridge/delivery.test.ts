import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Runtime, enqueue } from './runtime.ts'
import { fresh, deadline } from './idle.ts'
import { Link, type Incoming } from '../ilink/client.ts'
import { request } from '../worker.ts'
import { store, outbox } from './files.ts'
import { Orca, type Bot } from '../orca/client.ts'
import type { Page } from '../orca/turn.ts'

const bots: Bot[] = ['Alpha', 'Beta', 'Idle'].map((name) => ({
  name,
  id: name,
  folderWorkspaceId: 'f',
  agent: 'test'
}))
const signal = new AbortController().signal
const message = (text: string): Incoming => ({
  message_type: 1,
  from_user_id: 'owner',
  message_id: text,
  context_token: 'context ' + text,
  item_list: [{ type: 1, text_item: { text } }]
})
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, promise }
}
async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await delay(5)
  assert.ok(done(), 'operation did not settle')
}
async function fixture(work: (r: Runtime, link: Link, sent: string[]) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'wx-delivery-'))
  const r = new Runtime(dir)
  r.state.credentials = { owner: 'owner', bot: 'demo', token: 'fixture' }
  const link = new Link(r.state.credentials)
  const sent: string[] = []
  link.typing = () => async () => {}
  link.text = async (text, _s, _remember, context) => {
    sent.push(context + ' → ' + text)
  }
  link.updates = async (_cursor, s) =>
    new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason), { once: true }))
  r.state.config.defaultBot = 'Alpha'
  for (const bot of bots) r.state.bindings[bot.id] = fresh(bot.id, bot.name)
  const client = r.bridge.client
  client.bots = async () => bots
  client.chats = async (bot) => [
    { id: r.state.bindings[bot.id].id, title: 'chat', home: false, closed: false, lastActivityAt: 1 }
  ]
  client.catalog = async () => ({
    agents: ['test'],
    models: [{ id: 'm', supportsFastMode: true, efforts: [{ value: 'high' }] }]
  })
  client.session = async () => ({ model: 'm', fastMode: false })
  client.history = async () => ({ working: false, fence: 1, items: [] })
  try {
    await work(r, link, sent)
  } finally {
    await r.stop()
    await rm(dir, { recursive: true, force: true })
  }
}

test('runtime dispatches across bots and read commands, with per-bot FIFO and independent timers', () =>
  fixture(async (r, l, sent) => {
    const unblock = gate()
    const order: string[] = []
    r.state.enabled = true
    r.state.config.idleCompaction.enabled = true
    for (const b of Object.values(r.state.bindings)) b.turns = 1
    r.bridge.armAll()
    const idleTimer = r.bridge.clock.timers.get('Idle')
    assert.ok(idleTimer)
    r.bridge.client.ask = async (id, text) => {
      order.push(id + ' ' + text)
      if (text === 'slow') await unblock.promise
      return { text: 'answer ' + text, page: undefined }
    }
    let first = true
    const original = l.updates.bind(l)
    l.updates = async (cursor, s) => {
      if (!first) return original(cursor, s)
      first = false
      return {
        msgs: ['@Alpha slow', '@Alpha later', '@Beta fast', '/HELP', '/BOTS', '@Alpha /STATUS'].map(
          message
        ),
        get_updates_buf: 'cursor'
      }
    }
    const stop = new AbortController()
    const loop = r.consume(l, stop.signal, signal)
    try {
      await until(() => sent.length === 4 && r.state.pending.length === 2)
      assert.deepEqual(order, ['Alpha slow', 'Beta fast'])
      assert.ok(sent.includes('context @Beta fast → answer fast'))
      assert.ok(sent.some((t) => t.startsWith('context @Alpha /STATUS → Alpha')))
      assert.equal(r.bridge.clock.timers.get('Idle'), idleTimer)
      assert.equal(r.bridge.clock.timers.has('Alpha'), false)
      assert.ok(r.bridge.clock.timers.has('Beta'))
      assert.deepEqual(
        r.state.pending.map((j) => [j.id, !!j.started]),
        [
          ['@Alpha slow', true],
          ['@Alpha later', false]
        ]
      )
      assert.equal(r.state.seen.length, 4)
    } finally {
      unblock.release()
      await until(() => r.state.pending.length === 0)
      stop.abort()
      await loop
    }
    assert.deepEqual(order, ['Alpha slow', 'Beta fast', 'Alpha later'])
    assert.equal(r.state.seen.length, 6)
    assert.equal(JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8')).pending.length, 0)
  }))
test('restart with an uncertain claim suppresses duplicates while unclaimed work resumes', () =>
  fixture(async (r, l, sent) => {
    enqueue(r.state, [message('old'), message('new')], 'resumed')
    r.state.pending[0].started = true
    await store(r.dir, 'state', r.state)
    await r.init()
    const calls: string[] = []
    r.bridge.client.ask = async (_id, text) => {
      calls.push(text)
      return { text: 'ok', page: undefined }
    }
    const stop = new AbortController()
    const loop = r.consume(l, stop.signal, signal)
    try {
      await until(() => !r.state.pending.length)
    } finally {
      stop.abort()
      await loop
    }
    assert.deepEqual(calls, ['new'])
    assert.deepEqual(sent, ['context new → ok'])
    assert.ok(r.state.logs.some((row) => row.en.includes('Interrupted')))
    enqueue(r.state, [message('old'), message('new')])
    assert.equal(r.state.pending.length, 0)
  }))
test('read commands, failed inputs and empty mentions leave the binding and activity unchanged', () =>
  fixture(async (r, l, sent) => {
    const b = r.state.bindings.Alpha
    b.last = 1
    b.turns = 1
    b.checked = true
    let typing = 0,
      created = 0
    l.typing = () => {
      typing++
      return async () => {}
    }
    r.bridge.client.create = async () => {
      created++
      throw Error('unexpected create')
    }
    const run = (text: string) => r.bridge.handle(l, message(text), signal)
    r.state.config.defaultBot = ''
    for (const cmd of ['/HELP', '/BOTS', '/Use']) await run(cmd)
    assert.ok(sent.at(-1)?.includes('/use'))
    await run('/use Alpha')
    for (const cmd of [
      '/status',
      '/continue',
      '/model',
      '/fast',
      '/effort',
      '/agent',
      '@Alpha /Help',
      '@Alpha /BoTs'
    ])
      await run(cmd)
    await assert.rejects(run('@Alpha  '), /empty-message/)
    assert.deepEqual([created, typing, b.last, b.checked], [0, 0, 1, true])
    r.bridge.client.ask = async () => {
      throw Error('turn-failed')
    }
    await assert.rejects(run('failed'), /turn-failed/)
    assert.deepEqual([b.last, b.checked, b.turns], [1, true, 1])
  }))
test('WeChat Fast uses the bound model, reports read errors and never writes to a replacement chat', () =>
  fixture(async (r, l, sent) => {
    const run = (text: string) => r.bridge.handle(l, message(text), signal)
    const client = r.bridge.client
    const bot = { ...bots[0], agent: 'codex' }
    client.bots = async () => [bot]
    client.session = Orca.prototype.session
    client.run = async () => ({ kind: 'chat', orcaSessionId: 'Alpha', agent: 'codex' })
    client.catalog = async () => {
      throw Error('not the session catalog')
    }
    let reads = 0,
      writes = 0,
      tier = 'default'
    client.rpc = async (method, data) => {
      if (method === 'agentSession.options') {
        if (++reads <= 2) throw Error('private diagnostic')
        return {
          current: { model: 'bound', serviceTier: tier },
          models: [{ id: 'bound', serviceTiers: [{ value: 'priority', label: 'Fast' }] }]
        }
      }
      assert.equal(method, 'agentSession.setOption')
      writes++
      tier = (data as { value: string }).value
      return { ok: true }
    }
    await run('/fast')
    assert.match(sent.at(-1)!, /Could not read chat settings/)
    assert.doesNotMatch(sent.at(-1)!, /private|Unsupported/)
    await run('/fast')
    assert.match(sent.at(-1)!, /\/fast · off\non · off/)
    await run('/fast on')
    assert.equal(tier, 'priority')
    assert.equal(r.snapshot().settingsRevision.Alpha, 1)
    await run('/fast')
    assert.match(sent.at(-1)!, /\/fast · on/)
    await assert.rejects(
      request(r, { action: 'set', bot: 'Alpha', field: 'fast', value: 'off', chat: 'previous' }, signal),
      /target-changed/
    )
    assert.equal(writes, 1)
    delete r.state.bindings.Alpha
    await assert.rejects(run('/fast'), /no-chat/)
  }))
test('only explicit new changes a binding across compaction, inactivity and repeated turns', () =>
  fixture(async (r, l, sent) => {
    const run = (text: string) => r.bridge.handle(l, message(text), signal)
    let serial = 0
    const client = r.bridge.client
    client.create = async () => ({
      id: 'chat' + ++serial,
      title: 'Demo',
      home: false,
      closed: false,
      lastActivityAt: 1
    })
    const changes: string[] = []
    client.set = async (bot, field, value, _s, id) => {
      changes.push([bot.id, field, value, id ?? ''].join('/'))
      return bot
    }
    let compacted = ''
    client.compact = async (id) => {
      compacted = id
    }
    client.ask = async (_id, text) => ({ text, page: undefined })
    await run('/use Beta')
    await run('/new')
    for (const cmd of ['/agent test', '/model m', '/effort high', '/fast on']) await run(cmd)
    assert.deepEqual(changes, [
      'Beta/agent/test/',
      'Beta/model/m/',
      'Beta/effort/high/',
      'Beta/fast/on/chat1'
    ])
    await run('@Beta /compact')
    assert.equal(compacted, 'chat1')
    assert.ok(sent.at(-1)?.includes('Compacted'))
    await run('normal')
    await run('normal again')
    assert.equal(serial, 1)
    r.state.bindings.Beta.last = 1
    await run('next day')
    await run('/continue')
    assert.equal(serial, 1)
    assert.equal(r.state.bindings.Beta.id, 'chat1')
    await run('/new')
    assert.equal(r.state.bindings.Beta.id, 'chat2')
  }))
test('silent compaction retries transient failures and incomplete turns without busy-looping', () =>
  fixture(async (r, l, sent) => {
    const b = r.state.bindings.Alpha,
      client = r.bridge.client
    const policy = r.state.config.idleCompaction
    r.state.enabled = true
    policy.enabled = true
    b.last = 1
    b.turns = 1
    let callback!: (s: AbortSignal) => Promise<void>,
      next = 0,
      compacted = 0
    r.bridge.clock.arm = (_key, at, run) => {
      next = at
      callback = run
    }
    const page: Page = {
      working: false,
      fence: 1,
      items: [],
      latestTurn: {
        turn: {
          state: 'working',
          turnId: 'turn',
          contextUsage: { used: { kind: 'report', usedTokens: 300000 } }
        }
      }
    }
    client.history = async () => page
    client.compact = async () => {
      throw Error('compaction-busy')
    }
    const retry = async () => {
      r.bridge.arm('Alpha')
      await callback(signal)
      assert.ok(Number.isFinite(next) && next > Date.now())
      assert.equal(b.checked, false)
      assert.equal(b.last, 1)
      delete b.retryAt
    }
    await retry()
    page.latestTurn!.turn.state = 'completed'
    page.working = true
    await retry()
    page.working = false
    await retry()
    client.bots = async () => [{ ...bots[0], paused: true }]
    await retry()
    client.bots = async () => {
      throw Error('rpc-timeout')
    }
    await retry()
    client.bots = async () => bots
    client.compact = async (_id, _s, verify) => {
      assert.ok(verify?.(page))
      compacted++
    }
    l.text = async () => {
      sent.push('unexpected')
    }
    await callback(signal)
    assert.equal(compacted, 1)
    assert.equal(deadline(b, policy), Infinity)
    assert.equal(b.turns, 0)
    assert.deepEqual(sent, [])
    assert.ok(r.state.logs.some((l) => l.en.includes('Auto-compacted')))
  }))
test('panel reads, stop and drain bypass a slow settings request and inspect', () =>
  fixture(async (r) => {
    const release = gate(),
      entered = gate(),
      reading = gate()
    r.bridge.client.set = async (bot) => {
      entered.release()
      await release.promise
      return bot
    }
    r.bridge.client.catalog = async () => {
      reading.release()
      await release.promise
      return { agents: [], models: [] }
    }
    const slow = request(r, { action: 'set', bot: 'Alpha', field: 'model', value: 'm' }, signal)
    const inspect = request(r, { action: 'inspect', bot: 'Beta' }, signal)
    try {
      await Promise.race([Promise.all([entered.promise, reading.promise]), delay(100)])
      const done: string[] = []
      const work = ['view', 'bots', 'drain', 'stop'].map((action) =>
        request(r, { action }, signal).then(() => done.push(action))
      )
      await until(() => done.length === 4)
      await Promise.all(work)
      await assert.rejects(request(r, { action: 'unbind', bot: 'Alpha' }, signal), /^Error: busy$/)
    } finally {
      release.release()
      await Promise.all([slow, inspect])
    }
  }))
test('outbound attachment marker is stripped and uploaded only from the outbox', () =>
  fixture(async (r, l, sent) => {
    const previous = process.env.HOME,
      profile = process.env.USERPROFILE,
      original = globalThis.fetch
    try {
      process.env.HOME = r.dir
      process.env.USERPROFILE = r.dir
      const state = join(r.dir, 'state')
      await mkdir(state)
      r.dir = state
      const file = join(outbox(), 'report.txt')
      await mkdir(outbox(), { recursive: true })
      await writeFile(file, 'hello')
      r.bridge.client.ask = async () => ({ text: 'Done\n[WECHAT_FILE:' + file + ']', page: undefined })
      const media: string[] = []
      l.post = async (endpoint) => {
        assert.equal(endpoint, 'getuploadurl')
        return { upload_param: 'ticket' }
      }
      globalThis.fetch = async (_url, init) => {
        assert.equal(init?.method, 'POST')
        return new Response(null, { headers: { 'x-encrypted-param': 'sample' } })
      }
      l.send = async (part) => {
        media.push(part.file_item!.file_name)
        return undefined
      }
      await r.bridge.handle(l, message('report'), signal)
      assert.deepEqual(sent, ['context report → Done'])
      assert.deepEqual(media, ['report.txt'])
    } finally {
      globalThis.fetch = original
      if (previous === undefined) delete process.env.HOME
      else process.env.HOME = previous
      if (profile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = profile
    }
  }))

test('stopping an unclaimed queued message does not wait on a panel edit or consume the message', () =>
  fixture(async (r, l) => {
    const hold = gate()
    const editing = r.bridge.queue.run('Alpha', () => hold.promise)
    enqueue(r.state, [message('new')])
    const abort = new AbortController()
    const loop = r.consume(l, abort.signal, abort.signal)
    let stopped = false
    try {
      await delay(10)
      abort.abort()
      void loop.then(() => {
        stopped = true
      })
      await until(() => stopped)
      assert.equal(r.state.pending.length, 1)
      assert.equal(r.state.pending[0].started, undefined)
    } finally {
      hold.release()
      await editing
      await loop
    }
  }))
test('Markdown formatting never changes the message sent to the bot', () =>
  fixture(async (r, l) => {
    const received: string[] = []
    r.bridge.client.ask = async (_id, text) => {
      received.push(text)
      return { text: 'answer', page: undefined }
    }
    await r.bridge.handle(l, message('--now'), signal)
    assert.deepEqual(received, ['--now'])
    assert.equal(r.bridge.clock.timers.size, 0)
    r.state.config.formatOutboundMarkdown = false
    await r.bridge.handle(l, message('hello'), signal)
    assert.equal(received[1], 'hello')
  }))

test('restart cannot redirect a queued message to a newly selected bot', () =>
  fixture(async (r, l, sent) => {
    enqueue(r.state, [message('pending')])
    r.state.pending[0].botId = 'Alpha'
    r.state.config.defaultBot = 'Beta'
    let calls = 0
    r.bridge.client.ask = async () => {
      calls++
      throw Error('wrong target')
    }
    const stop = new AbortController()
    const loop = r.consume(l, stop.signal, signal)
    try {
      await until(() => !r.state.pending.length)
    } finally {
      stop.abort()
      await loop
    }
    assert.equal(calls, 0)
    assert.match(sent[0], /Target changed/)
  }))
