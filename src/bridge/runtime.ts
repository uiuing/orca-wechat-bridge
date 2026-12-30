import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { accepts, Expired, Link, login, type Incoming } from '../ilink/client.ts'
import { qrPng } from '../ilink/qr.ts'
import { Bridge } from './bridge.ts'
import { type State, initial, describe, config, language } from './config.ts'
import { store, privateDir, readJson } from './files.ts'
import { Queue } from './routing.ts'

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
    state.pending.push({ id, message })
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
  }
  get locale() {
    const pref = this.state.config.language
    return language(pref === 'auto' ? this.hostLanguage : pref)
  }
  async init() {
    await privateDir(this.dir)
    this.state = await readJson(this.dir, 'state', initial())
    this.state.config = config(this.state.config)
    this.mode = this.state.expired ? 'expired' : this.state.credentials ? 'paused' : 'offline'
    if (this.state.enabled && this.state.credentials && !this.state.expired) await this.start()
  }
  log(zh: string, en: string) {
    this.state.logs.unshift({ at: Date.now(), zh, en })
    this.state.logs.length = Math.min(40, this.state.logs.length)
    this.change()
  }
  save() {
    return this.writes.run('state', async () => {
      await store(this.dir, 'state', this.state)
      this.change()
    })
  }
  snapshot() {
    const { config, bindings, logs } = this.state
    return {
      config,
      bindings,
      logs: logs.map((l) => ({ at: l.at, text: l[this.locale] })),
      locale: this.locale,
      mode: this.mode,
      qr: this.qr,
      pairHint: this.pairHint,
      verify: Boolean(this.code),
      template: this.bridge.template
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
          await this.start()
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
  async start() {
    const c = this.state.credentials
    if (!c || this.state.expired || this.loop) throw Error('invalid')
    this.state.enabled = true
    this.mode = 'online'
    this.log('微信已启动', 'WeChat started')
    await this.save()
    this.bridge.armAll()
    this.receiver = new AbortController()
    this.delivery = new AbortController()
    this.loop = this.consume(new Link(c), this.receiver.signal, this.delivery.signal)
      .catch((e) => {
        this.log(...describe(e))
        this.state.enabled = false
        this.bridge.clock.stop()
      })
      .finally(() => {
        if (this.mode !== 'expired') this.mode = this.state.credentials ? 'paused' : 'offline'
        this.loop = undefined
        this.change()
      })
  }
  expire() {
    if (this.state.expired) return
    this.state.expired = true
    this.state.enabled = false
    this.mode = 'expired'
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
    if (drain && this.loop) {
      this.mode = 'draining'
      await this.save()
      return
    }
    this.delivery?.abort()
    await this.loop
    this.bridge.clock.stop()
    this.mode = this.state.expired ? 'expired' : this.state.credentials ? 'paused' : 'offline'
    await this.save()
  }
  async logout() {
    await this.stop()
    this.state = initial()
    this.mode = 'offline'
    await this.save()
  }
  async consume(link: Link, receive: AbortSignal, send: AbortSignal) {
    const delivery = this.deliver(link, receive, send)
    const polling = this.poll(link, receive)
    try {
      await Promise.all([delivery, polling])
    } finally {
      this.receiver?.abort()
      this.delivery?.abort()
      this.wake?.()
      await Promise.allSettled([delivery, polling])
    }
  }
  private async deliver(link: Link, receive: AbortSignal, send: AbortSignal) {
    while (!send.aborted) {
      const job = this.state.pending[0]
      if (job) {
        // Claim before effect. After an interrupted send the receipt may already
        // have been admitted. Surface the ambiguity instead of submitting twice.
        if (job.started)
          this.log('中断的消息未重发，请在 Orca 核对。', 'Interrupted message withheld. Check Orca.')
        else {
          job.started = true
          if (job.message.context_token) link.credentials.context = job.message.context_token
          this.log('收到微信消息', 'WeChat message received')
          await this.save()
          try {
            await this.bridge.handle(link, job.message, send)
          } catch (e) {
            if (e instanceof Expired) {
              this.expire()
              return
            }
            if (send.aborted) return
            const pair = describe(e)
            this.log(...pair)
            await link.text(pair[this.locale === 'zh' ? 0 : 1], send).catch((error) => {
              if (error instanceof Expired) this.expire()
            })
          }
        }
        this.state.seen = [...this.state.seen.slice(-1023), job.id]
        this.state.pending.shift()
        if (!this.state.pending.length && !receive.aborted) this.bridge.armAll()
        await this.save()
        continue
      }
      if (receive.aborted) return
      await new Promise<void>((resolve) => {
        this.wake = resolve
      })
      this.wake = undefined
    }
  }
  private async poll(link: Link, receive: AbortSignal) {
    let failures = 0
    while (!receive.aborted) {
      const started = Date.now()
      try {
        const result = await link.updates(this.state.cursor, receive)
        if (receive.aborted) return
        failures = 0
        const prior = this.state.cursor,
          size = this.state.pending.length
        enqueue(this.state, result.msgs ?? [], result.get_updates_buf)
        const added = this.state.pending.length > size
        if (added) this.bridge.clock.stop()
        if (prior !== this.state.cursor || added) await this.save()
        if (added) this.wake?.()
        if (!added && Date.now() - started < 2000) await delay(2000, undefined, { signal: receive })
      } catch (e) {
        if (receive.aborted) return
        if (e instanceof Expired) {
          this.expire()
          return
        }
        if (e instanceof Error && e.name === 'TimeoutError') continue
        if (!failures) this.log('连接中断，正在重试', 'Connection interrupted. Retrying.')
        await delay(Math.min(60000, 3000 * 2 ** Math.min(failures++, 5)), undefined, {
          signal: receive
        }).catch(() => {})
      }
    }
  }
}
