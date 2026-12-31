import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { chunks, Link, login, Expired, parseWire, loginOrigin, cdnUrl, CDN, API } from './client.ts'
import { mediaKey, crypt, upload, receive } from './media.ts'
import { matrix, qrPng, qrSvg, qrText } from './qr.ts'
const signal = new AbortController().signal
const link = new Link({ owner: 'owner', token: 'placeholder', bot: 'sample' })
async function mock(handler: typeof fetch, work: () => Promise<void>) {
  const original = globalThis.fetch
  try {
    globalThis.fetch = handler
    await work()
  } finally {
    globalThis.fetch = original
  }
}
test('uint64 and quoted escapes survive, decimal values stay numeric', () => {
  const o = parseWire(
    '{"message_id":18446744073709551615,"svr_id":1,"text":"12345678901234567890","v":1.5}'
  )
  assert.equal(o.message_id, '18446744073709551615')
  assert.equal(o.svr_id, '1')
  assert.equal(o.text, '12345678901234567890')
  assert.equal(o.v, 1.5)
})
test('worker accepts successful JSON objects without a message ID and still rejects invalid receipts', async () => {
  let raw = '{}'
  const part = { type: 1, text_item: { text: 'example' } }
  await mock(
    async () => new Response(raw, { status: 200 }),
    async () => {
      for (raw of ['{}', '{"msg":{"message_id":"nested"}}', '{"ret":0}']) {
        assert.equal(await link.send(part, signal), undefined)
        await link.text('example', signal, () => assert.fail('no quote ID'))
      }
      for (raw of ['', '  ', 'null', 'null\n', 'false', '42', '"ok"', '[]', '{', '{"ret":1}', '{"errcode":-1}']) {
        await assert.rejects(link.send(part, signal))
        await assert.rejects(link.text('example', signal))
      }
    }
  )
})
test('wire IDs keep adjacent uint64s distinct and leave quoted JSON and ordinary numbers alone', () => {
  const text = '18446744073709551615 and "msg_id":12345678901234567890'
  const wire = parseWire(
    '{"seq":18446744073709551615,"message_id":18446744073709551614,"item_list":[' +
      '{"msg_id":18446744073709551613,"ref_msg":{"svr_id":18446744073709551612,' +
      '"message_item":{"msg_id":18446744073709551611}}},' +
      '{"seq":7,"msg_id":' + ' '.repeat(50) + '8,"type":1,"text":' + JSON.stringify(text) + '}],' +
      '"other_id":18446744073709551610,"v":1.25e2}'
  )
  assert.equal(wire.seq, '18446744073709551615')
  assert.equal(wire.message_id, '18446744073709551614')
  assert.equal(wire.item_list[0].msg_id, '18446744073709551613')
  assert.equal(wire.item_list[0].ref_msg.svr_id, '18446744073709551612')
  assert.equal(wire.item_list[0].ref_msg.message_item.msg_id, '18446744073709551611')
  assert.deepEqual(wire.item_list[1], { seq: '7', msg_id: '8', type: 1, text })
  assert.equal(wire.other_id, '18446744073709551610')
  assert.equal(wire.v, 125)
})
test('strict HTTPS origin and CDN constraints', () => {
  assert.equal(loginOrigin('abc.weixin.qq.com'), 'https://abc.weixin.qq.com')
  for (const url of [
    'http://abc.weixin.qq.com',
    'https://abc.weixin.qq.com@other.org',
    'https://ab.weixin.qq.com:8080',
    'https://abc.weixin.qq.com.x',
    'a.weixin.qq.com/path',
    'localhost',
    'https://a.weixin.qq.com#fragment',
    'evilweixin.qq.com'
  ])
    assert.throws(() => loginOrigin(url))
  for (const url of [
    'https://example.org',
    CDN + '/../off',
    'http://novac2c.cdn.weixin.qq.com/c2c/file'
  ])
    assert.throws(() => cdnUrl(url))
})
test('login redirects never carry bearer credentials; verification returns the paired owner', () =>
  mock(
    async (url, init) => {
      assert.equal(new Headers(init?.headers).has('authorization'), false)
      assert.equal(init?.redirect, 'error')
      const u = new URL(String(url))
      if (u.pathname.endsWith('get_bot_qrcode'))
        return Response.json({ qrcode: 'fixture', qrcode_img_content: 'sample' })
      if (u.origin === API)
        return Response.json({ status: 'scaned_but_redirect', redirect_host: 'region.weixin.qq.com' })
      if (!u.searchParams.has('verify_code')) return Response.json({ status: 'need_verifycode' })
      assert.equal(u.searchParams.get('verify_code'), '123456')
      return Response.json({
        status: 'confirmed',
        ilink_user_id: 'owner',
        ilink_bot_id: 'bot',
        bot_token: 'placeholder'
      })
    },
    async () => {
      assert.equal(
        (
          await login(
            signal,
            () => {},
            async () => '123456'
          )
        ).owner,
        'owner'
      )
    }
  ))
test('long poll cursor, authorization and both expiry signals', async () => {
  for (const status of [200, 401])
    await mock(
      async (url, init) => {
        assert.equal(url, API + '/ilink/bot/getupdates')
        assert.equal(JSON.parse(String(init?.body)).get_updates_buf, 'checkpoint')
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer placeholder')
        return Response.json({ errcode: -14 }, { status })
      },
      () => assert.rejects(link.updates('checkpoint', signal), Expired)
    )
})
test('local PNG, SVG and text support versions 1 to 10', () => {
  for (const [i, n] of [9, 25, 40, 68, 96, 120, 150, 170, 210, 260].entries()) {
    const text = 'x'.repeat(n)
    assert.equal(matrix(text).length, 21 + i * 4)
    assert.match(qrPng(text), /^data:image\/png;base64,iVBOR/)
    assert.match(qrSvg(text), /<path/)
    assert.equal(qrText(text).split('\n').length, 29 + i * 4)
  }
  assert.throws(() => matrix('x'.repeat(300)))
})
test('AES-128 ECB CDN bidirectional media, strict metadata and local filenames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wx-media-'))
  let cipher = new Uint8Array(0)
  try {
    const raw = Buffer.from('sixteen bytes!!!')
    const key = Buffer.alloc(16, 32)
    assert.deepEqual(mediaKey(key.toString('base64')), key)
    assert.deepEqual(crypt(crypt(raw, key), key, true), raw)
    await mock(
      async (url, init) => {
        if (String(url).startsWith(API)) {
          const body = JSON.parse(String(init?.body))
          assert.equal(body.rawsize, raw.length)
          assert.equal(body.filesize, 32)
          return Response.json({ upload_param: 'sample', upload_full_url: '' })
        }
        assert.ok(String(url).startsWith(CDN))
        assert.equal(new Headers(init?.headers).has('Authorization'), false)
        if (init?.method === 'POST') {
          cipher = new Uint8Array(init.body as Uint8Array)
          return new Response(null, { headers: { 'x-encrypted-param': 'download' } })
        }
        return new Response(cipher)
      },
      async () => {
        for (const file of ['sample.png', 'sample.mp4', 'sample.pdf']) {
          const part = await upload(link, file, raw, signal)
          if (part.image_item) {
            part.image_item.aeskey = ''
            part.image_item.media.full_url = ''
          }
          if (part.file_item) part.file_item.file_name = '../escape.pdf'
          const path = (await receive(part, dir, signal))!
          assert.equal(dirname(path), dir)
          assert.deepEqual(await readFile(path), raw)
        }
      }
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('typing is cancelled even if the turn fails', () =>
  mock(
    async (url, init) => {
      if (String(url).endsWith('getconfig')) return Response.json({ typing_ticket: 'sample' })
      events.push(JSON.parse(String(init?.body)).status)
      return Response.json({})
    },
    async () => {
      events.length = 0
      const stop = link.typing(signal, () => {})
      await new Promise((r) => setTimeout(r, 20))
      await stop()
      assert.deepEqual(events, [1, 2])
    }
  ))
const events: number[] = []

test('long replies prefer paragraphs then lines and preserve Unicode, links and exact text', () => {
  const paragraph = 'x'.repeat(1600) + '\n\n'
  const line = 'a'.repeat(1750) + '\n'
  const link = 'https://example.org/' + 'z'.repeat(80)
  assert.equal([...chunks(paragraph + 'abc\n' + 'y'.repeat(200))][0], paragraph)
  assert.deepEqual([...chunks(line + link)], [line, link])
  const emoji = '🐋'.repeat(1901)
  assert.equal([...chunks(emoji)].join(''), emoji)
  assert.equal(Array.from([...chunks(emoji)][0]).length, 1800)
})
test('overlapping replies share one typing lease until the final release', () =>
  mock(
    async (url, init) => {
      if (String(url).endsWith('getconfig')) return Response.json({ typing_ticket: 'sample' })
      events.push(JSON.parse(String(init?.body)).status)
      return Response.json({})
    },
    async () => {
      events.length = 0
      const first = link.typing(signal, () => {}),
        second = link.typing(signal, () => {})
      await new Promise((r) => setTimeout(r, 10))
      await first()
      await first()
      assert.deepEqual(events, [1])
      await second()
      assert.deepEqual(events, [1, 2])
    }
  ))
test('zero-byte outgoing media is rejected before an upload ticket', async () => {
  await assert.rejects(upload(link, 'empty.bin', Buffer.alloc(0), signal), /附件大小超限/)
})
