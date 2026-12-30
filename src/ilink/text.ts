// The wire limit counts Unicode code points. Grapheme clusters, URLs and
// code are indivisible even when their UTF-16 lengths differ.
export const textLimit = 1800
export const lengthOf = (value: string) => Array.from(value).length

// Keep an entire fenced block as one literal line, including an unclosed
// fence. A shorter run or a language tag cannot close the opening fence.
export function linesOf(text: string) {
  const lines = text.split('\n')
  const result: { value: string; literal: boolean }[] = []
  for (let i = 0; i < lines.length; i++) {
    const start = i
    // Backtick info strings cannot contain another backtick. A line
    // starting with an inline code span must leave later controls visible.
    const fence = lines[i].match(/^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/)?.[1]
    if (fence) {
      while (i + 1 < lines.length) {
        const end = lines[++i].match(/^ {0,3}(`+|~+)[ \t]*\r?$/)?.[1]
        if (end?.startsWith(fence)) break
      }
    }
    result.push({ value: lines.slice(start, i + 1).join('\n'), literal: !!fence })
  }
  return result
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// A bare ">" is a Markdown quote. Without a prompt, protect only a
// command's options and one argument per option, never the rest of the line.
const prompt = /^\s*(?:[$%]|PS>|[a-z]:\\[^>\r\n]*>)\s+/i
const commandHead = String.raw`(?<!\S)[\w./~-]{1,128}(?:[ \t]+[\w./:~-]{1,128}){0,4}`
const quoted = String.raw`(?:"[^"\n]*"|'[^'\n]*')`
const argument = String.raw`(?:=(?:${quoted}|[^\s"']+)|[ \t]+(?:${quoted}|[\w./~][!-~]*))`
const option = String.raw`[ \t]+--?[a-z][\w-]*${argument}?(?=$|[ \t])`
const protectedRuns = new RegExp(
  '(https?://[^\\s<>`]+|`+[^`\\n]+`+|' + commandHead + '(?:' + option + ')+)',
  'gi'
)

// A normal line (including a command) travels intact. Only oversized prose
// needs finer boundaries. Leave oversized literal units for the final reply
// renderer, which can carry them as a UTF-8 document.
function* units(text: string, documents: boolean) {
  const lines = linesOf(text)
  for (let i = 0; i < lines.length; i++) {
    if (i) yield '\n'
    const start = i
    const { literal } = lines[i]
    while (!literal && i + 1 < lines.length && !lines[i + 1].literal && /\\$/.test(lines[i].value)) i++
    const value =
      i === start
        ? lines[i].value
        : lines
            .slice(start, i + 1)
            .map((line) => line.value)
            .join('\n')
    if (!value) continue
    const command = i !== start || prompt.test(value)
    if (lengthOf(value) <= textLimit || (documents && (literal || command))) {
      yield value
      continue
    }
    const pieces = value.split(protectedRuns)
    for (const [j, piece] of pieces.entries()) {
      if (j % 2 && (documents || lengthOf(piece) <= textLimit)) yield piece
      else for (const { segment } of graphemes.segment(piece)) yield segment
    }
  }
}

export function* chunks(text: string, documents = false) {
  if (!text) return
  if (text.length <= textLimit || lengthOf(text) <= textLimit) {
    yield text
    return
  }
  let buffer = '',
    size = 0,
    paragraph = 0,
    remaining = lengthOf(text)
  for (const unit of units(text, documents)) {
    const width = lengthOf(unit)
    if (size + width > textLimit && paragraph) {
      remaining -= lengthOf(buffer.slice(0, paragraph))
      yield buffer.slice(0, paragraph)
      buffer = buffer.slice(paragraph)
      size = lengthOf(buffer)
      paragraph = 0
    }
    // Reserve a useful tail when the last few graphemes would otherwise
    // form a message of their own. Never split the current unit to do it.
    const tinyTail =
      remaining > textLimit &&
      remaining - size <= textLimit &&
      remaining - size - width < 60 &&
      size >= 60
    if ((size + width > textLimit || tinyTail) && buffer) {
      remaining -= size
      yield buffer
      paragraph = 0
      buffer = ''
      size = 0
    }
    if (width > textLimit) {
      remaining -= width
      yield unit
      continue
    }
    if (unit === '\n' && buffer.endsWith('\n')) paragraph = buffer.length + 1
    buffer += unit
    size += width
  }
  if (buffer) yield buffer
}
