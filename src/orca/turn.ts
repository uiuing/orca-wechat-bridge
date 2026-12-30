export interface Entry {
  kind: string
  role?: string
  text?: string
  shortened?: boolean
}
export interface Page {
  working: boolean
  fence: number
  latestTurn?: {
    turn: { contextUsage?: { used?: Usage }; completedAt?: number; state: string; turnId: string }
  }
  items: {
    itemId: string
    turnScope?: { turnItemId?: string }
    body: Entry & { userItemId?: string; outcome?: string; blocks?: { type: string; text?: string }[] }
  }[]
}
interface Usage {
  kind: string
  usedTokens?: number
  usage?: { inputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }
}
export function context(used?: Usage) {
  let tokens = used?.kind === 'report' ? used.usedTokens : undefined
  if (used?.kind === 'estimate' && used.usage) {
    const u = used.usage
    const values = [u.inputTokens, u.cacheReadInputTokens, u.cacheCreationInputTokens]
    if (values.every((n) => Number.isSafeInteger(n) && n >= 0)) tokens = values.reduce((a, b) => a + b)
  }
  return tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0
    ? { tokens, estimated: used?.kind === 'estimate' }
    : null
}
export function activeContext(page?: Page) {
  return context(page?.latestTurn?.turn.contextUsage?.used)
}
function same(a: Entry, b: Entry) {
  return a.kind === b.kind && a.role === b.role && a.text === b.text
}
export function extract(
  before: Entry[],
  after: Entry[],
  payload: string,
  operation: string,
  page?: Page,
  limited = false
) {
  // The journal connects queued messages to a turn even when identical text
  // already appeared or another user sent a message before the post-read.
  if (page) {
    const turn = page.items.find(
      (x) => x.body.kind === 'turn' && x.body.userItemId === 'orca:' + operation
    )
    if (turn) {
      const block = page.items
        .filter((x) => x.turnScope?.turnItemId === turn.itemId && x.body.role === 'assistant')
        .map((x) =>
          x.body.blocks
            ?.filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('')
        )
        .filter(Boolean)
        .at(-1)
      if (block && after.some((e) => e.role === 'assistant' && !e.shortened && e.text === block))
        return block
      if (block && turn.body.outcome === 'success') return block
    }
  }
  let overlap = Math.min(before.length, after.length)
  while (overlap && !before.slice(-overlap).every((e, i) => same(e, after[i]))) overlap--
  if ((before.length && !overlap) || (limited && !overlap)) throw Error('reply-unverified')
  const fresh = after.slice(overlap)
  const anchors = fresh.flatMap((e, i) =>
    e.role === 'user' && e.text === payload && !e.shortened ? [i] : []
  )
  if (anchors.length !== 1) throw Error('reply-unverified')
  const tail = fresh.slice(anchors[0] + 1)
  const next = tail.findIndex((e) => e.role === 'user')
  const turn = next < 0 ? tail : tail.slice(0, next)
  const reply = turn.filter((e) => e.role === 'assistant' && e.text).at(-1)
  if (!reply || reply.shortened || turn.some((e) => e.kind === 'error')) throw Error('reply-unverified')
  return reply.text!
}
