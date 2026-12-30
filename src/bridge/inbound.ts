import type { Incoming } from '../ilink/client.ts'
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
    if (++count === maxCount) break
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
    until: count < items.length || count === maxCount || bytes >= maxBytes ? 0 : until
  }
}

// One contiguous run of ordinary messages reserves one slot in the bot FIFO.
// A command or a different destination permanently closes it to new arrivals.
export class Inbound {
  botId: string
  pending: Member[] = []
  private unsettled = new Set<Member>()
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
      this.unsettled.add(item)
      this.pending.push(item)
      this.wake?.()
    })
  }
  seal() {
    this.sealed = true
    this.wake?.()
  }
  interrupt() {
    this.wake?.()
  }
  // The turn may end while waiting for the next quiet window. Leave its
  // unclaimed tail in place for the next ordinary dispatch.
  async take(signal: AbortSignal, steering?: () => boolean) {
    while (true) {
      signal.throwIfAborted()
      if (steering && !steering()) return []
      let ms: number | undefined
      if (this.pending.length) {
        const { count, until } = windowFor(this.pending, !!steering)
        ms = until - Date.now()
        if (this.sealed || ms <= 0) return this.pending.splice(0, count)
      } else if (this.sealed || !steering) return []
      await new Promise<void>((resolve) => {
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
  }
  finish(batch: Member[], error?: unknown) {
    for (const member of batch) {
      this.unsettled.delete(member)
      if (error && member === batch.at(-1)) member.reject(error)
      else member.resolve()
    }
  }
  fail(error: unknown) {
    for (const item of this.unsettled) item.reject(error)
    this.unsettled.clear()
  }
}
