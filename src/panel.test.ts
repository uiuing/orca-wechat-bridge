// Run the panel script against controls, text nodes and save buttons read from
// the shipped HTML. Desktop captures and a browser DOM are checked separately.
import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Runtime } from './bridge/runtime.ts'
import { request } from './worker.ts'

async function mount(bots = [{ id: 'demo', name: 'Demo' }]) {
  const html = await readFile('panel/index.html', 'utf8')
  const body = html.split('<body>')[1].split('<script')[0]
  const script = await readFile('panel/panel.js', 'utf8')
  class Control {
    value = ''
    checked = false
    disabled = false
    hidden = false
    dataset: Record<string, string> = {}
    textContent = ''
    options: Option[] = []
    replaceChildren(...options: Option[]) {
      this.options = options
    }
    focus() {
      doc.activeElement = this
    }
    setAttribute() {}
    removeAttribute() {}
    append() {}
    onclick!: () => Promise<void>
    onchange!: () => Promise<void>
    oninput!: () => void
  }
  class Option {
    value: string
    text: string
    constructor(text: string, value: string) {
      this.value = value
      this.text = text
    }
  }
  const nodes = Object.fromEntries([...body.matchAll(/ id="(\w+)"/g)].map((m) => [m[1], new Control()]))
  const buttons = Object.fromEntries(
    [...body.matchAll(/<button data-save="(\w+)"/g)].map((m) => {
      const button = new Control()
      button.dataset.save = m[1]
      return [m[1], button]
    })
  )
  const labels = body
    .split(/<[^>]*>/)
    .filter((x) => x.trim())
    .map((data) => ({ data }))
  const originals = labels.map((l) => l.data.trim())
  const minutes = body.split('id="minutes">')[1].split('</select>')[0]
  nodes.minutes.options = [...minutes.matchAll(/value="(\d+)"/g)].map((m) => new Option('', m[1]))
  const doc = {
    body: {},
    documentElement: {},
    activeElement: null as Control | null,
    createTreeWalker: () => {
      let i = -1
      return {
        nextNode: () => ++i < labels.length,
        get currentNode() {
          return labels[i]
        }
      }
    },
    getElementById: (id: string) => {
      assert.ok(nodes[id], id)
      return nodes[id]
    },
    createElement: () => new Control(),
    createTextNode: () => ({}),
    querySelectorAll: (query: string) => {
      assert.equal(query, '[data-save]')
      return Object.values(buttons)
    }
  }
  const r = new Runtime('unused')
  r.save = async () => {}
  const calls: Record<string, unknown>[] = []
  let theme!: (e: object) => Promise<void>, changed!: () => Promise<void>
  const orca = {
    locale: 'zh-CN',
    on: (_: string, cb: typeof theme) => {
      theme = cb
    },
    plugin: {
      on: (name: string, cb: typeof changed) => {
        assert.equal(name, 'changed')
        changed = cb
      },
      request: async (_: string, data: Record<string, unknown>) => {
        calls.push(data)
        if (typeof data.locale === 'string') r.hostLanguage = data.locale
        if (data.action === 'bots') return bots
        if (data.action === 'inspect')
          return {
            chats: [{ id: 'a', title: 'A', home: false }],
            choice: { options: { agent: ['test'] }, current: { agent: 'test' } }
          }
        if (data.patch) await request(r, data, new AbortController().signal)
        return structuredClone(r.snapshot())
      }
    }
  }
  const context = { orca, document: doc, Option, NodeFilter: { SHOW_TEXT: 4 }, setTimeout }
  runInNewContext(script, context)
  await delay(0)
  return { nodes, html, r, calls, orca, labels, originals, buttons, changed, theme, doc, context }
}
test('panel follows host locale, translates all static labels and binds only on click', async () => {
  const { nodes, html, r, calls, orca, labels, originals, theme, context } = await mount()
  assert.match(html, /id="tokens"[^>]*value="250"[^>]*><b>k<\/b>/)
  assert.match(html, /#qr\s*\{\s*background:\s*#ffffff/)
  for (const token of ['foreground', 'border', 'muted-foreground', 'destructive'])
    assert.ok(html.includes('--orca-' + token + ','))
  assert.doesNotMatch(html, /id="(?:prompt|progress|template|rotateIdle|rotateTurns|daily)"/)
  assert.match(
    html,
    /<details><summary>高级设置<\/summary>[^]*id="idle" checked[^]*id="home"[^]*<\/details>/
  )
  assert.equal(nodes.status.textContent, '未连接')
  assert.equal(nodes.idle.checked, true)
  assert.equal(nodes.home.checked, false)
  assert.equal(nodes.botProgress.checked, false)
  assert.equal(nodes.format.checked, true)
  nodes.chat.value = 'a'
  await nodes.chat.onchange()
  assert.ok(!calls.some((c) => c.action === 'bind'))
  const oldAgent = nodes.agent.value
  await nodes.bind.onclick()
  assert.ok(calls.some((c) => c.action === 'bind' && c.chat === 'a'))
  const inspecting = runInNewContext('inspect()', context)
  assert.equal(nodes.agent.value, oldAgent)
  assert.equal(oldAgent, 'test')
  await inspecting
  orca.locale = 'en-US'
  await theme({})
  assert.equal(nodes.status.textContent, 'Offline')
  const dict = runInNewContext('labels', context)
  for (const [key, en] of Object.entries(dict)) {
    const index = originals.indexOf(key)
    assert.ok(index >= 0, key)
    assert.equal(labels[index].data, en)
  }
  const dynamic = ['未连接', '扫码绑定自己的微信号，仅接收你的消息。', '未绑定', '简体中文']
  for (const label of labels)
    if (!dynamic.includes(label.data.trim())) assert.doesNotMatch(label.data, /[\u4e00-\u9fff]/)
  nodes.language.value = 'zh'
  await nodes.language.onchange()
  assert.equal(nodes.status.textContent, '未连接')
  nodes.format.checked = false
  await nodes.format.onchange()
  assert.equal(r.state.config.formatOutboundMarkdown, false)
})
test('progress saves one bot, stays disabled across background renders and rolls back on failure', async () => {
  const { nodes, r, orca, changed, calls } = await mount([
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' }
  ])
  const toggle = nodes.botProgress
  const send = orca.plugin.request
  let resume!: () => void
  const hold = new Promise<void>((resolve) => {
    resume = resolve
  })
  orca.plugin.request = async (name, data) => {
    if (data.action === 'configure') await hold
    return send(name, data)
  }
  toggle.checked = true
  const pending = toggle.onchange()
  assert.equal(toggle.disabled, true)
  await changed()
  assert.equal(toggle.checked, true)
  assert.equal(toggle.disabled, true)
  nodes.bot.value = 'b'
  await nodes.bot.onchange()
  assert.equal(toggle.checked, false)
  assert.equal(toggle.disabled, true)
  r.state.config.progressUpdates.bots.b = true
  resume()
  await pending
  assert.equal(toggle.disabled, false)
  assert.equal(toggle.checked, true)
  assert.deepEqual(r.state.config.progressUpdates.bots, { a: true, b: true })
  const sent = calls.filter((c) => c.action === 'configure')
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
    { action: 'configure', patch: { progressUpdates: { bots: { a: true } } } }
  ])
  orca.plugin.request = async () => {
    throw Error('unavailable')
  }
  toggle.checked = false
  await toggle.onchange()
  assert.equal(toggle.disabled, false)
  assert.equal(toggle.checked, true)
})
test('changing language updates the empty bot selector beside the progress controls', async () => {
  const { nodes } = await mount([])
  assert.equal(nodes.bot.options[0].text, '没有机器人')
  assert.equal(nodes.botProgress.disabled, true)
  nodes.language.value = 'en'
  await nodes.language.onchange()
  assert.equal(nodes.bot.options[0].text, 'No bots')
})
test('custom minutes survive changed events and invalid values revert to the saved numbers', async () => {
  const { r, nodes, changed, doc } = await mount()
  nodes.idle.checked = true
  await nodes.idle.onchange()
  assert.equal(nodes.timing.hidden, false)
  nodes.minutes.value = '0'
  await nodes.minutes.onchange()
  assert.equal(doc.activeElement, nodes.custom)
  nodes.custom.value = '87'
  nodes.custom.oninput()
  await changed()
  assert.equal(nodes.minutes.value, '0')
  assert.equal(nodes.customRow.hidden, false)
  assert.equal(nodes.custom.value, '87')
  await nodes.custom.onchange()
  assert.equal(r.state.config.idleCompaction.idleMinutes, 87)
  nodes.tokens.value = '300'
  await nodes.tokens.onchange()
  assert.equal(r.state.config.idleCompaction.minContextTokens, 300000)
  for (const [key, bad, old] of [
    ['tokens', '3.5', '300'],
    ['custom', '0', '87']
  ]) {
    nodes[key].value = bad
    await nodes[key].onchange()
    assert.equal(String(nodes[key].value), old)
    assert.match(nodes.notice.textContent, /整数/)
  }
})
test('alias drafts survive background events and reject duplicate aliases', async () => {
  const { r, nodes, buttons, changed } = await mount()
  const draft = async (id: string, text: string) => {
    nodes[id].value = text
    nodes[id].oninput()
    await changed()
    assert.equal(nodes[id].value, text)
    await buttons[id].onclick()
  }
  await draft('aliases', ' a = Demo ')
  assert.deepEqual(r.state.config.botAliases, { a: 'Demo' })
  for (const repeat of ['a', 'A']) {
    await draft('aliases', 'a = Demo\n' + repeat + ' = Demo')
    assert.match(nodes.notice.textContent, /重复/)
    assert.deepEqual(r.state.config.botAliases, { a: 'Demo' })
  }
})
