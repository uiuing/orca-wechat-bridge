import { test } from 'orca/testing'
import { mock } from 'node:test'
import { getEventListeners } from 'node:events'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { describe } from './config.ts'
import { Inbound, windowFor, type Input, type Member } from './inbound.ts'
import { pauseMs } from './replies.ts'
import { crypt } from '../ilink/media.ts'
import { Runtime, enqueue } from './runtime.ts'
import { fresh, deadline } from './idle.ts'
import { Expired, Link, parseWire, type Incoming, type Part } from '../ilink/client.ts'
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
function quoting(text: string, ref: Part['ref_msg']) {
  const m = message(text)
  m.item_list[0].ref_msg = ref
  return m
}
function diagnostics(r: Runtime, reason: string) {
  const [zh, en] = describe(Error(reason))
  return r.state.logs.filter((row) => row.zh === zh && row.en === en).length
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, promise }
}
async function until(done: () => boolean) {
  for (let i = 0; i < 600 && !done(); i++) await delay(5)
  assert.ok(done(), 'operation did not settle')
}
async function fixture(work: (r: Runtime, link: Link, sent: string[]) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'wx-delivery-'))
  const r = new Runtime(dir)
  r.hostLanguage = 'en-US'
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
        msgs: ['@Alpha slow', '/HELP', '@Alpha later', '@Beta fast', '/BOTS', '@Alpha /STATUS'].map(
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
test('failed startup stays paused and a later start resumes the inbox with one receiver', () =>
  fixture(async (r, link, sent) => {
    enqueue(r.state, [message('retained')], 'checkpoint')
    r.state.enabled = true
    await r.save()
    const consume = r.consume.bind(r)
    let polls = 0
    const wait = link.updates
    link.updates = async (cursor, s) => {
      polls++
      return wait(cursor, s)
    }
    r.consume = (_, rx, tx) => consume(link, rx, tx)
    const save = r.save.bind(r)
    r.save = async () => { throw Error('disk unavailable') }
    await r.init()
    assert.equal(r.mode, 'paused')
    assert.equal(r.state.enabled, false)
    await assert.rejects(request(r, { action: 'start' }, signal), /disk unavailable/)
    assert.equal(r.mode, 'paused')
    assert.equal(polls, 0)
    assert.equal(r.state.logs.filter((l) => l.en.includes('Could not start reception')).length, 2)
    assert.equal(r.state.logs.some((l) => l.en === 'WeChat started'), false)
    assert.equal(r.state.pending.length, 1)
    assert.equal(r.state.pending[0].started, undefined)
    r.save = save
    r.bridge.client.ask = async () => ({ text: 'ok', page: undefined })
    const starts = await Promise.allSettled([1, 2].map(() => request(r, { action: 'start' }, signal)))
    assert.deepEqual(starts.map((v) => v.status), ['fulfilled', 'rejected'])
    assert.equal(r.mode, 'online')
    await until(() => !r.state.pending.length)
    await r.stop()
    assert.equal(polls, 1)
    assert.equal(r.mode, 'paused')
    assert.equal(r.state.cursor, 'checkpoint')
    assert.deepEqual(sent, ['context retained → ok'])
    await r.start()
    assert.equal(polls, 2)
    await r.stop()
    assert.equal(sent.length, 1)
  }))

for (const batch of [true, false])
  test('persist before the next poll after repeated failures, batch=' + batch, () =>
    fixture(async (r, link, sent) => {
      const save = r.save.bind(r)
      const retry = gate()
      const attempts: number[] = []
      let failures = 2
      r.save = async (...args) => {
        if (failures-- > 0) throw Error('temporary write failure')
        await save(...args)
      }
      r.retryDelay = async (n) => {
        attempts.push(n)
        if (n === 1) await retry.promise
      }
      const polls: string[] = []
      const wait = link.updates
      link.updates = async (cursor, s) => {
        polls.push(cursor)
        if (polls.length === 1)
          return { msgs: batch ? [message('one'), message('one')] : [], get_updates_buf: 'next' }
        return wait(cursor, s)
      }
      let dispatched = 0
      const handle = r.bridge.handle.bind(r.bridge)
      r.bridge.handle = async (...args) => {
        dispatched++
        const disk = JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8'))
        assert.equal(disk.cursor, 'next')
        assert.equal(disk.pending[0].id, 'one')
        assert.equal(disk.pending[0].started, undefined)
        return handle(...args)
      }
      r.bridge.client.ask = async () => ({ text: 'ok', page: undefined })
      const stop = new AbortController()
      const loop = r.consume(link, stop.signal, signal)
      try {
        await until(() => attempts.length === 2)
        assert.deepEqual(attempts, [0, 1])
        assert.deepEqual(polls, [''])
        assert.equal(dispatched, 0)
        assert.equal(r.state.logs.filter((l) => l.en.includes('save inbox state')).length, 1)
        retry.release()
        await until(() => polls.length === 2)
        assert.deepEqual(polls, ['', 'next'])
        const disk = JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8'))
        assert.equal(disk.cursor, 'next')
        await until(() => !r.state.pending.length)
        assert.equal(dispatched, batch ? 1 : 0)
        assert.deepEqual(sent, batch ? ['context one → ok'] : [])
        assert.deepEqual(r.state.seen, batch ? ['one'] : [])
      } finally {
        r.save = save
        retry.release()
        stop.abort()
        await loop
      }
    }))

for (const drain of [false, true])
  test('an uncommitted claim retries in place without marking the batch seen, drain=' + drain, () =>
    fixture(async (r, link, sent) => {
      const save = r.save.bind(r)
      const retry = gate()
      const calls: string[] = []
      const ids = drain ? ['one', 'two'] : ['one']
      const push = await feed(r, link)
      let failures = drain ? 3 : 1
      r.save = async (...args) => {
        if (args[0] && failures-- > 0) throw Error('temporary claim failure')
        return save(...args)
      }
      r.retryDelay = async () => {
        if (failures === 0) await retry.promise
      }
      r.bridge.client.ask = async (_, text) => {
        const disk = JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8'))
        assert.ok(disk.pending.every((j: { started?: boolean }) => j.started))
        calls.push(text)
        return { text: 'ok', page: undefined }
      }
      try {
        await push(...ids.map(message), message('one'))
        await until(() => failures === 0)
        if (drain) await r.stop(true)
        else await r.save()
        const disk = JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8'))
        assert.deepEqual(disk.pending.map((j: { id: string }) => j.id), ids)
        assert.ok(disk.pending.every((j: { started?: boolean }) => !j.started))
        assert.deepEqual(disk.seen, [])
        assert.deepEqual(calls, [])
        assert.deepEqual(sent, [])
        retry.release()
        await until(() => !r.state.pending.length)
        await r.stop()
        assert.deepEqual(calls, [ids.join('\n')])
        assert.deepEqual(sent, ['context ' + ids.at(-1) + ' → ok'])
        assert.deepEqual(r.state.seen, ids)
        assert.equal(r.state.logs.filter((l) => l.en.includes('save inbox claim')).length, 1)
        assert.equal(r.state.logs.filter((l) => l.en === 'WeChat message received').length, 1)
      } finally {
        retry.release()
      }
    }))

for (const stage of ['poll', 'claim'])
  test('stop interrupts ' + stage + ' backoff and restart resumes only unclaimed work', () =>
    fixture(async (r, link, sent) => {
      const save = r.save.bind(r)
      const wait = link.updates
      let polls = 0
      link.updates = async (cursor, s) => {
        if (++polls === 1) return { msgs: [message('one'), message('one')], get_updates_buf: 'next' }
        return wait(cursor, s)
      }
      const consume = r.consume.bind(r)
      r.consume = (_, rx, tx) => consume(link, rx, tx)
      r.bridge.client.ask = async () => ({ text: 'ok', page: undefined })
      r.save = async (...args) => {
        if (r.state.cursor && (stage === 'poll' || args[0])) throw Error('disk unavailable')
        return save(...args)
      }
      await r.start()
      await until(() => r.state.logs.some((l) => l.en.includes('save inbox')))
      r.save = save
      await r.stop()
      const disk = JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8'))
      assert.equal(disk.cursor, 'next')
      assert.equal(disk.pending.length, 1)
      assert.equal(disk.pending[0].started, undefined)
      assert.deepEqual(disk.seen, [])
      assert.deepEqual(sent, [])
      await r.init()
      await r.start()
      await until(() => !r.state.pending.length)
      await r.stop()
      assert.deepEqual(sent, ['context one → ok'])
      assert.deepEqual(r.state.seen, ['one'])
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
    assert.deepEqual(sent, [])
    assert.equal(diagnostics(r, 'target-changed'), 1)
  }))

const image = (id: string): Incoming => ({
  ...message(id),
  item_list: [
    {
      type: 2,
      image_item: {
        media: {
          aes_key: Buffer.alloc(16).toString('base64'),
          encrypt_query_param: id
        }
      }
    }
  ]
})

test('burst deadlines renew, shorten on text, cap at 2500ms and bound bytes and count', () => {
  const part = (m: Incoming, at: number, bytes = 1) => ({ message: m, at, bytes }) as Member
  const first = part(message('one'), 0)
  const photo = part(image('pic'), 0)
  assert.equal(windowFor([first], false).until, 500)
  assert.equal(windowFor([first, part(message('two'), 400)], false).until, 900)
  assert.equal(windowFor([photo], false).until, 800)
  assert.equal(windowFor([photo], true).until, 500)
  assert.equal(windowFor([photo, part(message('question'), 50)], false).until, 550)
  const voice = part(
    { ...message('voice'), item_list: [{ type: 3, voice_item: { text: 'transcript' } }] },
    0
  )
  assert.equal(windowFor([voice], false).until, 800)
  const stream = Array.from({ length: 7 }, (_, i) => part(message('x'), i * 400))
  assert.equal(windowFor(stream, false).until, 2500)
  assert.deepEqual(windowFor(new Array(20).fill(first), false), { count: 16, until: 0 })
  assert.deepEqual(windowFor([first, part(message('big'), 1, 49152)], false), {
    count: 1,
    until: 0
  })
})

// Deliver through the runtime poller, including batches arriving in separate responses.
async function feed(r: Runtime, link: Link) {
  let push: ((messages: Incoming[]) => void) | undefined
  link.updates = (_, s) =>
    new Promise((resolve, reject) => {
      const abort = () => reject(s.reason)
      s.addEventListener('abort', abort, { once: true })
      push = (msgs) => {
        push = undefined
        s.removeEventListener('abort', abort)
        resolve({ msgs })
      }
    })
  const consume = r.consume.bind(r)
  r.consume = (_, rx, tx) => consume(link, rx, tx)
  await r.start()
  return async (...messages: Incoming[]) => {
    await until(() => !!push)
    push!(messages)
    await until(() => !!push)
  }
}

test('text bursts across polls keep each quote, claim all once and deduplicate on disk', () =>
  fixture(async (r, link, sent) => {
    const calls: string[] = []
    const claimed: string[][] = []
    const save = r.save.bind(r)
    r.save = async (...args) => {
      await save(...args)
      claimed.push(r.state.pending.filter((job) => job.started).map((job) => job.id))
    }
    r.bridge.client.ask = async (_, text) => {
      const disk = JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8'))
      assert.deepEqual(
        disk.pending.map((job: { started: boolean }) => job.started),
        [true, true, true]
      )
      calls.push(text)
      return { text: 'answer', page: undefined }
    }
    const push = await feed(r, link)
    const two = message('two')
    two.item_list[0].ref_msg = { svr_id: 'one' }
    await push(message('one'))
    await delay(200)
    await push(two, message('three'), two)
    await delay(350)
    assert.equal(calls.length, 0)
    await until(() => !r.state.pending.length)
    await r.stop()
    assert.deepEqual(calls, ['one\n> one\ntwo\nthree'])
    assert.deepEqual(sent, ['context three → answer'])
    assert.deepEqual(
      claimed.find((ids) => ids.length),
      ['one', 'two', 'three']
    )
    const disk = JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8'))
    assert.deepEqual(disk.seen, ['one', 'two', 'three'])
    assert.deepEqual(disk.pending, [])
  }))

test('each burst member resolves its own original by server or item ID, including item-only originals', () =>
  fixture(async (r, link, sent) => {
    const calls: string[] = []
    r.bridge.client.ask = async (_, text) => {
      calls.push(text)
      return { text: 'answer', page: undefined }
    }
    const push = await feed(r, link)
    const first = {
      ...message('first'),
      ...parseWire(
        '{"message_id":18446744073709551615,"item_list":[' +
          '{"type":1,"msg_id":" ","text_item":{"text":"first"}},' +
          '{"type":1,"msg_id":18446744073709551614},{"type":1,"msg_id":34}]}'
      )
    }
    const second = message('second')
    delete second.message_id
    second.item_list[0].msg_id = '18446744073709551613'
    await push(first, second)
    await until(() => !r.state.pending.length)
    assert.deepEqual(r.state.quotes, {
      '18446744073709551615': 'first',
      '18446744073709551614': 'first',
      '18446744073709551613': 'second'
    })
    await push(
      quoting('one', { message_item: { type: 1, msg_id: '18446744073709551614' } }),
      message('plain'),
      quoting('two', { svr_id: '18446744073709551613' }),
      quoting('three', { svr_id: '18446744073709551615' })
    )
    await until(() => !r.state.pending.length)
    assert.deepEqual(calls, [
      'first\nsecond',
      '> first\none\nplain\n> second\ntwo\n> first\nthree'
    ])
    assert.deepEqual(sent, ['context second → answer', 'context three → answer'])
  }))

test('a media-only burst can quote a queued voice transcript with a legacy numeric item ID', () =>
  fixture(async (r, link, sent) => {
    const calls: string[] = []
    r.bridge.client.ask = async (_, text) => {
      calls.push(text)
      return { text: 'answer', page: undefined }
    }
    const first = message('voice')
    delete first.message_id
    first.item_list = JSON.parse('[{"type":3,"msg_id":42,"voice_item":{"text":"heard"}}]')
    const next = message('next')
    next.item_list = [
      { type: 3, voice_item: { text: 'follow' }, ref_msg: { message_item: { type: 3, msg_id: '42' } } }
    ]
    const push = await feed(r, link)
    await push(first, next)
    await until(() => !r.state.pending.length)
    assert.deepEqual(calls, ['heard\n> heard\nfollow'])
    assert.deepEqual(sent, ['context next → answer'])
  }))

test('quote cache keeps 128 entries of 4000 UTF-16 units and never sends a miss to WeChat', () =>
  fixture(async (r, link, sent) => {
    for (let i = 0; i < 128; i++) r.bridge.remember('old' + i, 'prior ' + i)
    const long = '🌊'.repeat(2000) + 'tail'
    const original = { ...message(long), message_id: 'same' }
    original.item_list[0].msg_id = 'same'
    const calls: string[] = []
    r.bridge.client.ask = async (_, text) => {
      calls.push(text)
      throw Error('turn-failed')
    }
    const run = (m: Incoming) => assert.rejects(r.bridge.handle(link, m, signal), /turn-failed/)
    await run(original)
    assert.equal(Object.keys(r.state.quotes).length, 128)
    assert.equal(r.state.quotes.same, long.slice(0, 4000))
    assert.equal(r.state.quotes.old0, undefined)
    assert.equal(r.state.quotes.old1, 'prior 1')
    await run(quoting('again', { svr_id: 'same' }))
    await run(quoting('lost', { svr_id: 'old0' }))
    r.state.config.language = 'zh'
    await run(quoting('lost too', { message_item: { type: 1, msg_id: 'old0' } }))
    assert.deepEqual(calls, [
      long,
      '> ' + long.slice(0, 4000) + '\nagain',
      '> [Quoted message]\nlost',
      '> [引用消息]\nlost too'
    ])
    assert.equal(Object.keys(r.state.quotes).length, 128)
    assert.deepEqual(sent, [])
  }))

test('a cached bot reply and quoted commands cannot route a message or change the default bot', () =>
  fixture(async (r, link, sent) => {
    const calls: string[][] = []
    r.bridge.client.ask = async (bot, text) => {
      calls.push([bot, text])
      return { text: bot === 'Alpha' ? '/use Beta' : '@Alpha /help', page: undefined }
    }
    link.text = Link.prototype.text.bind(link)
    link.send = async (part) => {
      sent.push(part.text_item!.text)
      return String(sent.length)
    }
    const run = (m: Incoming) => r.bridge.handle(link, m, signal)
    await run(message('start'))
    await run(quoting('@Beta next', { message_item: { type: 1, msg_id: '1' } }))
    assert.equal(r.state.config.defaultBot, 'Alpha')
    await run(quoting('/use Beta', { title: '/use Alpha' }))
    const voice = message('voice')
    voice.item_list = [{ type: 3, voice_item: { text: '/use Alpha' }, ref_msg: { svr_id: '2' } }]
    await run(voice)
    assert.equal(r.state.config.defaultBot, 'Beta')
    assert.deepEqual(calls, [
      ['Alpha', 'start'],
      ['Beta', '> /use Beta\nnext'],
      ['Beta', '> @Alpha /help\n/use Alpha']
    ])
    assert.deepEqual(sent, ['/use Beta', '@Alpha /help', 'Default bot · Beta', '@Alpha /help'])
  }))

test('image before text and late image after text preserve input and download order', () =>
  fixture(async (r, link, sent) => {
    const original = globalThis.fetch
    const files: string[] = [],
      calls: string[] = []
    globalThis.fetch = async (url) => {
      const name = new URL(String(url)).searchParams.get('encrypted_query_param')!
      files.push(name)
      return new Response(new Uint8Array(crypt(Buffer.from(name), Buffer.alloc(16))))
    }
    try {
      r.bridge.client.ask = async (_, text) => {
        const values = []
        for (const line of text.split('\n')) {
          const file = line.split(' · ')[1]
          values.push(file ? await readFile(file, 'utf8') : line)
        }
        calls.push(values.join(' '))
        return { text: 'reply', page: undefined }
      }
      const push = await feed(r, link)
      await push(image('first'))
      await delay(560)
      assert.deepEqual(files, [])
      await push(message('who'))
      await until(() => !r.state.pending.length)
      await push(message('compare'))
      await delay(100)
      await push(image('second'), image('third'))
      await until(() => !r.state.pending.length)
      assert.deepEqual(files, ['first', 'second', 'third'])
      assert.deepEqual(calls, ['first who', 'compare second third'])
      assert.deepEqual(sent, ['context who → reply', 'context third → reply'])
    } finally {
      globalThis.fetch = original
    }
  }))

test('drain seals immediately, stop keeps the unclaimed burst for restart', () =>
  fixture(async (r, link, sent) => {
    r.bridge.client.ask = async (_, text) => ({ text, page: undefined })
    const push = await feed(r, link)
    await push(message('a'), message('b'))
    await until(() => r.bridge.queue.pending.has('Alpha'))
    await r.stop()
    assert.equal(sent.length, 0)
    assert.deepEqual(
      r.state.pending.map((j) => j.started),
      [undefined, undefined]
    )
    await r.start()
    await until(() => r.bridge.queue.pending.has('Alpha'))
    const now = Date.now()
    await r.stop(true)
    await until(() => r.mode === 'paused')
    assert.ok(Date.now() - now < 450)
    assert.deepEqual(sent, ['context b → a\nb'])
  }))

test('a write command and /use close the affected turns while read commands bypass the FIFO', () =>
  fixture(async (r, link, sent) => {
    const first = gate(),
      calls: string[] = []
    let steers = 0
    r.bridge.client.steer = async () => {
      steers++
      return undefined
    }
    r.bridge.client.ask = async (id, text, _s, _o, active) => {
      calls.push(id + '/' + text)
      active?.accepted('original')
      if (text === 'first') await first.promise
      return { text, page: undefined }
    }
    r.bridge.client.create = async () => ({
      id: 'next',
      home: false,
      title: 'new',
      closed: false,
      lastActivityAt: 0
    })
    const push = await feed(r, link)
    try {
      await push(message('first'))
      await until(() => calls.length === 1)
      await push(
        ...['/status', 'after', '/new', 'new chat', '@Beta other', 'back', '/use Beta', 'last'].map(
          message
        )
      )
      await until(() => calls.includes('Beta/last'))
      assert.ok(sent.some((t) => t.startsWith('context /status')))
      assert.deepEqual(calls, ['Alpha/first', 'Beta/other', 'Beta/last'])
      assert.equal(steers, 0)
    } finally {
      first.release()
    }
    await until(() => !r.state.pending.length)
    assert.deepEqual(calls.slice(3), ['Alpha/after', 'next/new chat', 'next/back'])
    assert.equal(r.state.config.defaultBot, 'Beta')
  }))

// Use the real Orca client and a controlled CLI / journal. A shared wait
// deliberately settles after the opener's wait, just like a late receipt.
for (const verdict of ['shared', 'own', 'refused', 'unproven', 'send-refused'] as const)
  test('running burst through --now: ' + verdict, () =>
    fixture(async (r, link, sent) => {
      const finish = gate(),
        late = gate()
      const original = globalThis.fetch
      const calls: { now: boolean; text: string }[] = []
      const client = r.bridge.client
      let completed = false,
        fileReady = false
      const transcript: { kind: string; role: string; text: string }[] = []
      const add = (role: string, text: string) => transcript.push({ kind: 'message', role, text })
      client.history = async () => ({
        fence: 1,
        working: !completed,
        items: [],
        latestTurn: {
          itemId: 't',
          turn: {
            turnId: 't',
            userItemId: 'orca:op1',
            outcome: completed ? 'success' : undefined,
            state: completed ? 'completed' : 'running'
          }
        }
      })
      client.run = async (args) => {
        if (args[1] === 'read')
          return { kind: 'chat', orcaSessionId: 'Alpha', entries: transcript.slice() }
        if (args[1] === 'send') {
          const text = args.find((arg) => arg.startsWith('--text='))!.slice(7)
          const now = args.includes('--now')
          if (now && verdict === 'shared') {
            const file = text.split(' · ')[1].split('\n')[0]
            fileReady = (await readFile(file, 'utf8')) === 'image'
          }
          calls.push({ now, text })
          if (now && verdict === 'send-refused') throw Error('send-refused')
          if (!now || verdict === 'shared') add('user', text)
          return {
            status: 'accepted',
            receipt: {
              kind: 'chat',
              orcaSessionId: 'Alpha',
              requestId: 'req' + calls.length,
              chat: { sessionId: 'Alpha', operationId: 'op' + calls.length }
            }
          }
        }
        assert.equal(args[1], 'wait')
        const requestId = args[2]
        if (requestId === 'req1') {
          await finish.promise
          completed = true
          add('assistant', 'final')
        } else if (requestId === 'req2') {
          if (verdict === 'refused' || verdict === 'unproven') return { requestId, status: verdict }
          await late.promise
          if (verdict === 'own') {
            add('user', calls[1].text)
            add('assistant', 'second')
          }
          return { requestId, status: 'done', turn: verdict, outcome: 'success' }
        } else add('assistant', 'backlog')
        return { requestId, status: 'done', turn: 'own', outcome: 'success' }
      }
      if (verdict === 'shared') {
        globalThis.fetch = async () =>
          new Response(new Uint8Array(crypt(Buffer.from('image'), Buffer.alloc(16))))
        r.state.config.progressUpdates.bots.Alpha = true
      }
      try {
        const push = await feed(r, link)
        await push(message('first'))
        await until(() => calls.length === 1)
        add('assistant', 'interim')
        if (verdict === 'shared') {
          await delay(1000)
          await push(image('late image'))
        } else await push(message('amend'))
        await push(verdict === 'shared' ? quoting('more', { svr_id: 'first' }) : message('more'))
        await until(() => calls.length === 2)
        assert.equal(calls[0].now, false)
        assert.equal(calls[1].now, true)
        assert.doesNotMatch(calls[1].text, /WECHAT_PROGRESS/)
        if (verdict === 'shared') assert.match(calls[1].text, /\n> first\nmore$/)
        else assert.equal(calls[1].text, 'amend\nmore')
        if (verdict === 'refused' || verdict === 'send-refused') {
          await until(() => !r.state.pending[1].started)
          await push(message('tail'))
          await delay(540)
          assert.equal(calls.length, 2)
        }
        finish.release()
        await until(() => completed)
        if (verdict === 'shared') {
          assert.ok(fileReady)
          assert.deepEqual(sent, [])
          if (process.platform !== 'win32') assert.match(calls[0].text, /^\[WECHAT_PROGRESS ref=/)
        }
        late.release()
        await until(() => !r.state.pending.length)
        if (verdict === 'shared') {
          assert.deepEqual(sent, ['context more → final'])
          assert.equal(r.state.bindings.Alpha.turns, 1)
        } else if (verdict === 'own') {
          assert.deepEqual(sent, ['context first → final', 'context more → second'])
          assert.equal(calls.length, 2)
        } else if (verdict === 'unproven') {
          assert.deepEqual(sent, ['context first → final'])
          assert.equal(calls.length, 2)
          assert.equal(diagnostics(r, 'reply-unverified'), 1)
        } else {
          assert.deepEqual(sent, ['context first → final', 'context tail → backlog'])
          assert.deepEqual(calls[2], { now: false, text: 'amend\nmore\ntail' })
        }
        assert.equal(r.state.seen.length, calls.length === 2 ? 3 : 4)
      } finally {
        finish.release()
        late.release()
        globalThis.fetch = original
      }
    })
  )

test('two bursts can join one long turn before either wait settles, in admission order', () =>
  fixture(async (r, link, sent) => {
    const done = gate(),
      first = gate(),
      second = gate()
    const steers: string[] = []
    const client = r.bridge.client
    client.ask = async (_id, _text, _s, _o, active) => {
      active?.accepted('original')
      await done.promise
      return { text: 'joined', page: undefined }
    }
    client.steer = async (_, _op, text) => {
      steers.push(text)
      const wait = steers.length === 1 ? first : second
      return {
        placed: Promise.resolve(true),
        verdict: wait.promise.then(() => ({ kind: 'shared' as const }))
      }
    }
    try {
      const push = await feed(r, link)
      await push(message('question'))
      await until(() => !!r.state.pending[0]?.started)
      await push(message('one'))
      await until(() => steers.length === 1)
      await push(message('two'))
      await until(() => steers.length === 2)
      second.release()
      done.release()
      await delay(20)
      assert.deepEqual(sent, [])
      first.release()
      await until(() => !r.state.pending.length)
      assert.deepEqual(steers, ['one', 'two'])
      assert.deepEqual(sent, ['context two → joined'])
    } finally {
      first.release()
      second.release()
      done.release()
    }
  }))

test('an already busy bot collects ordinary backlog across separate quiet windows', () =>
  fixture(async (r, link, sent) => {
    const hold = gate()
    const edit = r.bridge.queue.run('Alpha', () => hold.promise)
    const calls: string[] = []
    r.bridge.client.ask = async (_, text) => {
      calls.push(text)
      return { text: 'answer', page: undefined }
    }
    try {
      const push = await feed(r, link)
      await push(message('old'))
      await delay(550)
      await push(message('recent'), message('new'))
      assert.equal(
        r.state.pending.some((job) => job.started),
        false
      )
    } finally {
      hold.release()
      await edit
    }
    await until(() => !r.state.pending.length)
    assert.deepEqual(calls, ['old\nrecent\nnew'])
    assert.deepEqual(sent, ['context new → answer'])
  }))

test('drain during discovery keeps same-poll peers together and help never waits for discovery', () =>
  fixture(async (r, link, sent) => {
    const hold = gate()
    r.bridge.client.bots = async () => {
      await hold.promise
      return bots
    }
    r.bridge.client.ask = async (_, text) => ({ text, page: undefined })
    try {
      const push = await feed(r, link)
      await push(message('a'), message('b'), message('/help'), message('c'))
      await until(() => sent.length === 1)
      assert.match(sent[0], /context \/help/)
      await r.stop(true)
    } finally {
      hold.release()
    }
    await until(() => r.mode === 'paused')
    assert.deepEqual(sent.slice(1), ['context b → a\nb', 'context c → c'])
  }))

test('a fallback context cannot enable progress for a merged batch', () =>
  fixture(async (r, link, sent) => {
    r.state.config.progressUpdates.bots.Alpha = true
    const last = message('last')
    delete last.context_token
    r.bridge.client.ask = async (_, text, _s, observer) => {
      assert.equal(text, 'one\nlast')
      assert.equal(observer, undefined)
      return { text: 'answer', page: undefined }
    }
    const push = await feed(r, link)
    await push(message('one'), last)
    await until(() => !r.state.pending.length)
    assert.deepEqual(sent, ['context one → answer'])
  }))

test('a failed attachment logs once without discarding the other members', () =>
  fixture(async (r, link, sent) => {
    const bad = image('bad')
    bad.item_list[0].image_item!.media = {}
    r.bridge.client.ask = async (_, text) => ({ text, page: undefined })
    const push = await feed(r, link)
    await push(message('before'), bad, message('after'))
    await until(() => !r.state.pending.length)
    assert.deepEqual(sent, ['context after → before\nafter'])
    assert.equal(diagnostics(r, '缺少附件链接'), 1)
    assert.equal(r.state.seen.length, 3)
  }))

for (const failure of ['stop', 'expired'] as const)
  test('reply interruption keeps every member and skips independent replies: ' + failure, () =>
    fixture(async (r, link) => {
      const entered = gate(),
        ready = gate()
      const calls: string[] = []
      const client = r.bridge.client
      client.ask = async (_, _text, _s, _observer, active) => {
        active!.accepted('original')
        entered.release()
        await ready.promise
        return { text: 'original', page: undefined }
      }
      client.steer = async (_, _op, _text, _s, _live, claim) => {
        await claim!()
        ready.release()
        return {
          placed: Promise.resolve(false),
          verdict: Promise.resolve({
            kind: 'own' as const,
            answer: { text: 'independent', page: undefined }
          })
        }
      }
      link.text = async (text, s) => {
        calls.push(text)
        if (failure === 'expired') throw new Expired()
        await new Promise((_, reject) =>
          s.addEventListener('abort', () => reject(s.reason), { once: true })
        )
      }
      try {
        const push = await feed(r, link)
        await push(message('one'), message('two'))
        await entered.promise
        await push(message('three'), message('four'))
        await until(() => calls.length > 0)
        if (failure === 'expired') await until(() => r.mode === 'expired')
        await r.stop()
        assert.deepEqual(calls, ['original'])
        assert.deepEqual(r.state.seen, [])
        assert.deepEqual(
          r.state.pending.map((j) => [j.id, j.started]),
          ['one', 'two', 'three', 'four'].map((id) => [id, true])
        )
      } finally {
        ready.release()
      }
    })
  )

test('a failed target check logs once and leaves the next group intact', () =>
  fixture(async (r, link, sent) => {
    const first = gate()
    let checks = 0
    const target = r.bridge.target.bind(r.bridge)
    r.bridge.target = async (...args) => {
      if (!checks++) {
        await first.promise
        throw Error('no-chat')
      }
      return target(...args)
    }
    r.bridge.client.ask = async (_, text) => ({ text, page: undefined })
    const push = await feed(r, link)
    try {
      await push(message('one'), message('two'), message('three'))
      await until(() => checks === 1)
      await push(message('next'))
    } finally {
      first.release()
    }
    await until(() => !r.state.pending.length)
    assert.deepEqual(sent, ['context next → next'])
    assert.equal(diagnostics(r, 'no-chat'), 1)
  }))

test('queued refresh failure logs once per group and rechecks the next group', () =>
  fixture(async (r, link, sent) => {
    const blocked = gate()
    const edit = r.bridge.queue.run('Alpha', () => blocked.promise)
    let calls = 0
    r.bridge.client.bots = async () => (++calls === 2 ? [] : bots)
    r.bridge.client.ask = async (_, text) => ({ text, page: undefined })
    const push = await feed(r, link)
    try {
      await push(...['one', 'two', '/help', 'later'].map(message))
      await until(() => r.state.pending.filter((job) => job.botId).length === 3)
    } finally {
      blocked.release()
      await edit
    }
    await until(() => !r.state.pending.length)
    assert.deepEqual(
      sent.filter((t) => !t.startsWith('context /help')),
      ['context later → later']
    )
    assert.equal(diagnostics(r, 'target-changed'), 1)
  }))

test('independent then shared waits never move a reply context or interim answer onto the opener', () =>
  fixture(async (r, link, sent) => {
    const client = r.bridge.client
    const finish = gate(),
      verdict = gate()
    const steered: string[] = []
    let joined: string[] | undefined
    client.ask = async (_, _text, _s, _o, active) => {
      active!.accepted('opener')
      await finish.promise
      joined = await active!.closed()
      return { text: 'main', page: undefined }
    }
    client.steer = async (_, _op, text, _s, _live, claim) => {
      await claim!()
      steered.push(text)
      return {
        placed: Promise.resolve(true),
        verdict:
          text === 'one'
            ? verdict.promise.then(() => ({
                kind: 'own' as const,
                answer: { text: 'interim', page: undefined }
              }))
            : Promise.resolve({ kind: 'shared' as const })
      }
    }
    try {
      const push = await feed(r, link)
      await push(message('main'))
      await until(() => !!r.state.pending[0]?.started)
      await push(message('one'))
      await until(() => steered.length === 1)
      await push(message('two'))
      await until(() => steered.length === 2)
      finish.release()
      verdict.release()
      await until(() => !r.state.pending.length)
      assert.deepEqual(joined, [])
      assert.deepEqual(sent, ['context main → main'])
      assert.equal(diagnostics(r, 'shared-turn'), 1)
    } finally {
      finish.release()
      verdict.release()
    }
  }))

test('an unresolved refusal cannot be overtaken by a later follow-up', () =>
  fixture(async (r, link, sent) => {
    const verdict = gate(),
      finish = gate()
    const steered: string[] = []
    const client = r.bridge.client
    client.ask = async (_, text, _s, _o, active) => {
      if (text === 'main') {
        active!.accepted('op')
        await finish.promise
      }
      return { text, page: undefined }
    }
    client.steer = async (_, _op, text, _s, _live, claim) => {
      await claim!()
      steered.push(text)
      return {
        placed: verdict.promise.then(() => false),
        verdict: verdict.promise.then(() => ({ kind: 'retry' as const }))
      }
    }
    try {
      const push = await feed(r, link)
      await push(message('main'))
      await until(() => !!r.state.pending[0]?.started)
      await push(message('one'))
      await until(() => steered.length === 1)
      await push(message('two'))
      await delay(600)
      assert.deepEqual(steered, ['one'])
      verdict.release()
      finish.release()
      await until(() => !r.state.pending.length)
      assert.deepEqual(sent, ['context main → main', 'context two → one\ntwo'])
    } finally {
      finish.release()
      verdict.release()
    }
  }))

test('retry save failure keeps completed replies and an ordered retry', () =>
  fixture(async (r, link, sent) => {
    const client = r.bridge.client
    const finish = gate(),
      own = gate()
    const save = r.save.bind(r)
    let failed = false,
      count = 0
    client.ask = async (_, text, _s, _o, active) => {
      if (text === 'main') {
        active!.accepted('op')
        await finish.promise
      }
      return { text, page: undefined }
    }
    client.steer = async (_, _op, text, _s, _live, claim) => {
      await claim!()
      count++
      if (text === 'one')
        return {
          placed: Promise.resolve(true),
          verdict: own.promise.then(() => ({
            kind: 'own' as const,
            answer: { text: 'separate', page: undefined }
          }))
        }
      r.save = async (...args) => {
        if (!failed && !r.state.pending.find((j) => j.id === 'two')?.started) {
          failed = true
          throw Error('disk')
        }
        await save(...args)
      }
      return { placed: Promise.resolve(false), verdict: Promise.resolve({ kind: 'retry' as const }) }
    }
    try {
      const push = await feed(r, link)
      await push(message('main'))
      await until(() => !!r.state.pending[0]?.started)
      await push(message('one'))
      await until(() => count === 1)
      await push(message('two'))
      await until(() => failed)
      own.release()
      finish.release()
      await until(() => !r.state.pending.length)
      assert.deepEqual(sent, ['context main → main', 'context one → separate', 'context two → two'])
      assert.ok(r.state.logs.some((l) => l.en.includes('save the queued')))
    } finally {
      finish.release()
      own.release()
    }
  }))

test('each running bot accepts follow-ups across other bots and read commands', () =>
  fixture(async (r, link, sent) => {
    const finish = gate()
    const open: string[] = [],
      steered: string[] = []
    const client = r.bridge.client
    client.ask = async (id, text, _s, _o, active) => {
      open.push(id + '/' + text)
      active!.accepted('op')
      await finish.promise
      return { text: id, page: undefined }
    }
    client.steer = async (id, _op, text, _s, _live, claim) => {
      await claim!()
      steered.push(id + '/' + text)
      return {
        placed: Promise.resolve(true),
        verdict: finish.promise.then(() => ({ kind: 'shared' as const }))
      }
    }
    try {
      const push = await feed(r, link)
      await push(message('start'), message('@Beta other'))
      await until(() => open.length === 2)
      await push(...['/status', '@Beta /bots', '/help', 'a', '@Beta b'].map(message))
      await until(() => steered.length === 2)
      assert.deepEqual(steered.sort(), ['Alpha/a', 'Beta/b'])
      assert.equal(sent.length, 3)
      finish.release()
      await until(() => !r.state.pending.length)
      assert.ok(sent.includes('context a → Alpha'))
      assert.ok(sent.includes('context @Beta b → Beta'))
      assert.equal(open.length, 2)
    } finally {
      finish.release()
    }
  }))

test('unexpected steering error logs no payload and an unclaimed retry skips the extra save', () =>
  fixture(async (r, link, sent) => {
    const finish = gate()
    const client = r.bridge.client
    let saves = 0
    const save = r.save.bind(r)
    client.ask = async (_, text, _s, _o, active) => {
      if (text === 'start') {
        active!.accepted('original')
        await finish.promise
      }
      return { text, page: undefined }
    }
    client.steer = async () => {
      r.save = (...args) => {
        saves++
        return save(...args)
      }
      throw Error('private follow-up content')
    }
    try {
      const push = await feed(r, link)
      await push(message('start'))
      await until(() => !!r.state.pending[0]?.started)
      await push(message('next'))
      await until(() => r.state.logs.some((l) => l.en.includes('Could not submit')))
      assert.doesNotMatch(JSON.stringify(r.state.logs), /private follow-up content/)
      assert.equal(saves, 0)
      finish.release()
      await until(() => !r.state.pending.length)
      assert.deepEqual(sent, ['context start → start', 'context next → next'])
    } finally {
      finish.release()
    }
  }))

test('direct dispatch uses the default claim instead of claiming an empty group', () =>
  fixture(async (r, link) => {
    let claims = 0
    r.bridge.client.ask = async () => ({ text: 'answer', page: undefined })
    await r.bridge.handle(link, message('hello'), signal, async (jobs) => {
      assert.equal(jobs, undefined)
      claims++
    })
    assert.equal(claims, 1)
  }))

test('blank contexts preserve the last useful context even on error and never enable progress', () =>
  fixture(async (r, link, sent) => {
    link.credentials.context = 'fallback'
    const item = { ...message('blank'), context_token: '   ' }
    delete r.state.bindings.Alpha
    const push = await feed(r, link)
    await push(item)
    assert.equal(link.credentials.context, 'fallback')
    assert.equal(r.state.pending[0].originalContext, false)
    await until(() => !r.state.pending.length)
    assert.deepEqual(sent, [])
    assert.equal(diagnostics(r, 'no-chat'), 1)
  }))

test('partial media failures keep good inputs in order and log errors only in Orca', () =>
  fixture(async (r, link, sent) => {
    for (const key of [
      '缺少附件链接',
      '附件密钥无效',
      '附件过大',
      '拒绝非微信 CDN 地址',
      '缺少上传地址'
    ]) {
      const pair = describe(Error(key))
      assert.notEqual(pair[0], describe(Error('unknown'))[0])
      assert.notEqual(pair[1], describe(Error('unknown'))[1])
    }
    const prior = globalThis.fetch
    const item = quoting('keep', { message_item: image('nested').item_list[0], title: 'photo' })
    const downloads: string[] = []
    item.item_list.push(
      ...image('good').item_list,
      { type: 3, voice_item: { text: 'heard' } },
      { type: 2, image_item: { media: {} } },
      ...image('broken').item_list,
      {
        type: 4,
        file_item: { media: image('file').item_list[0].image_item!.media, file_name: 'a.txt' }
      },
      ...message('tail').item_list
    )
    globalThis.fetch = async (url) => {
      const name = new URL(String(url)).searchParams.get('encrypted_query_param')!
      downloads.push(name)
      if (name === 'broken') return new Response(null, { status: 503 })
      return new Response(new Uint8Array(crypt(Buffer.from(name), Buffer.alloc(16))))
    }
    try {
      r.bridge.client.ask = async (_, text) => {
        const lines = await Promise.all(
          text.split('\n').map((line) => {
            const file = line.split(' · ')[1]
            return file ? readFile(file, 'utf8') : line
          })
        )
        assert.deepEqual(lines, ['> photo', 'keep', 'good', 'heard', 'file', 'tail'])
        return { text: 'answer', page: undefined }
      }
      await r.bridge.handle(link, item, signal)
      assert.deepEqual(downloads, ['good', 'broken', 'file'])
      assert.equal(r.state.quotes.keep, 'keep\nheard\ntail')
      assert.deepEqual(sent, ['context keep → answer'])
      assert.equal(diagnostics(r, '缺少附件链接'), 1)
    } finally {
      globalThis.fetch = prior
    }
  }))

test('a read boundary survives a refused follow-up returning to the backlog', async () => {
  const lane = new Inbound('Alpha')
  const add = (text: string) =>
    lane.add({ at: 0, text, message: message(text), quotes: [], claim: async () => {} })
  const first = add('before')
  const sent = await lane.take(signal, () => true)
  lane.cut()
  const second = add('after')
  lane.pending.unshift(...sent)
  const retry = await lane.take(signal)
  assert.deepEqual(
    retry.map((m) => m.text),
    ['before']
  )
  lane.finish(retry)
  const tail = await lane.take(signal)
  assert.deepEqual(
    tail.map((m) => m.text),
    ['after']
  )
  lane.finish(tail)
  await Promise.all([first, second])
})

test('final delivery awaits each message and attachment before the next operation', () =>
  fixture(async (r, link) => {
    const home = process.env.HOME,
      profile = process.env.USERPROFILE,
      fetch = globalThis.fetch
    const first = gate(),
      uploaded = gate()
    const order: string[] = []
    let work: Promise<void> | undefined
    try {
      process.env.HOME = process.env.USERPROFILE = r.dir
      r.dir = join(r.dir, 'state')
      await mkdir(r.dir)
      await mkdir(outbox(), { recursive: true })
      const markers = []
      for (const file of ['one.txt', 'two.txt', 'three.txt']) {
        const path = join(outbox(), file)
        await writeFile(path, 'demo')
        markers.push('[WECHAT_FILE:' + path + ']')
      }
      const [a, b, c] = markers
      const text = ['before', a, 'middle', '[WECHAT_SPLIT]', 'last', b, a, c].join('\n')
      r.bridge.client.ask = async () => ({ text, page: undefined })
      link.text = Link.prototype.text.bind(link)
      link.post = async (endpoint) => {
        assert.equal(endpoint, 'getuploadurl')
        order.push('upload')
        return { upload_param: 'ticket' }
      }
      globalThis.fetch = async () => new Response(null, { headers: { 'x-encrypted-param': 'test' } })
      link.send = async (part, _s, context) => {
        assert.equal(context, 'context test')
        const value = part.text_item?.text ?? part.file_item!.file_name
        order.push(value)
        if (value === 'before') await first.promise
        if (value === 'one.txt') await uploaded.promise
        return String(order.length)
      }
      work = r.bridge.handle(link, message('test'), signal)
      await until(() => order.length > 0)
      assert.deepEqual(order, ['before'])
      first.release()
      await until(() => order.includes('one.txt'))
      assert.deepEqual(order, ['before', 'upload', 'one.txt'])
      uploaded.release()
      await work
      assert.deepEqual(order, [
        'before',
        'upload',
        'one.txt',
        'middle',
        'last',
        'upload',
        'two.txt',
        'upload',
        'three.txt'
      ])
      assert.equal(r.state.quotes['4'], 'middle')
      assert.equal(r.state.bindings.Alpha.turns, 1)
    } finally {
      first.release()
      uploaded.release()
      await work?.catch(() => {})
      if (home === undefined) delete process.env.HOME
      else process.env.HOME = home
      if (profile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = profile
      globalThis.fetch = fetch
    }
  }))

for (const failure of ['stop', 'abort', 'expired'] as const)
  test('an interrupted second final message preserves the entire batch: ' + failure, () =>
    fixture(async (r, link, sent) => {
      const answer = ['begin', 'middle', 'end'].join('\n[WECHAT_SPLIT]\n')
      r.bridge.client.ask = async () => ({ text: answer, page: undefined })
      link.text = async (text, s) => {
        sent.push(text)
        if (text !== 'middle') return
        if (failure === 'expired') throw new Expired()
        if (failure === 'abort') throw new DOMException('interrupted', 'AbortError')
        await new Promise((_, reject) =>
          s.addEventListener('abort', () => reject(s.reason), { once: true })
        )
      }
      const push = await feed(r, link)
      await push(message('first'), message('second'))
      await until(() => sent.length === 2)
      if (failure !== 'stop')
        await until(() => r.mode === (failure === 'expired' ? 'expired' : 'paused'))
      await r.stop()
      assert.deepEqual(sent, ['begin', 'middle'])
      assert.deepEqual(r.state.seen, [])
      assert.deepEqual(
        r.state.pending.map((job) => [job.id, job.started]),
        [
          ['first', true],
          ['second', true]
        ]
      )
    })
  )

test('an oversized code block travels once as a generated document with the original bytes', () =>
  fixture(async (r, link, sent) => {
    const fetch = globalThis.fetch
    const code = '```ts\n' + '代码'.repeat(1000) + '\n```'
    const text = ['intro', code, 'done'].join('\n[WECHAT_SPLIT]\n')
    r.bridge.client.ask = async () => ({ text, page: undefined })
    let key = Buffer.alloc(0)
    link.post = async (_, data) => {
      key = Buffer.from((data as { aeskey: string }).aeskey, 'hex')
      return { upload_param: 'ticket' }
    }
    globalThis.fetch = async (_, init) => {
      const decoded = crypt(Buffer.from(init!.body as Uint8Array), key, true)
      assert.equal(decoded.toString(), code)
      return new Response(null, { headers: { 'x-encrypted-param': 'test' } })
    }
    link.send = async (part, _, context) => {
      sent.push(context + ' → ' + part.file_item!.file_name)
      return undefined
    }
    try {
      await r.bridge.handle(link, message('sample'), signal)
      assert.deepEqual(sent, [
        'context sample → intro',
        'context sample → reply-1.txt',
        'context sample → done'
      ])
    } finally {
      globalThis.fetch = fetch
    }
  }))

test('Home chat delivers the last reply across mail and withholds unsafe shared turns', () =>
  fixture(async (r, link, sent) => {
    r.state.config.language = 'zh'
    r.state.config.allowHome = true
    r.state.config.progressUpdates.bots.Alpha = true
    r.state.bindings.Alpha.home = true
    const client = r.bridge.client
    client.chats = async () => [{ id: 'Alpha', home: true, title: 'chat', closed: false, lastActivityAt: 1 }]
    const entry = (role: string, text: string) => ({ kind: 'message', role, text })
    const mail = entry('user', '──── From: Agent (status) ────\nSubject: Test\n\n[Agent mail. Status.]')
    const final = entry('assistant', '最终答复')
    const interim = entry('assistant', '正在查')
    const cases = [
      {
        name: 'shared',
        tail: [interim, entry('tool', 'run'), mail, mail, entry('tool', 'done'), final],
        ok: true
      },
      { name: 'own', tail: [interim, mail, mail, final], ok: true },
      { name: 'background', tail: [final], ok: true },
      { name: 'desktop', tail: [interim, entry('user', '其他问题'), final] },
      { name: 'silent', tail: [interim, mail, entry('assistant', 'NO_REPLY')] },
      { name: 'empty', tail: [interim, mail, entry('assistant', '')] },
      { name: 'missing', tail: [] }
    ]
    const transcript = Array.from({ length: 13 }, () => entry('assistant', 'previous'))
    let current = cases[0]
    const payloads: string[] = []
    client.run = async (args) => {
      if (args[1] === 'read') return { kind: 'chat', orcaSessionId: 'Alpha', entries: transcript.slice() }
      if (args[1] === 'send') {
        const payload = args.at(-1)!.slice('--text='.length)
        payloads.push(payload)
        current = cases[payloads.length - 1]
        if (current.name === 'background') transcript.push(mail, interim)
        transcript.push(entry('user', payload))
        return {
          status: 'accepted',
          receipt: {
            kind: 'chat',
            orcaSessionId: 'Alpha',
            requestId: current.name,
            chat: { sessionId: 'Alpha', operationId: current.name }
          }
        }
      }
      transcript.push(...current.tail)
      return {
        requestId: current.name,
        status: 'done',
        outcome: 'success',
        turn: current.name === 'own' ? 'own' : 'shared'
      }
    }
    enqueue(
      r.state,
      cases.flatMap(({ name }) => [message(name), { ...message('/help'), message_id: 'cut-' + name }])
    )
    await feed(r, link)
    await until(() => !r.state.pending.length)
    assert.equal(payloads.length, cases.length)
    if (process.platform !== 'win32') assert.match(payloads[0], /^\[WECHAT_PROGRESS ref=.*\]\nshared$/)
    assert.deepEqual(
      sent.filter((line) => !line.startsWith('context /help')),
      cases.filter(({ ok }) => ok).map(({ name }) => 'context ' + name + ' → 最终答复')
    )
    assert.equal(diagnostics(r, 'shared-turn'), 4)
    assert.ok(r.snapshot().logs.some((row) => row.text === '本轮合并了其他输入，请在 Orca 查看。'))
  }))

test('pacing is bounded and skips urgent messages and acknowledgments', () => {
  const casual = pauseMs('天气如何', '有太阳', '出门走走吧')
  assert.ok(casual >= 500 && casual <= 2000)
  assert.equal(pauseMs('今天呢', '晴'.repeat(500), '可以出门'), pauseMs('今天呢', '晴', '可以出门'))
  assert.equal(pauseMs('今天呢', '晴', '晴'.repeat(500)), 2000)
  assert.equal(pauseMs('检查部署', '第一条', '甲'.repeat(500)), 350)
  for (const request of ['检查部署', 'build report']) {
    const work = pauseMs(request, '第一条', '第二条')
    assert.ok(work >= 100 && work <= 350)
  }
  assert.equal(pauseMs('紧急', '第一条', '第二条'), 0)
  assert.equal(pauseMs('asap', 'one', 'two'), 0)
  assert.equal(pauseMs('你好', '收到。', '再见'), 0)
  assert.equal(pauseMs('test', 'one', 'OK!'), 0)
})

test('pauses release timers and abort listeners on timeout, sealing and cancellation', async () => {
  const lane = new Inbound('Alpha')
  const stop = new AbortController()
  const s = stop.signal
  await lane.pause(1, s)
  assert.equal(getEventListeners(s, 'abort').length, 0)
  const gap = lane.pause(60_000, s)
  assert.equal(getEventListeners(s, 'abort').length, 1)
  lane.seal()
  await gap
  await lane.pause(60_000, s)
  assert.equal(getEventListeners(s, 'abort').length, 0)
  const cancelled = new Inbound('Alpha').pause(60_000, s)
  stop.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(getEventListeners(s, 'abort').length, 0)
})

test('single messages, acknowledgments, urgent replies and wire chunks bypass pacing', () =>
  fixture(async (r, link, sent) => {
    const spy = mock.method(Inbound.prototype, 'pause', async () => {})
    const split = '\n[WECHAT_SPLIT]\n'
    const long = '字'.repeat(1801)
    try {
      r.bridge.client.ask = async (_, text) => ({
        text: text === '确认' ? '收到' + split + '完成' : text === '紧急' ? '一' + split + '二' : text,
        page: undefined
      })
      for (const text of ['一\n\n二', '确认', '紧急', long])
        await r.bridge.handle(link, message(text), signal)
      assert.equal(spy.mock.callCount(), 0)
      assert.equal(sent.length, 7)
      const multi = ['一', '二', '三'].join(split)
      await r.bridge.handle(link, message(multi), signal)
      assert.equal(spy.mock.callCount(), 2)
      const longReply = '甲'.repeat(160) + '\n\n' + '乙'.repeat(160)
      await r.bridge.handle(link, message(longReply), signal)
      assert.equal(spy.mock.callCount(), 2)
      assert.equal(sent.at(-1), 'context ' + longReply + ' → ' + longReply)
    } finally {
      spy.mock.restore()
    }
  }))

for (const action of ['arrival', 'drain', 'stop', 'expired'] as const)
  test('interrupting a gap preserves FIFO or the uncertain claim on ' + action, () =>
    fixture(async (r, link, sent) => {
      const pause = Inbound.prototype.pause
      // Age incoming batches past their quiet window without advancing the delivery timer.
      const add = Inbound.prototype.add
      const clock = mock.method(Inbound.prototype, 'add', function (this: Inbound, item: Input) {
        return add.call(this, { ...item, at: item.at - 3000 })
      })
      const spy = mock.method(
        Inbound.prototype,
        'pause',
        function (this: Inbound, ms: number, s: AbortSignal) {
          assert.ok(ms > 0)
          return pause.call(this, 60_000, s)
        }
      )
      try {
        r.bridge.client.ask = async (_, text) => ({
          text: text === 'hello' ? '一\n[WECHAT_SPLIT]\n二\n[WECHAT_SPLIT]\n三' : '新回复',
          page: undefined
        })
        const push = await feed(r, link)
        await push(message('hello'))
        await until(() => spy.mock.callCount() === 1)
        assert.deepEqual(sent, ['context hello → 一'])
        if (action === 'arrival') await push(message('follow'))
        if (action === 'drain') await r.stop(true)
        if (action === 'stop' || action === 'expired') {
          if (action === 'expired') r.expire()
          await r.stop()
          assert.deepEqual(sent, ['context hello → 一'])
          assert.deepEqual(r.state.seen, [])
          assert.equal(r.state.pending[0]?.started, true)
          return
        }
        await until(() => !r.state.pending.length)
        assert.deepEqual(sent, [
          'context hello → 一',
          'context hello → 二',
          'context hello → 三',
          ...(action === 'arrival' ? ['context follow → 新回复'] : [])
        ])
      } finally {
        spy.mock.restore()
        clock.mock.restore()
      }
    })
  )

test('ordinary failures finish typing, log both languages and never send a bridge message', () =>
  fixture(async (r, link, sent) => {
    let typing = 0
    const failures = ['wait-timeout', 'timeout', 'reply-unverified', 'turn-failed', 'send-refused', '/unknown']
    link.typing = () => {
      typing++
      return async () => {
        typing--
      }
    }
    r.bridge.client.ask = async (_, text) => {
      throw Error(text)
    }
    const inputs = failures.map(message)
    inputs.push(
      { ...message('empty'), item_list: [{ type: 3, voice_item: {} }] },
      { ...message('broken'), item_list: [{ type: 2, image_item: { media: {} } }] },
      message('@Missing hello'),
      message('@Alpha ')
    )
    const push = await feed(r, link)
    for (const item of inputs) {
      await push(item)
      r.bridge.flush()
      await until(() => !r.state.pending.length)
      assert.equal(typing, 0)
    }
    assert.deepEqual(sent, [])
    assert.equal(r.state.seen.length, inputs.length)
    enqueue(r.state, inputs)
    assert.equal(r.state.pending.length, 0)
    for (const reason of [...failures, 'no-transcript', '缺少附件链接', 'no-bot', 'empty-message'])
      assert.equal(diagnostics(r, reason), 1, reason)
  }))

test('only explicit commands receive diagnostics, including addressed parameter errors', () =>
  fixture(async (r, link, sent) => {
    delete r.state.bindings.Alpha
    const push = await feed(r, link)
    await push(...['/use', '/use Missing', '@Alpha /continue', '/compact', '/help'].map(message))
    await until(() => !r.state.pending.length)
    for (const [command, reason] of [
      ['/use', 'use-name'],
      ['/use Missing', 'no-bot'],
      ['@Alpha /continue', 'no-chat'],
      ['/compact', 'no-chat']
    ])
      assert.ok(sent.includes('context ' + command + ' → ' + describe(Error(reason))[1]))
    assert.equal(sent.length, 5)
    assert.ok(sent.some((line) => line.startsWith('context /help → /bots')))
  }))

test('failed bot sends and failed command receipts never trigger a second send', () =>
  fixture(async (r, link, sent) => {
    link.text = async (text) => {
      sent.push(text)
      throw Error('iLink HTTP 503')
    }
    r.bridge.client.ask = async () => ({ text: 'real answer', page: undefined })
    const push = await feed(r, link)
    await push(message('question'), message('/help'))
    await until(() => !r.state.pending.length)
    assert.equal(sent.length, 2)
    assert.ok(sent.includes('real answer'))
    assert.ok(sent.some((line) => line.startsWith('/bots')))
    assert.equal(diagnostics(r, 'iLink HTTP 503'), 2)
    assert.equal(r.state.seen.length, 2)
  }))

test('a transcript resembling a slash command cannot switch bots or authorize a receipt', () =>
  fixture(async (r, link, sent) => {
    const heard: string[] = []
    r.bridge.client.ask = async (_, text) => {
      heard.push(text)
      throw Error('turn-failed')
    }
    const push = await feed(r, link)
    for (const text of ['/use Beta', '/help', '@Alpha /status']) {
      await push({ ...message(text), item_list: [{ type: 3, voice_item: { text } }] })
      await until(() => !r.state.pending.length)
    }
    assert.deepEqual(heard, ['/use Beta', '/help', '/status'])
    assert.equal(r.state.config.defaultBot, 'Alpha')
    assert.deepEqual(sent, [])
    assert.equal(diagnostics(r, 'turn-failed'), 3)
  }))
