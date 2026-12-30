import { command, local, createIntent, optionIntent } from './transport.ts'
import { extract, type Page, type Entry } from './turn.ts'

export interface Bot {
  id: string
  name: string
  agent: string
  folderWorkspaceId: string
  paused?: boolean
  launch?: { model?: string; options?: Record<string, string> }
}
export interface Chat {
  id: string
  title: string | null
  home: boolean
  closed: boolean
  lastActivityAt: number
}
export interface Model {
  id: string
  label?: string
  efforts?: { value: string }[]
  isDefault?: boolean
  supportsFastMode?: boolean
  serviceTiers?: { value: string; label: string }[]
}
export type Field = 'agent' | 'model' | 'effort' | 'fast'
export interface Catalog {
  agents: string[]
  models: Model[]
}
export interface SessionOptions {
  model?: string
  fastMode?: boolean
  serviceTier?: string
  effort?: string
}
export function choices(bot: Bot, c: Catalog, session?: SessionOptions) {
  const model = c.models.find((m) => (bot.launch?.model ? m.id === bot.launch.model : m.isDefault))
  const live = c.models.find((m) => m.id === session?.model)
  const tier = live?.serviceTiers?.find(
    (t) => t.value === 'priority' || t.label.toLowerCase() === 'fast'
  )
  const fast = Boolean(tier || live?.supportsFastMode)
  const opts = bot.launch?.options
  const current = {
    agent: bot.agent,
    model: bot.launch?.model ?? 'default',
    effort: opts?.effort ?? 'default',
    fast: !fast
      ? 'n/a'
      : tier
        ? session?.serviceTier === tier.value
          ? 'on'
          : session?.serviceTier === 'default'
            ? 'off'
            : 'default'
        : session?.fastMode === true
          ? 'on'
          : session?.fastMode === false
            ? 'off'
            : 'default'
  }
  return {
    current,
    tier: tier?.value,
    labels: Object.fromEntries(c.models.map((m) => [m.id, m.label || m.id])),
    options: {
      agent: c.agents,
      model: ['default', ...c.models.map((m) => m.id)],
      effort: ['default', ...(model?.efforts?.map((e) => e.value) ?? [])],
      fast: fast ? ['on', 'off'] : []
    }
  }
}
export class Orca {
  run: typeof command
  rpc: typeof local
  constructor(run = command, rpc = local) {
    this.run = run
    this.rpc = rpc
  }
  async bots(signal: AbortSignal): Promise<Bot[]> {
    const [roster, full] = await Promise.all([
      this.run(['bot', 'list'], signal),
      this.rpc('bots.list', {}, signal)
    ])
    return roster.bots.flatMap((entry: Bot) => {
      const b = full.bots.find((item: Bot) => item.id === entry.id && item.name === entry.name)
      if (!b?.folderWorkspaceId) return []
      const { id, name, agent, paused, folderWorkspaceId, launch } = b
      return [{ id, name, agent, paused, folderWorkspaceId, launch }]
    })
  }
  async chats(bot: Bot, signal: AbortSignal): Promise<Chat[]> {
    const { bot: name, chats } = await this.run(['bot', 'chats', '--bot', bot.id], signal)
    if (name !== bot.name) throw Error('target-changed')
    return chats
      .filter((c: Chat) => c.closed === false && typeof c.home === 'boolean')
      .map(({ id, title, home, closed, lastActivityAt }: Chat) => ({
        id,
        title,
        home,
        closed,
        lastActivityAt
      }))
  }
  async catalog(bot: Bot, signal: AbortSignal): Promise<Catalog> {
    const [installed, catalog] = await Promise.all([
      this.run(['agent', 'installed'], signal),
      this.run(['agent', 'models'], signal, 90000)
    ])
    const models = catalog.find((m: { agent: string }) => m.agent === bot.agent)?.models ?? []
    return { agents: installed.agents.map((a: { id: string }) => a.id), models }
  }
  async session(bot: Bot, id: string, s: AbortSignal): Promise<SessionOptions | undefined> {
    const read = await this.read(id, s)
    if (read.agent !== bot.agent) return undefined
    return (await this.options(id, s))?.current
  }
  async set(bot: Bot, field: Field, value: string, signal: AbortSignal, id?: string) {
    const catalog = await this.catalog(bot, signal)
    const current = field === 'fast' && id ? await this.session(bot, id, signal) : undefined
    const choice = choices(bot, catalog, current)
    if (!choice.options[field].includes(value)) throw Error('choice-unavailable')
    if (field === 'fast') {
      if (!id) throw Error('no-chat')
      const page = await this.history(id, signal, 1)
      if (page.working !== false || !page.fence) throw Error('busy')
      const key = choice.tier ? 'serviceTier' : 'fastMode'
      const next = choice.tier ? (value === 'on' ? choice.tier : 'default') : String(value === 'on')
      const result = await this.rpc(
        'agentSession.setOption',
        optionIntent(id, page.fence, key, next),
        signal
      )
      const after = await this.session(bot, id, signal)
      if (
        !result.ok ||
        after?.model !== current?.model ||
        choices(bot, catalog, after).current.fast !== value
      )
        throw Error('readback-failed')
      return bot
    }
    await this.run(['bot', 'set', '--bot', bot.id, '--' + field, value], signal, 90000)
    const saved = (await this.bots(signal)).find((b) => b.id === bot.id)
    if (!saved || choices(saved, catalog).current[field] !== value) throw Error('readback-failed')
    return saved
  }
  async create(bot: Bot, signal: AbortSignal) {
    const options = { ...bot.launch?.options, ...(bot.launch?.model ? { model: bot.launch.model } : {}) }
    const intent = createIntent(bot.folderWorkspaceId, bot.agent, options)
    const result = await this.rpc('agentSession.create', intent, signal)
    const id = intent.envelope.sessionId
    if (!result.ok || result.value?.sessionId !== id) throw Error('create-refused')
    const chat = (await this.chats(bot, signal)).find((c) => c.id === id && !c.home)
    if (!chat) throw Error('create-unverified')
    return chat
  }
  async history(id: string, s: AbortSignal, limit = 100): Promise<Page> {
    const r = await this.rpc('agentSession.history', { sessionId: id, direction: 'tail', limit }, s)
    if (!r.ok || !r.page) throw Error('history-unavailable')
    return r.page
  }
  async options(id: string, s: AbortSignal) {
    return this.rpc('agentSession.options', { sessionId: id }, s)
  }
  async read(
    id: string,
    s: AbortSignal
  ): Promise<{ entries: Entry[]; state?: string; limited: boolean; agent: string }> {
    const r = await this.run(['agent', 'read', 'orca_session_id:' + id, '--limit', '100'], s)
    if (r.kind !== 'chat' || r.orcaSessionId !== id) throw Error('target-changed')
    return r
  }
  async idle(id: string, s: AbortSignal, guard?: (p: Page) => boolean) {
    const [show, page] = await Promise.all([
      this.run(['agent', 'show', 'orca_session_id:' + id], s),
      this.history(id, s, 1)
    ])
    return (
      show.kind === 'chat' &&
      show.orcaSessionId === id &&
      page.working === false &&
      (!guard || guard(page)) &&
      !show.places.some((p: { state?: string }) =>
        ['working', 'blocked', 'waiting'].includes(p.state ?? '')
      )
    )
  }
  async send(id: string, payload: string, s: AbortSignal) {
    const result = await this.run(['agent', 'send', 'orca_session_id:' + id, payload], s)
    const r = result.receipt
    if (result.status !== 'accepted' || r?.kind !== 'chat' || r.orcaSessionId !== id || !r.requestId)
      throw Error('send-refused')
    for (;;) {
      const wait = await this.run(['agent', 'wait', r.requestId, '--timeout', '300'], s, 320000)
      if (wait.requestId !== r.requestId || (wait.orcaSessionId && wait.orcaSessionId !== id))
        throw Error('target-changed')
      if (wait.status === 'timed_out') continue
      if (wait.status !== 'done' || wait.outcome !== 'success') throw Error('turn-failed')
      if (wait.turn !== 'own') throw Error('shared-turn')
      return r.chat as { sessionId: string; operationId: string }
    }
  }
  async ask(id: string, text: string, s: AbortSignal) {
    const payload = text.startsWith('-') ? ' ' + text : text
    const prior = await this.read(id, s)
    const receipt = await this.send(id, payload, s)
    const [reply, page] = await Promise.all([
      this.read(id, s),
      this.history(receipt.sessionId, s).catch(() => undefined)
    ])
    return {
      text: extract(prior.entries, reply.entries, payload, receipt.operationId, page, reply.limited),
      page
    }
  }
  async compact(id: string, s: AbortSignal, guard?: (p: Page) => boolean) {
    const options = await this.options(id, s)
    if (!options.conversationCommands?.includes('compact')) throw Error('compact-unavailable')
    if (!(await this.idle(id, s, guard))) throw Error('busy')
    const r = await this.send(id, '/compact', s)
    const page = await this.history(r.sessionId, s, 20)
    if (
      !page.items.some(
        (i) =>
          i.body.kind === 'turn' &&
          i.body.userItemId === 'orca:' + r.operationId &&
          i.body.outcome === 'success' &&
          (i.body as { turnId?: string }).turnId?.startsWith('compact:')
      )
    )
      throw Error('compact-unverified')
  }
}
