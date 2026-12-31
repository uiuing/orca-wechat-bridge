import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { chunks, Link, type Incoming, type Part } from '../ilink/client.ts'
import { incoming } from './format.ts'
import { fresh } from './idle.ts'
import { listenLocal, postLocal } from './progress-ipc.ts'
import { Runtime } from './runtime.ts'
import { quoteSender } from './standalone-quotes.ts'

const pairing = { owner: 'owner', bot: 'sample', token: 'fixture' }
async function fixture(work: (r: Runtime) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'wx-q-'))
  const r = new Runtime(join(home, 'state'))
  r.state.credentials = { ...pairing }
  r.state.config.language = 'en'
  r.consume = async (_, signal) =>
    new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  try {
    await mkdir(r.dir, { mode: 0o700 })
    await r.start()
    await work(r)
  } finally {
    try {
      await r.stop()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }
}

// Run the shipping entry point. Only fetch is replaced in the child.
const intercept = `
  const receipts = JSON.parse(process.env.RECEIPTS)
  globalThis.fetch = async (url, init) => {
    url = String(url)
    if (url.endsWith('/getuploadurl')) return Response.json({ upload_param: 'fixture' })
    if (url.includes('/c2c/upload?')) return new Response(null, { headers: { 'x-encrypted-param': 'ok' } })
    if (!url.endsWith('/sendmessage')) throw Error('unexpected request')
    const [part] = JSON.parse(init.body).msg.item_list
    console.log(JSON.stringify(part.text_item?.text ?? part.file_item.file_name))
    if (!receipts.length) throw Error('unexpected send')
    return new Response(receipts.shift())
  }
`
async function cli(r: Runtime, text: string, receipts: string[], file?: string) {
  const home = dirname(r.dir)
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [
      '--import', 'data:text/javascript,' + encodeURIComponent(intercept),
      'bin/orca-wechat-bridge.mjs', '--state-dir', r.dir, '--text', text,
      ...(file ? ['--file', file] : [])
    ],
    { env: { HOME: home, USERPROFILE: home, RECEIPTS: JSON.stringify(receipts) }, timeout: 10000 }
  )
  assert.equal(stderr, '')
  const lines = stdout.trim().split(/\r?\n/)
  assert.equal(lines.pop(), 'Sent')
  assert.equal(lines.length, receipts.length)
  return lines.map((line) => JSON.parse(line) as string)
}
function message(ref_msg: Part['ref_msg']): Incoming {
  return {
    message_type: 1, from_user_id: 'owner', message_id: 'inbound',
    item_list: [{ type: 1, text_item: { text: 'follow up' }, ref_msg }]
  }
}
const receipt = (message_id: unknown) => JSON.stringify({ message_id })

test('only standalone text tolerates an empty success receipt and transport errors still fail', async () => {
  const original = globalThis.fetch
  const link = new Link(pairing)
  const signal = new AbortController().signal
  const part = { type: 1, text_item: { text: 'sample' } }
  try {
    globalThis.fetch = async () => new Response(null, { status: 204 })
    await assert.rejects(link.text('sample', signal))
    link.allowEmptyTextReceipt = true
    await link.text('sample', signal, () => assert.fail('no receipt'))
    await assert.rejects(link.send(part, signal))
    for (const response of [new Response('', { status: 500 }), Response.json({ ret: 1 }), new Response('{')]) {
      globalThis.fetch = async () => response
      await assert.rejects(link.text('sample', signal))
    }
  } finally {
    globalThis.fetch = original
  }
})

if (process.platform !== 'win32') {
  test('standalone text and every wire chunk reach the bot by either quote ID with progress off', () =>
    fixture(async (r) => {
      assert.equal(r.bridge.progress, undefined)
      assert.equal((await lstat(join(r.dir, 'q.sock'))).mode & 0o777, 0o600)
      const out = join(dirname(r.dir), 'Downloads', 'WeChat Outbox')
      await mkdir(out, { recursive: true })
      const file = join(out, 'demo.txt')
      await writeFile(file, 'sample')
      const link = new Link(pairing)
      link.typing = () => async () => {}
      link.text = async () => {}
      const bot = { id: 'demo', name: 'Demo', agent: 'test', folderWorkspaceId: 'folder' }
      r.state.config.defaultBot = bot.id
      r.state.bindings.demo = fresh('session', 'test')
      r.bridge.client.bots = async () => [bot]
      r.bridge.client.chats = async () => [
        { id: 'session', title: 'test', home: false, closed: false, lastActivityAt: 1 }
      ]
      let input = ''
      r.bridge.client.ask = async (_, text) => {
        input = text
        return { text: 'ok', page: undefined }
      }
      const check = async (ref: Part['ref_msg'], text: string) => {
        input = ''
        await r.bridge.handle(link, message(ref), new AbortController().signal)
        assert.equal(input, '> ' + text.replaceAll('\n', '\n> ') + '\nfollow up')
      }
      const single = 'private body\n[WECHAT_SPLIT]\n/help'
      assert.deepEqual(await cli(r, single, [receipt(' single '), receipt('file')], file), [single, 'demo.txt'])
      await check({ svr_id: 'single' }, single)
      assert.equal(r.bridge.standaloneQuote?.('file'), undefined)
      const long = '🐋'.repeat(1800) + '界'.repeat(1800) + 'end'.repeat(100)
      const parts = [...chunks(long)]
      const ids = ['18446744073709551615', '18446744073709551614', '42']
      assert.deepEqual(await cli(r, long, ids.map((id) => '{"message_id":' + id + '}')), parts)
      for (const [i, id] of ids.entries()) {
        await check({ svr_id: id }, parts[i])
        await check({ message_item: { type: 1, msg_id: id } }, parts[i])
      }
      assert.deepEqual(r.state.quotes, { inbound: 'follow up' })
      assert.doesNotMatch(await readFile(join(r.dir, 'state.json'), 'utf8'), /private body|🐋|界|endend/)
    }))

  test('server ID precedes item ID, persisted entries win ties and inline content wins over either', () =>
    fixture(async (r) => {
      const send = (await quoteSender(r.dir, pairing))!
      await send('server', 'volatile')
      await send('item', 'other')
      const ref = { svr_id: 'server', message_item: { type: 1, msg_id: 'item' }, title: 'title' }
      const render = (extra: Part['ref_msg'] = {}) =>
        incoming(message({ ...ref, ...extra }), r.state.quotes, 'en', r.bridge.standaloneQuote).quotes[0]
      assert.equal(render(), '> volatile')
      assert.equal(render({ svr_id: 'missing' }), '> other')
      r.state.quotes.item = 'persistent item'
      assert.equal(render(), '> volatile')
      r.state.quotes.server = 'persistent server'
      assert.equal(render(), '> persistent server')
      assert.equal(render({ partial_text: 'passage' }), '> passage')
      assert.equal(render({ message_item: { type: 3, voice_item: { text: 'voice' } } }), '> voice')
      await r.stop()
      assert.equal(render({ svr_id: 'missing', message_item: undefined }), '> title')
    }))

  test('missing, malformed and nested receipts never create keys or retry sends', () =>
    fixture(async (r) => {
      const receipts = [
        '{"ret":0}', '{}', '', '  ', '""', '" "', '"0"', '0', 'null',
        '{"msg":{"message_id":"nested"}}',
        ...['', '  ', null, true, {}, ['bad'], 1.25, -1, '__proto__', 'constructor', 'prototype', 'toString'].map(receipt)
      ]
      const text = 'x'.repeat(1800 * receipts.length)
      assert.deepEqual(await cli(r, text, receipts), [...chunks(text)])
      const get = r.bridge.standaloneQuote!
      for (const id of ['', ' ', '0', 'nested', 'true', '[object Object]', 'bad', '1.25', '-1',
        '__proto__', 'constructor', 'prototype', 'toString']) assert.equal(get(id), undefined)
      // Only an explicit top-level ID qualifies. quoteId accepts zero, including legacy numeric zero.
      await cli(r, 'explicit', [receipt(0)])
      assert.equal(get('0'), 'explicit')
    }))

  test('duplicate receipts refresh insertion order, with an independent 128 ID / 4000 unit budget', () =>
    fixture(async (r) => {
      const send = (await quoteSender(r.dir, pairing))!
      const get = r.bridge.standaloneQuote!
      for (let id = 128; id >= 1; id--) assert.equal(await send(String(id), 'old'), 'accepted')
      await send(' 128 ', 'updated')
      await send('128', 'updated')
      await send('blank', ' \n ')
      assert.equal(get('127'), 'old')
      await send('129', '🌊'.repeat(2100))
      assert.equal(get('129'), '🌊'.repeat(2000))
      assert.equal(get('128'), 'updated')
      assert.equal(get('127'), undefined)
      assert.equal(get('126'), 'old')
      assert.equal(get('1'), 'old')
      assert.equal(get('blank'), undefined)
      assert.deepEqual(r.state.quotes, {})
    }))

  test('parallel CLI registrations survive frequent atomic saves without touching any persisted field', () =>
    fixture(async (r) => {
      const file = join(r.dir, 'state.json')
      const pushes = Array.from({ length: 6 }, (_, i) => {
        const text = ('standalone-only-' + i + ' ').repeat(300)
        const parts = [...chunks(text)]
        const ids = parts.map((_, j) => 'sent-' + i + '-' + j)
        return { text, parts, ids }
      })
      let done = false
      const sends = Promise.all(pushes.map(async ({ text, parts, ids }) => {
        assert.deepEqual(await cli(r, text, ids.map(receipt)), parts)
      })).finally(() => { done = true })
      let count = 0
      const save = async () => {
        do {
          const id = 'job-' + count++
          r.state.credentials!.context = id
          r.state.seen = [id]
          r.state.pending = [{ id, message: message({ svr_id: 'sample' }) }]
          r.state.quotes = { saved: id }
          await r.save()
          const raw = await readFile(file, 'utf8')
          assert.doesNotMatch(raw, /standalone-only/)
          assert.deepEqual(JSON.parse(raw), JSON.parse(JSON.stringify(r.state)))
          await delay(1)
        } while (!done || count < 30)
      }
      await Promise.all([sends, save()])
      for (const { ids, parts } of pushes)
        for (const [i, id] of ids.entries()) assert.equal(r.bridge.standaloneQuote?.(id), parts[i])
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), JSON.parse(JSON.stringify(r.state)))
      assert.deepEqual((await readdir(r.dir)).sort(), ['q.sock', 'state.json'])
    }))

  test('forged, wrong-account and cross-directory frames cannot populate the cache', () =>
    fixture(async (r) => {
      const post = (data: object) => postLocal(r.dir, 'q.sock', data)
      for (const bad of [{ id: 'bad', text: 'plain' }, { sealed: 'x'.repeat(128) }])
        assert.equal(await post(bad), 'rejected')
      for (const key of ['owner', 'bot', 'token']) {
        const send = (await quoteSender(r.dir, { ...pairing, [key]: 'other' }))!
        assert.equal(await send('bad', 'wrong account'), 'rejected')
      }
      // Relay the real challenge to another directory, even with identical credentials.
      const other = join(dirname(r.dir), 'other')
      await mkdir(other, { mode: 0o700 })
      const close = await listenLocal(other, 'q.sock', async (data) => {
        assert.doesNotMatch(JSON.stringify(data), /private body|fixture|owner/)
        return post(data as object)
      })
      try {
        const send = (await quoteSender(other, pairing))!
        assert.equal(await send('bad', 'private body'), 'rejected')
      } finally {
        await close()
      }
      assert.equal(r.bridge.standaloneQuote!('bad'), undefined)
      const send = (await quoteSender(r.dir, pairing))!
      await send('valid', 'first')
      r.state.credentials!.bot = 'other'
      assert.equal(r.bridge.standaloneQuote!('valid'), undefined)
      assert.equal(await send('valid', 'late'), 'closed')
      r.state.credentials!.bot = pairing.bot
      assert.equal(r.bridge.standaloneQuote!('valid'), undefined)
    }))

  test('stop, drain, expiry and logout revoke lookups immediately, including late receipts after restart', async () => {
    for (const reason of ['stop', 'drain', 'expire', 'logout'])
      await fixture(async (r) => {
        const send = (await quoteSender(r.dir, pairing))!
        const get = r.bridge.standaloneQuote!
        await send('one', 'before')
        assert.equal(get('one'), 'before')
        const stopping = reason === 'expire' ? r.expire() : reason === 'logout' ? r.logout() : r.stop(reason === 'drain')
        assert.equal(get('one'), undefined)
        assert.equal(Boolean(r.bridge.standaloneQuote), false)
        await stopping
        await r.stop()
        await assert.rejects(lstat(join(r.dir, 'q.sock')), { code: 'ENOENT' })
        r.state.expired = false
        r.state.credentials = { ...pairing }
        await r.start()
        assert.equal(await send('one', 'late'), 'rejected')
        assert.equal(r.bridge.standaloneQuote?.('one'), undefined)
        const next = (await quoteSender(r.dir, pairing))!
        assert.equal(await next('one', 'new'), 'accepted')
        assert.equal(get('one'), undefined)
      })
  })

  test('a confirmed new pairing rejects the previous client and accepts only fresh receipts', () =>
    fixture(async (r) => {
      const send = (await quoteSender(r.dir, pairing))!
      await send('one', 'first')
      await r.stop()
      const original = globalThis.fetch
      try {
        globalThis.fetch = async (url) =>
          Response.json(String(url).includes('get_bot_qrcode')
            ? { qrcode: 'fixture', qrcode_img_content: 'fixture' }
            : { status: 'confirmed', ilink_user_id: 'owner', ilink_bot_id: 'new', bot_token: 'new' })
        await r.pairLogin()
        for (let i = 0; i < 200 && !r.bridge.standaloneQuote; i++) await delay(10)
        assert.equal(r.bridge.standaloneQuote!('one'), undefined)
        assert.equal(await send('one', 'late'), 'rejected')
        const next = (await quoteSender(r.dir, r.state.credentials!))!
        assert.equal(await next('one', 'fresh'), 'accepted')
        assert.equal(r.bridge.standaloneQuote!('one'), 'fresh')
      } finally {
        globalThis.fetch = original
      }
    }))

  test('unsafe socket, offline worker and a stalled registration leave real CLI delivery successful', () =>
    fixture(async (r) => {
      const deliver = async () => assert.deepEqual(await cli(r, 'once', [receipt('one')]), ['once'])
      await chmod(join(r.dir, 'q.sock'), 0o644)
      await deliver()
      assert.equal(r.bridge.standaloneQuote!('one'), undefined)
      await r.stop()
      await deliver()
      let attempts = 0
      const close = await listenLocal(r.dir, 'q.sock', async (data) => {
        if ((data as { hello?: boolean }).hello) return 'a'.repeat(32)
        attempts++
        return new Promise<string>(() => {})
      })
      try {
        const long = 'x'.repeat(3600)
        assert.deepEqual(await cli(r, long, [receipt('one'), receipt('two')]), [...chunks(long)])
        assert.equal(attempts, 1)
      } finally {
        await close()
      }
    }))
}
