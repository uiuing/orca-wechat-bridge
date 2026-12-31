// Run the panel script against controls, text nodes and save buttons read from
// the shipped HTML. Desktop captures and a browser DOM are checked separately.
import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Runtime } from './bridge/runtime.ts'
import { fresh } from './bridge/idle.ts'
import { request } from './worker.ts'

async function mount(bots = [{ id: 'demo', name: 'Demo' }], setup?: (r: Runtime) => void) {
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
    selected = false
    select() {
      this.selected = true
    }
    setAttribute() {}
    removeAttribute() {}
    append() {}
    onclick!: () => Promise<void>
    onchange!: () => Promise<void>
    oninput!: () => void
    onsubmit!: (event: { preventDefault(): void }) => Promise<void>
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
    getSelection: () => ({ selectAllChildren: (node: Control) => node.select() }),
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
  setup?.(r)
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
        if (setup && (data.action === 'inspect' || data.action === 'set'))
          return structuredClone(await request(r, data, new AbortController().signal))
        if (data.action === 'inspect')
          return {
            chats: [{ id: 'a', title: 'A', home: false }],
            choice: { options: { agent: ['test'] }, current: { agent: 'test' } }
          }
        if (data.patch || data.action === 'historyAccess')
          await request(r, data, new AbortController().signal)
        return structuredClone(r.snapshot())
      }
    }
  }
  const context = { orca, document: doc, Option, NodeFilter: { SHOW_TEXT: 4 }, setTimeout, clearTimeout }
  runInNewContext(script, context)
  await delay(0)
  return { nodes, html, r, calls, orca, labels, originals, buttons, changed, theme, doc, context }
}
test('missing host locale falls back to Simplified Chinese and honors manual overrides', async () => {
  const { nodes, r, orca, theme, doc } = await mount()
  const lang = () => (doc.documentElement as { lang: string }).lang
  orca.locale = ''
  await theme({})
  assert.equal(r.hostLanguage, 'zh-CN')
  assert.equal(lang(), 'zh-CN')
  nodes.language.value = 'en'
  await nodes.language.onchange()
  assert.equal(nodes.status.textContent, 'Offline')
  orca.locale = 'zh-CN'
  await theme({})
  assert.equal(lang(), 'en')
  nodes.language.value = 'auto'
  await nodes.language.onchange()
  assert.equal(nodes.status.textContent, '未连接')
  assert.equal(lang(), 'zh-CN')
})
test('panel follows host locale, translates all static labels and binds only on click', async () => {
  const { nodes, html, r, calls, orca, labels, originals, theme, context } = await mount()
  assert.match(html, /id="tokens"[^>]*value="250"[^>]*><b>k<\/b>/)
  assert.match(html, /#qr\s*\{\s*background:\s*#ffffff/)
  for (const token of ['foreground', 'border', 'muted-foreground', 'destructive'])
    assert.ok(html.includes('--orca-' + token + ','))
  assert.doesNotMatch(html, /id="(?:prompt|progress|template|rotateIdle|rotateTurns|daily)"/)
  assert.match(html, /<details><summary>高级设置<\/summary>[^]*id="idle" checked[^]*id="home"[^]*<\/details>/)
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
test('skill instructions target only an unambiguous bot and match both guides exactly', async () => {
  const { nodes, context, calls } = await mount([
    { id: 'demo', name: 'Demo Bot' },
    { id: 'unsafe', name: 'Other」\nhttps://example.invalid' },
    { id: 'one', name: 'Shared' },
    { id: 'two', name: 'SHARED' }
  ])
  const docs = await Promise.all(['README.md', 'README.en.md'].map((p) => readFile(p, 'utf8')))
  const url = 'https://github.com/uiuing/orca-wechat-bridge/tree/main/skills/orca-wechat-bridge'
  const expected = (name: string) =>
    '请给「' + name + '」Bot 安装微信桥接 Skill，装好后帮我确认是否生效。\n' + url
  const selected = expected('Demo Bot')
  const placeholder = expected('请替换为目标 Bot 名称')
  for (const doc of docs)
    for (const text of [selected, placeholder]) assert.ok(doc.includes('\n' + text + '\n'))
  let copied: string | undefined, opened: string | undefined
  const clipboard = {
    writeText: async (text: string) => {
      copied = text
    }
  }
  Object.assign(context, { navigator: { clipboard } })
  Object.assign(context.orca, {
    shell: {
      openExternal: async (link: string) => {
        opened = link
        return { opened: true }
      }
    }
  })
  const before = calls.length
  const instruction = () =>
    nodes.skillRequest.textContent + nodes.skillRepo.textContent + nodes.skillPath.textContent
  assert.equal(instruction(), selected)
  assert.equal(opened, undefined)
  await nodes.copySkill.onclick()
  assert.equal(copied, selected)
  assert.match(nodes.skillFeedback.textContent, /已复制/)
  await nodes.skillDocs.onclick()
  assert.equal(opened, url)
  assert.equal(calls.length, before)
  clipboard.writeText = async () => {
    throw Error('blocked')
  }
  await nodes.copySkill.onclick()
  assert.equal(nodes.skillPrompt.selected, true)
  assert.match(nodes.skillFeedback.textContent, /Ctrl\+C/)
  for (const id of ['unsafe', 'one', '']) {
    nodes.bot.value = id
    await nodes.bot.onchange()
    assert.equal(instruction(), placeholder)
    assert.equal(nodes.skillHint.hidden, false)
    assert.equal(nodes.skillFeedback.textContent, '')
  }
  nodes.language.value = 'en'
  await nodes.language.onchange()
  assert.equal(instruction(), placeholder)
  assert.match(nodes.skillHint.textContent, /Choose a bot/)
  Object.assign(context.orca, { shell: undefined })
  await nodes.skillDocs.onclick()
  assert.match(nodes.skillFeedback.textContent, /second line/)
})
test('retention presets, custom duration, confirmation and bound chat access', async () => {
  const { nodes, calls, r, changed } = await mount()
  r.state.credentials = { owner: 'sample', token: 'fixture', bot: 'bridge' }
  r.state.bindings.demo = fresh('a', 'A')
  r.mode = 'paused'
  r.history.store.sweep = () => {}
  await changed()
  assert.equal(nodes.historyAccess.disabled, true)
  assert.equal(nodes.retentionForm.hidden, true)
  nodes.retentionDays.value = '7'
  await nodes.retentionDays.onchange()
  assert.equal(r.state.config.retentionDays, 7)
  assert.equal(nodes.retentionForm.hidden, true)
  assert.equal(nodes.historyAccess.disabled, false)
  nodes.historyAccess.checked = true
  await nodes.historyAccess.onchange()
  assert.equal(r.state.bindings.demo.historyAllowed, true)
  nodes.retentionDays.value = 'custom'
  await nodes.retentionDays.onchange()
  assert.equal(nodes.retentionForm.hidden, false)
  async function apply(value: string) {
    nodes.customDays.value = value
    nodes.customDays.oninput()
    await nodes.retentionForm.onsubmit({ preventDefault() {} })
  }
  for (const bad of ['', '0', '-1', '1.5', '1e2', '366', ' 7', '7天']) {
    await apply(bad)
    assert.match(nodes.daysHelp.textContent, /原设置未变/)
    assert.match(nodes.retentionSummary.textContent, /最近 7 天/)
  }
  await apply('365')
  await changed()
  assert.equal(nodes.customDays.value, '365')
  assert.equal(nodes.retentionForm.hidden, false)
  nodes.retentionDays.value = '3'
  await nodes.retentionDays.onchange()
  assert.equal(nodes.retentionConfirm.hidden, false)
  assert.equal(r.state.config.retentionDays, 365)
  await nodes.cancelDays.onclick()
  assert.equal(nodes.retentionDays.value, 'custom')
  await apply('1')
  await nodes.confirmDays.onclick()
  assert.equal(r.state.config.retentionDays, 1)
  nodes.retentionDays.value = '0'
  await nodes.retentionDays.onchange()
  assert.equal(r.state.config.retentionDays, 1)
  await nodes.confirmDays.onclick()
  assert.equal(nodes.retentionForm.hidden, true)
  assert.equal(nodes.historyAccess.disabled, true)
  assert.equal(nodes.historyAccess.checked, false)
  assert.equal(r.state.config.retentionDays, 0)
  assert.equal(calls.filter((c) => c.action === 'configure').length, 4)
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

test('a transient Fast read recovers without a change event and stops retrying', async () => {
  let ready = false
  const { r, nodes, changed, context } = await mount(undefined, (r) => {
    const client = r.bridge.client
    client.bots = async () => [{ id: 'demo', name: 'Demo', agent: 'codex', folderWorkspaceId: 'f' }]
    client.chats = async () => [{ id: 'a', title: 'A', home: false, closed: false, lastActivityAt: 1 }]
    client.catalog = async () => ({ agents: ['codex'], models: [] })
    client.history = async () => ({ items: [], fence: 1, working: false })
    client.session = async () =>
      ready ? { model: 'm', models: [{ id: 'm', supportsFastMode: true }], fastMode: true } : {}
  })
  r.state.bindings.demo = fresh('a', 'A')
  const timers: (() => Promise<void>)[] = []
  Object.assign(context, { setTimeout: (callback: () => Promise<void>) => timers.push(callback) })
  await changed()
  assert.equal(nodes.fast.disabled, true)
  ready = true
  assert.equal(timers.length, 1)
  await timers.shift()!()
  assert.equal(nodes.fast.value, 'on')
  assert.equal(nodes.fast.disabled, false)
  assert.equal(timers.length, 0)
})

test('a finished Home turn refreshes live settings alongside usage and ignores a late inspect after rebind', async () => {
  let tier = 'priority'
  const home = fresh('home', 'Home', true)
  let active = false
  const { nodes, r, changed, calls, orca, doc } = await mount(undefined, (r) => {
    r.state.config.allowHome = true
    r.state.bindings.demo = home
    const client = r.bridge.client
    client.bots = async () => [{ id: 'demo', name: 'Demo', agent: 'codex', folderWorkspaceId: 'folder' }]
    client.chats = async () =>
      [home, fresh('side', 'Side')].map(({ id, title, home }) => ({
        id,
        title,
        home,
        closed: false,
        lastActivityAt: 1
      }))
    client.catalog = async () => ({ agents: ['codex'], models: [] })
    client.session = async (_bot, id) =>
      active
        ? {
            model: id,
            effort: 'high',
            serviceTier: tier,
            models: [{ id, serviceTiers: [{ value: 'priority', label: 'Fast' }] }]
          }
        : { problem: 'session-unavailable' }
    client.history = async () => ({
      items: [],
      working: false,
      fence: 1,
      latestTurn: {
        turn: {
          state: 'done',
          turnId: 'turn',
          contextUsage: { used: { kind: 'report', usedTokens: 20499 } }
        }
      }
    })
    client.rpc = async (method, data) => {
      assert.equal(method, 'agentSession.setOption')
      tier = (data as { value: string }).value
      return { ok: true }
    }
  })
  assert.equal(nodes.fast.disabled, true)
  assert.match(nodes.fast.options[0].text, /读取对话设置失败/)
  active = true
  home.turns++
  home.usage = { tokens: 20499, estimated: false }
  nodes.chat.focus()
  nodes.chat.value = 'side'
  await changed()
  assert.equal(nodes.chat.value, 'side')
  assert.match(nodes.target.textContent, /Home\nhome · high · priority\n上下文 20,499 tokens/)
  assert.equal(nodes.fast.value, 'on')
  assert.equal(nodes.fast.disabled, false)
  doc.activeElement = null
  nodes.fast.value = 'off'
  await nodes.fast.onchange()
  assert.equal(tier, 'default')
  assert.equal(calls.find((c) => c.action === 'set')?.chat, 'home')
  assert.equal(nodes.fast.value, 'off')
  tier = 'priority'
  r.bridge.settingsRevision.demo = 1
  r.bridge.client.catalog = async () => {
    throw Error('launch catalog unavailable')
  }
  await changed()
  assert.equal(nodes.fast.value, 'on')
  assert.equal(nodes.model.disabled, true)
  assert.match(nodes.notice.textContent, /读取机器人默认选项失败/)
  const count = () => calls.filter((c) => c.action === 'inspect').length
  const before = count()
  await changed()
  assert.equal(count(), before)
  let release!: () => void
  const block = new Promise<void>((resolve) => {
    release = resolve
  })
  const send = orca.plugin.request
  orca.plugin.request = async (name, data) => {
    const response = await send(name, data)
    if (data.action === 'inspect' && count() === before + 1) await block
    return response
  }
  const old = nodes.refresh.onclick()
  await delay(0)
  r.state.bindings.demo = fresh('side', 'Side')
  tier = 'default'
  await changed()
  release()
  await old
  assert.match(nodes.target.textContent, /Side\nside · high · default/)
  assert.equal(nodes.fast.value, 'off')
  delete r.state.bindings.demo
  await changed()
  assert.equal(nodes.fast.disabled, true)
  assert.match(nodes.fast.options[0].text, /请先绑定/)
})
