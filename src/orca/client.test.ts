import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Orca, choices, type Bot } from './client.ts'
import { context, extract, type Page } from './turn.ts'
import { createIntent } from './transport.ts'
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
          assert.deepEqual(args.slice(2), ['orca_session_id:chat', 'same'])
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
test('journal correlation for same-text repeats, no old or shared answers', async () => {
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
    { status: 'done', turn: 'shared', outcome: 'success' },
    { status: 'done', turn: 'own', outcome: 'failure' },
    { status: 'fenced' },
    { status: 'unproven' }
  ]) {
    const cli = new Orca(async (args) =>
      args[1] === 'send'
        ? { status: 'accepted', receipt: { requestId: 'r', kind: 'chat', orcaSessionId: 'a' } }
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
