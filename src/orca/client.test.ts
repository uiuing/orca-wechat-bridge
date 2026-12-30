import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Orca, choices, type Bot } from './client.ts'
import { context, extract, type Page } from './turn.ts'
import { createIntent, type optionIntent } from './transport.ts'
const s = new AbortController().signal
const bot: Bot = { id: 'demo', name: 'Demo Bot', agent: 'codex', folderWorkspaceId: 'folder' }
const entry = (role: string, text: string) => ({ role, text, kind: 'message' })
const previous = [entry('user', 'same'), entry('assistant', 'old')]
test('send receipt, timeout continuation, baseline and following desktop turn', async () => {
  let waits = 0,
    reads = 0
  const client = new Orca(
    async (args) => {
      switch (args[1]) {
        case 'send':
          assert.deepEqual(args.slice(2), ['--id', 'orca_session_id:chat', '--text=same'])
          return {
            status: 'accepted',
            receipt: {
              kind: 'chat',
              requestId: 'receipt',
              orcaSessionId: 'chat',
              chat: { sessionId: 'chat', operationId: 'op' }
            }
          }
        case 'read':
          return {
            kind: 'chat',
            orcaSessionId: 'chat',
            entries: reads++
              ? [
                  ...previous,
                  entry('user', 'same'),
                  entry('assistant', 'answer'),
                  entry('user', 'other'),
                  entry('assistant', 'wrong')
                ]
              : previous
          }
        case 'wait':
          assert.equal(args[2], 'receipt')
          return {
            requestId: 'receipt',
            status: waits++ ? 'done' : 'timed_out',
            outcome: 'success',
            turn: 'own'
          }
      }
    },
    async () => {
      throw Error('no journal')
    }
  )
  assert.equal((await client.ask('chat', 'same', s)).text, 'answer')
  assert.equal(waits, 2)
})
test('journal correlation for repeats rejects old answers and unsuccessful waits', async () => {
  const page: Page = {
    fence: 1,
    working: false,
    items: [
      { itemId: 't', body: { kind: 'turn', userItemId: 'orca:op', outcome: 'success' } },
      {
        itemId: 'a',
        turnScope: { turnItemId: 't' },
        body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'new' }] }
      }
    ]
  }
  assert.equal(extract(previous, previous, 'same', 'op', page), 'new')
  assert.throws(() => extract(previous, previous, 'same', 'op'))
  assert.throws(() => extract([], previous, 'missing', 'op'))
  for (const verdict of [
    { status: 'done', turn: 'own', outcome: 'failure' },
    { status: 'fenced' },
    { status: 'unproven' }
  ]) {
    const cli = new Orca(async (args) =>
      args[1] === 'send'
        ? {
            status: 'accepted',
            receipt: {
              requestId: 'r',
              kind: 'chat',
              orcaSessionId: 'a',
              chat: { sessionId: 'a', operationId: 'op' }
            }
          }
        : { requestId: 'r', ...verdict }
    )
    await assert.rejects(cli.send('a', 'x', s))
  }
})
test('only the active context is counted, never output, window or percentages', () => {
  assert.deepEqual(context({ kind: 'report', usedTokens: 300001 }), { tokens: 300001, estimated: false })
  assert.deepEqual(
    context({
      kind: 'estimate',
      usage: { inputTokens: 30, cacheReadInputTokens: 10, cacheCreationInputTokens: 1 }
    }),
    { tokens: 41, estimated: true }
  )
  for (const kind of ['percentage', 'unknown', 'estimate'])
    assert.equal(context({ kind, usedTokens: 1 }), null)
  assert.equal(context({ kind: 'report', usedTokens: -1 }), null)
})
test('new chat uses only the verified bot folder and rejects Home', async () => {
  const intent = createIntent('here', 'codex')
  assert.equal(intent.worktree, 'folder:here')
  assert.equal(intent.envelope.expectedRuntimeFence, null)
  let chat = '',
    home = false
  const cli = new Orca(
    async () => ({ bot: bot.name, chats: [{ id: chat, home, closed: false }] }),
    async (method, params) => {
      assert.equal(method, 'agentSession.create')
      const value = params as typeof intent
      assert.equal(value.worktree, 'folder:folder')
      chat = value.envelope.sessionId
      return { ok: true, value: { sessionId: chat } }
    }
  )
  assert.equal((await cli.create(bot, s)).home, false)
  home = true
  await assert.rejects(cli.create(bot, s))
})
test('provider catalogs and verified BOT defaults; Fast uses only the bound session', async () => {
  let live = 'default',
    saved = structuredClone(bot)
  const catalog = {
    agents: ['codex', 'sample'],
    models: [
      {
        id: 'm',
        isDefault: true,
        efforts: [{ value: 'high' }],
        serviceTiers: [{ value: 'priority', label: 'Fast' }]
      }
    ]
  }
  assert.deepEqual(choices(bot, catalog).options.fast, [])
  const cli = new Orca(
    async (args) => {
      assert.deepEqual(args.slice(0, 4), ['bot', 'set', '--bot', bot.id])
      const field = args[4],
        v = args[5]
      if (field === '--model') saved.launch = { model: v }
      if (field === '--effort') saved.launch = { ...saved.launch, options: { effort: v } }
      if (field === '--agent') saved.agent = v
    },
    async (method, p) => {
      assert.equal(method, 'agentSession.setOption')
      const data = p as { key: string; value: string; envelope: { sessionId: string } }
      assert.equal(data.key, 'serviceTier')
      assert.equal(data.envelope.sessionId, 'chat')
      live = data.value
      return { ok: true }
    }
  )
  cli.bots = async () => [saved]
  cli.catalog = async () => catalog
  cli.session = async () => ({ model: 'm', serviceTier: live })
  cli.history = async () => ({ fence: 1, items: [], working: false })
  await cli.set(saved, 'model', 'm', s)
  await cli.set(saved, 'effort', 'high', s)
  await cli.set(saved, 'fast', 'on', s, 'chat')
  assert.equal(live, 'priority')
  await cli.set(saved, 'fast', 'off', s, 'chat')
  assert.equal(live, 'default')
  await cli.set(saved, 'agent', 'sample', s)
  await assert.rejects(cli.set(saved, 'effort', 'bogus', s))
  assert.equal(saved.launch?.options?.effort, 'high')
  assert.equal(saved.agent, 'sample')
})
test('manual compaction checks capability, state and a command turn receipt', async () => {
  let working = true,
    supported = false,
    sends = 0
  const cli = new Orca(async () => ({ kind: 'chat', orcaSessionId: 'test', places: [] }))
  cli.options = async () => ({ conversationCommands: supported ? ['compact'] : [] })
  cli.history = async () => ({
    working,
    fence: 1,
    items: [
      {
        itemId: 'x',
        body: { kind: 'turn', turnId: 'compact:op', userItemId: 'orca:op', outcome: 'success' }
      }
    ]
  })
  cli.send = async (id, text) => {
    assert.equal(text, '/compact')
    sends++
    return { sessionId: id, operationId: 'op' }
  }
  await assert.rejects(cli.compact('test', s))
  supported = true
  await assert.rejects(cli.compact('test', s))
  working = false
  await assert.rejects(cli.compact('test', s, () => false))
  await cli.compact('test', s)
  assert.equal(sends, 1)
  cli.send = async () => ({ sessionId: 'test', operationId: 'op', shared: true })
  await assert.rejects(cli.compact('test', s), /shared-turn/)
})
test('no shell, terminal launches, synchronous subprocesses, intervals or mail polling', async () => {
  const paths = (await readdir('src', { recursive: true })).filter(
    (p) => p.endsWith('.ts') && !p.endsWith('.test.ts')
  )
  assert.ok(paths.length >= 8)
  for (const p of paths)
    assert.doesNotMatch(
      await readFile(join('src', p), 'utf8'),
      /exec(?:File)?Sync|spawnSync|orchestration|setInterval|['"]terminal['"]|shell:\s*true/
    )
})

test('missing chat receipt is rejected before waiting and option-shaped user text stays unchanged', async () => {
  for (const text of ['- task', '--now', '--help=article\nsecond line']) {
    let read = 0
    const cli = new Orca(
      async (args) => {
        if (args[1] === 'send') {
          assert.deepEqual(args.slice(2), ['--id', 'orca_session_id:a', '--text=' + text])
          return {
            status: 'accepted',
            receipt: {
              kind: 'chat',
              orcaSessionId: 'a',
              requestId: 'r',
              chat: { operationId: 'op', sessionId: 'a' }
            }
          }
        }
        if (args[1] === 'wait')
          return { requestId: 'r', status: 'done', turn: 'own', outcome: 'success' }
        return {
          kind: 'chat',
          orcaSessionId: 'a',
          entries: read++ ? [entry('user', text), entry('assistant', 'answer')] : []
        }
      },
      async () => ({ ok: false })
    )
    assert.equal((await cli.ask('a', text, s)).text, 'answer')
  }
  for (const chat of [undefined, {}, { operationId: 'op' }, { sessionId: 'a', operationId: '   ' }]) {
    const cli = new Orca(async (args) => {
      assert.equal(args[1], 'send')
      return { status: 'accepted', receipt: { kind: 'chat', orcaSessionId: 'a', requestId: 'r', chat } }
    })
    await assert.rejects(cli.send('a', 'x', s), /send-refused/)
  }
})
test('a permanently timed-out wait has a bounded total budget and never resubmits', async () => {
  let waits = 0,
    sends = 0
  const cli = new Orca(async (args, signal) => {
    if (args[1] === 'send') {
      sends++
      return {
        status: 'accepted',
        receipt: {
          kind: 'chat',
          orcaSessionId: 'a',
          requestId: 'r',
          chat: { operationId: 'op', sessionId: 'a' }
        }
      }
    }
    assert.notEqual(signal, s)
    assert.ok(++waits <= 24)
    return { requestId: 'r', status: 'timed_out' }
  })
  await assert.rejects(cli.send('a', 'x', s), /wait-timeout/)
  assert.deepEqual([waits, sends], [24, 1])
})
test('rejects failed journal turns even with matching text; ignores non-message roles', () => {
  const page: Page = {
    working: false,
    fence: 1,
    items: [
      { itemId: 'turn', body: { kind: 'turn', outcome: 'failure', userItemId: 'orca:op' } },
      {
        itemId: 'answer',
        body: { ...entry('assistant', 'match'), blocks: [{ type: 'text', text: 'match' }] },
        turnScope: { turnItemId: 'turn' }
      }
    ]
  }
  const after = [entry('user', 'input'), entry('assistant', 'match')]
  assert.throws(() => extract([], after, 'input', 'op', page), /reply-unverified/)
  const tool = { kind: 'tool', role: 'assistant', text: 'private' }
  assert.equal(extract([], [...after, tool], 'input', 'op'), 'match')
  assert.throws(() => extract([], [after[0], tool], 'input', 'op'))
})
test('off-page lifecycle and subsequent desktop turns use latestTurn or backfill by cursor', async () => {
  for (const newest of [true, false]) {
    let pages = 0
    const row = { turnId: 'turn', userItemId: 'orca:op', outcome: 'success', state: 'completed' }
    const tail: Page = {
      working: false,
      fence: 1,
      epoch: 'e',
      hasOlder: true,
      window: { oldest: { epoch: 'e', sequence: 302 } },
      latestTurn: {
        itemId: newest ? 't' : 'other',
        turn: { ...row, userItemId: newest ? 'orca:op' : 'orca:next' }
      },
      items: [
        ...Array.from({ length: 99 }, (_, i) => ({ itemId: String(i), body: { kind: 'tool' } })),
        {
          itemId: 'a',
          turnScope: { turnItemId: 't' },
          body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'verified' }] }
        }
      ]
    }
    const cli = new Orca(
      async () => ({
        kind: 'chat',
        orcaSessionId: 'chat',
        limited: true,
        entries: Array.from({ length: 100 }, () => entry('assistant', 'wrong'))
      }),
      async (method, params) => {
        assert.equal(method, 'agentSession.history')
        const p = params as { direction: string; limit: number; cursor?: { sequence: number } }
        assert.ok(p.limit <= 200)
        pages++
        if (p.direction === 'tail') return { ok: true, page: tail }
        assert.equal(p.direction, 'before')
        if (p.cursor?.sequence === 302)
          return {
            ok: true,
            page: {
              epoch: 'e',
              hasOlder: true,
              window: { oldest: { epoch: 'e', sequence: 102 } },
              items: []
            }
          }
        assert.equal(p.cursor?.sequence, 102)
        return {
          ok: true,
          page: { epoch: 'e', hasOlder: false, items: [{ itemId: 't', body: { kind: 'turn', ...row } }] }
        }
      }
    )
    cli.send = async () => ({ sessionId: 'chat', operationId: 'op' })
    assert.equal((await cli.ask('chat', 'input', s)).text, 'verified')
    assert.equal(pages, newest ? 1 : 3)
  }
})
test('a tail with latestTurn and a final answer still backfills the opener and confirmed --now', async () => {
  const turnScope = { turnItemId: 't' }
  const cursor = { epoch: 'e', sequence: 301 }
  const tools = Array.from({ length: 296 }, (_, i) => ({ itemId: String(i), body: { kind: 'tool' } }))
  const pages: Page[] = [
    {
      working: false,
      fence: 1,
      epoch: 'e',
      hasOlder: true,
      window: { oldest: cursor },
      latestTurn: {
        itemId: 't',
        turn: { turnId: 'turn', userItemId: 'orca:op', outcome: 'success', state: 'completed' }
      },
      items: [...tools.slice(-99), { itemId: 'answer', turnScope, body: entry('assistant', 'final') }]
    },
    {
      working: false,
      fence: 1,
      epoch: 'e',
      hasOlder: true,
      window: { oldest: { epoch: 'e', sequence: 101 } },
      items: [
        { itemId: 'orca:op', turnScope, body: entry('user', 'start') },
        { itemId: 'interim', turnScope, body: entry('assistant', 'interim') },
        { itemId: 'orca:now', turnScope, body: entry('user', 'follow') },
        ...tools.slice(0, -99)
      ]
    }
  ]
  const reads: unknown[] = []
  const cli = new Orca(
    async () => ({
      kind: 'chat',
      orcaSessionId: 'chat',
      limited: true,
      entries: [entry('assistant', 'final')]
    }),
    async (_, params) => {
      reads.push(params)
      return { ok: true, page: pages.shift() }
    }
  )
  cli.send = async () => ({ sessionId: 'chat', operationId: 'op' })
  const answer = await cli.ask('chat', 'start', s, undefined, {
    accepted() {},
    closed: async () => ['follow']
  })
  assert.equal(answer.text, 'final')
  assert.deepEqual(reads, [
    { sessionId: 'chat', direction: 'tail', limit: 100 },
    { sessionId: 'chat', direction: 'before', limit: 200, cursor }
  ])
})
test('fallback model effort and zero fence; cleared default tier is verified as off', async () => {
  const catalog = {
    agents: ['codex'],
    models: [
      { id: 'm', efforts: [{ value: 'high' }], serviceTiers: [{ value: 'priority', label: 'Fast' }] }
    ]
  }
  assert.deepEqual(choices(bot, catalog).options.effort, ['default', 'high'])
  let cleared = false
  const client = new Orca(
    async () => assert.fail(),
    async (_method, data) => {
      const p = data as { envelope: { expectedRuntimeFence: number }; value: string }
      assert.equal(p.envelope.expectedRuntimeFence, 0)
      assert.equal(p.value, 'default')
      cleared = true
      return { ok: true }
    }
  )
  client.session = async () => ({ model: 'm', serviceTier: cleared ? undefined : 'priority' })
  client.catalog = async () => catalog
  client.history = async () => ({ working: false, fence: 0, items: [] })
  await client.set(bot, 'fast', 'off', s, 'chat')
  assert.ok(cleared)
})
test('a cold Codex chat resolves its own listing before reading or writing Fast', async () => {
  let listed = false
  let tier: string | undefined
  const reads: unknown[] = []
  const client = new Orca(
    async (args) => {
      assert.deepEqual(args, ['agent', 'read', 'orca_session_id:chat', '--limit', '1'])
      return { kind: 'chat', orcaSessionId: 'chat', agent: 'codex' }
    },
    async (method, data) => {
      if (method === 'agentSession.options')
        return listed
          ? {
              current: { model: 'scoped', serviceTier: tier, fastMode: false },
              models: [{ id: 'scoped', serviceTiers: [{ value: 'priority', label: 'Fast' }] }]
            }
          : { current: {}, modelsKnown: false, models: [], sessionNeverStarted: true }
      if (method === 'agentSession.modelCatalog') {
        reads.push(data)
        listed = !!(data as { waitForListing?: boolean }).waitForListing
        return { listingInProgress: !listed }
      }
      if (method === 'agentSession.history')
        return { ok: true, page: { working: false, fence: 0, items: [] } }
      assert.equal(method, 'agentSession.setOption')
      const p = data as ReturnType<typeof optionIntent>
      assert.equal(p.envelope.expectedRuntimeFence, 0)
      assert.equal(p.envelope.sessionId, 'chat')
      assert.equal(p.key, 'serviceTier')
      tier = p.value
      return { ok: true }
    }
  )
  await client.set(bot, 'fast', 'on', s, 'chat')
  const params = { agent: 'codex', sessionId: 'chat' }
  assert.deepEqual(reads, [params, { ...params, waitForListing: true }])
  assert.equal(tier, 'priority')
  await client.set(bot, 'fast', 'off', s, 'chat')
  assert.equal(tier, 'default')
})
test('session support wins over launch defaults and unknown settings never authorize writes', async () => {
  const model = { id: 'm', serviceTiers: [{ value: 'fast', label: 'Express' }] }
  const catalog = { agents: ['codex'], models: [model] }
  const current = { model: 'm', models: [model], fastMode: true }
  assert.equal(choices(bot, catalog, current).current.fast, 'on')
  assert.equal(choices(bot, catalog, { ...current, serviceTier: 'default' }).current.fast, 'off')
  assert.equal(choices(bot, catalog, { ...current, models: [] }).fastIssue, 'fast-unknown')
  assert.equal(choices(bot, catalog, { ...current, modelsKnown: false }).fastIssue, 'fast-unknown')
  assert.equal(choices(bot, catalog, { ...current, model: '' }).fastIssue, 'model-unknown')
  assert.equal(
    choices(bot, catalog, { ...current, fastModeSupport: { supported: false } }).fastIssue,
    'fast-restricted'
  )
  assert.equal(
    choices(bot, catalog, { ...current, models: [{ id: 'm', serviceTiers: [] }] }).fastIssue,
    'fast-unsupported'
  )
  const client = new Orca(
    async () => ({ kind: 'chat', orcaSessionId: 'chat', agent: 'other' }),
    async () => assert.fail()
  )
  await assert.rejects(client.set(bot, 'fast', 'on', s, 'chat'), /agent-mismatch/)
  client.run = async () => ({ kind: 'chat', orcaSessionId: 'chat', agent: 'codex' })
  let calls = 0
  client.rpc = async (method) => {
    assert.equal(method, 'agentSession.options')
    if (++calls === 1) throw Error('unavailable')
    return { current: { model: 'm' }, models: [model] }
  }
  assert.equal((await client.fast(bot, 'chat', s)).choice.tier, 'fast')
  assert.equal(calls, 2)
  client.history = async () => ({ working: true, fence: 1, items: [] })
  await assert.rejects(client.set(bot, 'fast', 'on', s, 'chat'), /busy/)
  client.history = async () => ({ working: false, fence: -1, items: [] })
  await assert.rejects(client.set(bot, 'fast', 'on', s, 'chat'), /target-changed/)
  await assert.rejects(client.fast(bot, 'chat', AbortSignal.abort(Error('cancelled'))), /cancelled/)
})
test('boolean Fast requires support and a matching readback, with no write retries', async () => {
  let enabled = false
  const writes: string[] = []
  const client = new Orca(
    async () => assert.fail(),
    async (method, data) => {
      assert.equal(method, 'agentSession.setOption')
      const { key, value } = data as ReturnType<typeof optionIntent>
      assert.equal(key, 'fastMode')
      writes.push(value)
      enabled = true
      return { ok: true }
    }
  )
  const provider = { ...bot, agent: 'claude' }
  client.session = async () => ({
    model: 'm',
    fastMode: enabled,
    fastModeSupport: { supported: true },
    models: [{ id: 'm', supportsFastMode: true }]
  })
  client.history = async () => ({ items: [], fence: 3, working: false })
  await client.set(provider, 'fast', 'on', s, 'chat')
  await assert.rejects(client.set(provider, 'fast', 'off', s, 'chat'), /readback-failed/)
  client.session = async () => ({ model: 'm', models: [{ id: 'm', supportsFastMode: false }] })
  await assert.rejects(client.set(provider, 'fast', 'off', s, 'chat'), /fast-unsupported/)
  assert.deepEqual(writes, ['true', 'false'])
})

test('a shared follow-up selects the opener’s final assistant row and rejects incomplete fallback', () => {
  const rows = [
    entry('user', 'start'),
    entry('assistant', 'interim'),
    entry('user', 'follow'),
    entry('assistant', 'final')
  ]
  const page: Page = {
    working: false,
    fence: 1,
    items: [
      { itemId: 'turn', body: { kind: 'turn', userItemId: 'orca:op', outcome: 'success' } },
      ...rows.map((row, index) => ({
        itemId: String(index),
        turnScope: { turnItemId: 'turn' },
        body: { ...row, blocks: [{ type: 'text', text: row.text }] }
      })),
      {
        itemId: 'other',
        turnScope: { turnItemId: 'desktop' },
        body: { ...entry('assistant', 'other'), blocks: [{ type: 'text', text: 'other' }] }
      }
    ]
  }
  assert.equal(extract([], [], 'start', 'op', page, false, ['follow']), 'final')
  const partial = { ...page, items: page.items.slice(0, 4) }
  assert.throws(() => extract([], [], 'start', 'op', partial, false, ['follow']), /reply-unverified/)
  assert.equal(extract([], rows, 'start', 'op', undefined, false, ['follow']), 'final')
  assert.throws(
    () => extract([], rows.slice(0, 2), 'start', 'op', undefined, false, ['follow']),
    /reply-unverified/
  )
  assert.throws(
    () => extract([], rows, 'start', 'op', undefined, false, ['different']),
    /reply-unverified/
  )
})

test('steer checks the current opener and refuses a replaced receipt', async () => {
  let sends = 0
  const client = new Orca(async (args) => {
    if (args[1] === 'read') return { kind: 'chat', orcaSessionId: 'chat', entries: [] }
    sends++
    assert.deepEqual(args.slice(2), ['--id', 'orca_session_id:chat', '--text=--help', '--now'])
    return {
      status: 'accepted',
      receipt: {
        requestId: 'request',
        orcaSessionId: 'chat',
        kind: 'chat',
        chat: { sessionId: 'replacement', operationId: 'second' }
      }
    }
  })
  client.history = async () => ({
    fence: 1,
    working: true,
    items: [],
    latestTurn: { turn: { state: 'running', turnId: 't', userItemId: 'orca:current' } }
  })
  assert.equal(await client.steer('chat', 'other', '--help', s, () => true), undefined)
  assert.equal(await client.steer('chat', 'current', '--help', s, () => false), undefined)
  assert.equal(sends, 0)
  await assert.rejects(
    client.steer('chat', 'current', '--help', s, () => true),
    /target-changed/
  )
  assert.equal(sends, 1)
})

test('steering waits for attributed placement before admitting a later burst', async () => {
  for (const stage of ['queued', 'submitted', 'turn_running']) {
    let waits = 0
    const client = new Orca(async (args) => {
      if (args[1] === 'read') return { kind: 'chat', orcaSessionId: 'chat', entries: [] }
      if (args[1] === 'send')
        return {
          status: 'accepted',
          receipt: {
            requestId: 'r',
            kind: 'chat',
            orcaSessionId: 'chat',
            chat: { sessionId: 'chat', operationId: 'follow' }
          }
        }
      assert.equal(args[2], 'r')
      assert.equal(args.at(-1), waits ? '300' : '1')
      if (!waits++) return { requestId: 'r', status: 'timed_out', stage }
      return { requestId: 'r', status: 'unproven' }
    })
    client.history = async () => ({
      working: true,
      fence: 1,
      items: [],
      latestTurn: { turn: { turnId: 't', state: 'running', userItemId: 'orca:main' } }
    })
    const attempt = await client.steer('chat', 'main', 'follow', s, () => true)
    assert.ok(attempt)
    assert.equal(await attempt.placed, stage === 'turn_running')
    if (stage === 'turn_running') await assert.rejects(attempt.verdict, /reply-unverified/)
    else assert.deepEqual(await attempt.verdict, { kind: 'retry' })
  }
})

test('a shared reply needs a unique opener, every steer and a fresh final after internal input', () => {
  const mail = entry('user', '──── From: Agent (status) ────\nSubject: Work\n\n[Agent mail. Update.]')
  const event = entry('user', '[Orca event: Timer · fired]\nDetails')
  const open = entry('user', 'start')
  const follow = entry('user', 'follow')
  const interim = entry('assistant', 'interim')
  const final = entry('assistant', 'final')
  const rows = [open, interim, mail, follow, event, mail, final]
  const check = (tail: typeof rows, joined: string[] = []) =>
    extract(previous, [...previous, ...tail], 'start', 'op', undefined, false, joined, true)
  assert.equal(check(rows, ['follow']), 'final')
  assert.equal(check([mail, interim, open, final]), 'final')
  assert.equal(check([event, open, final]), 'final')
  for (const tail of [
    [final],
    [open, open, final],
    [{ ...open, shortened: true }, final],
    [open, interim, mail],
    [open, interim, event, entry('assistant', '  ')],
    [open, interim, entry('assistant', ' NO_REPLY\n')],
    [open, { ...final, shortened: true }],
    [open, entry('user', '──── From: Demo ────\nplain text'), final],
    [open, entry('user', 'quoted\n' + mail.text), final],
    [open, entry('user', '[Orca event: broken'), final],
    [open, { ...mail, from: { kind: 'user' } }, final],
    [open, { ...mail, shortened: true }, final],
    [open, interim, entry('user', 'desktop'), final]
  ])
    assert.throws(() => check(tail), /shared-turn/)
  assert.throws(() => check(rows), /shared-turn/)
  assert.throws(() => check([open, interim, mail, final], ['follow']), /shared-turn/)
  assert.throws(() => check([...rows, follow, final], ['follow']), /shared-turn/)
  assert.throws(() => check([open, entry('user', 'desktop'), follow, final], ['follow']), /shared-turn/)
  assert.throws(() => check([open, interim, follow], ['follow']), /shared-turn/)
})

test('journal and transcript cannot override conflicting shared input or a missing final', () => {
  const open = entry('user', 'start')
  const interim = entry('assistant', 'interim')
  const mail = entry('user', '──── From: Agent ────\n[Agent mail. Update.]')
  const final = entry('assistant', 'final')
  const desktop = entry('user', 'desktop')
  const rows = [open, interim, mail, final]
  const page = (messages: typeof rows): Page => ({
    working: false,
    fence: 1,
    items: [
      { itemId: 'turn', body: { kind: 'turn', userItemId: 'orca:op', outcome: 'success' } },
      ...messages.map(({ role, text }, i) => ({
        itemId: i ? String(i) : 'orca:op',
        turnScope: { turnItemId: 'turn' },
        body: { kind: 'message', role, blocks: [{ type: 'text', text }] }
      }))
    ]
  })
  const verify = (journal: typeof rows, transcript = rows) =>
    extract([], transcript, 'start', 'op', page(journal), false, [], true)
  assert.equal(verify(rows), 'final')
  assert.equal(extract([], [], 'start', 'op', page(rows)), 'final')
  assert.throws(() => verify(rows, []), /shared-turn/)
  assert.throws(() => verify(rows, [open, desktop, final]), /shared-turn/)
  assert.throws(() => verify([open, interim, desktop, final]), /shared-turn/)
  assert.throws(() => verify([open, interim, mail]), /shared-turn/)
  assert.throws(() => verify([open, interim]), /shared-turn/)
  assert.throws(() => verify([entry('user', 'different'), final]), /shared-turn/)
  assert.throws(() => verify([open, final, entry('assistant', 'NO_REPLY')]), /shared-turn/)
  assert.throws(() => extract([], rows, 'start', 'op', page([open, desktop, final])), /shared-turn/)
})

test('a folded journal item identifies its own position within a background turn', () => {
  const mail = entry('user', '──── From: Agent ────\n[Agent mail. Update.]')
  const rows = [
    mail,
    entry('assistant', 'background'),
    entry('user', 'start'),
    mail,
    entry('user', 'follow'),
    entry('assistant', 'final')
  ]
  const page: Page = {
    working: false,
    fence: 2,
    items: [
      { itemId: 't', body: { kind: 'turn', userItemId: 'orca:background', outcome: 'success' } },
      ...rows.map((body, index) => ({
        itemId: index === 2 ? 'orca:op' : String(index),
        turnScope: { turnItemId: 't' },
        body
      }))
    ]
  }
  const read = () => extract([mail], rows, 'start', 'op', page, false, ['follow'], true)
  assert.equal(read(), 'final')
  page.items[0].body.outcome = 'failure'
  assert.throws(read, /shared-turn/)
})
