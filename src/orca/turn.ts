export interface Entry {
  kind: string
  role?: string
  text?: string
  shortened?: boolean
  from?: { kind?: string }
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
function internal(entry: Entry) {
  if (entry.shortened || !entry.text) return false
  if (entry.from?.kind === 'user' || entry.from?.kind === 'human') return false
  const text = entry.text
  if (/^\[Orca event: [^\]\r\n]+\](?:\r?\n|$)/.test(text)) return true
  return (
    /^──── From: [^\r\n]+ ────\r?\n/.test(text) &&
    /(?:^|\n)\[Agent mail(?:[. :][^\r\n]*)?\](?:\r?\n|$)/.test(text)
  )
}

// User rows (including internal mail) invalidate any preceding interim text.
// Only a plain owned transcript can use a later desktop turn as its boundary.
function finalAfter(entries: Entry[], joined: string[], allowNext = false) {
  let index = 0
  let reply: Entry | undefined
  for (const entry of entries) {
    if (entry.kind === 'error') throw Error('reply-unverified')
    if (entry.kind !== 'message') continue
    if (entry.role === 'assistant') reply = entry
    if (entry.role !== 'user') continue
    if (index < joined.length && !entry.shortened && entry.text === joined[index]) index++
    else if (!internal(entry)) {
      if (index < joined.length) throw Error('reply-unverified')
      if (allowNext && reply) break
      throw Error('shared-turn')
    }
    allowNext = false
    reply = undefined
  }
  if (index !== joined.length || !reply?.text?.trim() || reply.shortened || reply.text.trim() === 'NO_REPLY')
    throw Error('reply-unverified')
  return reply.text
}

// A folded send can have its own message key but share another opener's turn.
export function replyScope(page: Page, operation: string) {
  const turn = findTurn(page, operation)
  if (turn) return turn.itemId
  return page.items.find((row) => row.itemId === 'orca:' + operation)?.turnScope?.turnItemId
}

function journalAnswer(page: Page, operation: string, payload: string, joined: string[]) {
  const id = 'orca:' + operation
  const scope = replyScope(page, operation)
  if (!scope) return
  const lifecycle =
    page.items.find((row) => row.itemId === scope && row.body.kind === 'turn')?.body ??
    (page.latestTurn?.itemId === scope ? page.latestTurn.turn : undefined)
  if (lifecycle && lifecycle.outcome !== 'success') throw Error('reply-unverified')
  const rows = page.items.filter((row) => row.turnScope?.turnItemId === scope && row.body.kind === 'message')
  if (!rows.length) return
  const entries = rows.map(({ body }) => ({
    ...body,
    text:
      body.blocks
        ?.filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('') ?? body.text
  }))
  const start = rows.findIndex((row) => row.itemId === id)
  if (start >= 0) {
    const opener = entries[start]
    if (opener.role !== 'user' || opener.shortened || opener.text !== payload) throw Error('reply-unverified')
    return finalAfter(entries.slice(start + 1), joined)
  }
  // Some hosts include the opener in scope under a different item key.
  if (entries[0]?.role === 'user' && entries[0].text === payload) entries.shift()
  return finalAfter(entries, joined)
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
  joined: string[] = [],
  shared = false
) {
  try {
    const answer = page && journalAnswer(page, operation, payload, joined)
    if (answer && !shared) return answer
    let overlap = Math.min(before.length, after.length)
    while (overlap && !before.slice(-overlap).every((e, i) => same(e, after[i]))) overlap--
    if ((before.length || limited) && !overlap) throw Error('reply-unverified')
    const fresh = after.slice(overlap)
    const anchors = fresh.flatMap((e, i) =>
      e.kind === 'message' && e.role === 'user' && e.text === payload && !e.shortened ? [i] : []
    )
    if (anchors.length !== 1) throw Error('reply-unverified')
    const tail = fresh.slice(anchors[0] + 1)
    const final = finalAfter(tail, joined, !shared && !joined.length)
    if (answer && answer !== final) throw Error('reply-unverified')
    return final
  } catch (error) {
    if (shared) throw Error('shared-turn')
    throw error
  }
}
