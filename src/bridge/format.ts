import { normalize } from 'node:path'
import { plan, type Row } from './replies.ts'
import { linesOf } from '../ilink/text.ts'
import type { Incoming } from '../ilink/client.ts'

function protect(text: string, fn: (value: string) => string) {
  return text
    .split(/(`+[^`\n]*`+)/g)
    .map((chunk, i) =>
      i % 2
        ? chunk
        : chunk
            .replace(/\[([^\]]+)\]\((https?:\/\/[^\s()]+)\)/g, '$1 $2')
            .split(/(https?:\/\/[^\s<>]+)/g)
            .map((value, j) => (j % 2 ? value : fn(value)))
            .join('')
    )
    .join('')
}
function plain(line: string) {
  const content = line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/^\s*[*-]\s+/, '• ')
  return protect(content, (s) =>
    s.replace(/(?<![\w*\\/])\*\*(?=\S)([^*]+?)(?<!\s)\*\*(?![\w*\\/])/g, '$1')
  )
}
function cells(row: string) {
  return row
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((s) => plain(s.trim().replaceAll('\\|', '|')))
}
export function outbound(text: string, clean = true, sent?: ReadonlySet<string>) {
  const lines = linesOf(text.replaceAll('\r\n', '\n'))
  const result: Row[] = []
  const files = new Set(sent)
  for (let i = 0; i < lines.length; i++) {
    const { value: line, literal } = lines[i]
    if (literal) {
      result.push(line)
      continue
    }
    if (/^ {0,3}\[WECHAT_SPLIT\]\s*$/.test(line)) {
      result.push({ split: true })
      continue
    }
    const file = line.match(/^\[WECHAT_FILE:([^\]\r\n]+)\]\s*$/)
    if (file) {
      const path = file[1].trim()
      const key = normalize(path)
      if (!files.has(key)) {
        files.add(key)
        result.push({ file: path })
      }
      continue
    }
    if (!clean || /^ {4}|^\t/.test(line)) {
      result.push(line)
      continue
    }
    const head = cells(line),
      sep = cells(lines[i + 1]?.value ?? '')
    if (
      head.length > 1 &&
      head.length === sep.length &&
      sep.every((c) => /^:?-{3,}:?$/.test(c)) &&
      !line.includes('`') &&
      i + 2 < lines.length &&
      cells(lines[i + 2].value).length === head.length &&
      !lines[i + 2].literal &&
      !lines[i + 2].value.includes('`')
    ) {
      i++
      while (i + 1 < lines.length && !lines[i + 1].literal && lines[i + 1].value.includes('|')) {
        const row = cells(lines[i + 1].value)
        if (row.length !== head.length || lines[i + 1].value.includes('`')) break
        i++
        result.push(...row.map((v, j) => head[j] + ' · ' + v), '')
      }
    } else result.push(plain(line))
  }
  const body = result
    .filter((row) => typeof row === 'string')
    .join('\n')
    .trimEnd()
  const parts = plan(result)
  return { text: body, files: parts.flatMap((part) => ('file' in part ? [part.file] : [])), parts }
}

export const quoteLimit = 128
export const quoteLength = 4000

export function quoteId(id: unknown) {
  // Pending messages saved before msg_id normalization can still have numeric item IDs.
  if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) return String(id)
  return typeof id === 'string' ? id.trim() : ''
}

export function incoming(
  m: Incoming,
  cache: Record<string, string>,
  locale: 'zh' | 'en' = 'zh',
  standalone?: (id: string) => string | undefined
) {
  const content = (value: unknown) => (typeof value === 'string' && value.trim() ? value : '')
  const cached = (value: unknown) => {
    const id = quoteId(value)
    if (!id) return ''
    return (Object.hasOwn(cache, id) && content(cache[id])) || content(standalone?.(id))
  }
  const text = m.item_list
    .map((p) => p.text_item?.text || p.voice_item?.text)
    .filter(Boolean)
    .join('\n')
  const quotes = m.item_list.flatMap((p) => {
    const r = p.ref_msg
    if (!r || typeof r !== 'object' || Array.isArray(r) || !Object.keys(r).length) return []
    const item = r.message_item
    const quote =
      content(r.partial_text) ||
      content(item?.text_item?.text) ||
      content(item?.voice_item?.text) ||
      content(item?.file_item?.file_name) ||
      cached(r.svr_id) ||
      cached(item?.msg_id) ||
      content(r.title) ||
      (locale === 'zh' ? '[引用消息]' : '[Quoted message]')
    return ['> ' + quote.replaceAll('\n', '\n> ')]
  })
  return { text, quotes }
}
