import type { Bot } from '../orca/client.ts'
const lower = (s: string) => s.toLowerCase()
export function route(raw: string, bots: Bot[], aliases: Record<string, string>, defaultId: string) {
  const text = raw.trimStart()
  const use = /^\/use\s+/i.exec(text)
  const addressed = text.startsWith('@') || Boolean(use)
  const body = use ? text.slice(use[0].length).trim() : text.slice(1)
  const entries = [
    ...Object.entries(aliases).sort(([a], [b]) => b.length - a.length),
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
  async run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const work = (this.pending.get(key) ?? Promise.resolve()).catch(() => {}).then(job)
    this.pending.set(key, work)
    try {
      return await work
    } finally {
      if (this.pending.get(key) === work) this.pending.delete(key)
    }
  }
}
