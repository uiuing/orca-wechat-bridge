import { rmdir, mkdir } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { key, MiB, type HistoryStore, type Row } from './history-store.ts'
import { listenLocal, postLocal } from './progress-ipc.ts'

const reference = /^[a-f0-9]{16}\.[a-f0-9]{32}$/
const identifier = /^[a-f0-9]{32}$/
const shortId = /^[a-f0-9]{12}$/

// Labels are independent of the access reference and exist only for this turn.
export class TurnLabels {
  private byId = new Map<string, string>()
  private byLabel = new Map<string, string>()
  label(id: string) {
    const known = this.byId.get(id)
    if (known) return known
    let label: string
    do label = randomBytes(6).toString('hex')
    while (this.byLabel.has(label))
    this.byId.set(id, label)
    this.byLabel.set(label, id)
    return label
  }
  resolve(value: string) {
    return this.byLabel.get(value) ?? value
  }
  lookup(id: string) {
    return this.byId.get(id)
  }
}
const directory = (ref: string) => join(tmpdir(), 'wxh-' + ref.slice(0, 16))
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1
const maximum = 32768
type Params = Record<string, unknown>
const allowed = ['history', 'list', 'pending', 'get', 'limit', 'cursor', 'offset', 'length', 'query']
export const historyOptions = Object.fromEntries(
  allowed.map((name) => [name, { type: ['list', 'pending'].includes(name) ? 'boolean' : 'string' }])
) as Record<string, { type: 'string' | 'boolean' }>

function reject(): never {
  throw Error('rejected')
}
function integer(raw: unknown, fallback: number, min: number, max: number) {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string' || !/^(0|[1-9]\d{0,7})$/.test(raw)) reject()
  const n = Number(raw)
  return n >= min && n <= max ? n : reject()
}
function parse(args: Params) {
  if (!args || typeof args !== 'object' || Object.keys(args).some((k) => !allowed.includes(k))) reject()
  const { history, list, pending, get, query, cursor, limit, offset, length } = args
  if (
    typeof history !== 'string' ||
    !reference.test(history) ||
    [list, pending, get].filter((v) => v !== undefined).length !== 1
  )
    reject()
  if (get !== undefined) {
    if (
      typeof get !== 'string' ||
      (!identifier.test(get) && !shortId.test(get)) ||
      query !== undefined ||
      cursor !== undefined ||
      limit !== undefined
    )
      reject()
    return {
      history,
      mode: 'get' as const,
      get,
      offset: integer(offset, 0, 0, MiB),
      length: integer(length, 2048, 1, 4096)
    }
  }
  if (
    (list !== true && pending !== true) ||
    offset !== undefined ||
    length !== undefined ||
    (query !== undefined &&
      (list !== true || typeof query !== 'string' || !query.trim() || Buffer.byteLength(query) > 256)) ||
    (cursor !== undefined && (typeof cursor !== 'string' || !identifier.test(cursor)))
  )
    reject()
  return {
    history,
    mode: list ? ('list' as const) : ('pending' as const),
    query: query?.toLowerCase(),
    cursor,
    limit: integer(limit, 10, 1, 30)
  }
}

// This branch has no state directory argument, never opens a state file, and
// cannot submit a message. Session identity is supplied by the launching host.
export async function historyClient(args: Params) {
  const { history } = parse(args)
  const ids = [process.env.ORCA_AGENT_SESSION_ID, process.env.ORCA_SESSION_ID]
    .filter((id) => id !== undefined)
    .map((id) => id.replace(/^orca_session_id:/, ''))
  if (!ids[0]?.trim() || ids.some((id) => id !== ids[0])) reject()
  const result = await postLocal(directory(history), 'h.sock', { args, sessionId: ids[0] })
  if (result === 'closed' || result === 'rejected') return { status: result }
  return JSON.parse(result)
}

function preview(row: Row) {
  const {
    id,
    seq,
    messageAt,
    timeSource,
    kind,
    groupId,
    partIndex,
    attachments,
    codePoints,
    bodyOmitted,
    sendStatus,
    answerStatus,
    replyToIds,
    answeredByIds,
    candidateReplyIds,
    quoteIds
  } = row
  return {
    id,
    seq,
    messageAt,
    timeSource,
    kind,
    groupId,
    partIndex,
    attachments,
    codePoints,
    bodyOmitted,
    sendStatus,
    answerStatus,
    replyToIds,
    answeredByIds,
    candidateReplyIds,
    quoteIds,
    preview: Array.from((row.body ?? '').slice(0, 320))
      .slice(0, 160)
      .join('')
  }
}
type Cursor = { before: number; filter: string }

// Cursors are random handles private to one admission and one filter.
// Segments and lists have independent budgets from the underlying record.
export async function queryHistory(
  store: HistoryStore,
  scope: string,
  args: Params,
  cursors: Map<string, Cursor>,
  valid: (at: number) => boolean,
  observed?: (row: Row) => void,
  labels?: TurnLabels
) {
  const p = parse(args)
  return store.query(scope, async (rows, read) => {
    if (p.mode === 'get') {
      const id = labels?.resolve(p.get) ?? p.get
      if (!identifier.test(id)) return { status: 'unavailable' }
      const row = await read(id)
      if (!row || !valid(row.messageAt) || p.offset > row.codePoints) return { status: 'unavailable' }
      const chars = Array.from(row.body ?? '').slice(p.offset, p.offset + p.length)
      if (!valid(row.messageAt)) return { status: 'unavailable' }
      return {
        status: 'ok',
        id: row.id,
        offset: p.offset,
        text: chars.join(''),
        totalCodePoints: row.codePoints,
        bodyOmitted: row.bodyOmitted,
        nextOffset:
          !row.bodyOmitted && p.offset + chars.length < row.codePoints ? p.offset + chars.length : null
      }
    }
    const filter = JSON.stringify([p.mode, p.query])
    const cursor = p.cursor ? cursors.get(p.cursor) : undefined
    if (p.cursor && (!cursor || cursor.filter !== filter)) return { status: 'rejected' }
    const before = cursor?.before ?? Infinity
    const entries = rows
      .filter((r) => r.seq < before && (p.mode !== 'pending' || r.answerStatus === 'pending'))
      .sort((a, b) => b.seq - a.seq)
    let scanned = 0,
      cost = 0,
      next = before
    const items: ReturnType<typeof preview>[] = []
    for (const entry of entries) {
      if (scanned >= 512 || cost >= 4 * MiB || items.length === p.limit) break
      const row = await read(entry.id)
      if (row && valid(row.messageAt)) {
        cost += Buffer.byteLength(row.body ?? '')
        if (!p.query || row.body?.toLowerCase().includes(p.query)) {
          const item = { ...preview(row), alias: labels?.lookup(row.id) }
          if (bytes([...items, item]) > maximum - 128) break
          items.push(item)
          observed?.(row)
        }
      }
      scanned++
      next = entry.seq
    }
    const nextCursor = scanned < entries.length && scanned > 0 ? key() : null
    if (nextCursor) {
      if (cursors.size >= 64) cursors.delete(cursors.keys().next().value!)
      cursors.set(nextCursor, { before: next, filter })
    }
    return { status: 'ok', items: items.filter((row) => valid(row.messageAt)).reverse(), nextCursor }
  })
}

export async function historyChannel(
  store: HistoryStore,
  scope: string,
  sessionId: string,
  active: () => boolean,
  valid: (at: number) => boolean,
  observed: (row: Row) => void,
  labels: TurnLabels
) {
  const ref = key().slice(0, 16) + '.' + key()
  const dir = directory(ref)
  const cursors = new Map<string, Cursor>()
  let closed = false
  let operation = ''
  const expires = Date.now() + 2 * 60 * 60 * 1000
  const live = () => !closed && !!operation && Date.now() < expires && active()
  await mkdir(dir, { mode: 0o700 })
  try {
    const shutdown = await listenLocal(dir, 'h.sock', async (raw, signal) => {
      const { args, sessionId: id } = raw as { args: Params; sessionId: string }
      if (!live() || id !== sessionId || args?.history !== ref) return 'rejected'
      const reply = await queryHistory(
        store,
        scope,
        args,
        cursors,
        (at) => live() && valid(at) && !signal.aborted,
        observed,
        labels
      )
      if (!live() || signal.aborted || bytes(reply) > maximum) return 'rejected'
      return JSON.stringify(reply)
    })
    const close = async () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      cursors.clear()
      await shutdown()
      await rmdir(dir).catch(() => {})
    }
    const timer = setTimeout(() => void close(), Math.max(0, expires - Date.now())).unref()
    return {
      ref,
      close,
      accepted: (id: string) => {
        if (!operation) operation = id.trim()
      }
    }
  } catch (e) {
    await rmdir(dir).catch(() => {})
    throw e
  }
}
