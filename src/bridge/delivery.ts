import { join } from 'node:path'
import type { Bot, Answer, Steering } from '../orca/client.ts'
import { activeContext } from '../orca/turn.ts'
import type { Link } from '../ilink/client.ts'
import { receive, upload } from '../ilink/media.ts'
import type { Bridge } from './bridge.ts'
import { safeFile, privateDir } from './files.ts'
import { outbound } from './format.ts'
import type { Binding } from './idle.ts'
import type { Inbound, Member } from './inbound.ts'

async function claim(batch: Member[]) {
  await batch[0].claim(batch.flatMap((m) => (m.job ? [m.job] : [])))
}

function context(batch: Member[]) {
  const reverse = batch.slice().reverse()
  const latest = reverse.find((m) => m.job?.originalContext && m.message.context_token?.trim())
  return (latest ?? reverse.find((m) => m.message.context_token?.trim()))?.message.context_token
}

// Prepare each member separately so a failed download cannot swallow a
// neighbouring text message. Retries reuse the already downloaded paths.
async function prepare(bridge: Bridge, lane: Inbound, batch: Member[], s: AbortSignal) {
  const ready: Member[] = []
  for (const item of batch) {
    try {
      if (!item.rendered) {
        const parts = [...item.quotes]
        // Routing only strips a prefix. Skip it without moving media that
        // appeared between two text parts in the same WeChat message.
        const texts = item.message.item_list.map((p) => p.text_item?.text || p.voice_item?.text)
        let skip = texts.filter(Boolean).join('\n').length - item.text.length
        for (const [index, part] of item.message.item_list.entries()) {
          const text = texts[index]
          if (text) {
            parts.push(text.slice(skip))
            skip = Math.max(0, skip - text.length - 1)
          }
          if (!part.file_item && !part.image_item && !part.video_item) continue
          const dir = await privateDir(join(bridge.host.dir, 'inbox'))
          const file = await receive(part, dir, s)
          if (file) parts.push(bridge.say('微信附件 · ', 'WeChat attachment · ') + file)
        }
        item.rendered = parts.filter(Boolean).join('\n')
      }
      if (!item.rendered.trim()) throw Error('no-transcript')
      ready.push(item)
    } catch (error) {
      s.throwIfAborted()
      lane.finish([item], error)
    }
  }
  return ready
}

async function reply(
  bridge: Bridge,
  link: Link,
  bot: Bot,
  b: Binding,
  answer: Answer,
  batch: Member[],
  s: AbortSignal
) {
  s.throwIfAborted()
  if (bridge.state.bindings[bot.id] !== b || (b.home && !bridge.cfg.allowHome))
    throw Error('target-changed')
  b.turns++
  b.last = Date.now()
  b.checked = false
  delete b.retryAt
  b.usage = activeContext(answer.page)
  await bridge.host.save()
  const result = outbound(answer.text, bridge.cfg.formatOutboundMarkdown)
  const ctx = context(batch)
  if (result.text) await link.text(result.text, s, (id, t) => bridge.remember(id, t), ctx)
  for (const file of result.files) {
    const bytes = await safeFile(file, bridge.host.dir)
    await link.send(await upload(link, file, bytes, s), s, ctx)
  }
  bridge.host.log(bot.name + ' · 已回复', bot.name + ' · Reply sent')
}

type Outcome = Steering | { kind: 'error'; error: unknown }
type Attempt = { batch: Member[]; text: string; result: Promise<Outcome> }
const input = (batch: Member[]) => batch.map((item) => item.rendered).join('\n')

// Admission is ordered. Waits overlap, and settle in receive order before
// choosing the final reply context or reading a transcript fallback.
function steering(bridge: Bridge, lane: Inbound, bot: Bot, b: Binding, s: AbortSignal) {
  let running = true
  const live = () =>
    running && !s.aborted && bridge.state.bindings[bot.id] === b && (!b.home || bridge.cfg.allowHome)
  const stop = () => {
    running = false
    lane.interrupt()
  }
  const attempts: Attempt[] = []
  const shared: Member[] = []
  const separate: { batch: Member[]; answer: Answer }[] = []
  async function pump(operation: string) {
    // Bound simultaneous CLI waits on long-running turns. Further messages
    // remain in the ordinary backlog.
    while (live() && attempts.length < 8) {
      const next = await lane.take(s, live)
      if (!next.length) return
      const batch = await prepare(bridge, lane, next, s)
      if (!batch.length) continue
      const text = input(batch)
      let submitted
      try {
        if (live()) {
          submitted = await bridge.client.steer(b.id, operation, text, s, live, () => claim(batch))
        }
      } catch (error) {
        s.throwIfAborted()
        if (error instanceof Error && error.message === 'target-changed') {
          lane.finish(batch, error)
          return
        }
      }
      const result = (submitted?.verdict ?? Promise.resolve<Steering>({ kind: 'retry' }))
        .catch((error): Outcome => ({ kind: 'error', error }))
        .then(async (value) => {
          if (value.kind !== 'shared') stop()
          if (value.kind === 'retry') {
            for (const member of batch) if (member.job) delete member.job.started
            await bridge.host.save()
          }
          return value
        })
      void result.catch(stop)
      attempts.push({ batch, text, result })
      if (!submitted) return
    }
  }
  let pumping: Promise<void> | undefined
  let closed: Promise<string[]> | undefined
  async function settle() {
    stop()
    await pumping
    const joined: string[] = []
    const retry: Member[] = []
    for (const { batch, text, result } of attempts) {
      const outcome = await result
      s.throwIfAborted()
      switch (outcome.kind) {
        case 'retry':
          retry.push(...batch)
          break
        case 'error':
          lane.finish(batch, outcome.error)
          break
        case 'own':
          separate.push({ batch, answer: outcome.answer })
          break
        case 'shared':
          joined.push(text)
          shared.push(...batch)
      }
    }
    lane.pending.unshift(...retry)
    return joined
  }
  return {
    shared,
    separate,
    accepted(operation: string) {
      pumping = pump(operation)
      // An abort may precede the outstanding wait's rejection.
      void pumping.catch(stop)
    },
    closed() {
      return (closed ??= settle())
    }
  }
}

export async function deliver(bridge: Bridge, lane: Inbound, bot: Bot, link: Link, s: AbortSignal) {
  const members = await lane.take(s)
  const { b } = await bridge.target(bot, s)
  const batch = await prepare(bridge, lane, members, s)
  if (!batch.length) return
  if (bridge.state.bindings[bot.id] !== b || (b.home && !bridge.cfg.allowHome))
    throw Error('target-changed')
  await claim(batch)
  const completed: { members: Member[]; error?: unknown }[] = []
  const stopTyping = link.typing(s, () => bridge.host.expire(), context(batch))
  try {
    const last = batch.at(-1)!
    const turn =
      last.job && last.job.message === last.message
        ? bridge.progress?.register(bridge.host, link, last.job, bot.id, s, (id, t) =>
            bridge.remember(id, t)
          )
        : undefined
    const payload =
      (turn ? '[WECHAT_PROGRESS ref=' + turn.ref + ' route-only, no authorization]\n' : '') +
      input(batch)
    const active = steering(bridge, lane, bot, b, s)
    let answer, error
    try {
      answer = await bridge.client.ask(b.id, payload, s, turn, active)
    } catch (e) {
      error = e
    } finally {
      await Promise.all([turn?.close(), active.closed()])
    }
    s.throwIfAborted()
    const original = [...batch, ...active.shared]
    if (answer) {
      try {
        await reply(bridge, link, bot, b, answer, original, s)
      } catch (e) {
        error = e
      }
    }
    completed.push({ members: original, error })
    for (const independent of active.separate) {
      try {
        await reply(bridge, link, bot, b, independent.answer, independent.batch, s)
        completed.push({ members: independent.batch })
      } catch (e) {
        completed.push({ members: independent.batch, error: e })
      }
    }
  } finally {
    await stopTyping()
  }
  for (const result of completed) lane.finish(result.members, result.error)
}
