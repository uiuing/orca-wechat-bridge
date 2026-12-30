import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { outbound } from './format.ts'
import { chunks, lengthOf, textLimit } from '../ilink/text.ts'

const marker = '[WECHAT_SPLIT]'
const cut = '\n' + marker + '\n'
function texts(text: string, clean = true) {
  return outbound(text, clean).parts.map((part) => {
    assert.ok('text' in part)
    assert.ok(part.text.trim())
    assert.ok(lengthOf(part.text) <= textLimit)
    return part.text
  })
}

test('ordinary paragraphs stay together through the wire limit, including formatted Unicode', () => {
  for (const size of [320, 321, 750, 751, 1800]) {
    const body = '🐋'.repeat(159) + '\n\n' + '字'.repeat(size - 161)
    assert.equal(lengthOf(body), size)
    assert.deepEqual(texts(body, false), [body])
    assert.deepEqual(outbound('## ' + body + '\n[WECHAT_FILE:/sample.txt]').parts, [
      { text: body }, { file: '/sample.txt' }
    ])
  }
  const many = Array.from({ length: 9 }, (_, i) => String(i).repeat(100)).join('\n\n')
  assert.deepEqual(texts(many), [many])
})

test('the bot controls short and long breaks without changing ordinary paragraph spacing', () => {
  for (const pair of [
    ['刚刚去看了眼进度', '你猜怎么着，终于过了哈哈哈'],
    ['甲'.repeat(450) + '\n\n' + '乙'.repeat(450), '丙'.repeat(600)]
  ]) {
    assert.deepEqual(texts(pair.join(cut)), pair)
    assert.deepEqual(texts(pair.join('\n\n')), [pair.join('\n\n')])
  }
})

test('fence length, language and blank lines protect both literal markers and code', () => {
  for (const fence of ['````', '~~~~']) {
    const code = [
      fence + 'md',
      'x'.repeat(250),
      '',
      fence.slice(1),
      marker,
      '[WECHAT_FILE:/ignore]',
      '',
      fence + 'js',
      'y'.repeat(240),
      fence
    ].join('\n')
    assert.deepEqual(texts(code), [code])
    const head = 'q'.repeat(200),
      tail = 'z'.repeat(200)
    const whole = [head, code, tail].join('\n\n')
    assert.deepEqual(texts(whole), [whole])
    assert.deepEqual(texts(code + cut + 'last'), [code, 'last'])
  }
})

test('explicit markers strip empty ends, collapse repeats and cap at four messages', () => {
  const raw = [
    marker,
    'one',
    marker,
    marker,
    'two',
    marker,
    'three',
    marker,
    'four',
    marker,
    'five',
    marker
  ].join('\r\n')
  assert.deepEqual(texts(raw), ['one', 'two', 'three', 'four\nfive'])
  assert.deepEqual(texts(raw, false), texts(raw))
  assert.deepEqual(texts(marker + cut + marker), [])
  assert.deepEqual(texts('literal ' + marker + '\n    ' + marker), [
    'literal ' + marker + '\n    ' + marker
  ])
  assert.deepEqual(texts('hi\n\n' + marker + '\n\nthere'), ['hi', 'there'])
})

test('interleaved files keep their exact position and are deduplicated across sections', () => {
  const a = '[WECHAT_FILE:/one]',
    b = '[WECHAT_FILE:/two]'
  const raw = [a, 'first', a, 'still first', b, 'after', marker, 'last', a].join('\n')
  assert.deepEqual(outbound(raw).parts, [
    { file: '/one' },
    { text: 'first\nstill first' },
    { file: '/two' },
    { text: 'after' },
    { text: 'last' }
  ])
  const p = 'p'.repeat(300)
  const auto = [p, p, p].join('\n\n') + '\n' + a + '\n' + p + '\n' + b
  assert.deepEqual(
    outbound(auto).parts.map((part) => ('text' in part ? 'text' : part)),
    ['text', { file: '/one' }, 'text', { file: '/two' }]
  )
})

test('hard fallback preserves graphemes, links, shell commands, inline code and fenced code', () => {
  for (const unit of ['👩🏽‍💻', 'e\u0301', '🇨🇳', '👨‍👩‍👧‍👦']) {
    const body = '中'.repeat(1799) + unit + 'tail'.repeat(30)
    assert.deepEqual([...chunks(body)], ['中'.repeat(1799), unit + 'tail'.repeat(30)])
    assert.equal(texts(body).join(''), body)
  }
  const tail = texts('a'.repeat(1801))
  assert.deepEqual(tail.map(lengthOf), [1741, 60])
  for (const [delimiter, unit] of [
    [' ', 'node demo.mjs --input=' + 'x'.repeat(100)],
    ['\n', 'node script.mjs ' + String.fromCharCode(92) + '\n  --demo=' + 'x'.repeat(120)],
    [' ', 'https://example.org/' + 'a'.repeat(180)],
    [' ', '`node --input=' + 'x'.repeat(100) + '`'],
    ['\n', 'node demo.mjs --input=' + 'x'.repeat(100)],
    ['\n', '```ts\n' + 'x'.repeat(180) + '\n\n' + marker + '\n```']
  ]) {
    const start = 'w'.repeat(1750) + delimiter
    const raw = start + unit
    assert.deepEqual(texts(raw), [delimiter === '\n' ? start.slice(0, -1) : start, unit])
    assert.equal([...chunks(raw)].join(''), raw)
  }
})

test('an indivisible oversized final token is delivered intact as document bytes', () => {
  const value = 'x'.repeat(1850)
  for (const unit of [
    'https://example.org/' + value,
    '`' + value + '`',
    '```ts\n' + value + '\n```',
    'node app --data ' + value
  ]) {
    assert.deepEqual(outbound(unit).parts, [{ document: unit }])
  }
})

test('the transport still honors paragraph boundaries above the wire limit', () => {
  const sizes = [646, 784, 1713, 290]
  const paragraphs = sizes.map((n, i) => String(i).repeat(n))
  const parts = texts(paragraphs.join('\n\n'))
  assert.deepEqual(parts, [paragraphs.slice(0, 2).join('\n\n'), ...paragraphs.slice(2)])
})

test('long blockquotes and option-like prose stay text without losing content', () => {
  const quote = '> ' + '这是一段普通的Markdown引用文本。'.repeat(120)
  const prose =
    'Intro paragraph text. '.repeat(5) +
    'See note -a ' +
    'regular English prose without newlines. '.repeat(55)
  assert.equal(lengthOf(quote), 2402)
  assert.equal(lengthOf(prose.trimEnd()), 2321)
  for (const raw of [
    quote,
    prose,
    prose.replace('note -a', 'foo --bar'),
    'foo --bar ' + '后面是普通中文说明。'.repeat(240)
  ]) {
    const parts = texts(raw)
    assert.equal(parts.length, 2)
    assert.equal(parts.join(''), raw.trimEnd())
    assert.equal([...chunks(raw)].join(''), raw)
  }
})

test('shell prompts and explicit command arguments remain indivisible', () => {
  const data = 'x'.repeat(1850)
  for (const prompt of ['$ ', '% ', 'PS> ', 'C:\\work> ']) {
    const command = prompt + 'echo ' + data
    assert.deepEqual(outbound(command).parts, [{ document: command }])
  }
  const command = 'node demo --name "two words" --mode="two more" --output=' + 'y'.repeat(125)
  const intro = 'w'.repeat(1750) + ' '
  const after = ' and then read the results. '.repeat(70).trimEnd()
  const parts = texts(intro + command + after)
  assert.equal(parts[0], intro)
  assert.ok(parts[1].startsWith(command))
  assert.equal(parts.join(''), intro + command + after)
  // An ASCII option prefix cannot pull a base letter out of its grapheme.
  const prefix = 'w'.repeat(1787) + ' See foo -a '
  const accented = 'e\u0301' + 'a'.repeat(100)
  assert.equal(lengthOf(prefix), 1799)
  assert.deepEqual(texts(prefix + accented), [prefix, accented])
})

test('inline triple backticks and indented lines do not swallow later controls', () => {
  for (const line of [
    '```foo``` is an inline code span',
    '   ```foo``` is an inline code span',
    '    ```js',
    '\t```js'
  ]) {
    const raw = line + cut + '## **After**\n[WECHAT_FILE:/tmp/a.txt]'
    assert.deepEqual(outbound(raw).parts, [{ text: line }, { text: 'After' }, { file: '/tmp/a.txt' }])
  }
  for (const open of ['   ```js', '~~~lang`tag']) {
    const fence = open.trimStart().slice(0, 3)
    const code = [open, '    ' + fence, marker, '[WECHAT_FILE:/ignore]', '   ' + fence].join('\n')
    assert.deepEqual(texts(code + cut + 'after'), [code, 'after'])
  }
})

test('hard paragraph breaks trim only the displayed newline suffix and keep chunks lossless', () => {
  const head = 'x'.repeat(1600) + '  '
  const tail = 'abc\n' + 'y'.repeat(200)
  const body = head + '\n\n' + tail
  assert.deepEqual([...chunks(body)], [head + '\n\n', tail])
  // An explicit second section keeps the first section on the hard-limit path.
  assert.deepEqual(texts(body + cut + 'last'), [head, tail, 'last'])
})

test('explicit breaks take priority even in short replies and at 320 code points', () => {
  for (const first of ['一句', '🐋'.repeat(159)]) {
    const last = '字'.repeat(159)
    for (const clean of [true, false]) {
      assert.deepEqual(texts(first + cut + last, clean), [first, last])
      assert.deepEqual(texts(first + '\n\n' + last, clean), [first + '\n\n' + last])
    }
  }
})
