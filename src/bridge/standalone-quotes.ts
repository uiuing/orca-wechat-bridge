import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import type { Credentials } from '../ilink/client.ts'
import { quoteId, quoteLength, quoteLimit } from './format.ts'
import { listenLocal, postLocal } from './progress-ipc.ts'

// The nonce changes on every start. No key file, bearer token or account ID travels over IPC.
function sessionKey(dir: string, { owner, bot, token }: Credentials, nonce: string) {
  if (![owner, bot, token].every((s) => typeof s === 'string' && s.trim())) throw Error('invalid')
  return createHmac('sha256', token)
    .update(JSON.stringify(['standalone-quotes-v1', resolve(dir), owner, bot, nonce]))
    .digest()
}

function entry(value: unknown, body: unknown) {
  const id = quoteId(value)
  if (
    !/^[\w:.-]{1,128}$/.test(id) ||
    /^-\d+$/.test(id) ||
    Object.hasOwn(Object.prototype, id) ||
    id === 'prototype'
  )
    return
  const text = typeof body === 'string' ? body.slice(0, quoteLength) : ''
  if (text.trim()) return { id, text }
}

// Pin the receiving generation before sending the first chunk. A replacement
// listener cannot read or accept a late receipt, even for the same account.
export async function quoteSender(dir: string, credentials: Credentials) {
  const nonce = await postLocal(dir, 'q.sock', { hello: true })
  if (!/^[a-f0-9]{32}$/.test(nonce)) return
  const key = sessionKey(dir, credentials, nonce)
  let offline = false
  return async (id: string, text: string) => {
    if (offline) return
    const item = entry(id, text)
    if (!item) return
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const bytes = Buffer.concat([
      iv, cipher.update(JSON.stringify(item)), cipher.final(), cipher.getAuthTag()
    ])
    const status = await postLocal(dir, 'q.sock', { sealed: bytes.toString('base64') })
    offline = status === 'closed'
    return status
  }
}

export async function listenQuotes(dir: string, credentials: Credentials, active: () => boolean) {
  const { owner, bot, token } = credentials
  const nonce = randomBytes(16).toString('hex')
  const key = sessionKey(dir, credentials, nonce)
  const cache = new Map<string, string>()
  let closed = false
  const revoke = () => {
    closed = true
    cache.clear()
  }
  const current = () => {
    if (!active() || credentials.owner !== owner || credentials.bot !== bot || credentials.token !== token)
      revoke()
    return !closed
  }
  const submit = async (request: unknown) => {
    if (!current()) return 'closed'
    if (!request || typeof request !== 'object') return 'rejected'
    if ('hello' in request && request.hello === true) return nonce
    if (!('sealed' in request) || typeof request.sealed !== 'string') return 'rejected'
    const bytes = Buffer.from(request.sealed, 'base64')
    if (bytes.length <= 28) return 'rejected'
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
    cipher.setAuthTag(bytes.subarray(-16))
    const plain = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()])
    const { id, text } = JSON.parse(plain.toString())
    const item = entry(id, text)
    if (!item) return 'rejected'
    cache.delete(item.id)
    cache.set(item.id, item.text)
    if (cache.size > quoteLimit) cache.delete(cache.keys().next().value!)
    return 'accepted'
  }
  const close = await listenLocal(dir, 'q.sock', submit, revoke)
  return {
    get: (id: string) => (current() ? cache.get(id) : undefined),
    stop() {
      revoke()
      return close()
    }
  }
}
