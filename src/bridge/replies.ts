import { chunks, lengthOf, linesOf, textLimit } from '../ilink/text.ts'

export type ReplyPart = { text: string } | { file: string } | { document: string }
export type Row = string | { file: string } | { split: true }

// Keep offsets for slicing the original string and code-point counts for
// balancing. Each candidate spans the whitespace between two paragraphs.
function paragraphs(text: string) {
  const cuts: { start: number; end: number; left: number; right: number }[] = []
  let offset = 0,
    size = 0
  let gap: { start: number; left: number } | undefined
  for (const { value } of linesOf(text)) {
    if (!value.trim()) {
      if (offset) gap ??= { start: offset - 1, left: size - 1 }
    } else if (gap) {
      cuts.push({ ...gap, end: offset, right: size })
      gap = undefined
    }
    offset += value.length + 1
    size += lengthOf(value) + 1
  }
  return cuts
}

function balance(text: string, count: number) {
  const total = lengthOf(text)
  const cuts = paragraphs(text).filter((c) => c.left >= 60 && total - c.right >= 60)
  if (!cuts.length) return [text]
  // Prefer any partition that fits the wire limit over a more balanced
  // one that would need another send. Keep the cost convex for the scan.
  const cost = (n: number) => n ** 2 + Math.max(0, n - textLimit) * 3 * textLimit ** 2
  const pair = (cut: (typeof cuts)[number]) => cost(cut.left) + cost(total - cut.right)
  const best = cuts.reduce((a, b) => (pair(a) <= pair(b) ? a : b))
  if (count === 3) {
    let score = Infinity,
      answer: string[] | undefined
    // For each first break the best second break advances monotonically.
    let j = 1
    for (const first of cuts) {
      while (j < cuts.length && cuts[j].left - first.right < 60) j++
      if (j === cuts.length) break
      const error = (i: number) => cost(cuts[i].left - first.right) + cost(total - cuts[i].right)
      while (j + 1 < cuts.length && error(j + 1) < error(j)) j++
      const candidate = cost(first.left) + error(j)
      if (candidate < score) {
        score = candidate
        answer = [
          text.slice(0, first.start),
          text.slice(first.end, cuts[j].start),
          text.slice(cuts[j].end)
        ]
      }
    }
    if (answer) return answer
  }
  return [text.slice(0, best.start), text.slice(best.end)]
}

// File positions are mandatory. Within that constraint, use one global
// budget for the whole reply, including when several files are interleaved.
export function plan(rows: Row[], body: string): ReplyPart[] {
  const runs: ({ text: string; groups?: string[] } | { file: string })[] = []
  let lines: string[] = [],
    explicit = false,
    count = 0
  const flush = () => {
    const text = lines
      .join('\n')
      .replace(/^(?:[ \t]*\n)+/, '')
      .trimEnd()
    lines = []
    if (!text) return
    const last = runs.at(-1)
    if (last && 'text' in last) {
      explicit = true
      if (count >= 4) {
        last.text += '\n' + text
        return
      }
    }
    runs.push({ text })
    count++
  }
  for (const row of rows) {
    if (typeof row === 'string') lines.push(row)
    else {
      flush()
      if ('file' in row) runs.push(row)
    }
  }
  flush()
  const size = lengthOf(body)
  let extra = explicit ? 0 : (size <= 320 ? 1 : size <= 750 ? 2 : 3) - count
  if (extra > 0) {
    const texts = runs.filter((run) => 'text' in run).sort((a, b) => lengthOf(b.text) - lengthOf(a.text))
    for (const run of texts) {
      const groups = balance(run.text, extra + 1)
      run.groups = groups
      extra -= groups.length - 1
      if (!extra) break
    }
  }
  const parts: ReplyPart[] = []
  for (const run of runs) {
    if ('file' in run) parts.push(run)
    else
      for (const group of run.groups ?? [run.text]) {
        for (const part of chunks(group, true)) {
          if (!part.trim()) continue
          // The transport keeps separators for lossless reassembly. A
          // message boundary already supplies the visible line break.
          if (lengthOf(part) > textLimit) parts.push({ document: part })
          else parts.push({ text: part.replace(/(?:\n[ \t]*)+$/, '') })
        }
      }
  }
  return parts
}
