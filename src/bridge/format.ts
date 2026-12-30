import type { Incoming, Part } from '../ilink/client.ts'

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
export function outbound(text: string, clean = true) {
  const lines = text.split(/\r?\n/),
    result: string[] = [],
    files: string[] = []
  let fence = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
    if (marker || fence) {
      if (!fence) fence = marker!
      else if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
      result.push(line)
      continue
    }
    const file = line.match(/^\[WECHAT_FILE:([^\]\r\n]+)\]\s*$/)
    if (file) {
      files.push(file[1].trim())
      continue
    }
    if (!clean || /^ {4}|^\t/.test(line)) {
      result.push(line)
      continue
    }
    const head = cells(line),
      sep = cells(lines[i + 1] ?? '')
    if (
      head.length > 1 &&
      head.length === sep.length &&
      sep.every((c) => /^:?-{3,}:?$/.test(c)) &&
      !line.includes('`') &&
      i + 2 < lines.length &&
      cells(lines[i + 2]).length === head.length &&
      !lines[i + 2].includes('`')
    ) {
      i++
      while (i + 1 < lines.length && lines[i + 1].includes('|')) {
        const row = cells(lines[i + 1])
        if (row.length !== head.length || lines[i + 1].includes('`')) break
        i++
        result.push(...row.map((v, j) => head[j] + ' · ' + v), '')
      }
    } else result.push(plain(line))
  }
  return { text: result.join('\n').trimEnd(), files: [...new Set(files)] }
}

export function incoming(m: Incoming, cache: Record<string, string>) {
  const content = (p?: Part) =>
    p?.text_item?.text || p?.voice_item?.text || p?.file_item?.file_name || ''
  const text = m.item_list
    .map((p) => p.text_item?.text || p.voice_item?.text)
    .filter(Boolean)
    .join('\n')
  const quotes = m.item_list.flatMap((p) => {
    const r = p.ref_msg
    if (!r) return []
    const quote =
      content(r.message_item) ||
      (r.svr_id && Object.hasOwn(cache, r.svr_id) ? cache[r.svr_id] : '') ||
      r.title
    return quote ? ['> ' + quote.replaceAll('\n', '\n> ')] : []
  })
  return { text, quotes }
}
