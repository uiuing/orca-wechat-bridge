import { type Bot, Orca, choices, type Field } from '../orca/client.ts'
import { activeContext } from '../orca/turn.ts'
import { type Incoming, Link } from '../ilink/client.ts'
import { Inbound, interrupted, type Job, type Input } from './inbound.ts'
import { deliver } from './delivery.ts'
import { incoming, quoteId, quoteLength, quoteLimit } from './format.ts'
import { type Binding, deadline, due, fresh, IdleTimers } from './idle.ts'
import { route, Queue } from './routing.ts'
import type { Progress } from './progress.ts'
import type { History } from './history.ts'
import { describe, type State } from './config.ts'

const commandPattern = /^\/(bots|use|new|continue|status|help|agent|model|effort|fast|compact)(?:\s+(.+))?$/i

export interface Host {
  history?: History
  state: State
  dir: string
  locale: 'en' | 'zh'
  save(): Promise<void>
  log(zh: string, en: string): void
  expire(): void
}
export class Bridge {
  progress?: Progress
  standaloneQuote?: (id: string) => string | undefined
  // In-memory only. A WeChat settings command does not advance the chat's turn.
  settingsRevision: Record<string, number> = {}
  host: Host
  client: Orca
  queue = new Queue()
  clock = new IdleTimers()
  private roster?: { signal: AbortSignal; pending: Promise<Bot[]> }
  // Concurrent arrivals share discovery and enter their bot queues in arrival order.
  private discover(signal: AbortSignal) {
    if (this.roster?.signal === signal) return this.roster.pending
    const pending = this.client.bots(signal).finally(() => {
      if (this.roster?.pending === pending) this.roster = undefined
    })
    this.roster = { signal, pending }
    return pending
  }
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
  usage(binding?: Binding, locale = this.host.locale) {
    const zh = locale === 'zh'
    const usage = binding?.usage
    if (!usage)
      return zh ? '暂无上下文用量，跳过自动压缩' : 'Context unavailable. Auto-compaction skipped.'
    return (
      (zh ? '当前上下文 ' : 'Context ') +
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
    const state = this.state
    const chat = id
      ? (await this.client.chats(bot, s)).find((c) => c.id === id)
      : await this.client.create(bot, s)
    if (state !== this.state) throw Error('target-changed')
    if (!chat || (chat.home && (!id || !this.cfg.allowHome))) throw Error('no-chat')
    this.clock.clear(bot.id)
    const b = fresh(chat.id, chat.title || chat.id.slice(0, 8), chat.home)
    this.host.history?.bind(b)
    this.state.bindings[bot.id] = b
    void this.host.history?.revoke(bot.id)
    this.progress?.recheck()
    if (!this.cfg.defaultBot) this.cfg.defaultBot = bot.id
    await this.host.save()
    this.host.history?.store.sweep()
    return b
  }
  armAll() {
    this.clock.stop()
    for (const key of Object.keys(this.state.bindings)) this.arm(key)
  }
  arm(key: string) {
    const b = this.state.bindings[key]
    if (!this.state.enabled || !b) return
    this.clock.arm(key, deadline(b, this.cfg.idleCompaction), async (s) => {
      // A busy or temporarily unreachable host says nothing about user activity.
      const defer = () => {
        b.checked = false
        b.retryAt = Date.now() + 5 * 60000
      }
      try {
        if (this.queue.pending.has(key)) {
          defer()
          return
        }
        await this.queue.run(key, async () => {
          const bot = (await this.client.bots(s)).find((bot) => bot.id === key && !bot.paused)
          if (this.state.bindings[key] !== b) return
          if (!bot) {
            defer()
            return
          }
          const { c } = await this.target(bot, s)
          const page = await this.client.history(b.id, s, 1)
          s.throwIfAborted()
          const turn = page.latestTurn?.turn
          b.usage = activeContext(page)
          b.last = Math.max(b.last, c.lastActivityAt || 0, turn?.completedAt || 0)
          if (
            page.working !== false ||
            !turn ||
            turn.state !== 'completed' ||
            (turn.outcome && turn.outcome !== 'success')
          ) {
            defer()
          } else if (turn.turnId.startsWith('compact:') && turn.outcome === 'success') {
            b.turns = 0
          } else if (due(b, this.cfg.idleCompaction, Date.now())) {
            s.throwIfAborted()
            await this.compact(bot, b, s, turn.turnId)
          } else if (Date.now() >= deadline(b, this.cfg.idleCompaction)) {
            b.checked = true
            this.host.log(
              '未达到压缩条件。' + this.usage(b, 'zh'),
              'Compaction skipped. ' + this.usage(b, 'en')
            )
          }
          await this.host.save()
        })
      } catch (e) {
        if (s.aborted) return
        if (e instanceof Error && e.message === 'compact-unavailable') b.checked = true
        else defer()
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
    delete b.retryAt
    b.usage = null
    this.host.log(
      bot.name + (auto ? ' · 已自动压缩' : ' · 已手动压缩'),
      bot.name + (auto ? ' · Auto-compacted' : ' · Compacted')
    )
    await this.host.save()
  }
  async menu(bot: Bot, field: Field | undefined, s: AbortSignal) {
    if (field === 'fast') {
      const { b } = await this.target(bot, s)
      const { choice } = await this.client.fast(bot, b.id, s)
      if (choice.fastIssue) return this.say(...describe(Error(choice.fastIssue)))
      return '/fast · ' + choice.current.fast + '\n' + choice.options.fast.join(' · ')
    }
    const binding = this.state.bindings[bot.id]
    const session = binding ? await this.client.session(bot, binding.id, s) : undefined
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
      .map(
        ([k, v]) =>
          k + ' ' + (k === 'fast' && pick.fastIssue ? this.say(...describe(Error(pick.fastIssue))) : v)
      )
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
  private inbox = new Map<string, Inbound>()
  private group?: Inbound
  private cut() {
    this.group?.cut()
    this.group = undefined
  }
  private close(lane?: Inbound) {
    if (!lane || this.inbox.get(lane.botId) !== lane) return
    if (this.group === lane) this.group = undefined
    lane.seal()
    this.inbox.delete(lane.botId)
  }
  flush() {
    for (const lane of this.inbox.values()) this.close(lane)
  }
  private async refresh(target: Bot, s: AbortSignal) {
    const bot = (await this.client.bots(s)).find((b) => b.id === target.id && !b.paused)
    if (!bot || bot.folderWorkspaceId !== target.folderWorkspaceId) throw Error('target-changed')
    return bot
  }
  private submit(link: Link, bot: Bot, s: AbortSignal, input: Input, immediate: boolean) {
    if (this.group?.botId !== bot.id) this.cut()
    const current = this.inbox.get(bot.id)
    if (current) {
      this.group = current
      return current.add(input)
    }
    const lane = new Inbound(bot.id)
    this.inbox.set(bot.id, lane)
    this.group = lane
    const result = lane.add(input)
    if (immediate) this.close(lane)
    const queued = this.queue.pending.has(bot.id)
    this.clock.clear(bot.id)
    void this.queue
      .run(
        bot.id,
        async () => {
          try {
            while (lane.pending.length) {
              const members = await lane.take(s)
              try {
                const target = queued ? await this.refresh(bot, s) : bot
                await deliver(this, lane, target, link, s, members)
              } catch (error) {
                s.throwIfAborted()
                if (interrupted(error)) throw error
                lane.finish(members, error)
              }
            }
          } finally {
            this.close(lane)
          }
        },
        s
      )
      .catch((error) => {
        this.close(lane)
        lane.fail(error, s.aborted)
      })
      .finally(() => this.arm(bot.id))
    return result
  }
  async handle(
    link: Link,
    m: Incoming,
    s: AbortSignal,
    claim: (jobs?: Job[]) => Promise<void> = async () => {},
    pin?: (id: string) => void,
    job?: Job,
    receive?: AbortSignal,
    commandPending?: (pending: boolean) => void
  ) {
    const at = Date.now()
    const data = incoming(m, this.state.quotes, this.host.locale, this.standaloneQuote),
      hasMedia = m.item_list.some(
        (p) => p.file_item || p.image_item || p.video_item || p.voice_item
      )
    // Only a recognized command can authorize an error receipt. A failed
    // receipt must not cause another send on the same context.
    const send = (text: string) => {
      commandPending?.(false)
      return link.text(text, s, (id, t) => this.remember(id, t), m.context_token)
    }
    if (data.text) {
      const id = quoteId(m.message_id)
      if (id) this.remember(id, data.text)
      for (const part of m.item_list) {
        const itemId = quoteId(part.msg_id)
        if (!itemId) continue
        if (itemId !== id) this.remember(itemId, data.text)
        break
      }
    }
    const help =
      this.say('/bots · /use 机器人名称 · @机器人名称 消息', '/bots · /use <name> · @<name> <text>') +
      '\n/status · /new · /continue · /compact\n/agent · /model · /effort · /fast'
    const raw = data.text.trim().toLowerCase()
    if (!hasMedia && commandPattern.test(raw)) commandPending?.(true)
    const respond = async (text: string) => {
      await claim()
      await send(text)
    }
    // Close the current batch immediately. Also place a boundary behind
    // peers already awaiting discovery, without delaying local help.
    if (raw.startsWith('/') || (!raw && !hasMedia && !data.quotes.length)) {
      if (this.roster) {
        const cut = () => this.cut()
        void this.roster.pending.then(cut, cut)
      } else this.cut()
    }
    if (!raw && !hasMedia && !data.quotes.length) throw Error('no-transcript')
    if (!hasMedia && raw === '/help') return respond(help)
    if (!hasMedia && raw === '/use')
      return respond(describe(Error('use-name'))[this.host.locale === 'zh' ? 0 : 1])
    const bots = await this.discover(s)
    s.throwIfAborted()
    if (!hasMedia && raw === '/bots') return respond(this.list(bots))
    let routed
    try {
      routed = route(data.text, bots, this.cfg.botAliases, this.cfg.defaultBot, !hasMedia)
      pin?.(routed.bot.id)
    } catch (error) {
      this.cut()
      throw error
    }
    const { bot: target, text, use } = routed
    const command = use || text.trimStart().startsWith('/')
    if (command || (!text.trim() && !data.quotes.length && !hasMedia)) this.cut()
    let bot = target
    if (!text.trim() && !data.quotes.length && !hasMedia) throw Error('empty-message')
    const cmd = !hasMedia ? text.trim().match(commandPattern) : null
    if (cmd && !raw.startsWith('/')) commandPending?.(true)
    const verb = cmd?.[1].toLowerCase(),
      arg = cmd?.[2]?.trim()
    const field =
      verb && ['agent', 'model', 'effort', 'fast'].includes(verb) ? (verb as Field) : undefined
    if (use) {
      // Select synchronously so the next unaddressed message observes /use.
      if (this.cfg.defaultBot !== bot.id) {
        this.close(this.inbox.get(this.cfg.defaultBot))
        this.close(this.inbox.get(bot.id))
        this.cfg.defaultBot = bot.id
      }
      await claim()
      await this.host.save()
      return send(this.say('默认机器人 · ', 'Default bot · ') + bot.name)
    }
    if (verb === 'use') throw Error('use-name')
    if (verb === 'bots') return respond(this.list(bots))
    if (verb === 'help') return respond(help)
    if (field && !arg) return respond(await this.menu(bot, field, s))
    if (verb === 'continue') {
      const { b } = await this.target(bot, s)
      return respond(this.say('继续当前对话 · ', 'Continuing · ') + b.title)
    }
    if (verb === 'status') {
      await claim()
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
    // Writes and unknown slash commands keep their own FIFO position.
    if (command) this.close(this.inbox.get(bot.id))
    if (verb !== 'new' && verb !== 'compact' && !field) {
      const result = this.submit(
        link,
        bot,
        s,
        { at, message: m, text, quotes: data.quotes, job, claim },
        command || !receive
      )
      // A drain can arrive while an entire poll is still discovering bots.
      // Keep peers from that poll together and skip their quiet window.
      if (receive?.aborted) this.inbox.get(bot.id)?.seal()
      return result
    }
    const queued = this.queue.pending.has(bot.id)
    const pausesIdle = !field
    if (pausesIdle) this.clock.clear(bot.id)
    try {
      await this.queue.run(
        bot.id,
        async () => {
          s.throwIfAborted()
          if (queued) bot = await this.refresh(target, s)
          await claim()
          if (verb === 'new') {
            const b = await this.bind(bot, '', s)
            return send(this.say('已绑定新对话 · ', 'New chat bound · ') + bot.name + ' / ' + b.title)
          }
          if (field && arg) {
            const id = field === 'fast' ? (await this.target(bot, s)).b.id : undefined
            await this.client.set(bot, field, arg, s, id)
            this.settingsRevision[bot.id] = (this.settingsRevision[bot.id] ?? 0) + 1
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
          const { b } = await this.target(bot, s)
          if (verb === 'compact') {
            const stop = link.typing(s, () => this.host.expire(), m.context_token)
            try {
              await this.compact(bot, b, s)
            } finally {
              await stop()
            }
            return send(this.say('已原地压缩 · ', 'Compacted · ') + b.title)
          }
        },
        s
      )
    } finally {
      if (pausesIdle) this.arm(bot.id)
    }
  }
  remember(id: string, text: string) {
    this.state.quotes = Object.fromEntries(
      [...Object.entries(this.state.quotes), [id, text.slice(0, quoteLength)]].slice(-quoteLimit)
    )
  }
}
