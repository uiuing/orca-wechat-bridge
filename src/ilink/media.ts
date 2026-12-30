import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { basename, extname, join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { CDN, cdnUrl, bounded, type Part, type Link } from './client.ts'
export const LIMIT = 32 * 1024 * 1024
export function crypt(bytes: Buffer, key: Buffer, decode = false) {
  const cipher = decode
    ? createDecipheriv('aes-128-ecb', key, null)
    : createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(bytes), cipher.final()])
}
export function mediaKey(value: string) {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length === 16) return bytes
  const hex = /^[\da-f]{32}$/i.test(value) ? value : bytes.toString()
  if (!/^[\da-f]{32}$/i.test(hex)) throw Error('附件密钥无效')
  return Buffer.from(hex, 'hex')
}
export async function receive(part: Part, dir: string, signal: AbortSignal) {
  const item = part.image_item ?? part.video_item ?? part.file_item
  if (!item) return
  const m = item.media
  if (!m || (!m.full_url && !m.encrypt_query_param)) throw Error('缺少附件链接')
  const key = mediaKey(part.image_item?.aeskey || m.aes_key || '')
  const url = cdnUrl(
    m.full_url || CDN + '/download?encrypted_query_param=' + encodeURIComponent(m.encrypt_query_param!)
  )
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)])
  })
  if (!response.ok) throw Error('附件下载失败')
  const bytes = crypt(await bounded(response, LIMIT + 16), key, true)
  if (bytes.length > LIMIT) throw Error('附件过大')
  const name = basename(part.file_item?.file_name || (part.video_item ? 'video.mp4' : 'image.jpg'))
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .slice(-80)
  const file = join(dir, randomUUID() + '-' + name)
  await writeFile(file, bytes, { mode: 0o600, flag: 'wx' })
  return file
}
export function isImage(file: string) {
  return ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(extname(file).toLowerCase())
}
export async function upload(
  link: Link,
  file: string,
  bytes: Buffer,
  signal: AbortSignal
): Promise<Part> {
  if (!bytes.length || bytes.length > LIMIT) throw Error('附件大小超限')
  const media_type = isImage(file)
    ? 1
    : ['.mp4', '.mov', '.m4v'].includes(extname(file).toLowerCase())
      ? 2
      : 3
  const filekey = randomBytes(16).toString('hex'),
    key = randomBytes(16)
  const encrypted = crypt(bytes, key)
  const ticket = await link.post(
    'getuploadurl',
    {
      filekey,
      media_type,
      to_user_id: link.credentials.owner,
      rawsize: bytes.length,
      rawfilemd5: createHash('md5').update(bytes).digest('hex'),
      filesize: encrypted.length,
      no_need_thumb: true,
      aeskey: key.toString('hex')
    },
    signal
  )
  signal.throwIfAborted()
  if (!ticket.upload_param && !ticket.upload_full_url) throw Error('缺少上传地址')
  const url = cdnUrl(
    ticket.upload_full_url ||
      CDN + '/upload?' + new URLSearchParams({ filekey, encrypted_query_param: ticket.upload_param! })
  )
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(encrypted),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(90000)])
  })
  const param = res.headers.get('x-encrypted-param')
  await res.body?.cancel()
  if (!res.ok || !param) throw Error('微信附件上传失败')
  const media = {
    encrypt_query_param: param,
    aes_key: Buffer.from(key.toString('hex')).toString('base64'),
    encrypt_type: 1
  }
  if (media_type === 1) return { type: 2, image_item: { media, mid_size: encrypted.length } }
  if (media_type === 2) return { type: 5, video_item: { media, video_size: encrypted.length } }
  return { type: 4, file_item: { media, file_name: basename(file), len: String(bytes.length) } }
}
