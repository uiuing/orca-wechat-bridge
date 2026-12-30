'use strict'
const $ = (id) => document.getElementById(id)
const labels = {
  微信: 'WeChat',
  允许中途进度推送: 'Allow turn progress updates',
  '仅提供本轮中途回传通道，需配合本插件技能使用，不改变机器人回复风格。':
    "Enables per-turn progress updates for bots using this plugin's skill without changing reply style.",
  高级设置: 'Advanced',
  '跟随 Orca': 'Use Orca language',
  扫码连接: 'Connect',
  启动: 'Start',
  完成当前回复后停止: 'Finish current & stop',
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
  '允许绑定主聊天（Home）': 'Allow binding Home chat',
  模型: 'Model',
  推理强度: 'Effort',
  'Fast 模式': 'Fast mode',
  'Agent、模型和推理强度会修改该机器人在 Orca 的全局默认设置，桌面端同步生效。切换 Agent 后请新建对话。Fast 模式仅影响当前绑定对话。':
    'Agent, model and effort change this bot’s global Orca defaults, including on desktop. Start a new chat after switching agents. Fast mode applies only to the bound chat.',
  快捷别名: 'Aliases',
  '每行一组，格式为「别名 = 机器人全名」。': 'One per line, in the form “alias = full bot name”.',
  保存别名: 'Save aliases',
  闲置自动压缩: 'Auto-compact when idle',
  闲置时间: 'Idle for',
  分钟: 'Minutes',
  上下文超过: 'Context above',
  '同时超过闲置时长与上下文阈值且会话空闲时在后台静默压缩；用量未知时跳过。若已有原生压缩使上下文低于阈值，会自动跳过。':
    'Silently compacts in the background when idle and above both limits; skipped if context is unavailable or already compacted below the limit.',
  '整理 Markdown 排版': 'Simplify Markdown',
  '微信不渲染 Markdown，发前自动整理为纯文本，不修改机器人提示词。':
    'Converts Markdown to readable plain text for WeChat without altering bot prompts.',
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
  detailKey,
  detailStamp,
  retryTimer,
  viewVersion = 0,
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
let savingProgress
function drawProgress() {
  const id = $('bot').value
  const toggle = $('botProgress')
  toggle.disabled = !id || !!savingProgress
  toggle.checked =
    savingProgress?.id === id ? savingProgress.checked : view.config.progressUpdates.bots[id] === true
}
function bindingKey(id) {
  return JSON.stringify([id, view.bindings[id]?.id])
}
function bindingStamp(id) {
  const b = view.bindings[id]
  return JSON.stringify([b?.last, b?.turns, b?.compactAt, b?.usage, view.settingsRevision?.[id]])
}
function drawDetail() {
  const id = $('bot').value,
    b = view.bindings[id]
  drawProgress()
  const main = bots.find((bot) => bot.id === view.config.defaultBot)
  $('defaultHint').textContent = t('默认 · ', 'Default · ') + (main?.name || t('尚未设置', 'None'))
  const options = (detail?.chats ?? []).filter((c) => !c.home || view.config.allowHome)
  if (document.activeElement !== $('chat') || !detail)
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
  const fresh = detail && detail.stamp === bindingStamp(id)
  const u = fresh ? detail.usage : b?.usage
  const usage = u
    ? t('上下文 ', 'Context ') + (u.estimated ? '≈ ' : '') + u.tokens.toLocaleString('en-US') + ' tokens'
    : t('暂无上下文用量，跳过自动压缩。', 'Context unavailable. Auto-compaction skipped.')
  const bound = options.find((c) => c.id === b?.id)
  $('target').textContent = b
    ? detail && !bound
      ? t('绑定已失效，请重新选择。', 'Chat unavailable. Choose another chat.')
      : [t('已绑定 · ', 'Bound · ') + (bound?.title || b.title), fresh && detail.live, usage]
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
      'n/a': b && detail?.fastMessage ? t(...detail.fastMessage) : t('请先绑定', 'Bind a chat first')
    }
    const rows = values.includes(current) ? values : [current ?? '…', ...values]
    select(
      field,
      rows.map((x) => [x, Object.hasOwn(dict, x) ? dict[x] : x]),
      current,
      !values.length || (field === 'fast' && (!bound || !fresh))
    )
  }
  $('fast').title = b && detail?.fastMessage ? t(...detail.fastMessage) : ''
  buttons()
}
function render(next, refreshDetail = true) {
  ++viewVersion
  const localeChanged = view && view.locale !== next.locale
  view = next
  translate()
  if (localeChanged) drawBots($('bot').value)
  const c = view.config,
    i = c.idleCompaction,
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
  if (!dirty.has('custom')) showMinutes(i.idleMinutes)
  for (const [key, val] of Object.entries({
    tokens: i.minContextTokens / 1000,
    custom: i.idleMinutes,
    aliases: Object.entries(c.botAliases)
      .map(([a, name]) => a + ' = ' + name)
      .join('\n')
  })) {
    if (!dirty.has(key) && document.activeElement !== $(key)) $(key).value = val
  }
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
  const id = $('bot').value
  const changedChat = detailKey !== bindingKey(id)
  if (changedChat) detail = undefined
  drawDetail()
  // A save also fires for logs and inbox cursors. Only inspect relevant changes.
  if (refreshDetail && id && (changedChat || detailStamp !== bindingStamp(id))) return inspect()
}
async function inspect(retries = 2) {
  clearTimeout(retryTimer)
  const id = $('bot').value,
    key = bindingKey(id),
    n = ++version
  if (detailKey !== key) {
    detail = undefined
    detailKey = key
    drawDetail()
  }
  detailStamp = bindingStamp(id)
  if (!id) return
  const data = await api('inspect', { bot: id })
  if (
    n === version &&
    id === $('bot').value &&
    key === bindingKey(id) &&
    data.bindingId === view.bindings[id]?.id
  ) {
    detail = { ...data, stamp: detailStamp }
    if (data.catalogUnavailable)
      notice(t('读取机器人默认选项失败，请刷新。', 'Could not read bot defaults. Refresh to retry.'))
    drawDetail()
    if (
      retries > 0 &&
      ['session-unavailable', 'model-unknown', 'fast-unknown'].includes(data.choice.fastIssue)
    )
      retryTimer = setTimeout(
        guard(async () => {
          if (n === version) await inspect(retries - 1)
        }),
        retries === 2 ? 1500 : 5000
      )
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
  await render(await api('configure', { patch }))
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
    await render(await api(id))
  })
}
$('verify').onsubmit = guard(async () => {
  await render(await api('verify', { code: $('code').value }))
  $('code').value = ''
})
$('refresh').onclick = guard(async () => {
  await render(await api('view'), false)
  await refresh()
})
$('bot').onchange = guard(() => inspect())
$('chat').onchange = buttons
for (const id of ['bind', 'create', 'unbind', 'makeDefault']) {
  $(id).onclick = guard(async () => {
    await render(
      await api(id === 'makeDefault' ? 'default' : id, { bot: $('bot').value, chat: $('chat').value })
    )
  })
}
for (const field of ['agent', 'model', 'effort', 'fast']) {
  $(field).onchange = guard(async () => {
    const value = $(field).value,
      bot = $('bot').value
    $(field).disabled = true
    try {
      await api('set', {
        bot,
        field,
        value,
        ...(field === 'fast' ? { chat: view.bindings[bot]?.id } : {})
      })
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
$('botProgress').onchange = guard(async () => {
  const id = $('bot').value
  if (!id || savingProgress) return
  const checked = $('botProgress').checked
  savingProgress = { id, checked }
  drawProgress()
  try {
    await save({ progressUpdates: { bots: { [id]: checked } } })
  } finally {
    savingProgress = undefined
    drawProgress()
  }
})
$('format').onchange = guard(() => save({ formatOutboundMarkdown: $('format').checked }))
$('aliases').oninput = () => dirty.add('aliases')
for (const button of document.querySelectorAll('[data-save]'))
  button.onclick = guard(async () => {
    const id = button.dataset.save
    const submitted = $(id).value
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
    if ($(id).value === submitted) dirty.delete(id)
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
orca.plugin.on(
  'changed',
  guard(async () => {
    const n = ++viewVersion
    const latest = await api('view')
    if (n !== viewVersion) return
    await render(latest)
  })
)
orca.on(
  'theme',
  guard(async () => {
    await render(await api('view', { locale: hostLocale() }))
  })
)
void guard(async () => {
  await render(await api('view', { locale: hostLocale() }), false)
  await refresh()
})()
