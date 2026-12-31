import { chunks } from './text.ts'
export { chunks } from './text.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export const API = 'https://ilinkai.weixin.qq.com'
export const CDN = 'https://novac2c.cdn.weixin.qq.com/c2c'
export interface Credentials {
  owner: string
  token: string
  bot: string
  context?: string
}
export interface Media {
  aes_key?: string
  encrypt_query_param?: string
  full_url?: string
}
export interface Part {
  type: number
  msg_id?: string
  text_item?: { text: string }
  voice_item?: { text?: string }
  image_item?: { media: Media; aeskey?: string; mid_size?: number }
  file_item?: { media: Media; file_name: string; len?: string }
  video_item?: { media: Media; video_size?: number }
  ref_msg?: { message_item?: Part; svr_id?: string; partial_text?: string; title?: string }
}
export interface Incoming {
  create_time_ms?: number | string
  message_id?: string
  seq?: string
  client_id?: string
  from_user_id: string
  to_user_id?: string
  group_id?: string
  message_type: number
  message_state?: number
  item_list: Part[]
  context_token?: string
}
interface Reply {
  ret?: number
  errcode?: number
  message_id?: string
  msgs?: Incoming[]
  get_updates_buf?: string
  typing_ticket?: string
  upload_param?: string
  upload_full_url?: string
}
export class Expired extends Error {
  constructor() {
    super('登录已过期，请重新扫码')
  }
}
export function parseWire(raw: string) {
  // Match a numeric ID with its key, skipping complete strings (including escaped JSON).
  const tokens = /("(?:message_id|msg_id|svr_id|seq)"\s*:\s*)?(-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?)|"(?:[^"\\]|\\.)*"/g
  return JSON.parse(
    raw.replace(tokens, (match, key, num) =>
      num && (key || num.length > 15) && /^-?\d+$/.test(num)
        ? (key ?? '') + '"' + num + '"'
        : match
    )
  )
}
export function loginOrigin(raw: string) {
  if (!/^(?:https:\/\/)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+weixin\.qq\.com\/?$/i.test(raw))
    throw Error('拒绝非微信登录地址')
  return new URL(raw.includes('://') ? raw : 'https://' + raw).origin
}
export function cdnUrl(raw: string) {
  const url = new URL(raw)
  if (
    url.origin !== new URL(CDN).origin ||
    url.username ||
    url.password ||
    !url.pathname.startsWith('/c2c/') ||
    url.hash
  )
    throw Error('拒绝非微信 CDN 地址')
  return url
}
const baseHeaders = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x02040a) }
export async function bounded(response: Response, max: number) {
  const reader = response.body?.getReader()
  if (!reader) throw Error('响应为空')
  const parts: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > max) throw Error('超过大小限制')
      parts.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(parts)
}
class EmptyReceipt extends Error {}
async function request(url: string, signal: AbortSignal, ms: number, init: RequestInit = {}) {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(ms)])
  })
  if (response.status === 401) throw new Expired()
  if (!response.ok) throw Error('iLink HTTP ' + response.status)
  const sending = url === API + '/ilink/bot/sendmessage'
  if (sending && !response.body) throw new EmptyReceipt()
  const raw = (await bounded(response, 4 * 1024 * 1024)).toString()
  if (sending && (!raw.trim() || raw.trim() === 'null')) throw new EmptyReceipt()
  const body = parseWire(raw)
  // A successful send may omit both zero-valued status codes and the quote ID.
  if (sending && (!body || typeof body !== 'object' || Array.isArray(body))) throw new EmptyReceipt()
  const codes = [Number(body.ret || 0), Number(body.errcode || 0)]
  if (codes.includes(-14) || codes.includes(401)) throw new Expired()
  if (codes.some((c) => c !== 0)) throw Error('iLink 错误 ' + codes.find(Boolean))
  return body
}
export async function login(
  signal: AbortSignal,
  show: (state: string, content?: string) => void,
  verify: () => Promise<string>
): Promise<Credentials> {
  const qr = await request(API + '/ilink/bot/get_bot_qrcode?bot_type=3', signal, 15000, {
    headers: baseHeaders
  })
  if (!qr.qrcode || !qr.qrcode_img_content) throw Error('未获得二维码')
  show('等待扫码', qr.qrcode_img_content)
  let origin = API,
    code = ''
  while (!signal.aborted) {
    const query = new URLSearchParams({ qrcode: qr.qrcode })
    if (code) query.set('verify_code', code)
    code = ''
    const start = Date.now()
    const result = await request(origin + '/ilink/bot/get_qrcode_status?' + query, signal, 35000, {
      headers: baseHeaders
    }).catch((e) => {
      if (e.name === 'TimeoutError' && !signal.aborted) return { status: 'wait' }
      throw e
    })
    switch (result.status) {
      case 'confirmed': {
        const { ilink_user_id: owner, ilink_bot_id: bot, bot_token: token } = result
        if (![owner, bot, token].every((x) => typeof x === 'string' && x.trim()))
          throw Error('缺少绑定身份')
        return { owner, bot, token }
      }
      case 'scaned_but_redirect':
        origin = loginOrigin(result.redirect_host)
        break
      case 'need_verifycode':
        show('输入配对码')
        code = await verify()
        continue
      case 'scaned':
        show('请在微信确认')
        break
      case 'wait':
        break
      case 'binded_redirect':
        throw Error('微信已绑定，请先在微信中解除原绑定')
      case 'verify_code_blocked':
        throw Error('配对码已锁定，请稍后重试')
      default:
        throw Error('二维码已失效，请重新扫码')
    }
    await delay(Math.max(0, 1500 - (Date.now() - start)), undefined, { signal })
  }
  throw signal.reason
}

export function accepts(c: Credentials, m: Incoming) {
  return Boolean(
    c.owner &&
    m.from_user_id === c.owner &&
    (!m.to_user_id || m.to_user_id === c.bot) &&
    !m.group_id &&
    m.message_type === 1 &&
    (m.message_state === undefined || m.message_state === 2)
  )
}
export class Link {
  credentials: Credentials
  allowEmptyTextReceipt = false
  constructor(c: Credentials) {
    this.credentials = c
  }
  async post(
    endpoint: 'getupdates' | 'getuploadurl' | 'sendmessage' | 'getconfig' | 'sendtyping',
    data: object,
    signal: AbortSignal,
    ms = 15000
  ): Promise<Reply> {
    return request(API + '/ilink/bot/' + endpoint, signal, ms, {
      method: 'POST',
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        Authorization: 'Bearer ' + this.credentials.token,
        'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')
      },
      body: JSON.stringify({
        ...data,
        base_info: { channel_version: '2.4.10', bot_agent: 'orca-wechat-bridge/0.2.1' }
      })
    })
  }
  updates(cursor: string, signal: AbortSignal) {
    return this.post('getupdates', { get_updates_buf: cursor }, signal, 35000)
  }
  async send(part: Part, signal: AbortSignal, context = this.credentials.context) {
    const r = await this.post(
      'sendmessage',
      {
        msg: {
          from_user_id: '',
          to_user_id: this.credentials.owner,
          client_id: randomUUID(),
          message_type: 2,
          message_state: 2,
          context_token: context,
          item_list: [part]
        }
      },
      signal
    )
    return r.message_id
  }
  async text(
    text: string,
    signal: AbortSignal,
    remember?: (id: string, text: string) => void | Promise<unknown>,
    context = this.credentials.context
  ) {
    for (const chunk of chunks(text)) {
      signal.throwIfAborted()
      const id = await this.send({ type: 1, text_item: { text: chunk } }, signal, context).catch((error) => {
        if (!this.allowEmptyTextReceipt || !(error instanceof EmptyReceipt)) throw error
      })
      // parseWire preserves integer IDs as strings. Never stringify malformed objects as keys.
      if (typeof id === 'string' && id.trim()) await remember?.(id, chunk)
    }
  }
  private refresh?: () => void
  refreshTyping() {
    this.refresh?.()
  }
  private typingSession?: { count: number; stop: () => Promise<void> }
  typing(signal: AbortSignal, expired: () => void, context = this.credentials.context) {
    // iLink exposes one owner-level indicator. The last active turn cancels it.
    const active = (this.typingSession ??= {
      count: 0,
      stop: this.beginTyping(signal, expired, context)
    })
    active.count++
    let released = false
    return async () => {
      if (released) return
      released = true
      if (--active.count === 0) {
        this.typingSession = undefined
        await active.stop()
      }
    }
  }
  private beginTyping(signal: AbortSignal, expired: () => void, context?: string) {
    const stop = new AbortController(),
      live = AbortSignal.any([signal, stop.signal])
    const ilink_user_id = this.credentials.owner
    const task = (async () => {
      const { typing_ticket } = await this.post(
        'getconfig',
        { ilink_user_id, context_token: context },
        live,
        5000
      )
      if (!typing_ticket || live.aborted) return
      const send = (status: number, s: AbortSignal) =>
        this.post('sendtyping', { ilink_user_id, typing_ticket, status }, s, 4000)
      let dirty = false
      let wake: AbortController | undefined
      const refresh = () => {
        dirty = true
        wake?.abort()
      }
      this.refresh = refresh
      try {
        while (!live.aborted) {
          dirty = false
          await send(1, live)
          if (dirty || live.aborted) continue
          wake = new AbortController()
          try {
            await delay(10000, undefined, { signal: AbortSignal.any([live, wake.signal]) })
          } catch (e) {
            if (!wake.signal.aborted) throw e
          } finally {
            wake = undefined
          }
        }
      } finally {
        if (this.refresh === refresh) this.refresh = undefined
        await send(2, AbortSignal.timeout(1400)).catch(() => {})
      }
    })().catch((e) => {
      if (e instanceof Expired) expired()
    })
    return async () => {
      stop.abort()
      await task
    }
  }
}
