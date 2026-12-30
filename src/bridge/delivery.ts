import { join } from 'node:path'
import type { Bot, Answer, Steering } from '../orca/client.ts'
import { activeContext } from '../orca/turn.ts'
import type { Link } from '../ilink/client.ts'
import { receive, upload } from '../ilink/media.ts'
import type { Bridge } from './bridge.ts'
import { safeFile, privateDir } from './files.ts'
import { outbound } from './format.ts'
import { pauseMs } from './replies.ts'
import type { Binding } from './idle.ts'
import { describe } from './config.ts'
import { interrupted, type Inbound, type Member } from './inbound.ts'

function checkInterruption(s: AbortSignal, error: unknown) {
  s.throwIfAborted()
  if (interrupted(error)) throw error
}

async function claim(batch: Member[], link: Link, s: AbortSignal) {
  const jobs = batch.flatMap((m) => (m.job ? [m.job] : []))
  await batch[0].claim(jobs.length ? jobs : undefined)
  for (const item of batch) {
    if (!item.warning) continue
    try {
      await link.text(item.warning, s, undefined, item.message.context_token)
    } catch (error) {
      checkInterruption(s, error)
    }
    delete item.warning
  }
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
        let failure: unknown
        for (const [index, part] of item.message.item_list.entries()) {
          const text = texts[index]
          if (text) {
            parts.push(text.slice(skip))
            skip = Math.max(0, skip - text.length - 1)
          }
          if (!part.file_item && !part.image_item && !part.video_item) continue
          const dir = await privateDir(join(bridge.host.dir, 'inbox'))
          try {
            const file = await receive(part, dir, s)
            if (file) parts.push(bridge.say('微信附件 · ', 'WeChat attachment · ') + file)
          } catch (error) {
            checkInterruption(s, error)
            failure ??= error
          }
        }
        item.rendered = parts.filter(Boolean).join('\n')
        if (failure) {
          if (!parts.slice(item.quotes.length).join('').trim()) throw failure
          item.warning = bridge.say(...describe(failure))
        }
      }
      if (!item.rendered.trim()) throw Error('no-transcript')
      ready.push(item)
    } catch (error) {
      checkInterruption(s, error)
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
  s: AbortSignal,
  lane?: Inbound,
  progress?: { files: ReadonlySet<string>; texts: ReadonlySet<string> }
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
  const { parts } = outbound(answer.text, bridge.cfg.formatOutboundMarkdown, progress?.files)
  const ctx = context(batch)
  let document = 0
  let previous: string | undefined
  for (const [index, part] of parts.entries()) {
    s.throwIfAborted()
    if ('text' in part) {
      if (!index && progress?.texts.has(part.text.trim())) continue
      if (lane && previous && !part.continued) {
        const ms = pauseMs(input(batch), previous, part.text)
        if (ms) await lane.pause(ms, s)
        s.throwIfAborted()
        if (bridge.state.bindings[bot.id] !== b || (b.home && !bridge.cfg.allowHome))
          throw Error('target-changed')
      }
      await link.text(part.text, s, (id, t) => bridge.remember(id, t), ctx)
      previous = part.text
      continue
    }
    previous = undefined
    // An indivisible token over the wire limit comes only from this
    // answer's text. Paths supplied by the agent always pass safeFile.
    const file = 'file' in part ? part.file : 'reply-' + ++document + '.txt'
    const bytes = 'file' in part ? await safeFile(file, bridge.host.dir) : Buffer.from(part.document)
    const media = await upload(link, file, bytes, s)
    s.throwIfAborted()
    await link.send(media, s, ctx)
  }
  bridge.host.log(bot.name + ' · 已回复', bot.name + ' · Reply sent')
}

type Outcome = Steering | { kind: 'error'; error: unknown }
type Attempt = { batch: Member[]; text: string; result: Promise<Outcome> }
const input = (batch: Member[]) => batch.map((item) => item.rendered).join('\n')

// Admission is ordered. Waits overlap, and settle in receive order before
// choosing the final reply context or reading a transcript fallback.
function steering(bridge: Bridge, lane: Inbound, bot: Bot, b: Binding, link: Link, s: AbortSignal) {
  let running = true
  const live = () =>
    running && !s.aborted && bridge.state.bindings[bot.id] === b && (!b.home || bridge.cfg.allowHome)
  const stop = () => {
    running = false
    lane.interrupt()
  }
  const attempts: Attempt[] = []
  const shared: Member[] = []
  const separate: { batch: Member[]; answer?: Answer; error?: unknown }[] = []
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
          submitted = await bridge.client.steer(b.id, operation, text, s, live, () =>
            claim(batch, link, s)
          )
        }
      } catch (error) {
        checkInterruption(s, error)
        if (error instanceof Error && error.message === 'target-changed') {
          lane.finish(batch, error)
          return
        }
        bridge.host.log(
          '插话提交失败，已转入下一批。',
          'Could not submit the follow-up. Queued for the next turn.'
        )
      }
      const result = (submitted?.verdict ?? Promise.resolve<Steering>({ kind: 'retry' }))
        .then(async (value) => {
          if (value.kind !== 'shared') stop()
          if (value.kind === 'retry') {
            let changed = false
            for (const { job } of batch) {
              if (!job?.started) continue
              delete job.started
              changed = true
            }
            if (changed) {
              try {
                await bridge.host.save()
              } catch {
                // Keep the in-memory queue. The next state write includes it.
                bridge.host.log('暂时无法保存插话排队状态。', 'Could not save the queued follow-up.')
              }
            }
          }
          return value
        })
        .catch((error): Outcome => {
          stop()
          return { kind: 'error', error }
        })
      attempts.push({ batch, text, result })
      if (!submitted || !(await submitted.placed)) return
    }
  }
  let pumping: Promise<void> | undefined
  let closed: Promise<string[]> | undefined
  async function settle() {
    stop()
    await pumping
    const joined: string[] = []
    const retry: Member[] = []
    // Wait verdicts identify own/shared, but do not name a shared turn.
    // After an ownership change a later join cannot be attributed safely.
    let opener = true
    for (const { batch, text, result } of attempts) {
      const outcome = await result
      s.throwIfAborted()
      if (outcome.kind !== 'shared') opener = false
      switch (outcome.kind) {
        case 'retry':
          retry.push(...batch)
          break
        case 'error':
          checkInterruption(s, outcome.error)
          separate.push({ batch, error: outcome.error })
          break
        case 'own':
          separate.push({ batch, answer: outcome.answer })
          break
        case 'shared':
          if (opener) {
            joined.push(text)
            shared.push(...batch)
          } else {
            // The independent answer could itself be an interim transcript.
            // Withhold it and give one notice after the opener's reply.
            const prior = separate.at(-1)
            if (prior) {
              prior.batch.push(...batch)
              delete prior.answer
              prior.error = Error('shared-turn')
            } else separate.push({ batch, error: Error('shared-turn') })
          }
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

export async function deliver(
  bridge: Bridge,
  lane: Inbound,
  bot: Bot,
  link: Link,
  s: AbortSignal,
  members: Member[]
) {
  const { b } = await bridge.target(bot, s)
  const batch = await prepare(bridge, lane, members, s)
  if (!batch.length) return
  if (bridge.state.bindings[bot.id] !== b || (b.home && !bridge.cfg.allowHome))
    throw Error('target-changed')
  await claim(batch, link, s)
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
    const active = steering(bridge, lane, bot, b, link, s)
    let answer, error
    try {
      answer = await bridge.client.ask(b.id, payload, s, turn, active)
    } catch (e) {
      checkInterruption(s, e)
      error = e
    } finally {
      await Promise.all([turn?.close(), active.closed()])
    }
    s.throwIfAborted()
    const original = [...batch, ...active.shared]
    if (answer) {
      try {
        const available = active.separate.length ? undefined : lane
        await reply(bridge, link, bot, b, answer, original, s, available, turn)
      } catch (e) {
        checkInterruption(s, e)
        error = e
      }
    }
    completed.push({ members: original, error })
    for (const independent of active.separate) {
      if (!independent.answer) {
        completed.push({ members: independent.batch, error: independent.error })
        continue
      }
      try {
        const available = independent === active.separate.at(-1) ? lane : undefined
        await reply(bridge, link, bot, b, independent.answer, independent.batch, s, available)
        completed.push({ members: independent.batch })
      } catch (e) {
        checkInterruption(s, e)
        completed.push({ members: independent.batch, error: e })
      }
    }
  } finally {
    await stopTyping()
  }
  s.throwIfAborted()
  for (const result of completed) lane.finish(result.members, result.error)
}
