// QR Model 2, byte mode, versions 1–10, error correction L.
import { deflateSync } from 'node:zlib'

const versions = [
  [19, 7, 1],
  [34, 10, 1, 18],
  [55, 15, 1, 22],
  [80, 20, 1, 26],
  [108, 26, 1, 30],
  [136, 18, 2, 34],
  [156, 20, 2, 22, 38],
  [194, 24, 2, 24, 42],
  [232, 30, 2, 26, 46],
  [274, 18, 4, 28, 50]
]

function mul(a: number, b: number) {
  let p = 0
  while (b) {
    if (b & 1) p ^= a
    b >>= 1
    a = (a << 1) ^ (a & 128 ? 0x11d : 0)
  }
  return p
}
function parity(bytes: number[], count: number) {
  let g = [1],
    root = 1
  for (let k = 0; k < count; k++) {
    g.push(0)
    for (let i = g.length - 1; i > 0; i--) g[i] ^= mul(g[i - 1], root)
    root = mul(root, 2)
  }
  const r = Array(count).fill(0)
  for (const b of bytes) {
    const factor = b ^ r.shift()
    r.push(0)
    for (let i = 0; i < count; i++) r[i] ^= mul(factor, g[i + 1])
  }
  return r as number[]
}
function bits(value: number, n: number) {
  return Array.from({ length: n }, (_, i) => (value >>> (n - 1 - i)) & 1)
}
function encode(data: Buffer, v: number) {
  const [cap, degree, blocks] = versions[v - 1]
  const stream = [
    ...bits(4, 4),
    ...bits(data.length, v < 10 ? 8 : 16),
    ...Array.from(data).flatMap((b) => bits(b, 8)),
    0,
    0,
    0,
    0
  ]
  const bytes: number[] = []
  for (let i = 0; i < stream.length; i += 8)
    bytes.push(stream.slice(i, i + 8).reduce((a, b) => a * 2 + b, 0))
  for (let pad = 0; bytes.length < cap; pad++) bytes.push(pad % 2 ? 17 : 236)
  const parts = Array.from({ length: blocks }, (_, i) =>
    bytes.splice(0, Math.floor(bytes.length / (blocks - i)))
  )
  const interleave = (arr: number[][]) =>
    Array.from({ length: arr.at(-1)!.length }, (_, i) =>
      arr.flatMap((chunk) => chunk.slice(i, i + 1))
    ).flat()
  return [...interleave(parts), ...interleave(parts.map((part) => parity(part, degree)))].flatMap((b) =>
    bits(b, 8)
  )
}
function bch(value: number, n: number, poly: number) {
  let rem = value << n
  for (let i = 31 - Math.clz32(rem); i >= n; i--) if ((rem >> i) & 1) rem ^= poly << (i - n)
  return (value << n) | rem
}
export function matrix(content: string) {
  const data = Buffer.from(content)
  const v = versions.findIndex(([cap], i) => data.length + (i < 9 ? 2 : 3) <= cap) + 1
  if (!v) throw Error('二维码内容过长')
  const n = 17 + 4 * v
  const m: number[][] = Array.from({ length: n }, () => Array(n).fill(-1))
  const set = (x: number, y: number, val: number) => {
    if (x >= 0 && x < n && y >= 0 && y < n) m[y][x] = val
  }
  for (let i = 0; i < n; i++) {
    set(i, 6, 1 - (i % 2))
    set(6, i, 1 - (i % 2))
  }
  function target(x: number, y: number, r: number) {
    for (let a = -r; a <= r; a++)
      for (let b = -r; b <= r; b++) {
        const d = Math.max(Math.abs(a), Math.abs(b))
        set(x + a, y + b, Number(r === 4 ? d !== 4 && d !== 2 : d !== 1))
      }
  }
  target(3, 3, 4)
  target(3, n - 4, 4)
  target(n - 4, 3, 4)
  const align = [6, ...versions[v - 1].slice(3)]
  for (const y of align)
    for (const x of align)
      if (!((x === 6 && (y === 6 || y === n - 7)) || (y === 6 && x === n - 7))) target(x, y, 2)
  if (v >= 7) {
    const version = bch(v, 12, 0x1f25)
    for (let i = 0; i < 18; i++) {
      const a = n - 11 + (i % 3),
        b = Math.floor(i / 3),
        p = (version >> i) & 1
      set(a, b, p)
      set(b, a, p)
    }
  }
  const format = bch(8, 10, 0x537) ^ 0x5412
  for (let i = 0; i < 15; i++) {
    const p = (format >> i) & 1
    if (i < 8) set(8, i + (i >= 6 ? 1 : 0), p)
    else set(i === 8 ? 7 : 14 - i, 8, p)
    if (i < 8) set(n - 1 - i, 8, p)
    else set(8, n + i - 15, p)
  }
  set(8, n - 8, 1)
  const stream = encode(data, v)
  let index = 0,
    up = true
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right--
    for (let row = 0; row < n; row++) {
      const y = up ? n - 1 - row : row
      for (const x of [right, right - 1])
        if (m[y][x] < 0) m[y][x] = (stream[index++] ?? 0) ^ Number((x + y) % 2 === 0)
    }
    up = !up
  }
  return m
}
function u32(n: number) {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0)
  return b
}
function chunk(name: string, data: Buffer) {
  const bytes = Buffer.concat([Buffer.from(name), data])
  let crc = -1
  for (const b of bytes) {
    crc ^= b
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return Buffer.concat([u32(data.length), bytes, u32(~crc)])
}
export function qrPng(text: string) {
  const m = matrix(text),
    scale = 12,
    side = (m.length + 8) * scale
  const raw = Buffer.alloc((side + 1) * side, 255)
  for (let y = 0; y < side; y++) {
    const start = y * (side + 1)
    raw[start] = 0
    m[Math.floor(y / scale) - 4]?.forEach((cell, x) => {
      if (cell) raw.fill(0, start + 1 + (x + 4) * scale, start + 1 + (x + 5) * scale)
    })
  }
  const header = Buffer.concat([u32(side), u32(side), Buffer.from([8, 0, 0, 0, 0])])
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
  return 'data:image/png;base64,' + png.toString('base64')
}
export function qrSvg(text: string) {
  const m = matrix(text),
    s = m.length + 8
  const path = m
    .map((row, y) => row.map((v, x) => (v ? 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z' : '')).join(''))
    .join('')
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
    s +
    ' ' +
    s +
    '" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="' +
    path +
    '"/></svg>'
  )
}
export function qrText(text: string) {
  const m = matrix(text),
    blank = Array(m.length + 8)
      .fill('██')
      .join('')
  return [
    ...Array(4).fill(blank),
    ...m.map((row) => '████████' + row.map((v) => (v ? '  ' : '██')).join('') + '████████'),
    ...Array(4).fill(blank)
  ].join('\n')
}
