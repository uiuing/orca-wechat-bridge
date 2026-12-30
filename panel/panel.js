'use strict'
const $ = (id) => document.getElementById(id)
const labels = {
  微信: 'WeChat',
  '默认关闭，开启后仅在后台静默执行。': 'Off by default. Runs silently in the background when enabled.',
  本轮进度: 'Turn updates',
  跟随默认: 'Use default',
  开启: 'On',
  关闭: 'Off',
  默认允许本轮进度: 'Allow turn updates by default',
  '可按机器人单独设置。仅限已授权的微信对话。': 'Override per bot. Only for authorized WeChat chats.',
  '默认关闭，不添加风格提示。': 'Off by default. Messages are sent without a style prompt.',
  '跟随 Orca': 'Use Orca language',
  扫码连接: 'Connect',
  启动: 'Start',
  排空后停止: 'Drain & stop',
  停止: 'Stop',
  解绑微信: 'Unlink',
  提交: 'Submit',
  机器人与对话: 'Bots and chats',
  刷新: 'Refresh',
  机器人: 'Bot',
  设为默认: 'Make default',
  微信对话: 'Chat',
  绑定所选: 'Bind',
  新建对话: 'New chat',
  解除绑定: 'Unbind',
  允许主动选择主聊天: 'Allow explicit Home selection',
  模型: 'Model',
  推理强度: 'Effort',
  'Fast 模式': 'Fast mode',
  'Fast 仅影响绑定对话。其他选项修改机器人默认值，切换引擎后请新建对话。':
    'Fast applies only to the bound chat. Other settings change bot defaults. Start a new chat after switching agents.',
  快捷别名: 'Aliases',
  '每行一组，格式为「别名 = 机器人全名」。': 'One per line, in the form “alias = full bot name”.',
  保存别名: 'Save aliases',
  闲置自动压缩: 'Auto-compact when idle',
  闲置时间: 'Idle for',
  分钟: 'Minutes',
  上下文超过: 'Context above',
  '两项都超过才压缩。读不到当前用量时跳过。':
    'Both limits must be exceeded. Skipped if context is unavailable.',
  微信回复风格: 'WeChat style',
  编辑提示词: 'Edit prompt',
  保存提示词: 'Save prompt',
  恢复默认: 'Restore default',
  '整理 Markdown 排版': 'Simplify Markdown',
  自动新建对话: 'Chat rotation',
  '默认一直使用同一对话。填 0 表示关闭，下次收到消息时检查。':
    'Keep one chat by default. Zero disables a limit. Checked on the next message.',
  闲置分钟: 'Idle minutes',
  累计轮数: 'Turns',
  跨日重置: 'New day',
  最近活动: 'Activity',
  '还没有收发记录。': 'No activity yet.',
  '30 分钟': '30 minutes',
  '1 小时': '1 hour',
  '2 小时': '2 hours',
  '4 小时': '4 hours',
  '6 小时': '6 hours',
  '12 小时': '12 hours',
  '24 小时': '24 hours',
  自定义: 'Custom'
}
const nodes = []
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
while (walker.nextNode()) {
  const node = walker.currentNode,
    zh = node.data.trim()
  if (Object.hasOwn(labels, zh)) nodes.push([node, zh])
}
let view,
  bots = [],
  detail,
  detailBot,
  version = 0
const t = (zh, en) => (view?.locale === 'en' ? en : zh)
const dirty = new Set()
const hostLocale = () => orca.locale || navigator.language
function translate() {
  document.documentElement.lang = t('zh-CN', 'en')
  for (const [node, zh] of nodes) node.data = t(zh, labels[zh])
  $('code').placeholder = t('微信配对码', 'Pairing code')
  for (const [id, zh, en] of [
    ['aliases', '快捷别名', 'Aliases'],
    ['template', '微信提示词', 'WeChat prompt'],
    ['code', '配对码', 'Pairing code']
  ])
    $(id).setAttribute('aria-label', t(zh, en))
  $('qr').alt = t('微信登录二维码', 'WeChat login QR')
}
function notice(message) {
  $('notice').textContent = message
}
$('notice').onclick = () => notice('')
async function api(action, args = {}) {
  const reply = await orca.plugin.request('bridge', { action, ...args }, { timeoutMs: 110000 })
  if (reply?.error) throw Error(reply.error)
  return reply
}
function guard(fn) {
  return async (event) => {
    event?.preventDefault?.()
    if (event?.currentTarget) notice('')
    const button = event?.currentTarget
    if (button?.tagName === 'BUTTON') button.disabled = true
    try {
      await fn(event)
    } catch (e) {
      notice(e.message || t('无法连接 Orca', 'Orca unavailable'))
    } finally {
      if (button?.tagName === 'BUTTON') button.disabled = false
      buttons()
    }
  }
}
function select(id, rows, current, disabled = false) {
  const node = $(id)
  node.replaceChildren(...rows.map(([value, label]) => new Option(label, value)))
  if (current != null) node.value = current
  node.disabled = disabled || !rows.length
}
function buttons() {
  const noBot = !$('bot').value
  for (const id of ['bind', 'create', 'unbind', 'makeDefault']) $(id).disabled = noBot
  $('bind').disabled = noBot || !$('chat').value
  $('bind').hidden = Boolean(
    view?.bindings[$('bot').value]?.id && view.bindings[$('bot').value].id === $('chat').value
  )
  $('unbind').disabled = !view?.bindings[$('bot').value]
  $('makeDefault').hidden = view?.config.defaultBot === $('bot').value
}
function drawDetail() {
  const id = $('bot').value,
    b = view.bindings[id]
  const overrides = view.config.progressUpdates.bots
  $('botProgress').disabled = !id
  $('botProgress').value = Object.hasOwn(overrides, id) ? (overrides[id] ? 'on' : 'off') : 'default'
  const main = bots.find((bot) => bot.id === view.config.defaultBot)
  $('defaultHint').textContent = t('默认 · ', 'Default · ') + (main?.name || t('尚未设置', 'None'))
  const options = (detail?.chats ?? []).filter((c) => !c.home || view.config.allowHome)
  select(
    'chat',
    [
      ['', t('选择对话', 'Choose a chat')],
      ...options.map((c) => [
        c.id,
        (c.home ? t('主聊天 · ', 'Home · ') : '') + (c.title || c.id.slice(0, 8))
      ])
    ],
    b?.id || '',
    !id
  )
  const u = b?.usage
  const usage = u
    ? t('上下文 ', 'Context ') + (u.estimated ? '≈ ' : '') + u.tokens.toLocaleString('en-US') + ' tokens'
    : t('暂无上下文用量，跳过自动压缩。', 'Context unavailable. Auto-compaction skipped.')
  const bound = options.find((c) => c.id === b?.id)
  $('target').textContent = b
    ? detail && !bound
      ? t('绑定已失效，请重新选择。', 'Chat unavailable. Choose another chat.')
      : [t('已绑定 · ', 'Bound · ') + (bound?.title || b.title), detail?.live, usage]
          .filter(Boolean)
          .join('\n')
    : t('未绑定，消息不会发往主聊天。', 'Unbound. No messages go to Home.')
  for (const field of ['agent', 'model', 'effort', 'fast']) {
    const current = detail?.choice.current[field],
      values = detail?.choice.options[field] ?? []
    const dict = {
      ...(field === 'model' ? detail?.choice.labels : {}),
      default: t('跟随默认', 'Default'),
      on: t('开启', 'On'),
      off: t('关闭', 'Off'),
      'n/a': b ? t('暂不可用', 'Unavailable') : t('请先绑定', 'Bind a chat first')
    }
    const rows = values.includes(current) ? values : [current ?? '…', ...values]
    select(
      field,
      rows.map((x) => [x, Object.hasOwn(dict, x) ? dict[x] : x]),
      current,
      !values.length
    )
  }
  buttons()
}
function render(next, init = false) {
  const localeChanged = view && view.locale !== next.locale
  view = next
  translate()
  if (localeChanged) drawBots($('bot').value)
  const c = view.config,
    i = c.idleCompaction,
    r = c.rotation,
    mode = view.mode
  $('language').value = c.language
  $('status').dataset.on = String(mode === 'online')
  $('status').textContent = {
    offline: t('未连接', 'Offline'),
    paused: t('已暂停', 'Paused'),
    online: t('已连接', 'Online'),
    pairing: t('配对中', 'Pairing'),
    draining: t('排空中', 'Draining'),
    expired: t('登录已过期', 'Expired')
  }[mode]
  $('detail').textContent =
    mode === 'online'
      ? t('仅接收绑定账号的消息。', 'Only the paired owner can send messages.')
      : mode === 'paused'
        ? t('启动后继续接收消息。', 'Start to resume delivery.')
        : mode === 'draining'
          ? t('等待已接收的消息处理完毕。', 'Finishing accepted messages.')
          : t(
              '请用自己的微信扫码，只有你可以发送消息。',
              'Scan with your own WeChat. Only you can send messages.'
            )
  $('login').hidden = !['offline', 'expired'].includes(mode)
  $('pair').hidden = mode !== 'pairing'
  $('qr').hidden = !view.qr
  if (view.qr && $('qr').getAttribute('src') !== view.qr) $('qr').src = view.qr
  if (!view.qr) $('qr').removeAttribute('src')
  $('verify').hidden = !view.verify
  $('pairHint').textContent = view.verify
    ? t('输入微信配对码', 'Enter the code shown in WeChat')
    : view.pairHint === '请在微信确认'
      ? t('请在微信确认', 'Confirm in WeChat')
      : view.qr
        ? t('等待扫码', 'Waiting for scan')
        : t('正在获取二维码…', 'Getting QR…')
  $('start').hidden = mode !== 'paused'
  $('drain').hidden = mode !== 'online'
  $('stop').hidden = !['pairing', 'online', 'draining'].includes(mode)
  $('logout').hidden = !['expired', 'paused', 'online'].includes(mode)
  $('home').checked = c.allowHome
  $('idle').checked = i.enabled
  $('timing').hidden = !i.enabled
  $('idleOff').hidden = i.enabled
  $('promptOff').hidden = c.wechatPrompt.enabled
  if (!dirty.has('custom')) showMinutes(i.idleMinutes)
  for (const [key, val] of Object.entries({
    tokens: i.minContextTokens / 1000,
    custom: i.idleMinutes,
    rotateIdle: r.idleMinutes,
    rotateTurns: r.turns,
    template: view.template,
    aliases: Object.entries(c.botAliases)
      .map(([a, name]) => a + ' = ' + name)
      .join('\n')
  })) {
    if (!dirty.has(key) && document.activeElement !== $(key)) $(key).value = val
  }
  $('daily').checked = r.daily
  $('progress').checked = c.progressUpdates.enabled
  $('prompt').checked = c.wechatPrompt.enabled
  $('format').checked = c.formatOutboundMarkdown
  $('logs').replaceChildren(
    ...view.logs.map((row) => {
      const li = document.createElement('li'),
        time = document.createElement('time')
      time.textContent = new Date(row.at).toLocaleTimeString(view.locale, {
        hour: '2-digit',
        minute: '2-digit'
      })
      li.append(time, document.createTextNode(row.text))
      return li
    })
  )
  $('empty').hidden = !!view.logs.length
  if (init || document.activeElement !== $('chat')) drawDetail()
}
async function inspect() {
  const id = $('bot').value,
    n = ++version
  if (detailBot !== id) {
    detail = undefined
    detailBot = id
    drawDetail()
  }
  if (!id) return
  const data = await api('inspect', { bot: id })
  if (n === version && id === $('bot').value) {
    detail = data
    if (view.bindings[id]) view.bindings[id].usage = data.usage
    drawDetail()
  }
}
function drawBots(chosen) {
  select(
    'bot',
    bots.length
      ? bots.map((b) => [b.id, b.name + (b.paused ? t('（暂停）', ' (paused)') : '')])
      : [['', t('没有机器人', 'No bots')]],
    bots.some((b) => b.id === chosen) ? chosen : view.config.defaultBot || bots[0]?.id || '',
    !bots.length
  )
}
async function refresh() {
  bots = await api('bots')
  drawBots($('bot').value)
  await inspect()
}
async function save(patch) {
  render(await api('configure', { patch }))
  notice(t('已保存', 'Saved'))
}
for (const id of ['login', 'start', 'drain', 'stop', 'logout']) {
  $(id).onclick = guard(async () => {
    if (id === 'logout' && $('logout').dataset.confirm !== 'yes') {
      $('logout').dataset.confirm = 'yes'
      notice(
        t(
          '再次点击解绑将清除本地绑定和设置。',
          'Click Unlink again to clear local pairing and settings.'
        )
      )
      setTimeout(() => delete $('logout').dataset.confirm, 5000)
      return
    }
    render(await api(id))
  })
}
$('verify').onsubmit = guard(async () => {
  render(await api('verify', { code: $('code').value }))
  $('code').value = ''
})
$('refresh').onclick = guard(refresh)
$('bot').onchange = guard(inspect)
$('chat').onchange = buttons
for (const id of ['bind', 'create', 'unbind', 'makeDefault']) {
  $(id).onclick = guard(async () => {
    render(
      await api(id === 'makeDefault' ? 'default' : id, { bot: $('bot').value, chat: $('chat').value })
    )
    await inspect()
  })
}
for (const field of ['agent', 'model', 'effort', 'fast']) {
  $(field).onchange = guard(async () => {
    const value = $(field).value,
      bot = $('bot').value
    $(field).disabled = true
    try {
      await api('set', { bot, field, value })
      notice(
        field === 'fast'
          ? t('已确认 Fast 设置，绑定对话下轮生效。', 'Fast verified for the next turn in this chat.')
          : t(
              '已确认机器人默认设置。切换引擎后请新建对话。',
              'Bot default verified. Start a new chat after switching agents.'
            )
      )
    } finally {
      await inspect()
    }
  })
}
$('language').onchange = guard(async () => {
  await save({ language: $('language').value })
})
$('home').onchange = guard(() => save({ allowHome: $('home').checked }))
for (const id of ['progress', 'botProgress']) {
  $(id).onchange = guard(async () => {
    const bot = $('bot').value
    const { enabled, bots } = view.config.progressUpdates
    const next = { enabled, bots: { ...bots } }
    if (id === 'progress') next.enabled = $('progress').checked
    else if (!bot) return
    else if ($('botProgress').value === 'default') delete next.bots[bot]
    else next.bots[bot] = $('botProgress').value === 'on'
    try {
      await save({ progressUpdates: next })
    } finally {
      $('progress').checked = view.config.progressUpdates.enabled
      drawDetail()
    }
  })
}
$('prompt').onchange = guard(() =>
  save({ wechatPrompt: { ...view.config.wechatPrompt, enabled: $('prompt').checked } })
)
$('format').onchange = guard(() => save({ formatOutboundMarkdown: $('format').checked }))
for (const id of ['aliases', 'template']) $(id).oninput = () => dirty.add(id)
for (const button of document.querySelectorAll('[data-save]'))
  button.onclick = guard(async () => {
    const id = button.dataset.save
    const submitted = $(id).value
    if (id === 'template')
      await save({ wechatPrompt: { ...view.config.wechatPrompt, template: $('template').value } })
    else {
      const entries = $('aliases')
        .value.split('\n')
        .filter((s) => s.trim())
        .map((line) => {
          const at = line.indexOf('='),
            name = line.slice(at + 1).trim()
          if (at <= 0 || !bots.some((bot) => bot.name.toLowerCase() === name.toLowerCase()))
            throw Error(t('请填写有效的机器人全名。', 'Use a listed bot name.'))
          return [line.slice(0, at).trim(), name]
        })
      if (new Set(entries.map(([alias]) => alias.toLowerCase())).size !== entries.length)
        throw Error(t('别名重复，请修改后再保存。', 'Duplicate alias. Use a different name.'))
      await save({ botAliases: Object.fromEntries(entries) })
    }
    if ($(id).value === submitted) {
      dirty.delete(id)
      if (id === 'template') $(id).value = view.template
    }
  })
$('reset').onclick = guard(async () => {
  dirty.delete('template')
  await save({ wechatPrompt: { ...view.config.wechatPrompt, template: '' } })
})
function showMinutes(minutes) {
  $('minutes').value = Array.from($('minutes').options).some((o) => +o.value === minutes)
    ? String(minutes)
    : '0'
  $('customRow').hidden = $('minutes').value !== '0'
}
function numberField(id, min, max) {
  const raw = $(id).value
  const n = Number(raw)
  if (!String(raw).trim() || !Number.isSafeInteger(n) || n < min || n > max)
    throw Error(t('请输入范围内的整数', 'Enter a whole number in range') + ' (' + min + '–' + max + ')')
  return n
}
$('custom').oninput = () => dirty.add('custom')
for (const id of ['idle', 'tokens', 'custom', 'minutes']) {
  $(id).onchange = guard(async () => {
    if (id === 'minutes' && $('minutes').value === '0') {
      dirty.add('custom')
      $('customRow').hidden = false
      $('custom').focus()
      return
    }
    const timing = id === 'custom' || id === 'minutes'
    try {
      const next = { ...view.config.idleCompaction }
      if (timing) next.idleMinutes = numberField(id, 1, 30000)
      if (id === 'tokens') next.minContextTokens = numberField(id, 1, 100000) * 1000
      if (id === 'idle') next.enabled = $('idle').checked
      await save({ idleCompaction: next })
    } finally {
      const current = view.config.idleCompaction
      if (timing) {
        dirty.delete('custom')
        showMinutes(current.idleMinutes)
        $('custom').value = current.idleMinutes
      }
      if (id === 'tokens') $('tokens').value = current.minContextTokens / 1000
      $('idle').checked = current.enabled
    }
  })
}
for (const id of ['daily', 'rotateIdle', 'rotateTurns']) {
  $(id).onchange = guard(async () => {
    try {
      await save({
        rotation: {
          daily: $('daily').checked,
          idleMinutes: numberField('rotateIdle', 0, 30000),
          turns: numberField('rotateTurns', 0, 30000)
        }
      })
    } finally {
      const rotation = view.config.rotation
      $('daily').checked = rotation.daily
      $('rotateIdle').value = rotation.idleMinutes
      $('rotateTurns').value = rotation.turns
    }
  })
}
orca.plugin.on(
  'changed',
  guard(async () => render(await api('view')))
)
orca.on(
  'theme',
  guard(async () => {
    const previous = view?.locale
    render(await api('view', { locale: hostLocale() }))
    if (previous && previous !== view.locale) drawDetail()
  })
)
void guard(async () => {
  render(await api('view', { locale: hostLocale() }), true)
  await refresh()
})()
