import { command, local, createIntent, optionIntent } from './transport.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { extract, findTurn, replyScope, type Cursor, type Page, type Entry } from './turn.ts'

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
  models?: Model[]
  modelsKnown?: false
  fastModeSupport?: { supported: boolean; reason?: string }
  problem?: 'agent-mismatch' | 'session-unavailable' | 'target-changed'
}
function fastControl(session: SessionOptions | undefined, live: Model | undefined) {
  if (!session) return { issue: 'no-chat' }
  if (session.problem) return { issue: session.problem }
  if (!session.model) return { issue: 'model-unknown' }
  const support = session.fastModeSupport
  if (support?.supported === false && support.reason !== 'model-not-supported')
    return { issue: 'fast-restricted' }
  if (session.modelsKnown === false) return { issue: 'fast-unknown' }
  if (support?.supported === false || live?.supportsFastMode === false)
    return { issue: 'fast-unsupported' }
  const tier = live?.serviceTiers?.find(
    (t) => t.value === 'priority' || t.value.toLowerCase() === 'fast' || t.label.toLowerCase() === 'fast'
  )
  if (tier) return { tier: tier.value }
  if (live?.serviceTiers?.length) return { issue: 'fast-unsupported' }
  if (live?.supportsFastMode) return {}
  return { issue: live?.serviceTiers ? 'fast-unsupported' : 'fast-unknown' }
}
export function choices(bot: Bot, c: Catalog, session?: SessionOptions) {
  // The chat can be pinned to a different account than the bot's launch picker.
  const live = c.models.find((m) => m.id === session?.model)
  const selected = session?.models ? session.models.find((m) => m.id === session.model) : live
  const model = bot.launch?.model
    ? c.models.find((m) => m.id === bot.launch?.model)
    : (c.models.find((m) => m.isDefault) ?? live ?? c.models[0])
  const { tier, issue } = fastControl(session, selected)
  const opts = bot.launch?.options
  const current = {
    agent: bot.agent,
    model: bot.launch?.model ?? 'default',
    effort: opts?.effort ?? 'default',
    fast: issue
      ? 'n/a'
      : tier
        ? session?.serviceTier === tier ||
          (session?.serviceTier === undefined && session?.fastMode === true)
          ? 'on'
          : session?.serviceTier === 'default' || session?.serviceTier === undefined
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
    tier,
    fastIssue: issue,
    labels: Object.fromEntries(c.models.map((m) => [m.id, m.label || m.id])),
    options: {
      agent: c.agents,
      model: ['default', ...c.models.map((m) => m.id)],
      effort: ['default', ...(model?.efforts?.map((e) => e.value) ?? [])],
      fast: issue ? [] : ['on', 'off']
    }
  }
}
interface TurnObserver {
  accepted(operationId: string): void
  close(): Promise<void>
}
export interface RunningTurn {
  accepted(operation: string): void
  closed(): Promise<string[]>
}
export type Answer = { text: string; page: Page | undefined }
export type Steering = { kind: 'retry' | 'shared' } | { kind: 'own'; answer: Answer }
type Receipt = { sessionId: string; operationId: string; requestId: string }
type Completed = Pick<Receipt, 'operationId' | 'sessionId'> & { shared?: boolean }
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
  async session(bot: Bot, id: string, s: AbortSignal): Promise<SessionOptions> {
    // At rest the host reads saved listings. Ask for the chat's own listing,
    // then re-read current so the host resolves the folder default and effective tier.
    for (let attempt = 0; attempt < 2; attempt++) {
      s.throwIfAborted()
      try {
        const read = await this.read(id, s, 1)
        if (read.agent !== bot.agent) return { problem: 'agent-mismatch' }
        const result = await this.options(id, s)
        if (!result?.current) throw Error('session-unavailable')
        const { current, models, modelsKnown, fastModeSupport } = result
        const session: SessionOptions = { ...current, models, modelsKnown, fastModeSupport }
        const selected = session.models?.find((m) => m.id === current.model)
        const missing =
          !current.model || (models && fastControl(session, selected).issue === 'fast-unknown')
        if (attempt || bot.agent !== 'codex' || !missing) return session
        const params = { sessionId: id, agent: bot.agent }
        const listing = await this.rpc('agentSession.modelCatalog', params, s)
        if (listing.listingInProgress && !listing.waitExpired)
          await this.rpc('agentSession.modelCatalog', { ...params, waitForListing: true }, s)
      } catch (error) {
        s.throwIfAborted()
        if (error instanceof Error && error.message === 'target-changed')
          return { problem: 'target-changed' }
        if (attempt) break
        await delay(150, undefined, { signal: s })
      }
    }
    return { problem: 'session-unavailable' }
  }
  async fast(bot: Bot, id: string, signal: AbortSignal) {
    const current = await this.session(bot, id, signal)
    // Older hosts may omit the session inventory entirely.
    const catalog =
      current.models || current.problem ? { models: [], agents: [] } : await this.catalog(bot, signal)
    return { current, choice: choices(bot, catalog, current) }
  }
  async set(bot: Bot, field: Field, value: string, signal: AbortSignal, id?: string) {
    if (field === 'fast') {
      if (!id) throw Error('no-chat')
      const { current, choice } = await this.fast(bot, id, signal)
      if (!choice.options.fast.includes(value)) throw Error(choice.fastIssue ?? 'choice-unavailable')
      const page = await this.history(id, signal, 1)
      if (page.working !== false) throw Error('busy')
      if (!Number.isSafeInteger(page.fence) || page.fence < 0) throw Error('target-changed')
      const key = choice.tier ? 'serviceTier' : 'fastMode'
      const next = choice.tier ? (value === 'on' ? choice.tier : 'default') : String(value === 'on')
      const result = await this.rpc(
        'agentSession.setOption',
        optionIntent(id, page.fence, key, next),
        signal
      )
      const after = await this.fast(bot, id, signal)
      if (
        !result.ok ||
        after.current.model !== current.model ||
        after.choice.tier !== choice.tier ||
        after.choice.current.fast !== value
      )
        throw Error('readback-failed')
      return bot
    }
    const catalog = await this.catalog(bot, signal)
    if (!choices(bot, catalog).options[field].includes(value)) throw Error('choice-unavailable')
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
  async history(id: string, s: AbortSignal, limit = 100, cursor?: Cursor): Promise<Page> {
    const r = await this.rpc(
      'agentSession.history',
      { sessionId: id, ...(cursor ? { direction: 'before', cursor } : { direction: 'tail' }), limit },
      s
    )
    if (!r.ok || !r.page) throw Error('history-unavailable')
    return r.page
  }
  async options(id: string, s: AbortSignal) {
    return this.rpc('agentSession.options', { sessionId: id }, s)
  }
  async read(
    id: string,
    s: AbortSignal,
    limit = 100
  ): Promise<{ entries: Entry[]; state?: string; limited: boolean; agent: string }> {
    const r = await this.run(['agent', 'read', 'orca_session_id:' + id, '--limit', String(limit)], s)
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
  private async submit(id: string, payload: string, s: AbortSignal, now = false): Promise<Receipt> {
    const result = await this.run(
      ['agent', 'send', '--id', 'orca_session_id:' + id, '--text=' + payload, ...(now ? ['--now'] : [])],
      s
    )
    const receipt = result?.receipt
    const chat = receipt?.chat
    if (now && receipt?.orcaSessionId && receipt.orcaSessionId !== id) throw Error('target-changed')
    if (
      result?.status !== 'accepted' ||
      receipt?.kind !== 'chat' ||
      receipt.orcaSessionId !== id ||
      ![receipt.requestId, chat?.sessionId, chat?.operationId].every(
        (v) => typeof v === 'string' && v.trim()
      )
    )
      throw Error(now && result?.status !== 'refused' ? 'reply-unverified' : 'send-refused')
    return {
      requestId: receipt.requestId,
      sessionId: chat.sessionId,
      operationId: chat.operationId
    }
  }
  private async wait(id: string, receipt: Receipt, s: AbortSignal, placed?: () => void) {
    // Cap both elapsed time and the number of timeout verdicts, even on a broken host.
    const deadline = AbortSignal.timeout(2 * 60 * 60 * 1000)
    const live = AbortSignal.any([s, deadline])
    let running = false
    for (let attempts = 0; attempts < (placed ? 25 : 24); attempts++) {
      // A short first wait can prove placement before the turn ends. An
      // accepted receipt alone might still be queued or refused.
      const seconds = placed && !attempts ? '1' : '300'
      const wait = await this.run(
        ['agent', 'wait', receipt.requestId, '--timeout', seconds],
        live,
        320000
      ).catch((e) => {
        if (deadline.aborted && !s.aborted) throw Error('wait-timeout')
        throw e
      })
      if (wait.requestId !== receipt.requestId || (wait.orcaSessionId && wait.orcaSessionId !== id))
        throw Error('target-changed')
      if (wait.status === 'timed_out') {
        if (placed && !running && wait.stage === 'turn_running') {
          running = true
          placed()
        }
        continue
      }
      if (wait.status === 'refused' || wait.status === 'unproven') {
        // Once attributed to a running turn, retry could execute out of order.
        if (running || wait.status === 'unproven') throw Error('reply-unverified')
        return 'retry'
      }
      if (wait.status !== 'done' || wait.outcome !== 'success') throw Error('turn-failed')
      if (wait.turn === 'shared') return 'shared'
      if (wait.turn !== 'own') throw Error('turn-failed')
      return 'own'
    }
    throw Error('wait-timeout')
  }
  async send(
    id: string,
    payload: string,
    s: AbortSignal,
    observer?: TurnObserver,
    running?: RunningTurn
  ): Promise<Completed> {
    const receipt = await this.submit(id, payload, s)
    if (receipt.sessionId !== id && (observer || running)) {
      void observer?.close()
      throw Error('send-refused')
    }
    observer?.accepted(receipt.operationId)
    running?.accepted(receipt.operationId)
    const verdict = await this.wait(id, receipt, s)
    if (verdict === 'retry') throw Error('turn-failed')
    if (verdict === 'shared' && receipt.sessionId !== id) throw Error('target-changed')
    return {
      sessionId: receipt.sessionId,
      operationId: receipt.operationId,
      shared: verdict === 'shared'
    }
  }
  // Later bursts may steer after the host confirms a running turn and
  // another history check still identifies our opener.
  async steer(
    id: string,
    operation: string,
    text: string,
    s: AbortSignal,
    live: () => boolean,
    claim: () => Promise<void> = async () => {}
  ) {
    const prior = await this.read(id, s)
    const page = await this.history(id, s, 1).catch(() => undefined)
    if (
      !live() ||
      !page?.working ||
      page.latestTurn?.turn.userItemId !== 'orca:' + operation ||
      page.latestTurn.turn.state !== 'running'
    )
      return
    await claim()
    if (!live()) return
    const receipt = await this.submit(id, text, s, true)
    if (receipt.sessionId !== id) throw Error('target-changed')
    let release!: (running: boolean) => void
    const placed = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const verdict = this.steeringResult(id, text, prior.entries, receipt, s, () =>
      release(true)
    ).finally(() => release(false))
    return { verdict, placed }
  }
  private async steeringResult(
    id: string,
    text: string,
    prior: Entry[],
    receipt: Receipt,
    s: AbortSignal,
    placed: () => void
  ): Promise<Steering> {
    const kind = await this.wait(id, receipt, s, placed)
    if (kind !== 'own') return { kind }
    return { kind, answer: await this.answer(id, text, prior, receipt, s) }
  }
  private async replyHistory(id: string, op: string, s: AbortSignal, needsOpener: boolean) {
    const page = await this.history(id, s).catch(() => undefined)
    if (!page) return
    let cursor = page.window?.oldest
    // latestTurn can identify the scope without showing the confirmed steers.
    // Read back to the opener so extract can verify every intervening input.
    for (let n = 0; page.hasOlder && cursor && n < 5; n++) {
      const scope = replyScope(page, op)
      if (
        scope &&
        (!needsOpener || page.items.some((row) => row.itemId === 'orca:' + op)) &&
        page.items.some(
          (row) =>
            row.turnScope?.turnItemId === scope &&
            row.body.kind === 'message' &&
            row.body.role === 'assistant'
        )
      )
        break
      const older = await this.history(id, s, 200, cursor).catch(() => undefined)
      if (!older || older.epoch !== page.epoch) break
      page.items = [...older.items, ...page.items]
      const next = older.window?.oldest
      if (!older.hasOlder || !next || next.epoch !== cursor.epoch || next.sequence >= cursor.sequence)
        break
      cursor = next
    }
    return page
  }
  async ask(id: string, text: string, s: AbortSignal, observer?: TurnObserver, running?: RunningTurn) {
    const prior = await this.read(id, s)
    const receipt = await this.send(id, text, s, observer, running)
    void observer?.close()
    const joined = await running?.closed()
    return this.answer(id, text, prior.entries, receipt, s, joined)
  }
  private async answer(
    id: string,
    text: string,
    prior: Entry[],
    receipt: Completed,
    s: AbortSignal,
    joined?: string[]
  ) {
    const [reply, page] = await Promise.all([
      this.read(id, s),
      this.replyHistory(receipt.sessionId, receipt.operationId, s, !!joined?.length)
    ])
    return {
      text: extract(
        prior,
        reply.entries,
        text,
        receipt.operationId,
        page,
        reply.limited,
        joined,
        receipt.shared
      ),
      page
    }
  }
  async compact(id: string, s: AbortSignal, guard?: (p: Page) => boolean) {
    const options = await this.options(id, s)
    if (!options.conversationCommands?.includes('compact')) throw Error('compact-unavailable')
    if (!(await this.idle(id, s, guard))) throw Error('compaction-busy')
    const r = await this.send(id, '/compact', s)
    if (r.shared) throw Error('shared-turn')
    const page = await this.history(r.sessionId, s, 20)
    const turn = findTurn(page, r.operationId)
    if (turn?.body.outcome !== 'success' || !turn.body.turnId?.startsWith('compact:'))
      throw Error('compact-unverified')
  }
}
