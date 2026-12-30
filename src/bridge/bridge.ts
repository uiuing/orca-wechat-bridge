import { join } from 'node:path'
import { type Bot, Orca, choices, type Field } from '../orca/client.ts'
import { activeContext } from '../orca/turn.ts'
import { type Incoming, Link } from '../ilink/client.ts'
import { receive, upload } from '../ilink/media.ts'
import { safeFile, privateDir } from './files.ts'
import { defaults, incoming, outbound, prompt } from './format.ts'
import { type Binding, deadline, due, fresh, IdleTimers } from './idle.ts'
import { route, Queue } from './routing.ts'
import { describe, type State } from './config.ts'

export interface Host {
  state: State
  dir: string
  locale: 'en' | 'zh'
  save(): Promise<void>
  log(zh: string, en: string): void
  expire(): void
}
export class Bridge {
  host: Host
  client: Orca
  queue = new Queue()
  clock = new IdleTimers()
  constructor(host: Host, client = new Orca()) {
    this.host = host
    this.client = client
  }
  get state() {
    return this.host.state
  }
  get cfg() {
    return this.state.config
  }
  say(zh: string, en: string) {
    return this.host.locale === 'zh' ? zh : en
  }
  get template() {
    return this.cfg.wechatPrompt.template || defaults[this.host.locale]
  }
  usage(binding?: Binding) {
    const usage = binding?.usage
    if (!usage)
      return this.say('暂无上下文用量，跳过自动压缩', 'Context unavailable. Auto-compaction skipped.')
    return (
      this.say('当前上下文 ', 'Context ') +
      (usage.estimated ? '≈ ' : '') +
      usage.tokens.toLocaleString('en-US') +
      ' tokens'
    )
  }
  async target(bot: Bot, s: AbortSignal) {
    const b = this.state.bindings[bot.id]
    if (!b) throw Error('no-chat')
    const c = (await this.client.chats(bot, s)).find((c) => c.id === b.id)
    if (!c || c.home !== b.home || (c.home && !this.cfg.allowHome) || this.state.bindings[bot.id] !== b)
      throw Error('target-changed')
    return { b, c }
  }
  async bind(bot: Bot, id: string, s: AbortSignal) {
    const chat = id
      ? (await this.client.chats(bot, s)).find((c) => c.id === id)
      : await this.client.create(bot, s)
    if (!chat || (chat.home && (!id || !this.cfg.allowHome))) throw Error('no-chat')
    this.clock.clear(bot.id)
    const b = fresh(chat.id, chat.title || chat.id.slice(0, 8), chat.home)
    this.state.bindings[bot.id] = b
    if (!this.cfg.defaultBot) this.cfg.defaultBot = bot.id
    await this.host.save()
    return b
  }
  armAll() {
    this.clock.stop()
    for (const key of Object.keys(this.state.bindings)) this.arm(key)
  }
  arm(key: string) {
    const b = this.state.bindings[key]
    if (!this.state.enabled || !b || this.state.pending.length) return
    this.clock.arm(key, deadline(b, this.cfg.idleCompaction), async (s) => {
      try {
        if (this.queue.pending.has(key)) {
          b.last = Date.now()
          return
        }
        await this.queue.run(key, async () => {
          const bot = (await this.client.bots(s)).find((bot) => bot.id === key && !bot.paused)
          if (!bot || this.state.bindings[key] !== b) {
            b.checked = true
            return
          }
          const { c } = await this.target(bot, s)
          const page = await this.client.history(b.id, s, 1)
          const turn = page.latestTurn?.turn
          b.usage = activeContext(page)
          b.last = Math.max(b.last, c.lastActivityAt || 0, turn?.completedAt || 0)
          if (page.working) {
            b.last = Date.now()
          } else if (!turn || turn.state !== 'completed') {
            b.checked = true
          } else if (turn.turnId.startsWith('compact:')) {
            b.turns = 0
            b.promptHash = ''
          } else if (due(b, this.cfg.idleCompaction, Date.now())) {
            s.throwIfAborted()
            await this.compact(bot, b, s, turn.turnId)
          } else if (Date.now() >= deadline(b, this.cfg.idleCompaction)) {
            b.checked = true
            this.host.log('未达到压缩条件。' + this.usage(b), 'Compaction skipped. ' + this.usage(b))
          }
          await this.host.save()
        })
      } catch (e) {
        if (s.aborted) return
        b.checked = true
        this.host.log(...describe(e))
        await this.host.save().catch(() => {})
      } finally {
        if (!s.aborted) this.arm(key)
      }
    })
  }
  async compact(bot: Bot, b: Binding, s: AbortSignal, auto?: string) {
    await this.client.compact(
      b.id,
      s,
      auto
        ? (page) => {
            const turn = page.latestTurn?.turn
            b.usage = activeContext(page)
            return (
              this.state.bindings[bot.id] === b &&
              turn?.turnId === auto &&
              turn.state === 'completed' &&
              due(b, this.cfg.idleCompaction, Date.now())
            )
          }
        : undefined
    )
    b.last = b.compactAt = Date.now()
    b.turns = 0
    b.usage = null
    b.promptHash = ''
    this.host.log(
      bot.name + (auto ? ' · 已自动压缩' : ' · 已手动压缩'),
      bot.name + (auto ? ' · Auto-compacted' : ' · Compacted')
    )
    await this.host.save()
  }
  async menu(bot: Bot, field: Field | undefined, s: AbortSignal) {
    const binding = this.state.bindings[bot.id]
    const session = binding
      ? await this.client.session(bot, binding.id, s).catch(() => undefined)
      : undefined
    const pick = choices(bot, await this.client.catalog(bot, s), session)
    if (field)
      return (
        '/' +
        field +
        ' · ' +
        pick.current[field] +
        '\n' +
        (pick.options[field].join(' · ') || this.say('此模型未报告支持', 'Unsupported for this model'))
      )
    return Object.entries(pick.current)
      .map(([k, v]) => k + ' ' + v)
      .join(' · ')
  }
  list(bots: Bot[]) {
    return (
      bots
        .map((b) => {
          const aliases = Object.entries(this.cfg.botAliases)
            .filter(([, name]) => name.toLowerCase() === b.name.toLowerCase())
            .map(([a]) => '@' + a)
          const chat = this.state.bindings[b.id]
          return (
            (b.id === this.cfg.defaultBot ? '✓ ' : '') +
            b.name +
            ' ' +
            aliases.join(' ') +
            (b.paused ? this.say('（暂停）', ' (paused)') : '') +
            '\n' +
            [
              b.agent,
              b.launch?.model ?? 'default',
              b.launch?.options?.effort ?? 'default',
              chat?.title ?? this.say('未绑定', 'Unbound')
            ].join(' · ')
          )
        })
        .join('\n\n') || this.say('尚无机器人', 'No bots')
    )
  }
  async handle(link: Link, m: Incoming, s: AbortSignal) {
    const data = incoming(m, this.state.quotes),
      hasMedia = m.item_list.some((p) => p.file_item || p.image_item || p.video_item)
    const send = (text: string) => link.text(text, s, (id, t) => this.remember(id, t), m.context_token)
    if (m.message_id && data.text) this.remember(m.message_id, data.text)
    if (!data.text.trim() && !hasMedia)
      return send(this.say('没有收到文字或语音转写。', 'No text or voice transcript received.'))
    const help =
      this.say('/bots · /use 机器人名称 · @机器人名称 消息', '/bots · /use <name> · @<name> <text>') +
      '\n/status · /new · /continue · /compact\n/agent · /model · /effort · /fast'
    if (data.text.trim() === '/help' && !hasMedia) return send(help)
    const bots = await this.client.bots(s)
    if (data.text.trim() === '/bots' && !hasMedia) return send(this.list(bots))
    const { bot, text, use } = route(data.text, bots, this.cfg.botAliases, this.cfg.defaultBot)
    this.clock.clear(bot.id)
    const from = this.state.bindings[bot.id]
    const previousLast = from?.last ?? Date.now()
    if (from) {
      from.last = Date.now()
      from.checked = false
    }
    try {
      await this.queue.run(bot.id, async () => {
        s.throwIfAborted()
        const cmd = !hasMedia ? text.trim().match(/^\/(\w+)(?:\s+(.+))?$/) : null
        const verb = cmd?.[1].toLowerCase(),
          arg = cmd?.[2]?.trim()
        if (use) {
          this.cfg.defaultBot = bot.id
          await this.host.save()
          return send(this.say('默认机器人 · ', 'Default bot · ') + bot.name)
        }
        if (verb === 'bots') return send(this.list(bots))
        if (verb === 'help') return send(help)
        if (verb === 'new') {
          const b = await this.bind(bot, '', s)
          return send(this.say('已绑定新对话 · ', 'New chat bound · ') + bot.name + ' / ' + b.title)
        }
        if (verb === 'status') {
          const b = this.state.bindings[bot.id]
          if (b) {
            await this.target(bot, s)
            b.usage = activeContext(await this.client.history(b.id, s, 1).catch(() => undefined))
          }
          const policy = this.cfg.idleCompaction
          return send(
            [
              bot.name + ' · ' + (b?.title ?? this.say('未绑定', 'Unbound')),
              await this.menu(bot, undefined, s),
              this.usage(b),
              policy.enabled
                ? this.say('自动压缩需同时超过 ', 'Auto-compact above ') +
                  policy.minContextTokens / 1000 +
                  'k / ' +
                  policy.idleMinutes +
                  ' min'
                : this.say('自动压缩已关闭', 'Auto-compaction off')
            ].join('\n')
          )
        }
        if (verb && ['agent', 'model', 'effort', 'fast'].includes(verb)) {
          const field = verb as Field
          if (!arg) return send(await this.menu(bot, field, s))
          const id = field === 'fast' ? (await this.target(bot, s)).b.id : undefined
          await this.client.set(bot, field, arg, s, id)
          if (field === 'fast')
            return send(
              bot.name +
                ' · Fast ' +
                arg +
                ' · ' +
                this.say('仅限绑定对话，下轮生效。', 'Bound chat only, starting next turn.')
            )
          return send(
            bot.name +
              ' · ' +
              field +
              ' = ' +
              arg +
              '\n' +
              this.say(
                '已回读机器人的默认值。独立设置或不同引擎的对话请用 /new。',
                'Bot default verified. Use /new for overrides or a different agent.'
              )
          )
        }
        let { b } = await this.target(bot, s)
        if (verb === 'continue') return send(this.say('继续当前对话 · ', 'Continuing · ') + b.title)
        if (verb === 'compact') {
          const stop = link.typing(s, () => this.host.expire())
          try {
            await this.compact(bot, b, s)
          } finally {
            await stop()
          }
          return send(this.say('已原地压缩 · ', 'Compacted · ') + b.title)
        }
        const r = this.cfg.rotation
        if (
          b.count &&
          ((r.idleMinutes && Date.now() - previousLast >= r.idleMinutes * 60000) ||
            (r.turns && b.count >= r.turns) ||
            (r.daily && new Date(previousLast).toDateString() !== new Date().toDateString()))
        )
          b = await this.bind(bot, '', s)
        const stopTyping = link.typing(s, () => this.host.expire())
        try {
          const attachments: string[] = []
          if (hasMedia) {
            const dir = await privateDir(join(this.host.dir, 'inbox'))
            for (const part of m.item_list) {
              const file = await receive(part, dir, s)
              if (file) attachments.push(this.say('微信附件 · ', 'WeChat attachment · ') + file)
            }
          }
          const input = [...data.quotes, text, ...attachments].filter(Boolean).join('\n')
          if (!input.trim()) throw Error('invalid')
          if ((b.home && !this.cfg.allowHome) || this.state.bindings[bot.id] !== b)
            throw Error('target-changed')
          const injected = prompt(
            input,
            this.template,
            b.promptHash,
            this.cfg.wechatPrompt.enabled,
            this.host.locale
          )
          const answer = await this.client.ask(b.id, injected.text, s)
          b.turns++
          b.count++
          b.last = Date.now()
          b.checked = false
          b.usage = activeContext(answer.page)
          b.promptHash = injected.hash
          await this.host.save()
          const result = outbound(answer.text, this.cfg.formatOutboundMarkdown)
          if (result.text) await send(result.text)
          for (const file of result.files) {
            const bytes = await safeFile(file, this.host.dir).catch(() => {
              throw Error('unsafe-file')
            })
            await link.send(await upload(link, file, bytes, s), s, m.context_token)
          }
          this.host.log(bot.name + ' · 已回复', bot.name + ' · Reply sent')
        } finally {
          await stopTyping()
        }
      })
    } finally {
      this.arm(bot.id)
    }
  }
  remember(id: string, text: string) {
    this.state.quotes = Object.fromEntries(
      [...Object.entries(this.state.quotes), [id, text.slice(0, 4000)]].slice(-128)
    )
  }
}
