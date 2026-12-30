import type { Bot } from '../orca/client.ts'
const lower = (s: string) => s.toLowerCase()
export function route(
  raw: string,
  bots: Bot[],
  aliases: Record<string, string>,
  defaultId: string,
  allowUse = true
) {
  const text = raw.trimStart()
  if (allowUse && /^\/use\s*$/i.test(text)) throw Error('use-name')
  const use = allowUse && /^\/use\s+/i.exec(text)
  const addressed = text.startsWith('@') || Boolean(use)
  const body = use ? text.slice(use[0].length).trim() : text.slice(1)
  const entries = [
    ...Object.entries(aliases)
      .filter(([, target]) => bots.some((b) => !b.paused && lower(b.name) === lower(target)))
      .sort(([a], [b]) => b.length - a.length),
    ...bots.map((b) => [b.name, b.name]).sort(([a], [b]) => b.length - a.length)
  ]
  const hit = addressed
    ? entries.find(
        ([name]) =>
          lower(body.slice(0, name.length)) === lower(name) &&
          (use ? name.length === body.length : /^(?:\s|$)/.test(body.slice(name.length)))
      )
    : undefined
  const bot = addressed
    ? bots.find((b) => hit && lower(b.name) === lower(hit[1]))
    : bots.find((b) => b.id === defaultId)
  if (!bot || bot.paused) throw Error('no-bot')
  return {
    bot,
    text: use ? '/use' : hit ? body.slice(hit[0].length).trimStart() : raw,
    use: Boolean(use)
  }
}
export class Queue {
  pending = new Map<string, Promise<unknown>>()
  async run<T>(key: string, job: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    const prior = this.pending.get(key)
    let onAbort: (() => void) | undefined
    const work = (prior ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        if (onAbort) signal?.removeEventListener('abort', onAbort)
        signal?.throwIfAborted()
        return job()
      })
      .finally(() => {
        if (this.pending.get(key) === work) this.pending.delete(key)
      })
    this.pending.set(key, work)
    if (!prior || !signal) return work
    // A cancelled waiter can leave immediately, but its place stays reserved
    // until the preceding work settles. Later jobs cannot jump the queue.
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    return Promise.race([work, cancelled])
  }
}
