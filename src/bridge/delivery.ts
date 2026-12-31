import { join } from 'node:path'
import type { Bot, Answer, Steering } from '../orca/client.ts'
import { activeContext } from '../orca/turn.ts'
import type { Link } from '../ilink/client.ts'
import { isImage, receive, upload } from '../ilink/media.ts'
import { declaration } from './history.ts'
import type { TurnLabels } from './history-query.ts'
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

function claim(batch: Member[]) {
  const jobs = batch.flatMap((m) => (m.job ? [m.job] : []))
  return batch[0].claim(jobs.length ? jobs : undefined)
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
          bridge.host.log(...describe(failure))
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
  progress?: { files: ReadonlySet<string>; texts: ReadonlySet<string> },
  eligible?: () => { prior: string[]; labels: TurnLabels } | undefined
) {
  s.throwIfAborted()
  if (bridge.state.bindings[bot.id] !== b || (b.home && !bridge.cfg.allowHome)) throw Error('target-changed')
  b.turns++
  b.last = Date.now()
  b.checked = false
  delete b.retryAt
  b.usage = activeContext(answer.page)
  await bridge.host.save()
  const currentScope = bridge.host.history?.scope(bot.id)
  const scope = batch.find((m) => m.historyScope && m.historyScope === currentScope)?.historyScope
  const ids = batch.flatMap((m) => (m.historyId && m.historyScope === scope ? [m.historyId] : []))
  const attribution = eligible?.()
  const allowed = new Set(attribution ? [...ids, ...attribution.prior] : [])
  const { text, answered, covered } = declaration(answer.text, allowed, attribution?.labels)
  const related = [...new Set([...ids, ...answered, ...covered])]
  const history = scope && bridge.host.history?.output(bot.id, scope, 'reply', related)
  const { parts } = outbound(text, bridge.cfg.formatOutboundMarkdown, progress?.files)
  const ctx = context(batch)
  let document = 0
  let previous: string | undefined
  let complete = false
  try {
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
        const send = async () => {
          let receipt: string | undefined
          await link.text(
            part.text,
            s,
            (id, t) => {
              receipt = id
              bridge.remember(id, t)
            },
            ctx
          )
          return receipt
        }
        await (history ? history.send(part.text, send) : send())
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
      const send = () => link.send(media, s, ctx)
      await (history
        ? history.send(
            { type: isImage(file) ? 'image' : media.video_item ? 'video' : 'file', bytes: bytes.length },
            send
          )
        : send())
    }
    complete = true
  } finally {
    // Revoking the grant during a send also invalidates full-ID declarations.
    if (history) history.finish(answered, covered, complete && !!eligible?.())
  }
  if (parts.length) bridge.host.log(bot.name + ' · 已回复', bot.name + ' · Reply sent')
}

type Outcome = Steering | { kind: 'error'; error: unknown }
type Attempt = { batch: Member[]; text: string; result: Promise<Outcome> }
type Label = (id: string) => string | undefined
const input = (batch: Member[], label?: Label) =>
  batch
    .map((item) => {
      const id = item.historyId && label?.(item.historyId)
      return id ? '[WECHAT_MESSAGE id=' + id + ']\n' + item.rendered : item.rendered
    })
    .join('\n')

// Admission is ordered. Waits overlap, and settle in receive order before
// choosing the final reply context or reading a transcript fallback.
function steering(
  bridge: Bridge,
  lane: Inbound,
  bot: Bot,
  b: Binding,
  s: AbortSignal,
  link: Link,
  label?: Label
) {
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
      bridge.host.history?.capture(bot.id, b, link, next)
      const batch = await prepare(bridge, lane, next, s)
      if (!batch.length) continue
      const text = input(batch, label)
      let submitted
      try {
        if (live()) {
          submitted = await bridge.client.steer(b.id, operation, text, s, live, () => claim(batch))
        }
      } catch (error) {
        checkInterruption(s, error)
        if (
          (error instanceof Error && error.message === 'target-changed') ||
          (batch.some((m) => m.job?.started) && !(error instanceof Error && error.message === 'send-refused'))
        ) {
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
            // Withhold it and record one diagnostic for the affected group.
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
  bridge.host.history?.capture(bot.id, b, link, members)
  const batch = await prepare(bridge, lane, members, s)
  if (!batch.length) return
  if (bridge.state.bindings[bot.id] !== b || (b.home && !bridge.cfg.allowHome)) throw Error('target-changed')
  await claim(batch)
  const completed: { members: Member[]; error?: unknown }[] = []
  const stopTyping = link.typing(s, () => bridge.host.expire(), context(batch))
  try {
    const last = batch.at(-1)!
    const turn =
      last.job && last.job.message === last.message
        ? bridge.progress?.register(bridge.host, link, last.job, bot.id, s, (id, t) => bridge.remember(id, t))
        : undefined
    const history = await bridge.host.history?.open(bot.id, b, link, batch, s)
    const payload =
      (turn ? '[WECHAT_PROGRESS ref=' + turn.ref + ' no authorization]\n' : '') +
      (history?.header ?? '') +
      input(batch, history?.label)
    const active = steering(bridge, lane, bot, b, s, link, history?.label)
    const observer = history
      ? {
          accepted(id: string) {
            history.accepted(id)
            turn?.accepted(id)
          },
          async close() {
            await Promise.all([turn?.close(), history.close()])
          }
        }
      : turn
    let answer, error
    try {
      answer = await bridge.client.ask(b.id, payload, s, observer, active)
    } catch (e) {
      checkInterruption(s, e)
      error = e
    } finally {
      await Promise.all([observer?.close(), active.closed()])
    }
    s.throwIfAborted()
    const original = [...batch, ...active.shared]
    if (answer) {
      try {
        const available = active.separate.length ? undefined : lane
        await reply(bridge, link, bot, b, answer, original, s, available, turn, history?.eligible)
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
        const eligible = history && (() => history.eligible(false))
        await reply(bridge, link, bot, b, independent.answer, independent.batch, s, available, undefined, eligible)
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
