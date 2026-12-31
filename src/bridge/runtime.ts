import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { accepts, Expired, Link, login, type Incoming } from '../ilink/client.ts'
import { qrPng } from '../ilink/qr.ts'
import { Progress } from './progress.ts'
import { listenProgress } from './progress-ipc.ts'
import { listenQuotes } from './standalone-quotes.ts'
import { Bridge } from './bridge.ts'
import { type State, initial, describe, restoreConfig, language } from './config.ts'
import { store, privateDir, readJson } from './files.ts'
import { Queue } from './routing.ts'
import { History, stamp } from './history.ts'
import type { Job } from './inbound.ts'

export function enqueue(state: State, messages: Incoming[], cursor?: string) {
  const c = state.credentials
  if (!c) return
  for (const message of messages) {
    if (!accepts(c, message) || !message.item_list?.length) continue
    const id = String(
      message.message_id ||
        message.client_id ||
        createHash('sha256').update(JSON.stringify(message)).digest('hex')
    )
    if (state.seen.includes(id) || state.pending.some((job) => job.id === id)) continue
    const originalContext = typeof message.context_token === 'string' && !!message.context_token.trim()
    if (originalContext) c.context = message.context_token
    state.pending.push({
      id,
      history: stamp(state, message),
      // A fallback context remains useful for normal replies, never for progress.
      originalContext,
      message: { ...message, context_token: c.context }
    })
  }
  if (cursor !== undefined) state.cursor = cursor
}
export type Mode = 'offline' | 'pairing' | 'online' | 'draining' | 'paused' | 'expired'
export class Runtime {
  state: State = initial()
  dir: string
  hostLanguage = ''
  mode: Mode = 'offline'
  qr = ''
  pairHint = ''
  code?: (s: string) => void
  bridge = new Bridge(this)
  history: History
  writes = new Queue()
  lifecycle = new Queue()
  private pair?: AbortController
  private receiver?: AbortController
  private delivery?: AbortController
  private loop?: Promise<void>
  private wake?: () => void
  change = () => {}
  notify = (_body: string) => {}
  constructor(dir: string) {
    this.dir = dir
    this.history = new History(this)
  }
  get locale() {
    const pref = this.state.config.language
    return language(pref === 'auto' ? this.hostLanguage : pref)
  }
  async init() {
    await privateDir(this.dir)
    const saved = await readJson<Partial<State>>(this.dir, 'state', {})
    this.state = { ...initial(), ...saved, config: restoreConfig(saved.config) }
    // Restore only current binding fields. Obsolete metadata stays out of snapshots and future writes.
    for (const [key, saved] of Object.entries(this.state.bindings)) {
      const { id, title, home, last, turns, compactAt, usage, checked, retryAt } = saved
      this.state.bindings[key] = { id, title, home, last, turns, compactAt, usage, checked, retryAt }
      if (typeof saved.historyId === 'string' && /^[a-f0-9]{32}$/.test(saved.historyId)) {
        this.state.bindings[key].historyId = saved.historyId
        this.state.bindings[key].historyAllowed = saved.historyAllowed === true
      }
    }
    this.history.restore()
    this.mode = this.state.expired ? 'expired' : this.state.credentials ? 'paused' : 'offline'
    if (this.state.enabled && this.state.credentials && !this.state.expired) await this.start(true)
  }
  log(zh: string, en: string) {
    this.state.logs.unshift({ at: Date.now(), zh, en })
    this.state.logs.length = Math.min(40, this.state.logs.length)
    this.change()
  }
  save(claim?: Job[]) {
    return this.writes.run('state', async () => {
      // A concurrent save must never persist an uncommitted claim. Publish
      // started in memory only after the atomic replacement succeeds.
      const snapshot = claim
        ? {
            ...this.state,
            pending: this.state.pending.map((j) => claim.includes(j) ? { ...j, started: true } : j)
          }
        : this.state
      await store(this.dir, 'state', snapshot)
      if (claim) for (const job of claim) job.started = true
      this.change()
    })
  }
  retryDelay(failures: number, signal: AbortSignal) {
    return delay(Math.min(60000, 3000 * 2 ** Math.min(failures, 5)), undefined, { signal })
  }
  snapshot() {
    const { config, bindings, logs } = this.state
    return {
      config,
      bindings,
      settingsRevision: this.bridge.settingsRevision,
      logs: logs.map((l) => ({ at: l.at, text: l[this.locale] })),
      locale: this.locale,
      mode: this.mode,
      historySupported: process.platform !== 'win32',
      qr: this.qr,
      pairHint: this.pairHint,
      verify: Boolean(this.code)
    }
  }
  async pairLogin() {
    if (this.mode === 'online' || this.mode === 'draining' || this.pair) throw Error('invalid')
    this.mode = 'pairing'
    this.qr = ''
    this.pairHint = ''
    const pair = (this.pair = new AbortController())
    const signal = AbortSignal.any([pair.signal, AbortSignal.timeout(300000)])
    void login(
      signal,
      (hint, content) => {
        this.pairHint = hint
        if (content) this.qr = qrPng(content)
        this.change()
      },
      () =>
        new Promise((resolve, reject) => {
          this.code = resolve
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          this.change()
        })
    )
      .then(async (credentials) => {
        signal.throwIfAborted()
        await this.lifecycle.run('actions', async () => {
          signal.throwIfAborted()
          const old = this.state.credentials
          if (old && old.owner !== credentials.owner) throw Error('target-changed')
          this.state = {
            ...initial(),
            config: this.state.config,
            bindings: this.state.bindings,
            credentials
          }
          this.history.reset()
          await this.start()
          this.history.store.sweep()
        })
      })
      .catch((e) => {
        if (!pair.signal.aborted) {
          this.mode = this.state.expired ? 'expired' : this.state.credentials ? 'paused' : 'offline'
          this.log(...describe(e))
          void this.save().catch(() => {})
        }
      })
      .finally(() => {
        if (this.pair === pair) {
          this.pair = undefined
          this.code = undefined
          this.qr = ''
          this.change()
        }
      })
  }
  private closeProgress?: () => Promise<void>
  private disableProgress() {
    this.bridge.progress?.stop()
    this.bridge.progress = undefined
    const close = this.closeProgress
    this.closeProgress = undefined
    return close?.()
  }
  async syncProgress() {
    this.bridge.progress?.recheck()
    const { bots } = this.state.config.progressUpdates
    const signal = this.receiver?.signal
    if (!signal || signal.aborted || !Object.values(bots).some(Boolean)) return this.disableProgress()
    if (this.bridge.progress) return
    const progress = new Progress()
    let unavailable = false
    const failed = () => {
      if (unavailable) return
      unavailable = true
      progress.stop()
      if (this.bridge.progress === progress) {
        this.bridge.progress = undefined
        this.closeProgress = undefined
      }
      this.log(
        '本轮进度通道不可用，仍会发送最终回复。',
        'Turn updates unavailable. Final replies remain enabled.'
      )
    }
    try {
      const close = await listenProgress(
        this.dir,
        (request, signal) => progress.submit(request, signal),
        failed
      )
      if (signal.aborted || unavailable) return close()
      this.closeProgress = close
      this.bridge.progress = progress
    } catch {
      failed()
    }
  }
  async start(restoring = false) {
    const c = this.state.credentials
    if (!c || this.state.expired || this.loop) throw Error('invalid')
    this.state.enabled = true
    try {
      await this.save()
    } catch (error) {
      this.state.enabled = false
      this.mode = 'paused'
      this.log('接收启动失败，请检查存储后重新启动。', 'Could not start reception. Check storage and retry.')
      // Keep the panel available when automatic startup cannot save.
      if (restoring) return
      throw error
    }
    this.bridge.armAll()
    this.receiver = new AbortController()
    this.delivery = new AbortController()
    await this.syncProgress()
    const { signal } = this.receiver
    const state = this.state
    const active = () =>
      !signal.aborted && this.state === state && state.credentials === c && state.enabled && !state.expired
    const quotes = await listenQuotes(this.dir, c, active).catch(() => undefined)
    if (quotes) {
      if (!active()) await quotes.stop()
      else {
        this.bridge.standaloneQuote = quotes.get
        signal.addEventListener('abort', () => {
          this.bridge.standaloneQuote = undefined
          void quotes.stop()
        }, { once: true })
      }
    }
    this.loop = this.consume(new Link(c), this.receiver.signal, this.delivery.signal)
      .catch((e) => {
        this.log(...describe(e))
        this.state.enabled = false
        this.bridge.clock.stop()
      })
      .finally(async () => {
        this.receiver?.abort()
        await this.disableProgress()
        if (this.mode !== 'expired') this.mode = this.state.credentials ? 'paused' : 'offline'
        this.loop = undefined
        this.change()
      })
    this.mode = 'online'
    this.log('微信已启动', 'WeChat started')
  }
  expire() {
    if (this.state.expired) return
    this.state.expired = true
    this.state.enabled = false
    this.mode = 'expired'
    void this.history.revoke()
    void this.disableProgress()
    this.receiver?.abort()
    this.delivery?.abort()
    this.wake?.()
    this.bridge.clock.stop()
    const message = describe(new Expired())
    this.log(...message)
    this.notify(message[this.locale === 'zh' ? 0 : 1])
    void this.save().catch(() => {})
  }
  async stop(drain = false, shutdown = false) {
    this.pair?.abort()
    this.pair = undefined
    this.code = undefined
    this.qr = ''
    if (!shutdown) this.state.enabled = false
    this.receiver?.abort()
    this.wake?.()
    this.bridge.clock.stop()
    const closing = this.disableProgress()
    const historyClosing = this.history.revoke()
    if (!drain) this.delivery?.abort()
    await Promise.all([closing, historyClosing])
    if (drain && this.loop) {
      this.mode = 'draining'
      await this.save()
      return
    }
    await this.loop
    this.bridge.clock.stop()
    this.mode = this.state.expired ? 'expired' : this.state.credentials ? 'paused' : 'offline'
    await this.save()
    if (shutdown) await this.history.close()
    else await this.history.store.flush()
  }
  async logout() {
    await this.stop()
    this.state = initial()
    this.bridge.settingsRevision = {}
    this.mode = 'offline'
    await this.save()
    this.history.store.sweep()
  }
  async consume(link: Link, receive: AbortSignal, send: AbortSignal) {
    const incoming = AbortSignal.any([receive, send])
    const flush = () => this.bridge.flush()
    incoming.addEventListener('abort', flush, { once: true })
    const delivery = this.deliver(link, incoming, send)
    const polling = this.poll(link, incoming).finally(() => this.wake?.())
    try {
      await Promise.all([delivery, polling])
    } finally {
      incoming.removeEventListener('abort', flush)
      this.receiver?.abort()
      void this.disableProgress()
      this.delivery?.abort()
      this.wake?.()
      await Promise.allSettled([delivery, polling])
    }
  }
  private async deliverOne(
    link: Link,
    job: State['pending'][number],
    signal: AbortSignal,
    receive: AbortSignal
  ) {
    const claim = async (jobs = [job]) => {
      signal.throwIfAborted()
      // Claim only after reaching the head of the target bot's queue. A stopped
      // worker can still resume messages that never began dispatch.
      const fresh = jobs.filter((j) => !j.started)
      if (!fresh.length) return
      let failures = 0
      while (true) {
        signal.throwIfAborted()
        try {
          await this.save(fresh)
          break
        } catch {
          if (!failures) this.log('收件认领保存失败，正在重试。', 'Could not save inbox claim. Retrying.')
          await this.retryDelay(failures++, signal)
        }
      }
      if (signal.aborted) {
        for (const j of fresh) delete j.started
        signal.throwIfAborted()
      }
      this.log('收到微信消息', 'WeChat message received')
    }
    if (job.started) {
      this.log('中断的消息未重发，请在 Orca 核对。', 'Interrupted message withheld. Check Orca.')
    } else {
      let commandPending = false
      try {
        await this.bridge.handle(
          link,
          job.message,
          signal,
          claim,
          (botId) => {
            // A later /use or alias edit must not redirect an earlier queued
            // message after a restart. The next state write persists the pin.
            if (job.botId && job.botId !== botId) throw Error('target-changed')
            job.botId = botId
          },
          job,
          receive,
          (pending) => {
            commandPending = pending
          }
        )
      } catch (e) {
        if (e instanceof Expired) {
          this.expire()
          return
        }
        if (signal.aborted) return
        // A transport can abort independently of the worker. Pause the
        // consumer with the uncertain claims intact rather than retrying.
        if (e instanceof Error && e.name === 'AbortError') throw e
        await claim()
        const pair = describe(e)
        this.log(...pair)
        if (commandPending) {
          try {
            await link.text(pair[this.locale === 'zh' ? 0 : 1], signal, undefined, job.message.context_token)
          } catch (error) {
            if (error instanceof Expired) this.expire()
            else if (!signal.aborted) this.log(...describe(error))
          }
        }
      }
    }
    this.state.seen = [...this.state.seen.slice(-1023), job.id]
    this.state.pending = this.state.pending.filter((item) => item.id !== job.id)
    await this.save()
  }
  private async deliver(link: Link, receive: AbortSignal, send: AbortSignal) {
    const active = new Map<string, Promise<void>>()
    let failure: unknown
    try {
      while (!send.aborted) {
        if (failure) throw failure
        for (const job of this.state.pending) {
          if (active.has(job.id)) continue
          const work = this.deliverOne(link, job, send, receive)
            .catch((error) => {
              failure = error
            })
            .finally(() => {
              active.delete(job.id)
              this.wake?.()
            })
          active.set(job.id, work)
        }
        if (receive.aborted && !active.size) return
        await new Promise<void>((resolve) => {
          this.wake = resolve
        })
        this.wake = undefined
      }
    } finally {
      if (failure) this.delivery?.abort()
      await Promise.allSettled(active.values())
    }
  }
  private async poll(link: Link, receive: AbortSignal) {
    let failures = 0
    let unsaved: 'batch' | 'cursor' | undefined
    while (!receive.aborted) {
      const started = Date.now()
      try {
        // Retry the write before using the new cursor. An empty later poll
        // would otherwise leave the original batch asleep until another arrival.
        if (!unsaved) {
          const result = await link.updates(this.state.cursor, receive)
          if (receive.aborted) return
          failures = 0
          const prior = this.state.cursor,
            size = this.state.pending.length
          enqueue(this.state, result.msgs ?? [], result.get_updates_buf)
          if (this.state.pending.length > size) unsaved = 'batch'
          else if (prior !== this.state.cursor) unsaved = 'cursor'
        }
        if (unsaved) await this.save()
        failures = 0
        const added = unsaved === 'batch'
        unsaved = undefined
        if (added) this.wake?.()
        if (!added && Date.now() - started < 2000) await delay(2000, undefined, { signal: receive })
      } catch (e) {
        if (receive.aborted) return
        if (e instanceof Expired) {
          this.expire()
          return
        }
        if (!unsaved && e instanceof Error && e.name === 'TimeoutError') continue
        if (!failures) {
          if (unsaved) this.log('接收状态保存失败，正在重试。', 'Could not save inbox state. Retrying.')
          else this.log('连接中断，正在重试', 'Connection interrupted. Retrying.')
        }
        await this.retryDelay(failures++, receive).catch(() => {})
      }
    }
  }
}
