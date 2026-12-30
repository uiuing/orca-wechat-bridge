import type { activeContext } from '../orca/turn.ts'
export const idleDefaults = { enabled: false, minContextTokens: 250000, idleMinutes: 60 }
export interface Binding {
  id: string
  title: string
  home: boolean
  last: number
  turns: number
  count: number
  compactAt: number
  promptHash: string
  usage: ReturnType<typeof activeContext>
  checked?: boolean
  retryAt?: number
}
export function fresh(id: string, title: string, home = false): Binding {
  return {
    id,
    title,
    home,
    last: Date.now(),
    turns: 0,
    count: 0,
    compactAt: 0,
    promptHash: '',
    usage: null
  }
}
export function deadline(b: Binding, c: typeof idleDefaults) {
  return c.enabled && b.turns && !b.checked
    ? Math.max(b.retryAt ?? 0, b.last + c.idleMinutes * 60000 + 1)
    : Infinity
}
export function due(b: Binding, c: typeof idleDefaults, now: number) {
  return (
    c.enabled &&
    b.turns > 0 &&
    b.last > b.compactAt &&
    now - b.last > c.idleMinutes * 60000 &&
    (b.usage?.tokens ?? 0) > c.minContextTokens
  )
}
export class IdleTimers {
  timers = new Map<string, { timer: ReturnType<typeof setTimeout>; controller: AbortController }>()
  clear(key: string) {
    const prev = this.timers.get(key)
    if (prev) {
      clearTimeout(prev.timer)
      prev.controller.abort()
      this.timers.delete(key)
    }
  }
  stop() {
    for (const key of this.timers.keys()) this.clear(key)
  }
  arm(key: string, at: number, callback: (s: AbortSignal) => Promise<void>) {
    this.clear(key)
    if (!Number.isFinite(at)) return
    const controller = new AbortController()
    const timer = setTimeout(
      () => {
        if (!controller.signal.aborted)
          void callback(controller.signal).finally(() => {
            if (this.timers.get(key)?.controller === controller) this.timers.delete(key)
          })
      },
      Math.max(1, Math.min(2147483647, at - Date.now()))
    )
    this.timers.set(key, { timer, controller })
  }
}
