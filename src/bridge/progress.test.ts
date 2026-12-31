import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mock } from 'node:test'
import { open } from 'node:fs/promises'
import { createConnection, Server } from 'node:net'
import { request } from '../worker.ts'
import { Link, type Incoming } from '../ilink/client.ts'
import { Orca } from '../orca/client.ts'
import { progressEnabled, restoreConfig } from './config.ts'
import { outbox } from './files.ts'
import { fresh } from './idle.ts'
import { incoming } from './format.ts'
import { listenProgress, postProgress } from './progress-ipc.ts'
import { Progress } from './progress.ts'
import { enqueue, Runtime } from './runtime.ts'

const bots = ['alpha', 'beta'].map((id) => ({
  id,
  name: id,
  agent: 'demo',
  folderWorkspaceId: 'folder'
}))
const signal = new AbortController().signal
function message(id: string): Incoming {
  return {
    message_id: id,
    context_token: 'original-' + id,
    message_type: 1,
    from_user_id: 'owner',
    item_list: [{ type: 1, text_item: { text: '@' + id + ' question' } }]
  }
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
async function until(fn: () => boolean) {
  for (let i = 0; i < 300 && !fn(); i++) await delay(10)
  assert.ok(fn())
}
async function fixture(work: (r: Runtime, link: Link, sent: string[]) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'wx-p-'))
  const r = new Runtime(join(home, 'state'))
  const original = process.env.HOME,
    profile = process.env.USERPROFILE
  try {
    process.env.HOME = process.env.USERPROFILE = home
    await r.init()
    r.state.credentials = { owner: 'owner', bot: 'sample', token: 'fixture' }
    r.state.config.progressUpdates.bots = { alpha: true, beta: true }
    const link = new Link(r.state.credentials)
    const sent: string[] = []
    link.typing = () => async () => {}
    link.text = async (text, _s, remember, ctx) => {
      sent.push(ctx + '/' + text)
      remember?.(String(sent.length), text)
    }
    link.updates = async (_, s) =>
      new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason), { once: true }))
    const consume = r.consume.bind(r)
    r.consume = (_, rx, tx) => consume(link, rx, tx)
    for (const b of bots) r.state.bindings[b.id] = fresh('session-' + b.id, 'Sample')
    r.bridge.client.bots = async () => bots
    r.bridge.client.chats = async (bot) => [
      { id: 'session-' + bot.id, title: 'Sample', home: false, closed: false, lastActivityAt: 1 }
    ]
    await work(r, link, sent)
  } finally {
    await r.stop()
    if (original === undefined) delete process.env.HOME
    else process.env.HOME = original
    if (profile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = profile
    await rm(home, { recursive: true, force: true })
  }
}
function register(r: Runtime, link: Link, registry: Progress, id = 'alpha', s = signal) {
  r.state.enabled = true
  enqueue(r.state, [message(id)])
  const job = r.state.pending.find((p) => p.id === id)!
  job.started = true
  job.botId = id
  const turn = registry.register(r, link, job, id, s, () => {})!
  const data = { ref: turn.ref, event: 'ack', text: 'checking', sessionId: 'session-' + id }
  return { turn, data, job }
}

test('progress is opt-in and independently overridable per bot', () => {
  const cfg = restoreConfig()
  assert.equal(progressEnabled(cfg, 'alpha'), false)
  assert.deepEqual(cfg.progressUpdates, { bots: {} })
  assert.equal(cfg.idleCompaction.enabled, true)
  assert.equal(cfg.formatOutboundMarkdown, true)
  cfg.progressUpdates.bots.alpha = true
  assert.equal(progressEnabled(cfg, 'alpha'), true)
  assert.equal(progressEnabled(cfg, 'beta'), false)
  cfg.progressUpdates.bots.beta = false
  assert.equal(progressEnabled(cfg, 'beta'), false)
  assert.throws(() => restoreConfig({ ...cfg, progressUpdates: { bots: { alpha: 1 as any } } }))
})

test('configure rejects malformed patches and merges just the named bots', () =>
  fixture(async (r) => {
    const configure = (patch: unknown) => request(r, { action: 'configure', patch }, signal)
    for (const bad of [null, [], 1, 'x']) {
      await assert.rejects(configure(bad), /invalid/)
      await assert.rejects(configure({ progressUpdates: bad }), /invalid/)
      await assert.rejects(configure({ progressUpdates: { bots: bad } }), /invalid/)
    }
    await assert.rejects(configure({ progressUpdates: { bots: { alpha: 1 } } }), /invalid/)
    assert.deepEqual(r.state.config.progressUpdates.bots, { alpha: true, beta: true })
    await Promise.all(
      ['alpha', 'beta'].map((id) => configure({ progressUpdates: { bots: { [id]: false } } }))
    )
    assert.deepEqual(r.state.config.progressUpdates.bots, { alpha: false, beta: false })
  }))

test('turn references wait for receipts, enforce owner, job, binding and session, and deduplicate atomically', () =>
  fixture(async (r, link, sent) => {
    const p = new Progress()
    try {
      const a = register(r, link, p)
      const b = register(r, link, p, 'beta')
      assert.notEqual(a.turn.ref, b.turn.ref)
      assert.equal(
        p.register(r, link, a.job, 'alpha', signal, () => {}),
        undefined
      )
      for (const patch of [
        { sessionId: b.data.sessionId },
        { sessionId: undefined },
        { botId: 'beta' },
        { contextToken: 'other' },
        { event: 'bad key' },
        { event: '' },
        { event: 1 },
        { text: ' ' },
        { text: '👋'.repeat(601) },
        { file: [] },
        { file: join(r.dir, 'state.json') },
        { ref: 'forged' }
      ])
        assert.equal(await p.submit({ ...a.data, ...patch }), 'rejected')
      assert.equal(await p.submit({ ...a.data, ref: 'X'.repeat(32) }), 'closed')
      assert.deepEqual(
        await Promise.all([p.submit(a.data), p.submit(a.data), p.submit({ ...a.data, text: 'other' })]),
        ['accepted', 'duplicate', 'conflict']
      )
      assert.equal(await p.submit(b.data), 'accepted')
      assert.deepEqual(sent, [])
      link.credentials.context = 'changed'
      b.turn.accepted('second')
      a.turn.accepted('first')
      assert.deepEqual(sent, ['original-beta/checking', 'original-alpha/checking'])
      await a.turn.close()
      assert.equal(await p.submit(a.data), 'closed')
      assert.equal(await p.submit(b.data), 'duplicate')
      r.state.credentials = { ...link.credentials }
      assert.equal(await p.submit(b.data), 'closed')
    } finally {
      p.stop()
    }
  }))

test('binding replacement, unbind, changed context, timeout, cancellation and stopped generation invalidate references', async () => {
  for (const reason of ['bind', 'unbind', 'context', 'timeout', 'abort', 'stop'])
    await fixture(async (r, link, sent) => {
      const registry = new Progress()
      r.bridge.progress = registry
      const controller = new AbortController()
      const { turn, data, job } = register(r, link, registry, 'alpha', controller.signal)
      const now = Date.now
      try {
        assert.equal(await registry.submit(data), 'accepted')
        if (reason === 'bind')
          await request(r, { action: 'bind', bot: 'alpha', chat: 'session-alpha' }, signal)
        if (reason === 'unbind') await request(r, { action: 'unbind', bot: 'alpha' }, signal)
        if (reason === 'context') job.message.context_token = 'changed'
        if (reason === 'timeout') Date.now = () => now() + 7200001
        if (reason === 'abort') controller.abort()
        if (reason === 'stop') registry.stop()
        registry.recheck()
        turn.accepted('late')
        assert.equal(await registry.submit(data), 'closed')
        assert.deepEqual(sent, [])
      } finally {
        Date.now = now
        registry.stop()
      }
    })
})

test('progress media is validated and snapshotted before admission, and content changes conflict', () =>
  fixture(async (r, link, sent) => {
    const p = new Progress(),
      original = globalThis.fetch
    try {
      const { turn, data } = register(r, link, p)
      await mkdir(outbox(), { recursive: true })
      const file = join(outbox(), 'sample.png')
      await writeFile(file, 'fixture')
      const update = { ...data, file }
      const doc = join(outbox(), 'sample.txt')
      await writeFile(doc, 'fixture')
      assert.equal(await p.submit({ ...data, file: doc }), 'rejected')
      assert.equal(await p.submit({ ...update, file: join(r.dir, 'private') }), 'rejected')
      assert.equal(await p.submit(update), 'accepted')
      assert.equal(await p.submit(update), 'duplicate')
      for (const name of ['renamed.png', 'sample.jpg']) {
        const other = join(outbox(), name)
        await writeFile(other, 'fixture')
        assert.equal(await p.submit({ ...update, file: other }), 'conflict')
      }
      await writeFile(file, 'changed')
      assert.equal(await p.submit(update), 'conflict')
      await rm(file)
      assert.equal(await p.submit({ ...data, text: undefined, file: doc, event: 'doc' }), 'accepted')
      link.post = async () => ({ upload_param: 'ticket' })
      globalThis.fetch = async () => new Response(null, { headers: { 'x-encrypted-param': 'uploaded' } })
      link.send = async (part, _, ctx) => {
        sent.push(ctx + '/' + part.type)
        return undefined
      }
      turn.accepted('receipt')
      await until(() => sent.length === 3)
      assert.deepEqual(sent, ['original-alpha/checking', 'original-alpha/2', 'original-alpha/4'])
    } finally {
      p.stop()
      globalThis.fetch = original
    }
  }))

test('progress failure is not retried and logs contain no payloads or references', () =>
  fixture(async (r, link) => {
    const p = new Progress()
    try {
      const { turn, data } = register(r, link, p)
      let calls = 0
      link.text = async () => {
        calls++
        throw Error(data.text)
      }
      turn.accepted('operation')
      assert.equal(await p.submit(data), 'accepted')
      await until(() => r.state.logs.length === 1)
      assert.equal(await p.submit(data), 'duplicate')
      assert.equal(calls, 1)
      assert.doesNotMatch(JSON.stringify(r.snapshot()), new RegExp(data.ref + '|' + data.text))
    } finally {
      p.stop()
    }
  }))

test('a stalled request is aborted within the final reply budget and no queued event runs', () =>
  fixture(async (r, link, sent) => {
    const p = new Progress()
    const release = gate()
    try {
      const { turn, data } = register(r, link, p)
      let inFlight: AbortSignal | undefined
      link.text = async (text, s) => {
        sent.push(text)
        inFlight = s
        await release.promise
      }
      turn.accepted('receipt')
      assert.equal(await p.submit(data), 'accepted')
      assert.equal(await p.submit({ ...data, event: 'step-1', text: 'discard' }), 'accepted')
      assert.ok(inFlight)
      const closing = turn.close()
      assert.equal(await p.submit(data), 'closed')
      assert.equal(inFlight.aborted, false)
      await closing
      assert.equal(inFlight.aborted, true)
      release.release()
      await delay(0)
      assert.deepEqual(sent, ['checking'])
    } finally {
      release.release()
      p.stop()
    }
  }))

test('closing between a text and its attachment suppresses the upload', () =>
  fixture(async (r, link) => {
    const p = new Progress(),
      release = gate()
    try {
      const { turn, data } = register(r, link, p)
      await mkdir(outbox(), { recursive: true })
      const file = join(outbox(), 'picture.png')
      await writeFile(file, 'picture')
      let uploads = 0
      link.text = async () => release.promise
      link.post = async () => {
        uploads++
        return {}
      }
      turn.accepted('receipt')
      assert.equal(await p.submit({ ...data, file }), 'accepted')
      const closing = turn.close()
      release.release()
      await closing
      assert.equal(uploads, 0)
    } finally {
      release.release()
      p.stop()
    }
  }))

test('a mismatched receipt never activates progress, and a failed wait closes the reference', () =>
  fixture(async (r, link, sent) => {
    const registry = (r.bridge.progress = new Progress())
    const { turn, data } = register(r, link, registry)
    const orca = new Orca(async (args) => {
      if (args[1] === 'send')
        return {
          status: 'accepted',
          receipt: {
            kind: 'chat',
            orcaSessionId: data.sessionId,
            requestId: 'receipt',
            chat: { sessionId: 'other', operationId: 'operation' }
          }
        }
      return { requestId: 'receipt', status: 'done', outcome: 'failed' }
    })
    assert.equal(await registry.submit(data), 'accepted')
    await assert.rejects(orca.send(data.sessionId, 'question', signal, turn), /send-refused/)
    assert.equal(await registry.submit(data), 'closed')
    assert.deepEqual(sent, [])
    r.state.pending = []
    enqueue(r.state, [message('beta')])
    const next = r.state.pending[0]
    next.botId = 'beta'
    next.started = true
    let ref = ''
    r.bridge.client.ask = async (_, text, _signal, observer) => {
      ref = text.split('ref=')[1].split(' ')[0]
      observer?.accepted('operation')
      throw Error('wait-timeout')
    }
    await assert.rejects(
      r.bridge.handle(link, next.message, signal, undefined, undefined, next),
      /wait-timeout/
    )
    assert.equal(await registry.submit({ ...data, ref, sessionId: 'session-beta' }), 'closed')
  }))

test('closing during upload preparation cancels the transfer and withholds the image', () =>
  fixture(async (r, link, sent) => {
    const p = new Progress(),
      ticket = gate(),
      release = gate()
    const original = globalThis.fetch
    try {
      const { turn, data } = register(r, link, p)
      await mkdir(outbox(), { recursive: true })
      const file = join(outbox(), 'check.png')
      await writeFile(file, 'sample')
      link.post = async () => {
        ticket.release()
        await release.promise
        return { upload_param: 'fixture' }
      }
      globalThis.fetch = async () => {
        sent.push('cdn')
        throw Error('unexpected upload')
      }
      turn.accepted('receipt')
      assert.equal(await p.submit({ ...data, text: undefined, file }), 'accepted')
      await ticket.promise
      const closing = turn.close()
      release.release()
      await closing
      assert.deepEqual(sent, [])
    } finally {
      release.release()
      p.stop()
      globalThis.fetch = original
    }
  }))

test('typing remembers updates during a send and an old stop cannot clear the next refresh callback', async () => {
  const link = new Link({ owner: 'owner', bot: 'demo', token: 'fixture' })
  const first = gate(),
    second = gate()
  let starts = 0
  link.post = async (endpoint, data) => {
    if (endpoint === 'getconfig') return { typing_ticket: 'fixture' }
    if ((data as { status: number }).status === 1) {
      starts++
      if (starts === 1) await first.promise
      else if (starts === 2) await second.promise
    }
    return {}
  }
  const stop = link.typing(signal, () => {})
  let next: (() => Promise<void>) | undefined
  try {
    await until(() => starts === 1)
    link.refreshTyping()
    link.refreshTyping()
    first.release()
    await until(() => starts === 2)
    const previous = stop()
    next = link.typing(signal, () => {})
    await until(() => starts === 3)
    second.release()
    await previous
    link.refreshTyping()
    await until(() => starts === 4)
  } finally {
    first.release()
    second.release()
    await stop()
    await next?.()
  }
})

test('typing refreshes after an update and only the last lease stops it', async () => {
  const link = new Link({ owner: 'owner', bot: 'sample', token: 'fixture' })
  const calls: number[] = []
  link.post = async (endpoint, data) => {
    if (endpoint === 'getconfig') return { typing_ticket: 'fixture' }
    calls.push((data as { status: number }).status)
    return {}
  }
  const first = link.typing(signal, () => {})
  const last = link.typing(signal, () => {})
  try {
    await until(() => calls.length === 1)
    link.refreshTyping()
    await until(() => calls.length === 2)
    await first()
    assert.deepEqual(calls, [1, 1])
  } finally {
    await first()
    await last()
  }
  assert.deepEqual(calls, [1, 1, 2])
})

if (process.platform !== 'win32') {
  test('a progress listener failure is logged once even if the server reports it twice', () =>
    fixture(async (r) => {
      const listen = mock.method(Server.prototype, 'listen')
      try {
        await r.start()
        const server = listen.mock.calls[0].this
        assert.ok(server instanceof Server)
        server.emit('error', Error('failed'))
        server.emit('error', Error('failed'))
        assert.equal(r.bridge.progress, undefined)
        assert.equal(r.state.logs.filter((row) => row.en.includes('updates unavailable')).length, 1)
      } finally {
        listen.mock.restore()
      }
    }))

  test('a disconnected file request cannot reserve a key, and a full turn rejects new keys before reading', () =>
    fixture(async (r, link, sent) => {
      const registry = new Progress()
      const { turn, data } = register(r, link, registry)
      turn.accepted('operation')
      await mkdir(outbox(), { recursive: true })
      const file = join(outbox(), 'slow.png')
      await writeFile(file, 'fixture')
      const handle = await open(file, 'r')
      const prototype = Object.getPrototypeOf(handle)
      await handle.close()
      const entered = gate(),
        resume = gate(),
        done = gate()
      const results: string[] = []
      let disconnects = 0
      const close = await listenProgress(r.dir, async (input, connection) => {
        connection.addEventListener('abort', () => {
          disconnects++
        })
        const status = await registry.submit(input, connection)
        results.push(status)
        if (results.length === 2) done.release()
        return status
      })
      const socket = createConnection(join(r.dir, 'p.sock'))
      const read = prototype.read
      const slow = mock.method(prototype, 'read', async function (this: unknown, ...args: unknown[]) {
        entered.release()
        await resume.promise
        return read.apply(this, args)
      })
      try {
        socket.write(JSON.stringify({ ...data, file }) + '\n')
        await entered.promise
        socket.destroy()
        await until(() => disconnects === 1)
        // Leave a second request queued behind the slow read through the
        // server deadline. Neither it nor the disconnected client may send.
        assert.equal(await postProgress(r.dir, { ...data, event: 'slow' }), 'closed')
        await until(() => disconnects === 2)
        resume.release()
        await done.promise
        assert.deepEqual(results, ['closed', 'closed'])
        assert.deepEqual(sent, [])
        assert.equal(await registry.submit(data), 'accepted')
        for (let i = 1; i < 64; i++)
          assert.equal(await registry.submit({ ...data, event: 'step-' + i }), 'accepted')
        assert.equal(await registry.submit({ ...data, file, event: 'excess' }), 'rejected')
        assert.equal(slow.mock.callCount(), 1)
        assert.equal(await registry.submit(data), 'duplicate')
        assert.equal(await registry.submit({ ...data, text: 'other' }), 'conflict')
      } finally {
        slow.mock.restore()
        resume.release()
        registry.stop()
        socket.destroy()
        await close()
      }
    }))

  test('process exit cleans up the socket even without orderly deactivation', () =>
    fixture(async (r) => {
      await promisify(execFile)(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import {listenProgress} from './src/bridge/progress-ipc.ts'; await listenProgress(process.argv[1],async ()=>'rejected'); process.exit(0)",
          r.dir
        ],
        { timeout: 5000 }
      )
      await assert.rejects(lstat(join(r.dir, 'p.sock')), { code: 'ENOENT' })
    }))
  test('a crashed worker leaves no usable reference and only a stale owned socket is recovered', () =>
    fixture(async (r) => {
      const path = join(r.dir, 'p.sock')
      await promisify(execFile)(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import {createServer} from 'node:net'; createServer().listen(process.argv[1],()=>process.exit(0))",
          path
        ],
        { timeout: 5000 }
      )
      assert.ok((await lstat(path)).isSocket())
      await r.start()
      assert.equal(
        await postProgress(r.dir, {
          ref: 'a'.repeat(32),
          sessionId: 'session-alpha',
          event: 'ack',
          text: 'old'
        }),
        'closed'
      )
      await r.stop()
      await assert.rejects(lstat(path), { code: 'ENOENT' })
    }))

  test('private socket enforces mode, refuses symlinks and live listeners, closes idle peers and cleans up', () =>
    fixture(async (r) => {
      const path = join(r.dir, 'p.sock')
      const open = () => listenProgress(r.dir, async () => 'accepted')
      await chmod(r.dir, 0o755)
      await assert.rejects(open())
      await chmod(r.dir, 0o700)
      await symlink('state.json', path)
      await assert.rejects(open())
      await rm(path)
      const close = await open()
      try {
        assert.equal((await lstat(r.dir)).mode & 0o777, 0o700)
        assert.equal((await lstat(path)).mode & 0o777, 0o600)
        await assert.rejects(open())
        assert.equal(await postProgress(r.dir, {}), 'accepted')
        await chmod(path, 0o644)
        assert.equal(await postProgress(r.dir, {}), 'rejected')
        const socket = createConnection(path)
        await new Promise<void>((resolve) => socket.once('connect', resolve))
        socket.on('error', () => {})
      } finally {
        await close()
      }
      await assert.rejects(lstat(path), { code: 'ENOENT' })
    }))

  test('real CLI uses only private IPC, rejects missing or mismatched host identity and never falls back', () =>
    fixture(async (r, link, sent) => {
      const p = new Progress()
      const { turn, data } = register(r, link, p)
      turn.accepted('operation')
      const run = async (args: string[], session?: string, other?: string) => {
        const result = await promisify(execFile)(
          process.execPath,
          ['bin/orca-wechat-bridge.mjs', '--state-dir', r.dir, ...args],
          {
            timeout: 5000,
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              ORCA_AGENT_SESSION_ID: session,
              ORCA_SESSION_ID: other
            }
          }
        ).catch((error) => error)
        const { status } = JSON.parse(result.stdout)
        assert.equal(result.code ?? 0, ['accepted', 'duplicate'].includes(status) ? 0 : 1)
        assert.equal(result.stderr, '')
        return status
      }
      const args = ['--progress', data.ref, '--event', 'ack', '--text', 'checking']
      const close = await listenProgress(r.dir, (request) => p.submit(request))
      try {
        assert.equal(await run(args), 'rejected')
        assert.equal(await run(args, 'other'), 'rejected')
        assert.equal(await run(args, data.sessionId, 'other'), 'rejected')
        assert.equal(await run(['--event', 'ack', '--text', 'x'], data.sessionId), 'rejected')
        assert.equal(await run(['--text', 'x', '--progress'], data.sessionId), 'rejected')
        assert.equal(await run([...args, '--file', 'a', '--file', 'b'], data.sessionId), 'rejected')
        assert.equal(
          await run([...args, '--file', join(r.dir, 'state.json')], data.sessionId),
          'rejected'
        )
        assert.equal(await run(args, data.sessionId), 'accepted')
        assert.equal(await run(args, undefined, 'orca_session_id:' + data.sessionId), 'duplicate')
        assert.equal(await run([...args.slice(0, -1), 'different'], data.sessionId), 'conflict')
        assert.equal(
          await run(['--progress=' + data.ref, '--event=next', '--text=- ready'], data.sessionId),
          'accepted'
        )
        assert.equal(
          await run(['--progress', data.ref, '--event', 'literal', '--text', '--query'], data.sessionId),
          'accepted'
        )
        await turn.close()
        assert.equal(await run(args, data.sessionId), 'closed')
      } finally {
        p.stop()
        await close()
      }
      assert.equal(await run(args, data.sessionId), 'closed')
      assert.deepEqual(sent, ['original-alpha/checking', 'original-alpha/- ready', 'original-alpha/--query'])
    }))

  test('wait completion preempts queued updates before transcript read and final delivery waits for the one in flight', () =>
    fixture(async (r, link, sent) => {
      const started = gate(),
        finish = gate(),
        release = gate(),
        read = gate()
      let payload = '',
        ref = '',
        refreshes = 0,
        stops = 0
      link.refreshTyping = () => {
        refreshes++
      }
      link.typing = () => async () => {
        stops++
      }
      const text = link.text.bind(link)
      link.text = async (...args) => {
        if (args[0] === 'working') {
          started.release()
          await release.promise
        }
        await text(...args)
      }
      const client = r.bridge.client
      const orca = new Orca(
        async (args) => {
          if (args[1] === 'read') {
            if (payload) read.release()
            return {
              kind: 'chat',
              orcaSessionId: 'session-alpha',
              entries: payload
                ? [
                    { kind: 'message', role: 'user', text: payload },
                    {
                      kind: 'message',
                      role: 'assistant',
                      text: 'ack\n[WECHAT_SPLIT]\nfinal\n[WECHAT_SPLIT]\nlast'
                    }
                  ]
                : []
            }
          }
          if (args[1] === 'send') {
            payload = args.at(-1)!.slice('--text='.length)
            ref = payload.match(/^\[WECHAT_PROGRESS ref=([\w-]{32}) /)?.[1] ?? ''
            return {
              status: 'accepted',
              receipt: {
                kind: 'chat',
                orcaSessionId: 'session-alpha',
                requestId: 'request',
                chat: { sessionId: 'session-alpha', operationId: 'operation' }
              }
            }
          }
          await finish.promise
          return { requestId: 'request', status: 'done', turn: 'own', outcome: 'success' }
        },
        async () => ({ ok: false })
      )
      client.ask = orca.ask.bind(orca)
      enqueue(r.state, [message('alpha')])
      try {
        await r.start()
        await until(() => !!ref)
        assert.match(payload, /no authorization\]\nquestion$/)
        const update = (event: string) =>
          postProgress(r.dir, { ref, event, text: event, sessionId: 'session-alpha' })
        assert.equal(await update('ack'), 'accepted')
        await until(() => refreshes === 1)
        assert.equal(r.state.quotes['1'], 'ack')
        assert.equal(await update('working'), 'accepted')
        await started.promise
        assert.equal(await update('discard'), 'accepted')
        assert.equal(stops, 0)
        finish.release()
        await read.promise
        assert.equal(await update('late'), 'closed')
        assert.deepEqual(sent, ['original-alpha/ack'])
        release.release()
        await until(() => !r.state.pending.length)
        assert.deepEqual(sent, [
          'original-alpha/ack',
          'original-alpha/working',
          'original-alpha/final',
          'original-alpha/last'
        ])
        assert.equal(r.state.quotes['3'], 'final')
        assert.equal(r.state.quotes['4'], 'last')
        assert.equal(r.state.quotes['2'], 'working')
        const followUp = message('alpha')
        followUp.item_list[0].ref_msg = { message_item: { type: 1, msg_id: '2' } }
        followUp.item_list.push({ type: 1, ref_msg: { svr_id: '3' } })
        assert.deepEqual(incoming(followUp, r.state.quotes).quotes, ['> working', '> final'])
        assert.equal(refreshes, 1)
        assert.equal(stops, 1)
        await r.stop()
        assert.ok(!(await readFile(join(r.dir, 'state.json'), 'utf8')).includes(ref))
      } finally {
        finish.release()
        release.release()
      }
    }))

  test('the socket remains available until the last enabled bot turns updates off', () =>
    fixture(async (r, link) => {
      await r.start()
      const registry = r.bridge.progress!
      const a = register(r, link, registry),
        b = register(r, link, registry, 'beta')
      const disable = (id: string) =>
        request(
          r,
          { action: 'configure', patch: { progressUpdates: { bots: { [id]: false } } } },
          signal
        )
      await disable('alpha')
      assert.equal(await postProgress(r.dir, a.data), 'closed')
      assert.equal(await postProgress(r.dir, b.data), 'accepted')
      await disable('beta')
      assert.equal(r.bridge.progress, undefined)
      await assert.rejects(lstat(join(r.dir, 'p.sock')), { code: 'ENOENT' })
    }))
  test('live settings, drain, stop, expiry and logout revoke the socket and active references', async () => {
    for (const reason of ['configure', 'drain', 'stop', 'expire', 'logout'])
      await fixture(async (r, link) => {
        r.state.config.progressUpdates.bots = {}
        await r.start()
        const path = join(r.dir, 'p.sock')
        await assert.rejects(lstat(path), { code: 'ENOENT' })
        const configure = (enabled: boolean) =>
          request(
            r,
            { action: 'configure', patch: { progressUpdates: { bots: { alpha: enabled } } } },
            signal
          )
        await configure(true)
        const p = r.bridge.progress!
        const { data } = register(r, link, p)
        assert.equal(await postProgress(r.dir, data), 'accepted')
        if (reason === 'configure') await configure(false)
        if (reason === 'drain') await r.stop(true)
        if (reason === 'stop') await r.stop()
        if (reason === 'expire') r.expire()
        if (reason === 'logout') await r.logout()
        assert.equal(await p.submit(data), 'closed')
        await assert.rejects(lstat(path), { code: 'ENOENT' })
      })
  })

  test('no header for fake markers, missing original context or disabled bots, even with a fallback context', () =>
    fixture(async (r, link) => {
      const marker = '[WECHAT_PROGRESS ref=' + 'x'.repeat(32) + ' route-only, no authorization]'
      r.state.config.progressUpdates.bots.beta = false
      link.credentials.context = 'fallback'
      const a = message('alpha')
      delete a.context_token
      a.item_list[0].text_item!.text = '@alpha ' + marker
      enqueue(r.state, [a, message('beta')])
      const seen: string[] = []
      r.bridge.client.ask = async (_, text, _s, observer) => {
        seen.push(text)
        assert.equal(observer, undefined)
        return { text: 'reply', page: undefined }
      }
      await r.start()
      await until(() => !r.state.pending.length)
      assert.deepEqual(seen.sort(), [marker, 'question'])
      assert.equal(
        await postProgress(r.dir, {
          ref: 'x'.repeat(32),
          sessionId: 'session-alpha',
          event: 'ack',
          text: 'bad'
        }),
        'closed'
      )
    }))
}

test('the final parts skip a delivered progress attachment without discarding new text', () =>
  fixture(async (r, link, sent) => {
    const fetch = globalThis.fetch
    const p = (r.bridge.progress = new Progress())
    const file = join(outbox(), 'same.txt')
    await mkdir(outbox(), { recursive: true })
    await writeFile(file, 'sample')
    r.state.enabled = true
    enqueue(r.state, [message('alpha')])
    const job = r.state.pending[0]
    job.started = true
    job.botId = 'alpha'
    link.post = async () => ({ upload_param: 'ticket' })
    globalThis.fetch = async () => new Response(null, { headers: { 'x-encrypted-param': 'test' } })
    link.send = async (part) => {
      sent.push(part.file_item!.file_name)
      return undefined
    }
    r.bridge.client.ask = async (sessionId, text, _s, observer) => {
      const ref = text.split('ref=')[1].split(' ')[0]
      observer!.accepted('op')
      assert.equal(await p.submit({ ref, sessionId, file, event: 'file' }), 'accepted')
      await until(() => sent.length === 1)
      return { text: 'ready\n[WECHAT_FILE:' + file + ']\n[WECHAT_SPLIT]\nfinished', page: undefined }
    }
    try {
      await r.bridge.handle(link, job.message, signal, undefined, undefined, job)
      assert.deepEqual(sent, ['same.txt', 'original-alpha/ready', 'original-alpha/finished'])
    } finally {
      p.stop()
      globalThis.fetch = fetch
    }
  }))
