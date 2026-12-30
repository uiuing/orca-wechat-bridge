import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import {
  mkdtemp,
  writeFile,
  stat,
  rm,
  symlink,
  link as hardLink,
  mkdir,
  readFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config, initial } from './config.ts'
import { enqueue, Runtime } from './runtime.ts'
import { route, Queue } from './routing.ts'
import { fresh, idleDefaults, deadline, due, IdleTimers } from './idle.ts'
import { safeFile, privateDir, store } from './files.ts'
import { defaults, prompt, incoming, outbound } from './format.ts'
import { request } from '../worker.ts'
import { Link, type Incoming } from '../ilink/client.ts'
const bots = ['Demo', 'Demo Bot'].map((name, i) => ({
  name,
  id: String(i + 1),
  agent: 'sample',
  folderWorkspaceId: 'fixture'
}))
const signal = new AbortController().signal
const sample: Incoming = {
  from_user_id: 'owner',
  message_type: 1,
  item_list: [{ type: 1, text_item: { text: 'hello' } }],
  message_id: '99'
}
async function fixture(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'wx-bridge-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
test('full names, spaces, aliases, /use and prefix boundaries', () => {
  assert.equal(route('@DEMO BOT /new', bots, {}, '1').bot.id, '2')
  assert.equal(route('@demo bot hello', bots, { demo: 'Demo' }, '1').text, 'bot hello')
  assert.equal(route('/use Demo Bot', bots, {}, '').bot.id, '2')
  assert.equal(route('@quick /model m', bots, { Quick: 'Demo Bot' }, '1').text, '/model m')
  assert.throws(() => route('@democracy hello', bots, {}, '1'))
  assert.throws(() => route('/use Demo Bot fail', bots, {}, '1'))
})
test('claimed inbox uses durable cursor and only accepts paired owner once', () => {
  const s = initial()
  s.credentials = { owner: 'owner', token: 'fixture', bot: 'demo' }
  enqueue(
    s,
    [
      sample,
      sample,
      { ...sample, from_user_id: 'other', message_id: '1' },
      { ...sample, group_id: 'group', message_id: '2' },
      { ...sample, message_type: 2, message_id: '3' }
    ],
    'checkpoint'
  )
  assert.equal(s.pending.length, 1)
  assert.equal(s.cursor, 'checkpoint')
  s.pending = []
  s.seen.push('99')
  enqueue(s, [sample])
  assert.equal(s.pending.length, 0)
})
test('per-bot serialization survives failures and allows other bots', async () => {
  const q = new Queue(),
    order: number[] = []
  const slow = q.run('1', async () => {
    await new Promise((r) => setTimeout(r, 20))
    order.push(1)
    throw Error('expected')
  })
  const second = q.run('1', async () => {
    order.push(2)
  })
  const parallel = q.run('2', async () => {
    order.push(3)
  })
  await Promise.allSettled([slow, second, parallel])
  assert.deepEqual(order, [3, 1, 2])
  assert.equal(q.pending.size, 0)
})
test('strict 250k AND >60 minutes; no pure time fallback or repeat', () => {
  const b = fresh('a', 'test')
  assert.deepEqual(idleDefaults, { enabled: true, minContextTokens: 250000, idleMinutes: 60 })
  assert.equal(deadline(b, idleDefaults), Infinity)
  b.turns = 1
  assert.equal(deadline(b, idleDefaults), b.last + 3600001)
  for (const tokens of [null, 1, 250000, 250001]) {
    b.usage = tokens ? { tokens, estimated: false } : null
    assert.equal(due(b, idleDefaults, b.last + 86400000), tokens === 250001)
    assert.equal(due(b, idleDefaults, b.last + 3600000), false)
  }
  b.compactAt = b.last
  assert.equal(due(b, idleDefaults, b.last + 3600001), false)
  b.compactAt = 0
  b.turns = 0
  assert.equal(due(b, idleDefaults, b.last + 3600001), false)
  const c = initial().config
  for (const v of [0, -1, 1555, 100001000, Infinity])
    assert.throws(() => config({ ...c, idleCompaction: { ...idleDefaults, minContextTokens: v } }))
})
test('timer cancellation prevents a delayed operation', async () => {
  const clock = new IdleTimers()
  let calls = 0
  clock.arm('b', Date.now() + 5, async () => {
    calls++
  })
  clock.clear('b')
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(calls, 0)
  assert.equal(clock.timers.size, 0)
})
test('prompt rotates on change, off is transparent, code and URLs survive', () => {
  const a = prompt('hello', defaults.zh, '', true, 'zh')
  assert.ok(a.text.includes('短段'))
  assert.ok(prompt('x', defaults.zh, a.hash, true, 'zh').text.length < 50)
  assert.equal(prompt('x', 'custom', a.hash, false, 'en').text, 'x')
  assert.ok(prompt('x', 'custom', a.hash, true, 'en').text.includes('custom'))
  const url = 'https://example.org/a_b?x=1&y=2'
  const raw =
    '## **结果**\n|Name|Cost|\n|---|---:|\n|A|1.25|\n' +
    url +
    '\n```js\nx ** 2\n[WECHAT_FILE:/skip]\n```\n[WECHAT_FILE:/demo]'
  const result = outbound(raw)
  assert.ok(result.text.includes('Cost · 1.25'))
  assert.ok(result.text.includes(url))
  assert.ok(result.text.includes('x ** 2'))
  assert.ok(result.text.includes('/skip'))
  assert.deepEqual(result.files, ['/demo'])
  assert.equal(outbound('**keep**', false).text, '**keep**')
  assert.equal(
    outbound('2**3**4 and `[x](https://example.org)`').text,
    '2**3**4 and `[x](https://example.org)`'
  )
})
test('voice transcript and quote from uint64 cache', () => {
  const got = incoming(
    {
      ...sample,
      item_list: [
        { type: 3, voice_item: { text: 'hello' }, ref_msg: { svr_id: '18446744073709551615' } }
      ]
    },
    { '18446744073709551615': 'old' }
  )
  assert.deepEqual(got, { text: 'hello', quotes: ['> old'] })
})
test('outbox rejects traversal, dotfiles, private state, symlinks and hard links', () =>
  fixture(async (dir) => {
    const state = await privateDir(join(dir, 'private')),
      out = join(dir, 'out')
    await mkdir(out)
    await store(state, 'state', { text: 'test' })
    if (process.platform !== 'win32') {
      assert.equal((await stat(state)).mode & 511, 448)
      assert.equal((await stat(join(state, 'state.json'))).mode & 511, 384)
    }
    const path = join(out, 'ok')
    await writeFile(path, 'ok')
    assert.equal((await safeFile(path, state, out)).toString(), 'ok')
    for (const name of ['.env', 'id_rsa', 'key.pem', 'secrets.txt']) {
      await writeFile(join(out, name), 'no')
      await assert.rejects(safeFile(join(out, name), state, out))
    }
    await assert.rejects(safeFile(join(state, 'state.json'), state, dir))
    await assert.rejects(safeFile('relative', state, out))
    if (process.platform !== 'win32') {
      await symlink(path, join(out, 'alias'))
      await assert.rejects(safeFile(join(out, 'alias'), state, out))
      await hardLink(path, join(out, 'copy'))
      await assert.rejects(safeFile(path, state, out))
    }
  }))
test('panel binds only an explicit Home, clears it on revocation, never leaks credentials', () =>
  fixture(async (dir) => {
    const r = new Runtime(dir)
    r.state.credentials = { owner: 'owner', bot: 'bot', token: 'fixture-private' }
    r.bridge.client.bots = async () => bots
    r.bridge.client.chats = async () => [
      { id: 'a', title: 'Home', home: true, closed: false, lastActivityAt: 1 }
    ]
    const bind = { action: 'bind', bot: '1', chat: 'a' }
    await assert.rejects(request(r, bind, signal))
    await request(r, { action: 'configure', patch: { allowHome: true } }, signal)
    assert.equal(r.state.bindings['1'], undefined)
    await request(r, bind, signal)
    assert.ok(r.state.bindings['1'])
    await request(r, { action: 'configure', patch: { allowHome: false, language: 'en' } }, signal)
    assert.equal(r.state.bindings['1'], undefined)
    assert.equal(r.locale, 'en')
    assert.ok(!JSON.stringify(r.snapshot()).includes('fixture-private'))
    assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).config.allowHome, false)
  }))
test('end-to-end handler stops typing and counts only a verified answer', () =>
  fixture(async (dir) => {
    const r = new Runtime(dir)
    const b = (r.state.bindings['1'] = fresh('chat', 'Fixture'))
    r.state.config.defaultBot = '1'
    r.bridge.client.bots = async () => bots
    r.bridge.client.chats = async () => [
      { id: b.id, title: b.title, home: false, closed: false, lastActivityAt: 1 }
    ]
    const l = new Link({ owner: 'owner', bot: 'bot', token: 'fake' })
    const calls: string[] = []
    l.typing = () => {
      calls.push('typing')
      return async () => {
        calls.push('stop')
      }
    }
    l.text = async (text) => {
      calls.push(text)
    }
    r.bridge.client.ask = async () => ({ text: '**answer**', page: undefined })
    await r.bridge.handle(l, sample, signal)
    r.bridge.client.ask = async () => {
      throw Error('turn-failed')
    }
    await assert.rejects(r.bridge.handle(l, sample, signal))
    assert.equal(b.turns, 1)
    assert.deepEqual(calls, ['typing', 'answer', 'stop', 'typing', 'stop'])
  }))
