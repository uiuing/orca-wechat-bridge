// Exercise the HTML panel's event wiring without adding a DOM dependency.
import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Runtime } from './bridge/runtime.ts'

test('HTML controls send integer k values, selection only binds on click, and theme follows Orca', async () => {
  const html = await readFile('panel/index.html', 'utf8')
  const script = await readFile('panel/panel.js', 'utf8')
  assert.match(html, /id="tokens"[^>]*value="250"[^>]*><b>k<\/b>/)
  assert.match(html, /#qr\s*\{\s*background:\s*#ffffff/)
  assert.match(html, /--orca-foreground/)
  class NodeStub {
    value = ''
    checked = false
    dataset = {}
    textContent = ''
    options: unknown[] = []
    replaceChildren(...options: unknown[]) {
      this.options = options
    }
    setAttribute() {}
    removeAttribute() {}
    append() {}
    onclick?: () => Promise<void>
    onchange?: () => Promise<void>
  }
  const nodes = Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map((m) => [m[1], new NodeStub()]))
  const doc = {
    body: {},
    documentElement: {},
    createTreeWalker: () => ({ nextNode: () => false }),
    getElementById: (id: string) => {
      assert.ok(nodes[id], id)
      return nodes[id]
    },
    createElement: () => new NodeStub(),
    createTextNode: () => ({}),
    querySelectorAll: () => []
  }
  const r = new Runtime('unused')
  const calls: any[] = []
  let theme!: (e: object) => Promise<void>
  const orca = {
    locale: 'zh-CN',
    on: (_: string, cb: typeof theme) => {
      theme = cb
    },
    plugin: {
      on: () => {},
      request: async (_: string, data: any) => {
        calls.push(data)
        if (data.locale) r.hostLanguage = data.locale
        if (data.action === 'bots') return [{ id: 'demo', name: 'Demo' }]
        if (data.action === 'inspect')
          return { chats: [{ id: 'a', title: 'A', home: false }], choice: { options: {}, current: {} } }
        if (data.patch) Object.assign(r.state.config, data.patch)
        return r.snapshot()
      }
    }
  }
  runInNewContext(script, {
    orca,
    document: doc,
    Option: class {},
    NodeFilter: { SHOW_TEXT: 4 },
    setTimeout
  })
  await delay(10)
  assert.equal(nodes.status.textContent, '未连接')
  nodes.chat.value = 'a'
  await nodes.chat.onchange!()
  assert.ok(!calls.some((c) => c.action === 'bind'))
  await nodes.bind.onclick!()
  assert.ok(calls.some((c) => c.action === 'bind' && c.chat === 'a'))
  nodes.tokens.value = '300'
  nodes.minutes.value = '60'
  await nodes.tokens.onchange!()
  assert.equal(r.state.config.idleCompaction.minContextTokens, 300000)
  nodes.tokens.value = '3.5'
  await nodes.tokens.onchange!()
  assert.equal(r.state.config.idleCompaction.minContextTokens, 300000)
  orca.locale = 'en-US'
  await theme({})
  assert.equal(nodes.status.textContent, 'Offline')
  nodes.language.value = 'zh'
  await nodes.language.onchange!()
  assert.equal(nodes.status.textContent, '未连接')
  nodes.prompt.checked = false
  await nodes.prompt.onchange!()
  assert.equal(r.state.config.wechatPrompt.enabled, false)
})
