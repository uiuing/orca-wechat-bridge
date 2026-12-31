import { constants } from 'node:fs'
import { lstat, open, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { privateDir } from './files.ts'
import { Queue } from './routing.ts'

export const MiB = 1024 * 1024
const shardLimit = 8 * MiB
const segment = 256 * 1024
const directory = /^[a-f0-9]{32}$/
const filename = /^\d{4}-\d{2}-\d{2}\.[a-f0-9]{16}\.jsonl$/
const temporary = /^[a-f0-9]{32}\.tmp$/
export const key = () => randomBytes(16).toString('hex')
export type Attachment = { type: 'image' | 'video' | 'file' | 'voice'; bytes?: number }
export type Row = {
  id: string
  seq: number
  messageAt: number
  timeSource: 'server' | 'received' | 'local'
  kind: 'incoming' | 'reply' | 'progress'
  sendStatus: 'received' | 'queued_local' | 'accepted_by_api' | 'failed' | 'unknown'
  answerStatus?: 'pending' | 'covered' | 'answered'
  replyToIds?: string[]
  answeredByIds?: string[]
  candidateReplyIds?: string[]
  quoteIds?: string[]
  groupId?: string
  partIndex?: number
  attachments?: Attachment[]
  body?: string
  bodyOmitted?: 'oversize'
  codePoints: number
  sourceId?: string
}
type Index = Pick<Row, 'id' | 'seq' | 'messageAt' | 'answerStatus' | 'sendStatus' | 'kind'> & {
  checkReply: boolean
}
type Shard = { path: string; scope: string; size: number; rows: Index[]; corrupt?: boolean }
type Policy = { scopes: Set<string>; floor: number }
const index = ({ id, seq, messageAt, answerStatus, sendStatus, kind, candidateReplyIds }: Row): Index => ({
  id,
  seq,
  messageAt,
  answerStatus,
  sendStatus,
  kind,
  checkReply: !!candidateReplyIds?.length
})
function day(at: number) {
  return new Date(at).toISOString().slice(0, 10)
}
function disposable(shard: Shard, { scopes, floor }: Policy) {
  if (!scopes.has(shard.scope)) return true
  // A damaged active shard is unreadable. Keep it until its entire UTC day is out of range.
  if (shard.corrupt) return basename(shard.path).slice(0, 10) < day(floor)
  return !shard.rows.some((row) => row.messageAt > floor)
}
function validMetadata(row: Row) {
  if (
    !['server', 'received', 'local'].includes(row.timeSource) ||
    !['received', 'queued_local', 'accepted_by_api', 'failed', 'unknown'].includes(row.sendStatus) ||
    !Number.isSafeInteger(row.codePoints) ||
    row.codePoints < 0 ||
    row.codePoints > MiB ||
    (row.bodyOmitted !== undefined && row.bodyOmitted !== 'oversize') ||
    (row.answerStatus !== undefined && !['pending', 'covered', 'answered'].includes(row.answerStatus)) ||
    (row.groupId !== undefined && (typeof row.groupId !== 'string' || !directory.test(row.groupId))) ||
    (row.partIndex !== undefined && !Number.isSafeInteger(row.partIndex))
  )
    return false
  for (const ids of [row.replyToIds, row.answeredByIds, row.quoteIds, row.candidateReplyIds]) {
    if (
      ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length > 256 ||
        ids.some((id) => typeof id !== 'string' || !directory.test(id)))
    )
      return false
  }
  return (
    row.attachments === undefined ||
    (Array.isArray(row.attachments) &&
      row.attachments.length <= 32 &&
      row.attachments.every(
        (item) =>
          item &&
          ['image', 'video', 'file', 'voice'].includes(item.type) &&
          (item.bytes === undefined || Number.isSafeInteger(item.bytes)) &&
          Object.keys(item).every((name) => name === 'type' || name === 'bytes')
      ))
  )
}
async function fileInfo(path: string) {
  const st = await lstat(path)
  if (!st.isFile() || st.nlink !== 1 || (process.getuid && (st.uid !== process.getuid() || st.mode & 0o077)))
    throw Error('unsafe-directory')
  return st
}
async function directoryEntries(path: string) {
  const exists = await lstat(path).catch((e) => {
    if (e.code === 'ENOENT') return undefined
    throw e
  })
  return exists ? readdir(await privateDir(path)) : []
}

// Disk work is serialized independently of state saves and per-bot delivery.
// The resident index contains no message text. At most one normal small
// segment is rewritten per update, even on a busy day.
export class HistoryStore {
  private root: string
  private policy: () => Policy
  private warn: () => void
  private queue = new Queue()
  private shards = new Map<string, Shard>()
  private bytes = 0
  private loaded = false
  private timer?: ReturnType<typeof setTimeout>
  private closed = false
  private queued = 0
  private budget: number
  constructor(dir: string, policy: () => Policy, warn: () => void, budget = 64 * MiB) {
    this.root = join(dir, 'history')
    this.policy = policy
    this.warn = warn
    this.budget = budget
  }
  private async folder(scope: string, create = false) {
    const parts = scope.split('/')
    if (parts.length !== 2 || !parts.every((x) => directory.test(x))) throw Error('invalid')
    let path = this.root
    for (const part of ['', ...parts]) {
      path = join(path, part)
      if (!create) await lstat(path)
      await privateDir(path)
    }
    return path
  }
  private async read(shard: Shard) {
    try {
      return await this.readChecked(shard)
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof Error && error.message === 'invalid')) {
        shard.corrupt = true
        shard.rows = []
      }
      throw error
    }
  }
  private async readChecked(shard: Shard) {
    await this.folder(shard.scope)
    const info = await fileInfo(shard.path)
    if (info.size > shardLimit || info.size !== shard.size) throw Error('invalid')
    const file = await open(shard.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const actual = await file.stat()
      if (actual.ino !== info.ino || actual.dev !== info.dev || actual.size !== info.size)
        throw Error('invalid')
      const text = await file.readFile('utf8')
      if (!text.endsWith('\n')) throw Error('invalid')
      return text
        .slice(0, -1)
        .split('\n')
        .map((line) => {
          const row: Row = JSON.parse(line)
          if (
            typeof row.id !== 'string' ||
            !directory.test(row.id) ||
            !Number.isSafeInteger(row.seq) ||
            !Number.isSafeInteger(row.messageAt) ||
            !basename(shard.path).startsWith(day(row.messageAt) + '.') ||
            (row.body !== undefined && (typeof row.body !== 'string' || Buffer.byteLength(row.body) > MiB)) ||
            !['reply', 'progress', 'incoming'].includes(row.kind) ||
            !validMetadata(row)
          )
            throw Error('invalid')
          return row
        })
    } finally {
      await file.close()
    }
  }
  private async load() {
    if (this.loaded) return
    this.shards.clear()
    this.bytes = 0
    const pairs = await directoryEntries(this.root)
    for (const pair of pairs.filter((p) => directory.test(p))) {
      const path = await privateDir(join(this.root, pair))
      for (const binding of (await readdir(path)).filter((b) => directory.test(b))) {
        const scope = pair + '/' + binding
        const folder = await this.folder(scope)
        for (const name of await readdir(folder)) {
          const path = join(folder, name)
          if (temporary.test(name)) {
            await fileInfo(path)
            await unlink(path)
          }
          if (!filename.test(name)) continue
          const { size } = await fileInfo(path)
          const shard: Shard = { scope, path, size, rows: [] }
          this.bytes += size
          this.shards.set(path, shard)
          if (!this.policy().scopes.has(scope)) continue
          try {
            shard.rows = (await this.read(shard)).map(index)
          } catch (error) {
            // Isolate damaged data from results and keep counting its bytes.
            if (!shard.corrupt) throw error
            this.warn()
          }
        }
      }
    }
    this.loaded = true
  }
  private async replace(shard: Shard, rows: Row[]) {
    const folder = await this.folder(shard.scope, !!rows.length)
    if (this.shards.has(shard.path)) await fileInfo(shard.path)
    if (!rows.length) {
      await unlink(shard.path)
      this.shards.delete(shard.path)
      this.bytes -= shard.size
      await rmdir(folder).catch(() => {})
      await rmdir(join(this.root, shard.scope.split('/')[0])).catch(() => {})
      return
    }
    const text = rows.map((row) => JSON.stringify(row) + '\n').join('')
    const size = Buffer.byteLength(text)
    if (size > shardLimit || this.bytes + size - shard.size > this.budget) throw Error('capacity')
    const temp = join(folder, key() + '.tmp')
    try {
      await writeFile(temp, text, { mode: 0o600, flag: 'wx' })
      await rename(temp, shard.path)
    } finally {
      await unlink(temp).catch(() => {})
    }
    this.bytes += size - shard.size
    this.shards.set(shard.path, { ...shard, rows: rows.map(index), size })
  }
  private schedule(ms: number) {
    if (this.closed) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.sweep(), ms).unref()
  }
  // Delete up to four whole shards or compact a single boundary shard.
  private async sweepBatch() {
    const policy = this.policy()
    const keep = (row: Pick<Index, 'messageAt'>) => row.messageAt > policy.floor
    let touched = 0
    for (const shard of this.shards.values()) {
      if (disposable(shard, policy)) {
        await this.replace(shard, [])
        if (++touched >= 4) break
      } else if (shard.rows.some((r) => !keep(r))) {
        await this.replace(shard, (await this.read(shard)).filter(keep))
        touched++
        break
      }
    }
    if (touched || this.shards.size || policy.scopes.size) this.schedule(touched ? 50 : 60000)
  }
  private submit(work: () => Promise<void>, cost = 0) {
    if (this.closed) return
    if (this.queued + cost > 8 * MiB) return this.warn()
    this.queued += cost
    void this.queue.run('io', async () => {
      try {
        await this.load()
        await work()
      } catch {
        this.warn()
        this.schedule(60000)
      } finally {
        this.queued -= cost
      }
    })
  }
  sweep() {
    this.submit(() => this.sweepBatch())
  }
  flush() {
    return this.queue.run('io', async () => {})
  }
  async close() {
    this.closed = true
    clearTimeout(this.timer)
    await this.flush()
  }
  pending(scope: string, before: number) {
    return this.queue.run('io', async () => {
      await this.load()
      const { floor, scopes } = this.policy()
      if (!scopes.has(scope)) return []
      return [...this.shards.values()]
        .filter((s) => s.scope === scope && !s.corrupt)
        .flatMap((s) => s.rows)
        .filter((r) => r.messageAt > floor && r.seq < before && r.answerStatus === 'pending')
        .sort((a, b) => a.seq - b.seq)
        .slice(-8)
    })
  }
  private active(scope: string, row: Pick<Row, 'messageAt'>) {
    const { scopes, floor } = this.policy()
    return scopes.has(scope) && row.messageAt > floor
  }
  private find(scope: string, id: string) {
    for (const shard of this.shards.values())
      if (shard.scope === scope && shard.rows.some((row) => row.id === id)) return shard
  }
  private async reserve(extra: number, at: number) {
    while (this.bytes + extra > this.budget) {
      // Retired shards count toward the budget but have no row index after restart.
      const policy = this.policy()
      const shards = [...this.shards.values()]
      const retired = shards.find((shard) => disposable(shard, policy))
      if (retired) {
        await this.replace(retired, [])
        await new Promise<void>((resolve) => setImmediate(resolve))
        continue
      }
      const oldest = shards
        .flatMap((shard) => shard.rows.map((r) => ({ shard, at: r.messageAt, seq: r.seq, id: r.id })))
        .sort((a, b) => a.at - b.at || a.seq - b.seq)
      const first = oldest[0]
      if (!first || first.at > at) throw Error('capacity')
      const rows = await this.read(first.shard)
      const drop = new Set<string>()
      let needed = this.bytes + extra - this.budget
      for (const item of oldest) {
        if (item.shard !== first.shard || item.at > at || needed <= 0) break
        const row = rows.find((r) => r.id === item.id)!
        needed -= Buffer.byteLength(JSON.stringify(row)) + 1
        drop.add(row.id)
      }
      await this.replace(
        first.shard,
        rows.filter((row) => !drop.has(row.id))
      )
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  add(scope: string, row: Row) {
    if (!this.active(scope, row)) return
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1
    if (bytes > this.budget || bytes > shardLimit) return this.warn()
    this.submit(async () => {
      if (!this.active(scope, row) || this.find(scope, row.id)) return
      await this.sweepBatch()
      await this.reserve(bytes, row.messageAt)
      const date = day(row.messageAt)
      const dir = await this.folder(scope, true)
      const shard = [...this.shards.values()]
        .reverse()
        .find(
          (s) =>
            s.scope === scope &&
            !s.corrupt &&
            s.size + bytes <= segment &&
            s.path.startsWith(join(dir, date + '.'))
        )
      const rows = shard
        ? await this.read(shard).catch((error) => {
            if (!shard.corrupt) throw error
            this.warn()
            return []
          })
        : []
      if (!this.active(scope, row)) return
      await this.replace(
        shard && !shard.corrupt
          ? shard
          : {
              path: join(dir, date + '.' + key().slice(0, 16) + '.jsonl'),
              size: 0,
              scope,
              rows: []
            },
        [...rows, row]
      )
    }, bytes)
  }
  update(
    scope: string,
    id: string,
    fields: Partial<
      Pick<Row, 'sendStatus' | 'sourceId' | 'answerStatus' | 'answeredByIds' | 'candidateReplyIds'>
    >
  ) {
    this.submit(async () => {
      const shard = this.find(scope, id)
      if (!shard) return
      const rows = await this.read(shard)
      const row = rows.find((r) => r.id === id)!
      if (!this.active(scope, row)) return
      const before = Buffer.byteLength(JSON.stringify(row))
      Object.assign(row, fields)
      await this.reserve(Buffer.byteLength(JSON.stringify(row)) - before, Date.now())
      const current = this.shards.get(shard.path)
      if (!current?.rows.some((item) => item.id === id) || !this.active(scope, row)) return
      const keep = new Set(current.rows.map((item) => item.id))
      await this.replace(current, current === shard ? rows : rows.filter((item) => keep.has(item.id)))
    }, 512)
  }
  // Queries run on the same lane as replacements. No file offsets or file
  // names cross the interface. Never hold an open descriptor across pages.
  async query<T>(
    scope: string,
    inspect: (rows: Index[], read: (id: string) => Promise<Row | undefined>) => Promise<T>
  ) {
    return this.queue
      .run('io', async () => {
        await this.load()
        const { scopes, floor } = this.policy()
        if (!scopes.has(scope)) throw Error('closed')
        const locations = new Map<string, Shard>()
        const rows: Index[] = []
        for (const shard of this.shards.values()) {
          if (shard.scope !== scope || shard.corrupt) continue
          for (const row of shard.rows) {
            if (row.messageAt <= floor) continue
            locations.set(row.id, shard)
            rows.push(row)
          }
        }
        let last: Shard | undefined,
          cached: Row[] = []
        return inspect(rows, async (id) => {
          const shard = locations.get(id)
          if (!shard) return
          if (last !== shard) {
            cached = await this.read(shard)
            last = shard
          }
          const item = cached.find((r) => r.id === id)
          return item && this.active(scope, item) ? item : undefined
        })
      })
      .catch((error) => {
        if (error?.message !== 'closed') this.warn()
        throw error
      })
  }
}
