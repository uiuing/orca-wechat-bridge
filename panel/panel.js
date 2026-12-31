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
  '强烈推荐安装微信桥接 Skill': 'We strongly recommend the WeChat Bridge skill',
  '让 Bot 合并多条消息一起答，经授权可汇报进度、发文件，按需查找已保留的消息。':
    'Help your bot answer messages together, share progress and files with permission, and look up retained messages.',
  复制安装指令: 'Copy instructions',
  '查看 GitHub 说明': 'View on GitHub',
  '复制后发给 AI，仅为指定 Bot 安装，不改全局设置。只验证 Bot 能否识别技能，不发测试消息。':
    'Send the instructions to your AI to install for this bot only. Global settings stay unchanged. Verify recognition without sending test messages.',
  '复制成功不等于安装成功。未安装也能正常收发。':
    'Copying does not install the skill. Messaging works without it.',
  '返回微信桥接 Skill 安装指引': 'Back to skill setup',
  消息保留时间: 'Message retention',
  不额外保存正文: 'No extra copies',
  '3 天': '3 days',
  '7 天（推荐）': '7 days (recommended)',
  '14 天': '14 days',
  '30 天': '30 days',
  自定义天数: 'Custom duration',
  '自定义天数…': 'Custom duration…',
  天: 'days',
  应用: 'Apply',
  附件: 'Attachments',
  '只记脱敏信息，不存内容，不删本地收发原件。':
    'Only redacted metadata is kept. Retention never copies or deletes original files.',
  容量: 'Limits',
  '单条最多 1 MiB，共 64 MiB，满时先清最早的记录。':
    '1 MiB per message, 64 MiB total. The oldest records are removed first.',
  '可随时缩短或关闭，不影响待处理消息和登录凭据。':
    'Shorten or disable anytime without affecting pending messages or credentials.',
  '引用缓存（128 个 ID）、去重（1,024 条）和最近活动（40 条）独立管理。':
    'The quote cache (128 IDs), deduplication (1,024 messages) and activity log (40 entries) are separate.',
  允许回看已保留消息: 'Allow access to retained messages',
  确认清理: 'Confirm removal',
  取消: 'Cancel',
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
const hostLocale = () => orca.locale?.trim() || 'zh-CN'
function translate() {
  document.documentElement.lang = t('zh-CN', 'en')
  for (const [node, zh] of nodes) node.data = t(zh, labels[zh])
  $('code').placeholder = t('微信配对码', 'Pairing code')
  for (const [id, zh, en] of [
    ['aliases', '快捷别名', 'Aliases'],
    ['skillPrompt', '安装指令', 'Installation instructions'],
    ['code', '配对码', 'Pairing code']
  ])
    $(id).setAttribute('aria-label', t(zh, en))
  $('qr').alt = t('微信登录二维码', 'WeChat login QR')
}
function notice(message) {
  $('notice').textContent = message
}
$('notice').onclick = () => notice('')
const skillUrl = 'https://github.com/uiuing/orca-wechat-bridge/tree/main/skills/orca-wechat-bridge'
function drawSkill(id) {
  const bot = bots.find((b) => b.id === id)
  const name = bot?.name
  // Preserve the exact name or ask the user to supply it. Never silently rename the target.
  const safe =
    name &&
    name.trim() === name &&
    /^[\p{L}\p{M}\p{N} ._·-]{1,64}$/u.test(name) &&
    bots.filter((b) => b.name.trim().toLowerCase() === name.toLowerCase()).length === 1
  const target = safe ? name : '请替换为目标 Bot 名称'
  const prompt = '请给「' + target + '」Bot 安装微信桥接 Skill，装好后帮我确认是否生效。\n' + skillUrl
  const preview = $('skillPrompt')
  if (preview.dataset.prompt !== prompt || preview.dataset.locale !== view.locale) {
    preview.dataset.prompt = prompt
    const split = skillUrl.indexOf('/tree/') + 1
    $('skillRequest').textContent = prompt.slice(0, -skillUrl.length)
    $('skillRepo').textContent = skillUrl.slice(0, split)
    $('skillPath').textContent = skillUrl.slice(split)
    preview.dataset.locale = view.locale
    $('skillFeedback').textContent = ''
  }
  $('skillHint').hidden = Boolean(safe)
  $('skillHint').textContent = bot
    ? t(
        '无法安全填入名称，请复制后核对并替换目标 Bot 名称。',
        'Check the exact bot name and replace the placeholder after copying.'
      )
    : t(
        '请先在上方选择 Bot，或复制后把占位符替换为目标 Bot 名称。',
        'Choose a bot above or replace the placeholder with its name after copying.'
      )
}
$('copySkill').onclick = async () => {
  notice('')
  const preview = $('skillPrompt')
  const text = preview.dataset.prompt
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    if (preview.dataset.prompt === text)
      $('skillFeedback').textContent = $('skillHint').hidden
        ? t('已复制，请发给 AI 安装。', 'Copied. Send to your AI to install.')
        : t('已复制，请先替换 Bot 名称。', 'Copied. Replace the bot name before sending.')
  } catch {
    if (preview.dataset.prompt !== text) return
    preview.focus()
    document.getSelection().selectAllChildren(preview)
    $('skillFeedback').textContent = t(
      '剪贴板受限，已全选指令。请按 ⌘C 或 Ctrl+C 复制。',
      'Clipboard unavailable. Instructions selected. Press ⌘C or Ctrl+C to copy.'
    )
  }
}
$('skillDocs').onclick = async () => {
  notice('')
  const feedback = $('skillFeedback')
  feedback.textContent = ''
  try {
    const result = await orca.shell?.openExternal(skillUrl)
    if (result?.opened || result?.reason === 'cancelled') return
  } catch {}
  feedback.textContent = t(
    '无法直接打开，请复制上方第二行链接。',
    'Copy the URL on the second line to open it in a browser.'
  )
}
$('backToSkill').onclick = () => {
  notice('')
  $('skill').scrollIntoView({ block: 'center' })
  $('copySkill').focus({ preventScroll: true })
}
const presets = [0, 3, 7, 14, 30]
let savingRetention = false,
  editingDays = false,
  daysInvalid = false,
  confirmation,
  savingAccess
function customDuration() {
  const raw = $('customDays').value
  return /^[1-9][0-9]{0,2}$/.test(raw) && Number(raw) <= 365 ? Number(raw) : 0
}
function drawAccess() {
  const bot = $('bot').value,
    binding = view.bindings[bot]
  const toggle = $('historyAccess')
  const enabled = view.config.retentionDays > 0
  const bound = binding?.historyId && binding.id === $('chat').value
  toggle.disabled =
    !enabled ||
    !bound ||
    !!savingAccess ||
    savingRetention ||
    ((view.historySupported === false || view.mode === 'expired') && !binding?.historyAllowed)
  toggle.checked = Boolean(
    enabled &&
    binding &&
    (savingAccess && savingAccess.binding === binding.historyId
      ? savingAccess.allowed
      : binding.historyAllowed)
  )
  const name = bots.find((b) => b.id === bot)?.name
  $('historyHint').textContent =
    view.historySupported === false
      ? t('当前系统不支持本地回看通道。', 'This system does not support the local history channel.')
      : !enabled
        ? t(
            '请先开启消息保留。安装 Skill 不会自动授权。',
            'Enable retention first. Installing the skill grants no access.'
          )
        : !bound
          ? t('请先选择机器人及其已绑定的对话。', 'Select a bot and its bound chat first.')
          : view.mode === 'expired'
            ? t('登录已过期，回看已暂停。', 'Access paused. Sign in again.')
            : t(
                '仅允许「' + name + '」在当前绑定对话中只读查询。换绑后自动撤销。',
                'Only ' + name + ' can read this bound chat. Rebinding revokes access.'
              )
}
$('historyAccess').onchange = guard(async () => {
  const bot = $('bot').value,
    b = view.bindings[bot]
  if (!b || $('historyAccess').disabled) return drawAccess()
  savingAccess = { bot, chat: b.id, binding: b.historyId, allowed: $('historyAccess').checked }
  drawAccess()
  try {
    await render(await api('historyAccess', savingAccess))
  } finally {
    savingAccess = undefined
    drawAccess()
  }
})
function resetDuration() {
  editingDays = false
  confirmation = undefined
  daysInvalid = false
}
function drawRetention() {
  const days = view.config.retentionDays
  const offline = ['offline', 'expired', 'pairing'].includes(view.mode)
  if (offline || (confirmation && confirmation.from !== days)) resetDuration()
  if (!editingDays && !confirmation) {
    $('retentionDays').value = presets.includes(days) ? String(days) : 'custom'
    $('customDays').value = days ? String(days) : ''
  }
  $('retentionDays').disabled = savingRetention || offline || !!confirmation
  $('retentionForm').hidden = $('retentionDays').value !== 'custom'
  $('customDays').disabled = $('applyDays').disabled = savingRetention || !!confirmation
  $('customDays').setAttribute('aria-invalid', String(daysInvalid))
  $('daysHelp').className = daysInvalid ? 'danger' : ''
  $('daysHelp').textContent = daysInvalid
    ? t(
        '请输入 1–365 之间的整数。原设置未变。',
        'Enter a whole number from 1 to 365. The previous setting still applies.'
      )
    : t('输入 1–365 的整数，点击「应用」后生效。', 'Enter 1–365 whole days and click Apply to confirm.')
  $('retentionConfirm').hidden = !confirmation
  if (confirmation) {
    const n = confirmation.to
    $('retentionWarning').textContent = n
      ? t(
          '缩短至 ' + n + ' 天后，更早的记录将无法回看并分批清理。此操作不可撤销。',
          'Keeping ' + n + ' days makes older records unavailable and permanently removes them in batches.'
        )
      : t(
          '关闭后将撤销所有机器人的回看权限，并分批清理全部保留记录。此操作不可撤销。',
          'Turning retention off revokes access for all bots and permanently removes all retained records in batches.'
        )
  }
  const period = days
    ? t(
        '按消息时间保留最近 ' + days + ' 天的收发文字，',
        'Keep the last ' +
          days +
          (days === 1 ? ' day' : ' days') +
          ' of incoming and outgoing text by message time, '
      )
    : t(
        '开启后按消息时间滚动保留收发文字，',
        'When enabled, retain incoming and outgoing text by message time, '
      )
  $('retentionSummary').textContent =
    (offline ? t('连接微信后可设置。', 'Connect WeChat to configure. ') : '') +
    period +
    t(
      '以明文存于本机，到期分批清理。授权 Bot 可分页查找、分段回看长文。',
      'in plain text on this device. Expired records are removed in batches. Authorized bots can browse pages and read long messages in sections.'
    )
}
async function applyDuration(next, confirmDays) {
  if (savingRetention) return
  if (next < view.config.retentionDays && confirmDays === undefined) {
    confirmation = { from: view.config.retentionDays, to: next }
    drawRetention()
    $('cancelDays').focus()
    return
  }
  savingRetention = true
  resetDuration()
  drawRetention()
  drawAccess()
  try {
    await render(await api('configure', { patch: { retentionDays: next }, confirmDays }))
  } finally {
    savingRetention = false
    drawRetention()
    drawAccess()
  }
}
$('retentionDays').onchange = guard(async () => {
  const value = $('retentionDays').value
  resetDuration()
  if (value !== 'custom') return applyDuration(Number(value))
  editingDays = true
  drawRetention()
  $('customDays').focus()
  $('customDays').select()
})
$('customDays').oninput = () => {
  notice('')
  editingDays = true
  daysInvalid = !customDuration()
  drawRetention()
}
$('retentionForm').onsubmit = guard(async () => {
  const next = customDuration()
  if (next) return applyDuration(next)
  daysInvalid = true
  $('customDays').focus()
  drawRetention()
})
$('confirmDays').onclick = guard(() => {
  if (confirmation) return applyDuration(confirmation.to, confirmation.from)
})
$('cancelDays').onclick = () => {
  resetDuration()
  drawRetention()
  $('retentionDays').focus()
}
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
  $('makeDefault').hidden = noBot || view?.config.defaultBot === $('bot').value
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
  $('botChat').hidden = !id
  $('botOptions').hidden = !id
  drawProgress()
  drawSkill(id)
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
    const rows = values.includes(current) ? values : [current ?? (id ? '…' : '—'), ...values]
    select(
      field,
      rows.map((x) => [x, Object.hasOwn(dict, x) ? dict[x] : x]),
      current,
      !values.length || (field === 'fast' && (!bound || !fresh))
    )
  }
  $('fast').title = b && detail?.fastMessage ? t(...detail.fastMessage) : ''
  drawAccess()
  buttons()
}
function render(next, refreshDetail = true) {
  ++viewVersion
  const localeChanged = view && view.locale !== next.locale
  view = next
  translate()
  drawRetention()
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
let noBotChosen = false
function drawBots(chosen) {
  select(
    'bot',
    bots.length
      ? [
          ['', t('选择机器人', 'Choose a bot')],
          ...bots.map((b) => [b.id, b.name + (b.paused ? t('（暂停）', ' (paused)') : '')])
        ]
      : [['', t('没有机器人', 'No bots')]],
    noBotChosen || bots.some((b) => b.id === chosen) ? chosen : view.config.defaultBot || bots[0]?.id || '',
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
        t('再次点击解绑将清除本地绑定和设置。', 'Click Unlink again to clear local pairing and settings.')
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
$('bot').onchange = guard(() => {
  noBotChosen = !$('bot').value
  return inspect()
})
$('chat').onchange = () => {
  buttons()
  drawAccess()
}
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
