export interface Entry {
  kind: string
  role?: string
  text?: string
  shortened?: boolean
}
export type Cursor = { epoch: string; sequence: number }
interface TurnRef {
  userItemId?: string
  outcome?: string
  turnId?: string
}
export interface Page {
  hasOlder?: boolean
  window?: { oldest: Cursor | null }
  epoch?: string
  working: boolean
  fence: number
  latestTurn?: {
    itemId?: string
    turn: TurnRef & {
      contextUsage?: { used?: Usage }
      completedAt?: number
      state: string
      turnId: string
    }
  }
  items: {
    itemId: string
    turnScope?: { turnItemId?: string }
    body: Entry & TurnRef & { blocks?: { type: string; text?: string }[] }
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
// latestTurn names the journal key even if the lifecycle row is off-page.
export function findTurn(page: Page, operation: string) {
  const userItemId = 'orca:' + operation
  const row = page.items.find((x) => x.body.kind === 'turn' && x.body.userItemId === userItemId)
  if (row) return row
  const latest = page.latestTurn
  if (latest?.itemId && latest.turn.userItemId === userItemId)
    return { itemId: latest.itemId, body: latest.turn }
}
export function journalAnswer(page: Page, operation: string) {
  const turn = findTurn(page, operation)
  if (!turn) return
  if (turn.body.outcome !== 'success') throw Error('reply-unverified')
  for (let i = page.items.length - 1; i >= 0; i--) {
    const row = page.items[i]
    if (row.turnScope?.turnItemId !== turn.itemId || row.body.kind !== 'message') continue
    // Do not cross a later user insertion to return a pre-steer interim reply.
    if (row.body.role === 'user') return
    if (row.body.role !== 'assistant') continue
    const text = row.body.blocks
      ?.filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
    if (text) return text
  }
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
  limited = false,
  joined: string[] = []
) {
  // The journal connects queued messages to a turn even when identical text
  // already appeared or another user sent a message before the post-read.
  const answer = page && journalAnswer(page, operation)
  if (answer) return answer
  let overlap = Math.min(before.length, after.length)
  while (overlap && !before.slice(-overlap).every((e, i) => same(e, after[i]))) overlap--
  if ((before.length && !overlap) || (limited && !overlap)) throw Error('reply-unverified')
  const fresh = after.slice(overlap)
  const anchors = fresh.flatMap((e, i) =>
    e.kind === 'message' && e.role === 'user' && e.text === payload && !e.shortened ? [i] : []
  )
  if (anchors.length !== 1) throw Error('reply-unverified')
  // Transcript fallback must pass every confirmed steer in order. Never
  // mistake an interim assistant message for the answer before a steer.
  let tail = fresh.slice(anchors[0] + 1)
  for (const text of joined) {
    const index = tail.findIndex((e) => e.kind === 'message' && e.role === 'user')
    if (index < 0 || tail[index].shortened || tail[index].text !== text) throw Error('reply-unverified')
    tail = tail.slice(index + 1)
  }
  const next = tail.findIndex((e) => e.kind === 'message' && e.role === 'user')
  const turn = next < 0 ? tail : tail.slice(0, next)
  const reply = turn.filter((e) => e.kind === 'message' && e.role === 'assistant' && e.text).at(-1)
  if (!reply || reply.shortened || turn.some((e) => e.kind === 'error')) throw Error('reply-unverified')
  return reply.text!
}
