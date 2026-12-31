import { createHash } from 'node:crypto'
import { accepts, Expired, type Incoming, type Link } from '../ilink/client.ts'
import { linesOf } from '../ilink/text.ts'
import type { Host } from './bridge.ts'
import type { Binding } from './idle.ts'
import type { State } from './config.ts'
import type { Job, Member } from './inbound.ts'
import { HistoryStore, key, MiB, type Attachment, type Row } from './history-store.ts'
import { historyChannel, TurnLabels } from './history-query.ts'

const day = 86400000
const opaque = /^[a-f0-9]{32}$/
const digest = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
function pairing(state: State, generation: string) {
  const c = state.credentials
  return c?.owner && c.bot ? digest(generation, c.owner, c.bot) : ''
}
function next(state: State) {
  const r = state.retention!
  return (r.seq = Math.max(r.seq + 1, Date.now() * 1000))
}
export function stamp(state: State, message: Incoming): Job['history'] {
  const r = state.retention
  if (!r || !state.config.retentionDays || pairing(state, r.generation) !== r.pairing) return
  const now = Date.now()
  const raw = message.create_time_ms
  const at = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw)) ? Number(raw) : 0
  const server = Number.isSafeInteger(at) && at >= 1e12 && at <= now
  return {
    generation: r.generation,
    seq: next(state),
    messageAt: server ? at : now,
    timeSource: server ? 'server' : 'received'
  }
}
function attachments(message: Incoming) {
  const items: Attachment[] = []
  for (const p of message.item_list) {
    const type = p.image_item
      ? 'image'
      : p.video_item
        ? 'video'
        : p.file_item
          ? 'file'
          : p.voice_item
            ? 'voice'
            : undefined
    if (!type) continue
    const n = Number(p.image_item?.mid_size ?? p.video_item?.video_size ?? p.file_item?.len)
    items.push({ type, bytes: Number.isSafeInteger(n) && n > 0 ? n : undefined })
    if (items.length === 32) break
  }
  return items
}
function content(
  text: string,
  host: Host,
  context?: string
): Pick<Row, 'body' | 'codePoints' | 'bodyOmitted'> {
  if (Buffer.byteLength(text) > MiB) return { bodyOmitted: 'oversize', codePoints: 0 }
  const c = host.state.credentials
  let body = text.replace(/\[WECHAT_(?:HISTORY|PROGRESS|FILE)[^\]\n]*\]/g, '[redacted]')
  for (const value of [host.dir, c?.token, c?.context, context])
    if (value) body = body.replaceAll(value, '[redacted]')
  if (Buffer.byteLength(body) > MiB) return { bodyOmitted: 'oversize', codePoints: 0 }
  return { body, codePoints: Array.from(body).length }
}

export function declaration(text: string, allowed: Set<string>, labels?: TurnLabels) {
  const lines = linesOf(text.replaceAll('\r\n', '\n').trimEnd())
  const controls = lines.filter((l) => !l.literal && /^\s*\[WECHAT_ANSWERED\b/.test(l.value))
  if (!controls.length) return { text, answered: [], covered: [] }
  const metadata = new Set(controls)
  const cleaned = lines
    .filter((line) => !metadata.has(line))
    .map((l) => l.value)
    .join('\n')
  const invalid = { text: cleaned, answered: [] as string[], covered: [] as string[] }
  if (controls.length !== 1 || controls[0] !== lines.at(-1)) return invalid
  const match = controls[0].value
    .trim()
    .match(/^\[WECHAT_ANSWERED(?: ids=([a-f0-9,]+))?(?: covered=([a-f0-9,]+))?\]$/)
  if (!match) return invalid
  const resolve = (id: string) => labels?.resolve(id) ?? id
  const answered = match[1]?.split(',').map(resolve) ?? []
  const covered = match[2]?.split(',').map(resolve) ?? []
  const ids = [...answered, ...covered]
  if (
    ids.length > 256 ||
    ids.length !== new Set(ids).size ||
    ids.some((id) => !opaque.test(id) || !allowed.has(id))
  )
    return invalid
  return { text: cleaned, answered, covered }
}

export class History {
  host: Host
  store: HistoryStore
  private lastWarning = -Infinity
  private turns = new Map<() => Promise<void>, string>()
  private permissions = new WeakMap<Binding, symbol>()
  private granting = new WeakSet<Binding>()
  private changing = false
  private committed?: { floor: number; scopes: Set<string> }
  constructor(host: Host) {
    this.host = host
    this.store = new HistoryStore(
      host.dir,
      () => this.committed ?? this.policy(),
      () => this.warn()
    )
  }
  private policy() {
    return {
      floor: this.floor(),
      scopes: new Set(
        Object.keys(this.host.state.bindings)
          .map((id) => this.scope(id))
          .filter(Boolean)
      )
    }
  }
  warn() {
    if (Date.now() - this.lastWarning < 60000) return
    this.lastWarning = Date.now()
    this.host.log(
      '消息记录暂不可用或不完整，请检查磁盘和权限。收发不受影响。',
      'History unavailable or incomplete. Check space and permissions. Messaging continues.'
    )
  }
  floor() {
    const { retention, config } = this.host.state
    return retention && config.retentionDays
      ? Math.max(retention.floor, Date.now() - config.retentionDays * day)
      : Infinity
  }
  scope(id: string) {
    const state = this.host.state,
      r = state.retention,
      b = state.bindings[id]
    if (
      !r ||
      !state.config.retentionDays ||
      !b?.historyId ||
      !r.pairing ||
      pairing(state, r.generation) !== r.pairing ||
      (b.home && !state.config.allowHome)
    )
      return ''
    return r.pairing + '/' + digest(id, b.id, b.historyId)
  }
  restore() {
    const state = this.host.state,
      r = state.retention
    if (
      !r ||
      !opaque.test(r.generation) ||
      !opaque.test(r.pairing) ||
      !Number.isSafeInteger(r.floor) ||
      !Number.isSafeInteger(r.seq) ||
      !state.config.retentionDays ||
      pairing(state, r.generation) !== r.pairing
    )
      this.reset()
    this.store.sweep()
  }
  reset() {
    const state = this.host.state
    delete state.retention
    state.config.retentionDays = 0
    for (const b of Object.values(state.bindings)) {
      delete b.historyId
      delete b.historyAllowed
    }
    void this.revoke()
  }
  bind(b: Binding) {
    if (this.host.state.retention) b.historyId = key()
    delete b.historyAllowed
  }
  async access(bot: string, b: Binding, allowed: boolean) {
    this.permissions.set(b, Symbol())
    if (!allowed) {
      b.historyAllowed = false
      await this.revoke(bot)
    }
    if (this.host.state.bindings[bot] !== b) throw Error('target-changed')
    this.granting.add(b)
    b.historyAllowed = allowed
    try {
      await this.host.save()
    } catch (error) {
      b.historyAllowed = false
      throw error
    } finally {
      this.granting.delete(b)
    }
  }
  async configure(days: number) {
    const state = this.host.state
    const old = state.config.retentionDays
    if (old === days) return
    if (days && (!state.credentials?.owner || !state.credentials.bot || state.expired)) throw Error('invalid')
    const original = state.retention && { ...state.retention }
    const bindings = new Map(
      Object.values(state.bindings).map((b) => [
        b,
        {
          historyId: b.historyId,
          historyAllowed: b.historyAllowed
        }
      ])
    )
    this.committed = this.policy()
    this.changing = true
    try {
      const now = Date.now()
      if (!days) this.reset()
      else if (!state.retention || !old) {
        const generation = key()
        state.retention = { generation, pairing: pairing(state, generation), floor: now - 1, seq: 0 }
        for (const b of Object.values(state.bindings)) this.bind(b)
      } else {
        // Never resurrect expired rows by increasing a period before the sweeper runs.
        state.retention.floor = Math.max(state.retention.floor, now - Math.min(old, days) * day)
      }
      state.config.retentionDays = days
      await this.host.save()
    } catch (e) {
      // The disk queue must not purge data under a policy that failed to save.
      if (original && state.retention) original.seq = Math.max(original.seq, state.retention.seq)
      state.retention = original
      state.config.retentionDays = old
      for (const b of Object.values(state.bindings)) {
        const saved = bindings.get(b)
        if (saved) Object.assign(b, saved)
        else if (!old) delete b.historyId
      }
      throw e
    } finally {
      this.changing = false
      this.committed = undefined
    }
    this.store.sweep()
  }
  async revoke(bot?: string) {
    await Promise.all([...this.turns].filter(([, id]) => !bot || bot === id).map(([close]) => close()))
  }
  async close() {
    await this.revoke()
    await this.store.close()
  }
  capture(bot: string, binding: Binding, link: Link, members: Member[]) {
    const state = this.host.state,
      r = state.retention,
      scope = this.scope(bot)
    if (
      !scope ||
      !r ||
      this.changing ||
      state.bindings[bot] !== binding ||
      state.credentials !== link.credentials
    )
      return
    for (const item of members) {
      const job = item.job,
        h = job?.history
      if (
        !h ||
        !job ||
        job.botId !== bot ||
        job.message !== item.message ||
        h.generation !== r.generation ||
        h.messageAt <= this.floor() ||
        !accepts(link.credentials, job.message)
      )
        continue
      const id = digest(scope, job.id)
      item.historyId = id
      item.historyScope = scope
      const quoteIds = job.message.item_list
        .flatMap((part) => {
          const source = part.ref_msg?.svr_id ?? part.ref_msg?.message_item?.msg_id
          return source ? [digest(scope, String(source))] : []
        })
        .slice(0, 32)
      const original = job.message.item_list
        .map((part) => part.text_item?.text || part.voice_item?.text)
        .filter(Boolean)
        .join('\n')
      this.store.add(scope, {
        id,
        seq: h.seq,
        messageAt: h.messageAt,
        timeSource: h.timeSource,
        sourceId: /^[\w:.-]{1,128}$/.test(job.id) ? job.id : undefined,
        kind: 'incoming',
        sendStatus: 'received',
        answerStatus: 'pending',
        quoteIds,
        attachments: attachments(job.message),
        ...content(original, this.host, job.message.context_token)
      })
    }
  }
  async open(bot: string, binding: Binding, link: Link, members: Member[], signal: AbortSignal) {
    const state = this.host.state,
      scope = this.scope(bot),
      job = members.at(-1)?.job
    const auth = this.permissions.get(binding)
    const c = state.credentials
    if (
      !scope ||
      !binding.historyAllowed ||
      this.granting.has(binding) ||
      !job ||
      !c ||
      !members.every((m) => m.historyScope === scope)
    )
      return
    const token = c.token,
      session = binding.id
    let revoked = false
    const active = () =>
      !revoked &&
      !this.changing &&
      !signal.aborted &&
      state === this.host.state &&
      state.enabled &&
      !state.expired &&
      state.credentials === c &&
      c === link.credentials &&
      token === c.token &&
      !!token &&
      binding === state.bindings[bot] &&
      binding.id === session &&
      binding.historyAllowed === true &&
      this.permissions.get(binding) === auth &&
      this.scope(bot) === scope &&
      job.started === true &&
      job.botId === bot &&
      state.pending.includes(job)
    if (!active()) return
    const observed = new Map<string, number>()
    const remember = (row: Row) => {
      if (row.answerStatus === 'pending' && observed.size < 96 && row.seq < members[0].job!.history!.seq)
        observed.set(row.id, row.messageAt)
    }
    const valid = (at: number) => at > this.floor()
    try {
      const previous = await this.store.pending(scope, members[0].job!.history!.seq)
      if (!active()) return
      const labels = new TurnLabels()
      const socket = await historyChannel(this.store, scope, session, active, valid, remember, labels)
      const close = async () => {
        revoked = true
        this.turns.delete(close)
        signal.removeEventListener('abort', onAbort)
        await socket.close()
      }
      const onAbort = () => void close()
      this.turns.set(close, bot)
      signal.addEventListener('abort', onAbort, { once: true })
      if (!active()) {
        await close()
        return
      }
      // Send only identifiers, never unsolicited historical bodies. A
      // candidate reply signals uncertainty; inspect it before answering.
      const pending: string[] = [], checkReply: string[] = []
      for (const row of previous) {
        if (!valid(row.messageAt)) continue
        observed.set(row.id, row.messageAt)
        const group = row.checkReply ? checkReply : pending
        group.push(labels.label(row.id))
      }
      const header =
        '[WECHAT_HISTORY ref=' + socket.ref +
        (pending.length ? ' pending=' + pending.join(',') : '') +
        (checkReply.length ? ' checkReply=' + checkReply.join(',') : '') +
        ' read-only]\n'
      return {
        ref: socket.ref,
        header,
        label: (id: string) => active() ? labels.label(id) : undefined,
        close,
        accepted: socket.accepted,
        eligible: (includePrior = true) =>
          this.scope(bot) === scope && binding.historyAllowed && this.permissions.get(binding) === auth
            ? {
                labels,
                prior: includePrior ? [...observed].filter(([, at]) => valid(at)).map(([id]) => id) : []
              }
            : undefined
      }
    } catch {
      this.warn()
    }
  }
  // The scope captured at admission prevents late completions from crossing
  // an account, binding or off/on transition.
  output(bot: string, scope: string, kind: 'reply' | 'progress', related: string[]) {
    const state = this.host.state
    const live = () => !!scope && !this.changing && state === this.host.state && this.scope(bot) === scope
    if (!live()) return
    const groupId = key(),
      sent: string[] = []
    let failed = false
    const store = this.store
    const host = this.host
    return {
      async send<T>(payload: string | Attachment, send: () => Promise<T>) {
        if (!live()) return send()
        const id = key()
        const row: Row = {
          id,
          groupId,
          partIndex: sent.length,
          seq: next(state),
          messageAt: Date.now(),
          timeSource: 'local',
          kind,
          sendStatus: 'queued_local',
          replyToIds: related,
          ...(typeof payload === 'string'
            ? content(payload, host)
            : { attachments: [payload], codePoints: 0 })
        }
        store.add(scope, row)
        sent.push(id)
        try {
          const result = await send()
          if (live())
            store.update(scope, id, {
              sendStatus: 'accepted_by_api',
              sourceId: typeof result === 'string' && /^[\w.-]{1,128}$/.test(result) ? result : undefined
            })
          return result
        } catch (error) {
          failed = true
          const definite =
            error instanceof Expired || (error instanceof Error && /^iLink 错误 /.test(error.message))
          if (live()) store.update(scope, id, { sendStatus: definite ? 'failed' : 'unknown' })
          throw error
        }
      },
      finish(answered: string[], covered: string[], complete: boolean) {
        if (!live() || !sent.length || kind !== 'reply') return
        for (const id of related) {
          const status = answered.includes(id) ? 'answered' : covered.includes(id) ? 'covered' : undefined
          store.update(
            scope,
            id,
            status && complete && !failed
              ? { answerStatus: status, answeredByIds: sent.slice(0, 128), candidateReplyIds: undefined }
              : { candidateReplyIds: sent.slice(0, 128) }
          )
        }
      }
    }
  }
}
