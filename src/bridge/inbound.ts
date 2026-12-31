import { Expired, type Incoming } from '../ilink/client.ts'
import type { State } from './config.ts'

export type Job = State['pending'][number]
export interface Input {
  at: number
  message: Incoming
  text: string
  quotes: string[]
  job?: Job
  claim: (jobs?: Job[]) => Promise<void>
  rendered?: string
}
export type Member = Input & {
  historyId?: string
  historyScope?: string
  boundary?: boolean
  bytes: number
  resolve: () => void
  reject: (error: unknown) => void
}

const maxCount = 16
const maxBytes = 48 * 1024

// Never split a single WeChat message. Include quote expansion in the byte budget.
export function windowFor(items: Member[], steering: boolean) {
  let count = 0,
    bytes = 0
  for (const item of items) {
    if (count && bytes + item.bytes > maxBytes) break
    bytes += item.bytes
    if (++count === maxCount || item.boundary) break
  }
  const last = items[count - 1]
  const mediaOnly =
    !items
      .slice(0, count)
      .some((item) => item.message.item_list.some((p) => p.text_item?.text.trim())) &&
    last.message.item_list.some((p) => p.image_item || p.file_item || p.video_item || p.voice_item)
  const until = Math.min(items[0].at + 2500, last.at + (mediaOnly && !steering ? 800 : 500))
  return {
    count,
    until: last.boundary || count < items.length || count === maxCount || bytes >= maxBytes ? 0 : until
  }
}

export function interrupted(error: unknown) {
  return error instanceof Expired || (error instanceof Error && error.name === 'AbortError')
}

// One slot per bot until a write command or a default bot change closes it.
// Cutting a group preserves the bot's ability to accept later follow-ups.
export class Inbound {
  botId: string
  pending: Member[] = []
  private unsettled = new Set<Member>()
  private latest?: Member
  private wake?: () => void
  private sealed = false
  constructor(botId: string) {
    this.botId = botId
  }
  add(input: Input) {
    return new Promise<void>((resolve, reject) => {
      const bytes =
        Buffer.byteLength(JSON.stringify(input.message)) + Buffer.byteLength(input.quotes.join('\n'))
      const item = { ...input, bytes, resolve, reject }
      this.latest = item
      this.unsettled.add(item)
      this.pending.push(item)
      this.wake?.()
    })
  }
  cut() {
    // The latest group may already be awaiting --now and return to the
    // front on refusal. Its boundary must survive that round trip.
    if (this.latest) this.latest.boundary = true
    this.wake?.()
  }
  seal() {
    this.sealed = true
    this.wake?.()
  }
  interrupt() {
    this.wake?.()
  }
  // Steering has settled by final delivery, so the lane has a single waiter.
  // An arrival ends the pause, never the pending send or its durable claim.
  async pause(ms: number, signal: AbortSignal) {
    signal.throwIfAborted()
    if (!ms || this.sealed || this.pending.length) return
    await this.wait(ms, signal)
    signal.throwIfAborted()
  }
  private wait(ms: number | undefined, signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', wake)
        this.wake = undefined
        resolve()
      }
      const timer = ms === undefined ? undefined : setTimeout(wake, ms)
      signal.addEventListener('abort', wake, { once: true })
      this.wake = wake
    })
  }
  // The turn may end while waiting for the next quiet window. Leave its
  // unclaimed tail in place for the next ordinary dispatch.
  async take(signal: AbortSignal, steering?: () => boolean) {
    while (true) {
      signal.throwIfAborted()
      if (steering && (this.sealed || !steering())) return []
      let ms: number | undefined
      if (this.pending.length) {
        const { count, until } = windowFor(this.pending, !!steering)
        ms = until - Date.now()
        if (this.sealed || ms <= 0) return this.pending.splice(0, count)
      } else if (this.sealed || !steering) return []
      await this.wait(ms, signal)
    }
  }
  finish(batch: Member[], error?: unknown) {
    for (const member of batch) {
      if (!this.unsettled.delete(member)) continue
      if (this.latest === member) this.latest = undefined
      if (error && member === batch.at(-1)) member.reject(error)
      else member.resolve()
    }
  }
  fail(error: unknown, aborted = false) {
    if (!aborted && !interrupted(error)) return this.finish([...this.unsettled], error)
    for (const item of this.unsettled) item.reject(error)
    this.unsettled.clear()
  }
}
