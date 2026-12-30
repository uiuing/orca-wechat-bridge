import { chunks, lengthOf, textLimit } from '../ilink/text.ts'

export type ReplyPart = { text: string; continued?: true } | { file: string } | { document: string }
export type Row = string | { file: string } | { split: true }

// A file is a mandatory boundary. Only explicit breaks create additional
// text groups, capped across the entire reply.
export function plan(rows: Row[]): ReplyPart[] {
  const runs: ({ text: string } | { file: string })[] = []
  let lines: string[] = []
  let count = 0
  const flush = () => {
    const text = lines
      .join('\n')
      .replace(/^(?:[ \t]*\n)+/, '')
      .trimEnd()
    lines = []
    if (!text) return
    const last = runs.at(-1)
    if (count >= 4 && last && 'text' in last) last.text += '\n' + text
    else {
      runs.push({ text })
      count++
    }
  }
  for (const row of rows) {
    if (typeof row === 'string') lines.push(row)
    else {
      flush()
      if ('file' in row) runs.push(row)
    }
  }
  flush()
  const parts: ReplyPart[] = []
  for (const run of runs) {
    if ('file' in run) {
      parts.push(run)
      continue
    }
    let continued = false
    for (const part of chunks(run.text, true)) {
      if (!part.trim()) continue
      // The transport keeps separators for lossless reassembly. A
      // message boundary already supplies the visible line break.
      if (lengthOf(part) > textLimit) parts.push({ document: part })
      else {
        const text = part.replace(/(?:\n[ \t]*)+$/, '')
        parts.push(continued ? { text, continued: true } : { text })
      }
      continued = true
    }
  }
  return parts
}

// Only deliberate text groups are paced. Transport chunks never get a gap.
export function pauseMs(request: string, previous: string, next: string) {
  const context = [request, previous, next].join('\n')
  if (/紧急|急用|赶紧|马上|立刻|立即|尽快|救命|\b(?:urgent(?:ly)?|asap)\b/i.test(context)) return 0
  const ack =
    /^(?:已?收到|好的?|可以|明白|已?确认|没问题|知道了|ok(?:ay)?|got it|confirmed)(?:[呀啊啦的！!。,.，\s]|$)/i
  if (ack.test(previous.trim()) || ack.test(next.trim())) return 0
  const work =
    /检查|修复|部署|进度|任务|报告|结论|测试|文件|方案|命令|代码|会议|日程|订单|预算|数据|https?:|`|\n[-•]|\d+\. |\b(?:deploy|build|test|report|code|api|config|meeting)\b/i
  const length = lengthOf(next)
  return work.test(context) ? Math.min(350, 100 + length * 3) : Math.min(2000, 500 + length * 24)
}
