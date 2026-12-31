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
import { config, initial, describe } from './config.ts'
import { enqueue, Runtime } from './runtime.ts'
import { route, Queue } from './routing.ts'
import { fresh, idleDefaults, deadline, due, IdleTimers } from './idle.ts'
import { safeFile, privateDir, store } from './files.ts'
import { incoming, outbound } from './format.ts'
import { request } from '../worker.ts'
import { Link, type Incoming, type Part } from '../ilink/client.ts'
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
  const policy = idleDefaults
  const disabled = { ...policy, enabled: false }
  assert.equal(initial().config.allowHome, false)
  assert.equal(initial().config.formatOutboundMarkdown, true)
  assert.deepEqual(idleDefaults, { enabled: true, minContextTokens: 250000, idleMinutes: 60 })
  assert.equal(deadline(b, policy), Infinity)
  b.turns = 1
  b.usage = { tokens: 300000, estimated: false }
  assert.equal(deadline(b, disabled), Infinity)
  assert.equal(due(b, disabled, b.last + 7200000), false)
  assert.equal(deadline(b, policy), b.last + 3600001)
  for (const tokens of [null, 1, 250000, 250001]) {
    b.usage = tokens ? { tokens, estimated: false } : null
    assert.equal(due(b, policy, b.last + 86400000), tokens === 250001)
    assert.equal(due(b, policy, b.last + 3600000), false)
  }
  b.compactAt = b.last
  assert.equal(due(b, policy, b.last + 3600001), false)
  b.compactAt = 0
  b.turns = 0
  assert.equal(due(b, policy, b.last + 3600001), false)
  const c = initial().config
  for (const v of [0, -1, 1555, 100001000, Infinity])
    assert.throws(() => config({ ...c, idleCompaction: { ...policy, minContextTokens: v } }))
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
test('outbound formatting preserves code and URLs', () => {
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
test('quoted selection, inline content, server ID, item ID and title resolve in order', () => {
  const cache = { '21': 'server', '22': 'item', '23': '  ' }
  const quote = (ref_msg: Part['ref_msg']) =>
    incoming({ ...sample, item_list: [{ ...sample.item_list[0], ref_msg }] }, cache).quotes
  const ids = { svr_id: '21', title: 'summary' }
  const item = { type: 1, msg_id: '22', text_item: { text: 'whole message' } }
  assert.deepEqual(quote({ partial_text: 'only' }), ['> only'])
  assert.deepEqual(quote({ ...ids, message_item: item, partial_text: '  whole\nmessage ' }), [
    '>   whole\n> message '
  ])
  assert.deepEqual(quote({ ...ids, message_item: item, partial_text: ' ' }), ['> whole message'])
  const voice = { type: 3, voice_item: { text: 'heard' } }
  const file = { type: 4, file_item: { media: {}, file_name: 'report.txt' } }
  assert.deepEqual(quote({ ...ids, message_item: voice }), ['> heard'])
  assert.deepEqual(quote({ ...ids, message_item: file }), ['> report.txt'])
  const image = { type: 2, msg_id: '22', image_item: { media: {} } }
  assert.deepEqual(quote({ ...ids, message_item: image }), ['> server'])
  assert.deepEqual(quote({ ...ids, svr_id: '23', message_item: image }), ['> item'])
  assert.deepEqual(quote({ ...ids, svr_id: 'missing', message_item: image }), ['> item'])
  assert.deepEqual(quote({ title: 'title only' }), ['> title only'])
  assert.deepEqual(quote({ message_item: { type: 5, video_item: { media: {} } }, title: 'clip' }), [
    '> clip'
  ])
  const large = '  > first\n\n' + '🌊'.repeat(2100) + '  '
  assert.deepEqual(quote({ message_item: { type: 1, text_item: { text: large } } }), [
    '>   > first\n> \n> ' + '🌊'.repeat(2100) + '  '
  ])
})
test('only nonempty reference objects can produce a missing-quote marker', () => {
  const render = (ref_msg: unknown) =>
    incoming({ ...sample, item_list: [{ ...sample.item_list[0], ref_msg } as Part] }, {})
  for (const ref of [undefined, null, false, 1, 'text', [], ['junk'], {}])
    assert.deepEqual(render(ref), { text: 'hello', quotes: [] })
  for (const ref of [
    { svr_id: 'toString' },
    { title: ' ', partial_text: '', message_item: {} },
    { title: 5, partial_text: [], message_item: { text_item: { text: {} } } },
    { message_item: { type: 2, image_item: { media: {} } } },
    { message_item: { type: 5, video_item: { media: {} } } }
  ])
    assert.deepEqual(render(ref), { text: 'hello', quotes: ['> [引用消息]'] })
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
test('a fresh worker uses Chinese until Orca supplies a locale', () => {
  const r = new Runtime('unused')
  assert.equal(r.locale, 'zh')
  r.hostLanguage = 'en-US'
  assert.equal(r.locale, 'en')
  r.hostLanguage = '  '
  assert.equal(r.locale, 'zh')
})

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

test('only real line starts and bounded emphasis are cleaned', () => {
  for (const text of [
    'See https://example.org - great tool',
    'Use `foo` - it works',
    'Issue `foo` # 1',
    'x**n + y**m',
    'src/**/test/**/index.ts',
    'a\\**\\test\\**\\file',
    '2**3**4',
    '**/foo/**/bar'
  ]) {
    assert.equal(outbound(text).text, text)
  }
  assert.equal(outbound('## **Header**\n- **中文**').text, 'Header\n• 中文')
})
test('language tags and short fences never close a code block or release file markers', () => {
  for (const mark of ['```', '~~~~']) {
    const code = [
      mark + 'md',
      mark + 'js',
      '**bold**',
      '[WECHAT_FILE:/skip]',
      mark.slice(1),
      '# unchanged',
      mark + '  '
    ].join('\n')
    const result = outbound(code + '\n## **Outside**')
    assert.equal(result.text, code + '\nOutside')
    assert.deepEqual(result.files, [])
  }
})
test('stale aliases fall through to full names and bare use is a command', () => {
  assert.equal(route('@Demo hi', bots, { Demo: 'missing' }, '').bot.id, '1')
  assert.equal(
    route('@Demo hi', [bots[0], { ...bots[1], paused: true }], { Demo: bots[1].name }, '').bot.id,
    '1'
  )
  assert.throws(() => route(' /USE ', bots, {}, '1'), /use-name/)
})
test('hidden outbox ancestors are allowed but private data and hidden descendants stay blocked', () =>
  fixture(async (dir) => {
    const root = join(dir, '.private', 'outbox'),
      state = join(dir, 'state')
    await mkdir(root, { recursive: true })
    await mkdir(state)
    const file = join(root, 'report.txt')
    await writeFile(file, 'report')
    assert.equal((await safeFile(file, state, root)).toString(), 'report')
    await mkdir(join(root, '.config'))
    const hidden = join(root, '.config', 'report')
    await writeFile(hidden, 'private')
    await assert.rejects(safeFile(hidden, state, root))
    await assert.rejects(safeFile(file, join(dir, '.private'), root))
  }))
test('upgrade fills nested defaults, trims aliases and preserves saved choices', () =>
  fixture(async (dir) => {
    await store(dir, 'state', {
      config: {
        botAliases: { ' fast ': ' Demo Bot ' },
        wechatPrompt: { enabled: true, template: 'Legacy' },
        rotation: { daily: true, turns: 1, idleMinutes: 1 },
        progressUpdates: { enabled: true, bots: { alpha: true, beta: false } },
        idleCompaction: { enabled: false, idleMinutes: 120 }
      },
      bindings: { alpha: { ...fresh('a', 'Example'), promptHash: 'old', count: 8, turns: 2 } }
    })
    const r = new Runtime(dir)
    await r.init()
    const cfg = r.state.config
    assert.deepEqual(cfg.idleCompaction, { enabled: false, idleMinutes: 120, minContextTokens: 250000 })
    assert.ok(!('wechatPrompt' in cfg) && !('rotation' in cfg))
    assert.deepEqual(cfg.progressUpdates, { bots: { alpha: true, beta: false } })
    assert.equal(r.state.bindings.alpha.turns, 2)
    assert.ok(!('promptHash' in r.state.bindings.alpha) && !('count' in r.state.bindings.alpha))
    assert.doesNotMatch(JSON.stringify(r.snapshot()), /Legacy|promptHash|rotation/)
    assert.deepEqual(cfg.botAliases, { fast: 'Demo Bot' })
    assert.equal(cfg.formatOutboundMarkdown, true)
    assert.throws(
      () => config({ ...cfg, botAliases: { a: 'Demo', ' A ': 'Demo Bot' } }),
      /duplicate-alias/
    )
    cfg.idleCompaction.enabled = true
    await r.save()
    const restored = new Runtime(dir)
    await restored.init()
    assert.deepEqual(restored.state.config, cfg)
    assert.doesNotMatch(
      await readFile(join(dir, 'state.json'), 'utf8'),
      /wechatPrompt|promptHash|rotation/
    )
    await store(dir, 'state', {
      config: { progressUpdates: { enabled: true }, idleCompaction: { idleMinutes: 90 } }
    })
    await restored.init()
    assert.deepEqual(restored.state.config.progressUpdates, { bots: {} })
    assert.deepEqual(restored.state.config.idleCompaction, { ...idleDefaults, idleMinutes: 90 })
  }))
test('busy messages distinguish compaction and model changes; empty file reports bounds', () => {
  assert.doesNotMatch(describe(Error('busy'))[1], /compaction/i)
  assert.match(describe(Error('compaction-busy'))[1], /compaction/)
  assert.match(describe(Error('附件大小超限'))[1], /32 MiB/)
})
