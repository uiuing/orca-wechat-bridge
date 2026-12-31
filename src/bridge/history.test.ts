import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, chmod, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { config, configDefaults, restoreConfig } from './config.ts'
import { declaration, stamp } from './history.ts'
import { HistoryStore, MiB, key, type Row } from './history-store.ts'
import { queryHistory, TurnLabels } from './history-query.ts'
import { fresh } from './idle.ts'
import { Runtime, enqueue } from './runtime.ts'
import { Link, type Incoming } from '../ilink/client.ts'
import { request } from '../worker.ts'
import { type Member } from './inbound.ts'
import { Progress } from './progress.ts'
import { outbox } from './files.ts'

const signal = new AbortController().signal
const day = 86400000
const mockRef = 'a'.repeat(16) + '.' + key()
const bot = { id: 'alpha', name: 'Demo Bot', agent: 'test', folderWorkspaceId: 'folder' }
const configure = (r: Runtime, retentionDays: number, confirmDays?: number) =>
  request(r, { action: 'configure', patch: { retentionDays }, confirmDays }, signal)
const grant = (r: Runtime, allowed = true, id = 'alpha') =>
  request(
    r,
    {
      action: 'historyAccess',
      bot: id,
      chat: r.state.bindings[id].id,
      binding: r.state.bindings[id].historyId,
      allowed
    },
    signal
  )
const message = (text: string, id = key()): Incoming => ({
  from_user_id: 'owner',
  to_user_id: 'bridge',
  message_id: id,
  message_type: 1,
  item_list: [{ type: 1, text_item: { text } }],
  context_token: 'sample-context'
})
async function fixture(run: (r: Runtime, link: Link) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'wx-history-'))
  const r = new Runtime(dir)
  try {
    await r.init()
    r.state.credentials = { owner: 'owner', bot: 'bridge', token: 'sample-key' }
    r.state.config.defaultBot = bot.id
    r.state.bindings.alpha = fresh('chat-a', 'A')
    r.state.bindings.beta = fresh('chat-b', 'B')
    r.mode = 'paused'
    r.bridge.client.bots = async () => [bot]
    r.bridge.client.chats = async () =>
      ['chat-a', 'second'].map((id) => ({ id, home: false, closed: false, lastActivityAt: 1, title: id }))
    const link = new Link(r.state.credentials)
    link.typing = () => async () => {}
    await run(r, link)
  } finally {
    await r.stop(false, true)
    await rm(dir, { recursive: true, force: true })
  }
}
function capture(r: Runtime, link: Link, m: Incoming, id = 'alpha') {
  enqueue(r.state, [m])
  const job = r.state.pending.at(-1)!
  job.botId = id
  job.started = true
  const member = { job, message: job.message } as Member
  r.history.capture(id, r.state.bindings[id], link, [member])
  return member
}
function records(store: HistoryStore, scope: string) {
  return store.query(scope, async (rows, read) => {
    const list: Row[] = []
    for (const { id } of rows.sort((a, b) => a.seq - b.seq)) list.push((await read(id))!)
    return list
  })
}
test('retention is opt-in, integer-only and separate from progress and old pending jobs', () =>
  fixture(async (r, link) => {
    assert.equal(configDefaults.retentionDays, 0)
    assert.equal(restoreConfig({}).retentionDays, 0)
    for (const value of [NaN, Infinity, 1.5, -1, 366]) {
      assert.equal(restoreConfig({ retentionDays: value }).retentionDays, 0)
      await assert.rejects(configure(r, value))
    }
    for (let n = 0; n <= 365; n++)
      assert.equal(config({ ...configDefaults, retentionDays: n }).retentionDays, n)
    const before = capture(r, link, message('before'))
    assert.equal(before.job?.history, undefined)
    await configure(r, 7)
    r.history.capture('alpha', r.state.bindings.alpha, link, [before])
    assert.equal(before.historyId, undefined)
    assert.ok(!r.state.bindings.alpha.historyAllowed)
    assert.deepEqual(r.state.config.progressUpdates.bots, {})
    await grant(r)
    const b = r.state.bindings.alpha
    assert.ok(b.historyAllowed)
    await assert.rejects(configure(r, 0))
    await assert.rejects(request(r, { action: 'historyAccess', bot: 'missing', allowed: true }, signal))
    await r.save()
    const second = new Runtime(r.dir)
    await second.init()
    try {
      assert.equal(second.state.config.retentionDays, 7)
      assert.equal(second.state.bindings.alpha.historyAllowed, true)
      assert.equal(second.history.scope('alpha'), r.history.scope('alpha'))
    } finally {
      await second.history.close()
    }
    await r.bridge.bind(bot, 'second', signal)
    assert.ok(!r.state.bindings.alpha.historyAllowed)
    await assert.rejects(
      request(
        r,
        { action: 'historyAccess', bot: 'alpha', chat: b.id, binding: b.historyId, allowed: true },
        signal
      )
    )
    await grant(r)
    await request(r, { action: 'unbind', bot: 'alpha' }, signal)
    assert.equal(r.history.scope('alpha'), '')
  }))

test('immutable time, shorten then extend, disable and reopen do not revive or touch other data', () =>
  fixture(async (r, link) => {
    await configure(r, 30)
    await grant(r)
    const now = Date.now(),
      scope = r.history.scope('alpha')
    r.state.retention!.floor = now - 30 * day
    const old = { ...message('older'), create_time_ms: String(now - 9 * day) }
    assert.equal(stamp(r.state, { ...old, create_time_ms: now + day })?.timeSource, 'received')
    const m = capture(r, link, old)
    capture(r, link, message('recent'))
    capture(r, link, message('other'), 'beta')
    r.state.seen = ['kept']
    r.state.quotes = { original: 'unchanged' }
    const file = join(r.dir, 'original.bin')
    await writeFile(file, 'unchanged')
    const state = JSON.stringify([r.state.pending, r.state.seen, r.state.quotes, r.state.credentials])
    const all = await records(r.history.store, scope)
    assert.equal(all[0].timeSource, 'server')
    assert.equal(all[0].messageAt, now - 9 * day)
    assert.equal(all.length, 2)
    const cursors = new Map()
    const query = (p: object) =>
      queryHistory(
        r.history.store,
        scope,
        { history: mockRef, ...p },
        cursors,
        (at) => at > r.history.floor()
      )
    const page = await query({ list: true, limit: '1' })
    assert.ok(page.nextCursor)
    await configure(r, 7, 30)
    assert.equal((await query({ list: true, cursor: page.nextCursor })).items?.length, 0)
    await configure(r, 30)
    assert.equal((await query({ get: m.historyId })).status, 'unavailable')
    await configure(r, 0, 30)
    assert.ok(!r.state.bindings.alpha.historyAllowed)
    await configure(r, 7)
    const after = r.history.scope('alpha')
    assert.notEqual(scope, after)
    assert.equal((await records(r.history.store, after)).length, 0)
    assert.equal(JSON.stringify([r.state.pending, r.state.seen, r.state.quotes, r.state.credentials]), state)
    assert.equal(await readFile(file, 'utf8'), 'unchanged')
    await r.logout()
    assert.equal(r.state.config.retentionDays, 0)
    await r.history.store.flush()
    assert.equal(await readFile(file, 'utf8'), 'unchanged')
  }))

test('ordered per-binding history exceeds quote cache, segments Unicode and drops oversized bodies', () =>
  fixture(async (r, link) => {
    await configure(r, 7)
    const scope = r.history.scope('alpha')
    const dir = join(r.dir, 'history', scope)
    const cursors = new Map()
    const query = (args: object) =>
      queryHistory(r.history.store, scope, { history: mockRef, ...args }, cursors, () => true)
    for (let i = 0; i < 132; i++) capture(r, link, message('Record ' + i))
    const body = 'A📚é中'.repeat(3900)
    const long = capture(r, link, message(body))
    const over = capture(r, link, message('x'.repeat(MiB + 1)))
    const media = message('sample-key sample-context ' + r.dir)
    media.item_list.push({
      type: 4,
      file_item: {
        file_name: 'unshared-name',
        len: '12',
        media: { aes_key: 'unshared-secret' }
      }
    })
    capture(r, link, media)
    await r.history.store.flush()
    const all = await records(r.history.store, scope)
    assert.equal(all.length, 135)
    assert.equal(all.at(-1)?.body, '[redacted] [redacted] [redacted]')
    assert.deepEqual(all.at(-1)?.attachments, [{ type: 'file', bytes: 12 }])
    assert.equal((await query({ get: over.historyId })).bodyOmitted, 'oversize')
    let offset: number | null = 0,
      text = ''
    while (offset !== null) {
      const result = await query({ get: long.historyId, offset: String(offset), length: '1023' })
      assert.equal(result.status, 'ok')
      assert.ok(Buffer.byteLength(JSON.stringify(result)) < 32768)
      text += result.text
      offset = result.nextOffset ?? null
    }
    assert.equal(text, body)
    assert.equal(
      (await query({ get: long.historyId, offset: String([...body].length + 1) })).status,
      'unavailable'
    )
    const first = await query({ list: true, limit: '5', query: 'rEcOrD' })
    assert.deepEqual(
      first.items?.map((row) => row.preview),
      ['Record 127', 'Record 128', 'Record 129', 'Record 130', 'Record 131']
    )
    const more = await query({ list: true, cursor: first.nextCursor, query: 'RECORD' })
    assert.equal(more.items?.at(-1)?.preview, 'Record 126')
    assert.equal((await query({ pending: true, cursor: first.nextCursor })).status, 'rejected')
    assert.equal((await query({ list: true, query: 'é中' })).items?.length, 1)
    assert.equal((await query({ list: true, query: 'unshared' })).items?.length, 0)
    r.state.pending = []
    await r.save()
    assert.ok(!(await readFile(join(r.dir, 'state.json'), 'utf8')).includes('Record 121'))
    if (process.platform !== 'win32') assert.equal((await stat(dir)).mode & 511, 448)
    for (const name of await readdir(dir)) {
      assert.match(name, /^\d{4}-\d\d-\d\d\.[0-9a-f]+\.jsonl$/)
      const file = join(dir, name)
      if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 511, 384)
      assert.ok((await stat(file)).size <= 8 * MiB)
      assert.doesNotMatch(await readFile(file, 'utf8'), /unshared|sample-key|sample-context/)
    }
    const restored = new Runtime(r.dir)
    try {
      await restored.init()
      assert.deepEqual(await records(restored.history.store, restored.history.scope('alpha')), all)
    } finally {
      await restored.history.close()
    }
  }))

test('bounded storage evicts by message time, cleans across days and isolates malformed records', () =>
  fixture(async (r) => {
    const scope = key() + '/' + key()
    let floor = 0,
      warnings = 0
    const policy = () => ({ scopes: new Set([scope]), floor })
    const store = new HistoryStore(r.dir, policy, () => warnings++, 12000)
    const now = Date.now()
    const row = (n: number): Row => ({
      id: key(),
      seq: n,
      messageAt: now - (12 - n) * day,
      timeSource: 'server',
      kind: 'incoming',
      sendStatus: 'received',
      codePoints: 1000,
      body: 'a'.repeat(1000)
    })
    try {
      for (let i = 1; i <= 12; i++) store.add(scope, row(i))
      const all = await records(store, scope)
      assert.ok(all.length < 12 && all.length > 4)
      assert.equal(all.at(-1)?.seq, 12)
      assert.equal(warnings, 0)
      floor = now - day
      store.sweep()
      await store.flush()
      assert.equal((await records(store, scope)).length, 1)
      const folder = join(r.dir, 'history', scope)
      assert.ok((await readdir(folder)).length > 1)
      await delay(270)
      await store.flush()
      assert.equal((await readdir(folder)).length, 1)
      await writeFile(join(folder, '2026-01-01.0000000000000000.jsonl'), '{bad', { mode: 0o600 })
      const recovery = new HistoryStore(r.dir, policy, () => warnings++)
      try {
        recovery.sweep()
        const retained = await records(recovery, scope)
        assert.equal(retained.length, 1)
        assert.equal(warnings, 1)
      } finally {
        await recovery.close()
      }
    } finally {
      await store.close()
    }
  }))

test('capacity pressure preserves an unreadable active shard until its UTC day expires', () =>
  fixture(async (r) => {
    await r.history.store.flush()
    const scope = key() + '/' + key()
    const folder = join(r.dir, 'history', scope)
    const now = Date.now()
    const file = join(folder, new Date(now).toISOString().slice(0, 10) + '.0000000000000000.jsonl')
    const damaged = '{'.repeat(1000)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await writeFile(file, damaged, { mode: 0o600 })
    let warnings = 0
    const policy = { scopes: new Set([scope]), floor: now - day }
    const store = new HistoryStore(
      r.dir,
      () => policy,
      () => warnings++,
      1100
    )
    try {
      store.add(scope, {
        id: key(),
        seq: 1,
        messageAt: now,
        timeSource: 'server',
        kind: 'incoming',
        sendStatus: 'received',
        body: 'sample',
        codePoints: 6
      })
      assert.deepEqual(await records(store, scope), [])
      assert.equal(warnings, 2)
      assert.equal(await readFile(file, 'utf8'), damaged)
      policy.floor = now + day
      store.sweep()
      await store.flush()
      await assert.rejects(stat(file), { code: 'ENOENT' })
    } finally {
      await store.close()
    }
  }))

test('a mixed batch associates the reply only with members admitted under the active policy', () =>
  fixture(async (r, link) => {
    enqueue(r.state, [message('before retention')])
    await configure(r, 7)
    enqueue(r.state, [message('after retention')])
    const sent: string[] = []
    link.text = async (text) => {
      sent.push(text)
    }
    r.bridge.client.ask = async (_id, text) => {
      assert.equal(text, 'before retention\nafter retention')
      return { text: 'combined', page: undefined }
    }
    await Promise.all(
      r.state.pending.map((job) =>
        r.bridge.handle(
          link,
          job.message,
          signal,
          async (jobs) => {
            for (const item of jobs ?? []) item.started = true
          },
          (id) => {
            job.botId = id
          },
          job,
          signal
        )
      )
    )
    assert.deepEqual(sent, ['combined'])
    const rows = await records(r.history.store, r.history.scope(bot.id))
    assert.deepEqual(
      rows.map((row) => row.body),
      ['after retention', 'combined']
    )
    assert.deepEqual(rows[1].replyToIds, [rows[0].id])
    assert.deepEqual(rows[0].candidateReplyIds, [rows[1].id])
  }))

for (const transition of ['rebind', 're-pair', 'expiry']) {
  test('full history prioritizes discarded shards on first write after ' + transition, () =>
    fixture(async (r) => {
      const pairing = key()
      const old = pairing + '/' + key()
      const next = (transition === 're-pair' ? key() : pairing) + '/' + key()
      const now = Date.now()
      const row = (seq: number, at: number, length: number): Row => ({
        id: key(),
        seq,
        messageAt: at,
        timeSource: 'server',
        kind: 'incoming',
        sendStatus: 'received',
        body: 'x'.repeat(length),
        codePoints: length
      })
      const stale = Array.from({ length: 10 }, (_, i) => row(i, now - (11 - i) * day, 1000))
      const keep = row(11, now - (transition === 'expiry' ? 1 : 15) * day, 100)
      const budget = [...stale, keep].reduce((n, item) => n + Buffer.byteLength(JSON.stringify(item)) + 1, 0)
      const scopes = new Set([old, next])
      let warnings = 0
      const policy = { scopes, floor: 0 }
      const open = () =>
        new HistoryStore(
          r.dir,
          () => policy,
          () => warnings++,
          budget
        )
      const initial = open()
      try {
        for (const item of stale) initial.add(old, item)
        initial.add(next, keep)
        await initial.flush()
        assert.equal((await readdir(join(r.dir, 'history', old))).length, 10)
      } finally {
        await initial.close()
      }
      if (transition === 'expiry') policy.floor = now - 2 * day
      else scopes.delete(old)
      const restarted = open()
      try {
        const incoming = row(12, now, 6600)
        restarted.add(next, incoming)
        assert.deepEqual(await records(restarted, next), [keep, incoming])
        assert.equal(warnings, 0)
      } finally {
        await restarted.close()
      }
    })
  )
}

test('answer declarations are scoped, unambiguous, terminal and outside fences', () => {
  const one = key(),
    two = key(),
    allowed = new Set([one, two])
  const mark = '[WECHAT_ANSWERED ids=' + one + ' covered=' + two + ']'
  assert.deepEqual(declaration('Done\n' + mark, allowed), { text: 'Done', answered: [one], covered: [two] })
  const labels = new TurnLabels()
  const short = labels.label(one)
  assert.match(short, /^[a-f0-9]{12}$/)
  assert.equal(labels.label(one), short)
  const mixed = mark.replace(one, short)
  assert.deepEqual(declaration(mixed, allowed, labels).answered, [one])
  assert.deepEqual(declaration(mixed, allowed, new TurnLabels()).answered, [])
  assert.deepEqual(declaration(mixed, new Set([two]), labels).answered, [])
  assert.deepEqual(declaration(mixed.replace(two, one), allowed, labels).answered, [])
  const example = '~~~\n' + mark + '\n~~~'
  assert.equal(declaration(example, allowed).text, example)
  for (const bad of [
    mark + '\n' + mark,
    mark + '\nmore',
    mark.replace(two, one),
    mark.replace(two, key()),
    mark.replace(one, one + ',' + one),
    '[WECHAT_ANSWERED nope]'
  ]) {
    const result = declaration('Text\n' + bad, allowed)
    assert.deepEqual(result.answered, [])
    assert.deepEqual(result.covered, [])
    assert.doesNotMatch(result.text, /WECHAT_ANSWERED/)
  }
})

if (process.platform !== 'win32') {
  function submitText(r: Runtime, link: Link, text: string, followUps = false) {
    enqueue(r.state, [message(text)])
    const job = r.state.pending.at(-1)!
    return r.bridge.handle(
      link,
      job.message,
      signal,
      async (jobs) => {
        for (const j of jobs ?? [job]) j.started = true
      },
      (id) => { job.botId = id },
      job,
      followUps ? signal : undefined
    )
  }
  const labelOf = (text: string) => text.match(/\[WECHAT_MESSAGE id=([a-f0-9]{12})\]/)![1]
  for (const mode of ['own', 'own-prior', 'own-opener', 'retry'])
    test('follow-up labels and coverage stay within the admitted batch: ' + mode, () =>
      fixture(async (r, link) => {
        await configure(r, 7)
        await grant(r)
        r.state.enabled = true
        r.state.config.idleCompaction.enabled = false
        capture(r, link, message('earlier'))
        const sent: string[] = []
        link.text = async (text) => { sent.push(text) }
        let release!: () => void
        const placed = new Promise<void>((resolve) => { release = resolve })
        let opener = '', prior = '', follow = '', retry = ''
        r.bridge.client.steer = async (_id, _op, text, _s, _live, claim) => {
          await claim!()
          follow = labelOf(text)
          release()
          const id = mode === 'own-prior' ? prior : mode === 'own-opener' ? opener : follow
          return {
            placed: Promise.resolve(false),
            verdict: Promise.resolve(mode === 'retry' ? { kind: 'retry' as const } : {
              kind: 'own' as const,
              answer: { text: 'second\n[WECHAT_ANSWERED ids=' + id + ']', page: undefined }
            })
          }
        }
        let next: Promise<void> | undefined
        r.bridge.client.ask = async (_id, text, _s, observer, active) => {
          observer?.accepted('operation')
          if (opener) {
            retry = labelOf(text)
            return { text: 'second\n[WECHAT_ANSWERED ids=' + follow + ']', page: undefined }
          }
          opener = labelOf(text)
          prior = text.match(/ pending=([a-f0-9]{12}) /)![1]
          active!.accepted('operation')
          next = submitText(r, link, 'follow', true)
          await placed
          await active!.closed()
          return { text: 'first', page: undefined }
        }
        await submitText(r, link, 'opener', true)
        await next
        assert.deepEqual(sent, ['first', 'second'])
        assert.ok(follow)
        if (mode === 'retry') assert.ok(retry && retry !== follow)
        const rows = await records(r.history.store, r.history.scope(bot.id))
        assert.deepEqual(rows.filter((row) => row.kind === 'incoming').map((row) => row.answerStatus),
          ['pending', 'pending', mode === 'own' ? 'answered' : 'pending'])
      }))

  for (const mode of ['alias', 'full', 'during-send'])
    test('revocation strips the control line without confirming coverage: ' + mode, () =>
      fixture(async (r, link) => {
        await configure(r, 7)
        await grant(r)
        r.state.enabled = true
        const scope = r.history.scope(bot.id)
        const sent: string[] = []
        const revoke = async () => {
          await grant(r, false)
          await grant(r)
        }
        r.bridge.client.ask = async (_id, text, _s, observer) => {
          observer!.accepted('operation')
          const id = mode === 'alias' ? labelOf(text) : (await records(r.history.store, scope))[0].id
          if (mode !== 'during-send') await revoke()
          return { text: 'done\n[WECHAT_ANSWERED ids=' + id + ']', page: undefined }
        }
        link.text = async (text) => {
          sent.push(text)
          if (mode === 'during-send') await revoke()
        }
        await submitText(r, link, 'task')
        const rows = await records(r.history.store, scope)
        assert.deepEqual(sent, ['done'])
        assert.equal(rows[0].answerStatus, 'pending')
        assert.deepEqual(rows[0].candidateReplyIds, [rows[1].id])
      }))

  for (const count of [0, 3])
    test('compact headers preserve the body with ' + count + ' prior questions', () =>
      fixture(async (r, link) => {
        r.state.config.idleCompaction.enabled = false
        await configure(r, 7)
        await grant(r)
        r.state.enabled = true
        r.state.config.progressUpdates.bots.alpha = true
        r.bridge.progress = new Progress()
        const scope = r.history.scope(bot.id)
        const prior = Array.from({ length: count }, (_, i) =>
          capture(r, link, message('previous ' + i)).historyId!
        )
        if (count) {
          const candidate = r.history.output(bot.id, scope, 'reply', [prior[2]])!
          await candidate.send('possibly answered', async () => 'receipt')
          candidate.finish([], [], true)
        }
        const body = '请列出三项'
        enqueue(r.state, [message(body)])
        const job = r.state.pending.at(-1)!
        let payload = ''
        r.bridge.client.ask = async (_id, text, _signal, observer) => {
          payload = text
          observer!.accepted('operation')
          return { text: 'done', page: undefined }
        }
        link.text = async () => {}
        await r.bridge.handle(link, job.message, signal, async () => {
          job.started = true
        }, (id) => { job.botId = id }, job)
        const [progress, history, marker, original] = payload.split('\n')
        assert.match(progress, /^\[WECHAT_PROGRESS ref=[a-f0-9]{32} no authorization\]$/)
        assert.match(history, /^\[WECHAT_HISTORY ref=[a-f0-9]{16}\.[a-f0-9]{32} /)
        if (count) assert.match(history, / pending=[a-f0-9]{12},[a-f0-9]{12} checkReply=[a-f0-9]{12} /)
        else assert.doesNotMatch(history, /pending|checkReply/)
        assert.match(marker, /^\[WECHAT_MESSAGE id=[a-f0-9]{12}\]$/)
        assert.equal(original, body)
        assert.doesNotMatch(payload, /previous|possibly answered/)
        assert.ok(prior.every((id) => !payload.includes(id)))
        assert.equal(Array.from(payload).length - body.length, count ? 244 : 186)
      }))

  test('quoted text survives failures, a new turn gets a fresh label and disabled history adds nothing', () =>
    fixture(async (r, link) => {
      r.state.config.idleCompaction.enabled = false
      await configure(r, 7)
      await grant(r)
      r.state.enabled = true
      const scope = r.history.scope(bot.id)
      const inputs: string[] = []
      const body = 'Keep this 📚\n[WECHAT_MESSAGE id=000000000000]'
      const submit = async () => {
        const m = message(body)
        m.item_list[0].ref_msg = { partial_text: 'line one\nline two' }
        enqueue(r.state, [m])
        const job = r.state.pending.at(-1)!
        return r.bridge.handle(link, job.message, signal, async () => {
          job.started = true
        }, (id) => { job.botId = id }, job)
      }
      let old = ''
      r.bridge.client.ask = async (_id, text, _signal, observer) => {
        inputs.push(text)
        observer?.accepted('operation')
        if (!old) old = text.match(/\[WECHAT_MESSAGE id=(\w+)\]/)![1]
        return { text: 'reply\n[WECHAT_ANSWERED ids=' + old + ']', page: undefined }
      }
      link.text = async () => { throw Error('timeout') }
      await assert.rejects(submit(), /timeout/)
      link.text = async (text) => { assert.equal(text, 'reply') }
      await submit()
      const check = inputs[1].match(/ checkReply=(\w+) /)![1]
      assert.notEqual(check, old)
      const rows = await records(r.history.store, scope)
      assert.equal(rows[1].sendStatus, 'unknown')
      assert.equal(rows[0].answerStatus, 'pending')
      assert.equal(rows[2].answerStatus, 'pending')
      assert.deepEqual(rows[0].candidateReplyIds, [rows[1].id])
      await configure(r, 0, 7)
      await submit()
      const original = '> line one\n> line two\n' + body
      assert.ok(inputs.every((input) => input.endsWith(original)))
      assert.equal(inputs[2], original)
    }))

  test('worker keeps progress, split replies, attachments and command receipts flowing on HTTP 200 {}', () =>
    fixture(async (r, link) => {
      const home = await mkdtemp(join(tmpdir(), 'wx-outbox-'))
      const originalHome = process.env.HOME
      const originalFetch = globalThis.fetch
      const sent: string[] = []
      try {
        process.env.HOME = home
        await mkdir(outbox(), { recursive: true })
        const file = join(outbox(), 'notes.txt')
        await writeFile(file, 'sample')
        globalThis.fetch = async (url, init) => {
          if (String(url).endsWith('/getuploadurl')) return Response.json({ upload_param: 'sample' })
          if (String(url).includes('/c2c/upload?'))
            return new Response(null, { headers: { 'x-encrypted-param': 'sample' } })
          assert.ok(String(url).endsWith('/sendmessage'))
          const [part] = JSON.parse(String(init?.body)).msg.item_list
          sent.push(part.text_item?.text ?? part.file_item.file_name)
          return new Response('{}', { status: 200 })
        }
        assert.equal(link.text, Link.prototype.text)
        assert.equal(link.send, Link.prototype.send)
        await configure(r, 7)
        await grant(r)
        r.state.enabled = true
        r.state.config.progressUpdates.bots.alpha = true
        const registry = (r.bridge.progress = new Progress())
        r.bridge.client.ask = async (_id, payload, _signal, observer) => {
          const ref = payload.match(/^\[WECHAT_PROGRESS ref=(\w+) /)![1]
          const id = payload.match(/\[WECHAT_MESSAGE id=(\w+)\]/)![1]
          observer!.accepted('operation')
          const progress = { ref, sessionId: 'chat-a', event: 'step', text: 'Checking' }
          assert.equal(await registry.submit(progress), 'accepted')
          return {
            text:
              'First\n[WECHAT_SPLIT]\nSecond\n[WECHAT_FILE:' +
              file +
              ']\nLast\n[WECHAT_ANSWERED ids=' +
              id +
              ']',
            page: undefined
          }
        }
        enqueue(r.state, [message('urgent')])
        const job = r.state.pending[0]
        await r.bridge.handle(
          link,
          job.message,
          signal,
          async () => {
            job.started = true
          },
          (id) => {
            job.botId = id
          },
          job
        )
        await r.bridge.handle(link, message('/help'), signal)
        assert.deepEqual(sent.slice(0, 5), ['Checking', 'First', 'Second', 'notes.txt', 'Last'])
        assert.equal(sent.length, 6)
        assert.match(sent[5], /\/bots/)
        const rows = await records(r.history.store, r.history.scope(bot.id))
        assert.equal(rows.length, 6)
        assert.equal(rows[0].answerStatus, 'answered')
        assert.deepEqual(
          rows[0].answeredByIds,
          rows.slice(2).map((row) => row.id)
        )
        assert.equal(rows[1].kind, 'progress')
        assert.ok(rows.slice(1).every((row) => row.sendStatus === 'accepted_by_api' && !row.sourceId))
        assert.ok(!Object.values(r.state.quotes).includes('First'))
      } finally {
        globalThis.fetch = originalFetch
        if (originalHome === undefined) delete process.env.HOME
        else process.env.HOME = originalHome
        await rm(home, { recursive: true, force: true })
      }
    }))

  test('the first turn on a cold index loads pending history from disk', () =>
    fixture(async (r, link) => {
      await configure(r, 7)
      await grant(r)
      const earlier = capture(r, link, message('earlier'))
      const current = capture(r, link, message('current'))
      await r.save()
      await r.history.close()
      const restored = new Runtime(r.dir)
      // Start with saved runtime metadata and no memory index or background sweep.
      restored.state = JSON.parse(await readFile(join(r.dir, 'state.json'), 'utf8'))
      restored.state.enabled = true
      const job = restored.state.pending.at(-1)!
      const member = { ...current, job, message: job.message }
      try {
        const turn = await restored.history.open(
          bot.id,
          restored.state.bindings.alpha,
          new Link(restored.state.credentials!),
          [member],
          signal
        )
        assert.ok(turn)
        assert.equal(turn.header, '[WECHAT_HISTORY ref=' + turn.ref +
          ' pending=' + turn.label(earlier.historyId!) + ' read-only]\n')
      } finally {
        await restored.history.close()
      }
    }))

  test('revoking and restoring access while resolving pending IDs invalidates that turn', () =>
    fixture(async (r, link) => {
      await configure(r, 7)
      await grant(r)
      r.state.enabled = true
      const current = capture(r, link, message('current'))
      const store = r.history.store
      const pending = store.pending.bind(store)
      store.pending = async (...args) => {
        const rows = await pending(...args)
        await grant(r, false)
        await grant(r)
        return rows
      }
      assert.equal(await r.history.open(bot.id, r.state.bindings.alpha, link, [current], signal), undefined)
      assert.equal(r.state.bindings.alpha.historyAllowed, true)
    }))

  test('the next turn waits for queued coverage updates and only lists the remaining question', () =>
    fixture(async (r, link) => {
      await configure(r, 7)
      await grant(r)
      r.state.enabled = true
      const scope = r.history.scope(bot.id)
      const ids = ['first', 'correction', 'other'].map((text) => capture(r, link, message(text)).historyId!)
      const first = r.history.output(bot.id, scope, 'reply', ids)!
      await first.send('candidate', async () => 'receipt')
      first.finish([], [], true)
      await r.history.store.flush()
      // Delay the mutations until the next turn asks for its pending IDs.
      const store = r.history.store
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const blocked = store.query(scope, async () => held)
      const pending = store.pending.bind(store)
      store.pending = (...args) => {
        const result = pending(...args)
        release()
        return result
      }
      try {
        const confirmed = r.history.output(bot.id, scope, 'reply', ids.slice(0, 2))!
        await confirmed.send('verified', async () => 'receipt')
        confirmed.finish([ids[0]], [ids[1]], true)
        const current = capture(r, link, message('next'))
        const turn = await r.history.open(bot.id, r.state.bindings.alpha, link, [current], signal)
        assert.ok(turn)
        assert.equal(turn.header, '[WECHAT_HISTORY ref=' + turn.ref +
          ' checkReply=' + turn.label(ids[2]) + ' read-only]\n')
      } finally {
        release()
        await blocked
      }
      const rows = await records(store, scope)
      assert.deepEqual(
        rows.slice(0, 2).map((row) => row.answerStatus),
        ['answered', 'covered']
      )
      assert.ok(rows.slice(0, 2).every((row) => !Object.hasOwn(row, 'candidateReplyIds')))
      assert.ok(rows[2].candidateReplyIds?.length)
    }))

  test('rebinding closes the previous history socket and directory without closing another bot', () =>
    fixture(async (r, link) => {
      await configure(r, 7)
      r.state.enabled = true
      const open = async (id: string) => {
        await grant(r, true, id)
        const member = capture(r, link, message('question'), id)
        const turn = await r.history.open(id, r.state.bindings[id], link, [member], signal)
        assert.ok(turn)
        turn.accepted('operation')
        const dir = join(tmpdir(), 'wxh-' + turn.ref.slice(0, 16))
        assert.ok((await stat(join(dir, 'h.sock'))).isSocket())
        return dir
      }
      const alpha = await open('alpha')
      const beta = await open('beta')
      await r.bridge.bind(bot, 'second', signal)
      for (let i = 0; i < 50 && (await stat(alpha).catch(() => undefined)); i++) await delay(5)
      await assert.rejects(stat(alpha), { code: 'ENOENT' })
      assert.ok((await stat(join(beta, 'h.sock'))).isSocket())
    }))

  test('real CLI over a private socket is read-only and pinned to one active owner, bot, chat and grant', () =>
    fixture(async (r, link) => {
      await configure(r, 7)
      r.state.enabled = true
      const current = capture(r, link, message('Orchid 📚 material'))
      capture(r, link, message('not shared'), 'beta')
      const binding = r.state.bindings.alpha
      const open = () => r.history.open('alpha', binding, link, [current], signal)
      assert.equal(await open(), undefined)
      await grant(r)
      const turn = (await open())!
      assert.ok(turn)
      const home = join(r.dir, 'empty-home')
      await mkdir(home, { mode: 0o700 })
      const cli = async (args: string[], session = 'chat-a', ref = turn.ref) => {
        const result = await promisify(execFile)(
          process.execPath,
          ['bin/orca-wechat-bridge.mjs', '--history', ref, ...args],
          {
            env: { HOME: home, USERPROFILE: home, TMPDIR: tmpdir(), ORCA_AGENT_SESSION_ID: session },
            timeout: 6000
          }
        ).catch((e) => e)
        assert.equal(result.stderr, '')
        assert.ok(Buffer.byteLength(result.stdout) <= 32768)
        assert.doesNotMatch(result.stdout, /state\.json|sample-key|sample-context|not shared/)
        assert.ok(!result.stdout.includes(r.dir))
        return JSON.parse(result.stdout)
      }
      assert.equal((await cli(['--list'])).status, 'rejected')
      const alias = turn.label(current.historyId!)!
      assert.equal((await cli(['--get', alias])).status, 'rejected')
      turn.accepted('operation')
      assert.equal((await cli(['--list', '--query', 'oRCHid'])).items[0].id, current.historyId)
      assert.equal((await cli(['--pending'])).items.length, 1)
      assert.equal((await cli(['--pending'])).items[0].alias, alias)
      assert.equal((await cli(['--get', alias])).id, current.historyId)
      assert.equal((await cli(['--get', alias], 'chat-b')).status, 'rejected')
      const other = (await open())!
      other.accepted('another')
      assert.equal((await cli(['--get', alias], 'chat-a', other.ref)).status, 'unavailable')
      await other.close()
      assert.equal((await cli(['--get', current.historyId!, '--offset', '7', '--length', '1'])).text, '📚')
      for (const args of [
        ['--list', '--text', 'sample'],
        ['--list', '--progress', 'sample'],
        ['--list', '--state-dir', r.dir],
        ['--pending', '--query', 'x'],
        ['--list', '--limit', '31'],
        ['--list', '--cursor', 'invalid'],
        ['--list', '--list'],
        ['--get', '../invalid'],
        ['--list', '--pending'],
        ['--get', current.historyId!, '--offset', '-1'],
        ['--get', current.historyId!, '--length', '4097']
      ])
        assert.equal((await cli(args)).status, 'rejected')
      assert.equal((await cli(['--list'], 'chat-b')).status, 'rejected')
      assert.equal((await cli(['--list'], '')).status, 'rejected')
      const c = r.state.credentials!
      for (const name of ['bot', 'owner', 'token'] as const) {
        const old = c[name]
        c[name] = 'changed'
        assert.equal((await cli(['--list'])).status, 'rejected')
        c[name] = old
      }
      const a = r.history.scope('alpha')
      assert.equal(
        (
          await queryHistory(
            r.history.store,
            r.history.scope('beta'),
            { history: mockRef, get: current.historyId },
            new Map(),
            () => true
          )
        ).status,
        'unavailable'
      )
      await grant(r, false)
      await grant(r, true)
      assert.notEqual((await cli(['--list'])).status, 'ok')
      assert.equal(turn.label(current.historyId!), undefined)
      assert.equal(turn.eligible(), undefined)
      await r.bridge.bind(bot, 'second', signal)
      assert.notEqual(a, r.history.scope('alpha'))
      assert.ok(!r.state.bindings.alpha.historyAllowed)
      assert.deepEqual(await readdir(home), [])
    }))

  test('a verified follow-up can cover a correction, keep another topic pending and answer it later', () =>
    fixture(async (r, link) => {
      await configure(r, 7)
      await grant(r)
      r.state.enabled = true
      const scope = r.history.scope('alpha')
      const sent: string[] = []
      const inputs: string[] = []
      const ids: string[] = []
      link.text = async (text, _s, remember) => {
        sent.push(text)
        await remember?.('receipt-' + sent.length, text)
      }
      const messages = [
        'Draft the agenda',
        'Also list supplies',
        'Use the shorter agenda',
        'Stop drafting and list supplies'
      ]
      const submit = async (text: string) => {
        const m = message(text)
        enqueue(r.state, [m, m])
        const job = r.state.pending.at(-1)!
        return r.bridge.handle(
          link,
          job.message,
          signal,
          async (jobs) => {
            for (const j of jobs ?? []) j.started = true
          },
          (id) => {
            job.botId = id
          },
          job,
          signal
        )
      }
      let wake!: () => void
      const joined = new Promise<void>((resolve) => {
        wake = resolve
      })
      let started!: () => void
      const startedTurn = new Promise<void>((resolve) => {
        started = resolve
      })
      const collect = (text: string) => {
        inputs.push(text)
        ids.push(...Array.from(text.matchAll(/\[WECHAT_MESSAGE id=([a-f0-9]+)\]/g), (m) => m[1]))
      }
      r.bridge.client.steer = async (_id, _op, text, _signal, _live, claim) => {
        await claim?.()
        collect(text)
        wake()
        return { placed: Promise.resolve(true), verdict: Promise.resolve({ kind: 'shared' }) }
      }
      r.bridge.client.ask = async (_id, text, _signal, observer, active) => {
        collect(text)
        observer?.accepted('op')
        assert.match(text, /^\[WECHAT_HISTORY ref=/)
        if (ids.length === 2) {
          active!.accepted('op')
          started()
          await joined
          await active!.closed()
          return {
            text: 'Short agenda\n[WECHAT_ANSWERED ids=' + ids[0] + ' covered=' + ids[2] + ']',
            page: undefined
          }
        }
        const pending = text.match(/ checkReply=([a-f0-9]{12}) /)![1]
        assert.ok(ids.every((id) => id !== pending))
        return {
          text: 'Paused\n[WECHAT_SPLIT]\nSupplies\n[WECHAT_ANSWERED ids=' + pending + ',' + ids[3] + ']',
          page: undefined
        }
      }
      const first = submit(messages[0]),
        second = submit(messages[1])
      await startedTurn
      await delay(530)
      await Promise.all([first, second, submit(messages[2])])
      await r.history.store.flush()
      const rows = await records(r.history.store, scope)
      assert.deepEqual(
        rows.map((row) => row.body),
        [...messages.slice(0, 3), 'Short agenda']
      )
      assert.deepEqual(
        rows.slice(0, 3).map((row) => row.answerStatus),
        ['answered', 'pending', 'covered']
      )
      assert.deepEqual(rows[3].replyToIds, rows.slice(0, 3).map((row) => row.id))
      assert.ok(ids.every((id) => id.length === 12))
      assert.equal(rows[3].sendStatus, 'accepted_by_api')
      assert.equal(rows[1].answeredByIds, undefined)
      assert.deepEqual(rows[1].candidateReplyIds, [rows[3].id])
      await submit(messages[3])
      const final = await records(r.history.store, scope)
      assert.deepEqual(sent, ['Short agenda', 'Paused', 'Supplies'])
      assert.deepEqual(
        final[1].answeredByIds,
        final.slice(-2).map((row) => row.id)
      )
      assert.equal(final[1].answerStatus, 'answered')
      assert.equal(final[4].answerStatus, 'answered')
      assert.equal(inputs.length, 3)
      assert.equal(r.state.pending.length, 4)
    }))
}

test('failed or ambiguous parts and progress never count as an answer', () =>
  fixture(async (r, link) => {
    await configure(r, 7)
    r.state.config.progressUpdates.bots.alpha = true
    r.state.enabled = true
    const scope = r.history.scope('alpha')
    const registry = new Progress()
    const incoming = capture(r, link, message('question'))
    const turn = registry.register(r, link, incoming.job!, 'alpha', signal, () => {})!
    link.text = async () => {}
    turn.accepted('active')
    assert.equal(
      await registry.submit({ ref: turn.ref, event: 'note', text: 'Checking', sessionId: 'chat-a' }),
      'accepted'
    )
    await turn.close()
    const related = [incoming.historyId!]
    const output = r.history.output('alpha', scope, 'reply', related)!
    await output.send('part one', async () => 'receipt')
    await assert.rejects(
      output.send('part two', async () => {
        throw Error('timeout')
      })
    )
    output.finish(related, [], false)
    const failed = r.history.output('alpha', scope, 'reply', related)!
    await assert.rejects(
      failed.send('rejected', async () => {
        throw Error('iLink 错误 1')
      })
    )
    failed.finish(related, [], false)
    const items = await records(r.history.store, scope)
    assert.equal(items[1].kind, 'progress')
    assert.deepEqual(
      items.map((row) => row.sendStatus),
      ['received', 'accepted_by_api', 'accepted_by_api', 'unknown', 'failed']
    )
    assert.equal(items[0].answerStatus, 'pending')
    assert.equal(items[0].answeredByIds, undefined)
    const original = globalThis.fetch
    let sends = 0
    try {
      globalThis.fetch = async () => {
        sends++
        return new Response(null, { status: 204 })
      }
      const attempt = r.history.output('alpha', scope, 'reply', related)!
      await assert.rejects(attempt.send('unconfirmed', () => link.send({ type: 1 }, signal)))
      attempt.finish(related, [], false)
      assert.equal((await records(r.history.store, scope)).at(-1)?.sendStatus, 'unknown')
      assert.equal(sends, 1)
    } finally {
      globalThis.fetch = original
    }
  }))

test('unsafe permissions and symlinks never cause writes outside managed history', () =>
  fixture(async (r, link) => {
    if (process.platform === 'win32') return
    const folder = join(r.dir, 'history')
    await mkdir(folder, { mode: 0o700 })
    await chmod(folder, 0o755)
    await configure(r, 7)
    capture(r, link, message('first'))
    capture(r, link, message('second'))
    await r.history.store.flush()
    assert.deepEqual(await readdir(folder), [])
    assert.equal(r.state.logs.filter((l) => l.en.startsWith('History')).length, 1)
    await chmod(folder, 0o700)
    const outside = join(r.dir, 'original')
    await mkdir(outside, { mode: 0o700 })
    await symlink(outside, join(folder, r.state.retention!.pairing))
    capture(r, link, message('third'))
    await r.history.store.flush()
    assert.deepEqual(await readdir(outside), [])
  }))

test('a full disk does not block delivery or leak payloads and recovers on a later write', () =>
  fixture(async (r, link) => {
    await configure(r, 7)
    const scope = r.history.scope('alpha')
    const write = fs.writeFile
    let simulated = 0
    try {
      fs.writeFile = async (path, data, options) => {
        if (String(path).includes('history')) {
          simulated++
          throw Object.assign(Error('disk full'), { code: 'ENOSPC' })
        }
        return write(path, data, options)
      }
      syncBuiltinESMExports()
      const m = capture(r, link, message('discarded'))
      let sent = 0
      const out = r.history.output('alpha', scope, 'reply', [m.historyId!])!
      await out.send('unrecorded', async () => ++sent)
      out.finish([m.historyId!], [], true)
      await r.history.store.flush()
      assert.equal(sent, 1)
      assert.ok(simulated >= 2)
      assert.equal(r.state.logs.length, 1)
      assert.doesNotMatch(JSON.stringify(r.state.logs), /discarded|unrecorded/)
    } finally {
      fs.writeFile = write
      syncBuiltinESMExports()
    }
    capture(r, link, message('recovered'))
    const rows = await records(r.history.store, scope)
    assert.deepEqual(
      rows.map((row) => row.body),
      ['recovered']
    )
  }))

test('full-size records roll across bounded shards under the production budget', () =>
  fixture(async (r) => {
    const scope = key() + '/' + key()
    let warnings = 0
    const store = new HistoryStore(
      r.dir,
      () => ({ scopes: new Set([scope]), floor: 0 }),
      () => warnings++
    )
    const now = Date.now()
    const body = 'a'.repeat(MiB)
    try {
      for (let i = 0; i < 66; i++) {
        store.add(scope, {
          id: key(),
          seq: i + 1,
          messageAt: now + i,
          kind: 'incoming',
          sendStatus: 'received',
          timeSource: 'received',
          body,
          codePoints: MiB
        })
        if (i % 4 === 3) await store.flush()
      }
      const rows = await store.query(scope, async (rows) => rows)
      assert.equal(warnings, 0)
      assert.equal(rows.length, 63)
      assert.equal(rows[0].seq, 4)
      let total = 0
      const dir = join(r.dir, 'history', scope)
      for (const file of await readdir(dir)) {
        const { size } = await stat(join(dir, file))
        assert.ok(size <= 8 * MiB)
        total += size
      }
      assert.ok(total < 64 * MiB && total > 63 * MiB)
    } finally {
      await store.close()
    }
  }))

test('same owner re-pairing clears history permissions and never reuses prior binding storage', () =>
  fixture(async (r, link) => {
    await configure(r, 7)
    await grant(r)
    const scope = r.history.scope('alpha')
    capture(r, link, message('earlier'))
    await r.history.store.flush()
    const before = r.state.credentials
    const original = globalThis.fetch
    try {
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('get_bot_qrcode?bot_type=3'))
          return Response.json({ qrcode: 'sample', qrcode_img_content: 'local' })
        if (!String(url).includes('get_qrcode_status')) throw Error('unexpected request')
        return Response.json({
          status: 'confirmed',
          ilink_user_id: 'owner',
          ilink_bot_id: 'bridge',
          bot_token: 'next'
        })
      }
      r.consume = async (_, signal) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      await r.pairLogin()
      for (let n = 0; n < 250 && r.state.credentials === before; n++) await delay(5)
      await r.lifecycle.run('actions', async () => {})
      assert.notEqual(r.state.credentials, before)
      assert.equal(r.state.config.retentionDays, 0)
      assert.ok(!r.state.bindings.alpha.historyAllowed)
      await configure(r, 7)
      assert.notEqual(r.history.scope('alpha'), scope)
      assert.deepEqual(await records(r.history.store, r.history.scope('alpha')), [])
      await assert.rejects(stat(join(r.dir, 'history', scope)), { code: 'ENOENT' })
    } finally {
      globalThis.fetch = original
    }
  }))

test('failed policy writes cannot authorize access or apply an uncommitted cleanup', () =>
  fixture(async (r, link) => {
    await configure(r, 7)
    const scope = r.history.scope('alpha')
    const member = capture(r, link, message('retained'))
    await r.history.store.flush()
    const save = r.save.bind(r)
    r.state.enabled = true
    r.save = async () => {
      r.history.store.sweep()
      await r.history.store.flush()
      assert.equal(await r.history.open('alpha', r.state.bindings.alpha, link, [member], signal), undefined)
      throw Error('save failed')
    }
    try {
      await assert.rejects(grant(r), /save failed/)
      assert.equal(r.state.bindings.alpha.historyAllowed, false)
      await assert.rejects(configure(r, 0, 7), /save failed/)
      assert.equal(r.state.config.retentionDays, 7)
      assert.equal(r.history.scope('alpha'), scope)
      assert.equal((await records(r.history.store, scope)).length, 1)
    } finally {
      r.save = save
    }
  }))

test('large result metadata respects the output ceiling and a moving expiry fence', () =>
  fixture(async (r) => {
    const scope = key() + '/' + key(),
      now = Date.now()
    let floor = 0
    const store = new HistoryStore(r.dir, () => ({ scopes: new Set([scope]), floor }), assert.fail)
    const ids = Array.from({ length: 128 }, () => key())
    try {
      for (let i = 1; i <= 15; i++)
        store.add(scope, {
          id: key(),
          seq: i,
          messageAt: now + i,
          timeSource: 'server',
          sendStatus: 'received',
          kind: 'incoming',
          answerStatus: 'pending',
          candidateReplyIds: ids,
          codePoints: 160,
          body: '\u0000'.repeat(160)
        })
      const cursors = new Map()
      const args = { history: mockRef, pending: true, limit: '30' }
      const page = await queryHistory(store, scope, args, cursors, (time) => time > floor)
      assert.ok(page.nextCursor)
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 32768)
      floor = now + 14
      const next = await queryHistory(
        store,
        scope,
        { ...args, cursor: page.nextCursor },
        cursors,
        (time) => time > floor
      )
      assert.equal(next.items?.length, 0)
      const retained = await records(store, scope)
      assert.equal(retained.length, 1)
      assert.equal(retained[0].seq, 15)
    } finally {
      await store.close()
    }
  }))
