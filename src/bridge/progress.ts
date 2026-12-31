import { createHash, randomBytes } from 'node:crypto'
import { basename, normalize } from 'node:path'
import type { Host } from './bridge.ts'
import { progressEnabled, type State } from './config.ts'
import { safeFile } from './files.ts'
import { Queue } from './routing.ts'
import { accepts, Expired, type Link } from '../ilink/client.ts'
import { isImage, LIMIT, upload } from '../ilink/media.ts'
import type { ProgressStatus } from './progress-ipc.ts'

type Job = State['pending'][number]
type Update = { ref: string; sessionId: string; event: string; text?: string; file?: string }
type Event = { digest: string; state: 'accepted' | 'sent' | 'unknown' }
type Item = { event: Event; text: string; file?: string; bytes?: Buffer }

function valid(data: unknown): data is Update {
  if (!data || typeof data !== 'object') return false
  const { ref, sessionId, event, text, file } = data as Update
  return (
    Object.keys(data).every((key) => ['ref', 'sessionId', 'event', 'text', 'file'].includes(key)) &&
    typeof ref === 'string' &&
    /^[A-Za-z0-9_-]{32}$/.test(ref) &&
    typeof sessionId === 'string' &&
    !!sessionId.trim() &&
    typeof event === 'string' &&
    /^[A-Za-z0-9][\w.-]{0,63}$/.test(event) &&
    (text === undefined ||
      (typeof text === 'string' && !!text.trim() && Array.from(text).length <= 600)) &&
    (file === undefined || (typeof file === 'string' && !!file)) &&
    (!text || !file || isImage(file)) &&
    !!(text || file)
  )
}

// One instance per listening generation. Jobs are durably claimed before register()
// and never replayed, including after a crash. References and digests stay in memory.
export class Progress {
  private turns = new Map<
    string,
    {
      jobId: string
      active: () => boolean
      submit: (request: Update, disconnect?: AbortSignal) => Promise<ProgressStatus>
      close: () => Promise<void>
    }
  >()
  private claimed = new WeakSet<Job>()
  private validation = new Queue()
  private stopped = false

  async submit(data: unknown, disconnect?: AbortSignal): Promise<ProgressStatus> {
    if (!valid(data)) return 'rejected'
    const turn = this.turns.get(data.ref)
    if (!turn?.active()) {
      void turn?.close()
      return 'closed'
    }
    return turn.submit(data, disconnect)
  }
  recheck() {
    for (const turn of this.turns.values()) if (!turn.active()) void turn.close()
  }
  stop() {
    this.stopped = true
    this.recheck()
  }

  register(
    host: Host,
    link: Link,
    job: Job,
    botId: string,
    signal: AbortSignal,
    remember: (id: string, text: string) => void
  ) {
    const { state, dir } = host
    const binding = state.bindings[botId]
    const sessionId = binding?.id
    const pairing = link.credentials
    const { owner, bot, token } = pairing
    const context = job.message.context_token
    const jobId = job.id
    const historyScope = job.history?.generation === state.retention?.generation && job.history
      ? host.history?.scope(botId) : undefined
    if (
      this.claimed.has(job) ||
      !job.originalContext ||
      typeof context !== 'string' ||
      !context.trim() ||
      !sessionId ||
      !jobId ||
      !token ||
      !bot ||
      !accepts(pairing, job.message) ||
      [...this.turns.values()].some((turn) => turn.jobId === jobId)
    )
      return

    const expires = Date.now() + 2 * 60 * 60 * 1000
    const abort = new AbortController()
    let closed = false
    // A successful send may finish during the final reply grace period.
    // Quote caching can outlive admission, but never the original pairing.
    const samePairing = () =>
      host.state === state &&
      state.credentials === pairing &&
      link.credentials === pairing &&
      pairing.owner === owner &&
      pairing.bot === bot &&
      pairing.token === token
    const active = () =>
      !closed &&
      !this.stopped &&
      !abort.signal.aborted &&
      !signal.aborted &&
      Date.now() < expires &&
      samePairing() &&
      state.enabled &&
      !state.expired &&
      state.bindings[botId] === binding &&
      binding.id === sessionId &&
      (!binding.home || state.config.allowHome) &&
      progressEnabled(state.config, botId) &&
      job.started === true &&
      job.botId === botId &&
      job.id === jobId &&
      state.pending.includes(job) &&
      job.message.context_token === context
    if (!active()) return

    this.claimed.add(job)
    const ref = randomBytes(16).toString('hex')
    const events = new Map<string, Event>()
    // Reserve the path just before sending, including an uncertain send.
    // A queued event or an interrupted upload must not hide a final file.
    const files = new Set<string>()
    const texts = new Set<string>()
    const pending: Item[] = []
    let operationId: string | undefined
    let uploading = false
    let running: Promise<void> | undefined
    let bytesHeld = 0
    let closing: Promise<void> | undefined

    const send = async ({ text, file, bytes, event }: Item) => {
      const history = historyScope && host.history?.output(botId, historyScope, 'progress', [])
      try {
        if (text && active()) {
          const transmit = () => link.text(
            text,
            abort.signal,
            (id, part) => {
              if (!abort.signal.aborted && !signal.aborted && samePairing()) remember(id, part)
            },
            context
          )
          await (history ? history.send(text, transmit) : transmit())
          texts.add(text)
          if (active()) link.refreshTyping()
        }
        if (file && bytes && active() && !files.has(normalize(file))) {
          uploading = true
          const media = await upload(link, file, bytes, abort.signal)
          uploading = false
          if (!active()) return
          files.add(normalize(file))
          const transmit = () => link.send(media, abort.signal, context)
          await (history ? history.send({ type: isImage(file) ? 'image' : media.video_item ? 'video' : 'file',
            bytes: bytes.length }, transmit) : transmit())
          if (active()) link.refreshTyping()
        }
        event.state = 'sent'
      } catch (e) {
        event.state = 'unknown'
        if (active()) {
          if (e instanceof Expired) host.expire()
          else host.log('进度发送未确认，已跳过重试。', 'Update unconfirmed. No retry.')
        }
      } finally {
        uploading = false
        bytesHeld -= bytes?.length ?? 0
      }
    }
    const pump = () => {
      if (running || !operationId || !active()) return
      const item = pending.shift()
      if (!item) return
      running = send(item).finally(() => {
        running = undefined
        pump()
      })
    }
    const submit = async (request: Update, disconnect?: AbortSignal): Promise<ProgressStatus> => {
      if (request.sessionId !== sessionId) return 'rejected'
      // Serialize file admission, never delivery, so concurrent senders cannot
      // race the reservation or queue unbounded file buffers.
      return this.validation.run(ref, async (): Promise<ProgressStatus> => {
        if (disconnect?.aborted || !active()) return 'closed'
        const { file, event } = request
        const prior = events.get(event)
        if (!prior && events.size >= 64) return 'rejected'
        const text = request.text?.trim() ?? ''
        const bytes = file ? await safeFile(file, dir).catch(() => null) : undefined
        if (disconnect?.aborted || !active()) return 'closed'
        if (bytes === null) return 'rejected'
        const hash = createHash('sha256').update(JSON.stringify([text, file ? basename(file) : '']))
        if (bytes) hash.update(bytes)
        const digest = hash.digest('hex')
        if (prior) return prior.digest === digest ? 'duplicate' : 'conflict'
        if (bytesHeld + (bytes?.length ?? 0) > LIMIT) return 'rejected'
        const entry: Event = { digest, state: 'accepted' }
        events.set(event, entry)
        bytesHeld += bytes?.length ?? 0
        pending.push({ event: entry, text, file, bytes })
        pump()
        return 'accepted'
      })
    }
    const revoke = () => {
      void close()
    }
    const expiry = setTimeout(revoke, expires - Date.now()).unref()
    const close = () => {
      if (closed) return closing ?? Promise.resolve()
      const cancelled = !active()
      closed = true
      clearTimeout(expiry)
      signal.removeEventListener('abort', revoke)
      this.turns.delete(ref)
      pending.length = 0
      // Only an actual WeChat delivery merits a grace period. Upload preparation
      // cannot lead to another send once this turn has closed.
      if (cancelled || uploading) abort.abort()
      // A cancelled transport may never settle. Never start a later part or
      // retry an ambiguous send, and bound the wait before the final answer.
      const inflight = running
      if (!inflight) return Promise.resolve()
      closing = new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          abort.abort()
          resolve()
        }, 1200)
        void inflight.finally(() => {
          clearTimeout(timeout)
          resolve()
        })
      })
      return closing
    }
    this.turns.set(ref, { jobId, active, submit, close })
    signal.addEventListener('abort', revoke, { once: true })
    return {
      ref,
      files,
      texts,
      accepted(id: string) {
        if (operationId || !id.trim() || !active()) return
        operationId = id
        pump()
      },
      close
    }
  }
}
