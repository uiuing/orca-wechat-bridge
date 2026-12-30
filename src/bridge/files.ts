import { constants as fs } from 'node:fs'
import {
  mkdir,
  open,
  lstat,
  realpath,
  chmod,
  readFile,
  writeFile,
  rename,
  unlink
} from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, sep, basename } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { LIMIT } from '../ilink/media.ts'

export const defaultDir = () => join(homedir(), '.orca-wechat-bridge')
export const outbox = () => join(homedir(), 'Downloads', 'WeChat Outbox')
export async function privateDir(raw: string) {
  if (!isAbsolute(raw) || resolve(raw) === homedir() || resolve(raw) === resolve(raw, sep))
    throw Error('unsafe-directory')
  const dir = resolve(raw)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()))
    throw Error('unsafe-directory')
  // Never chmod an existing public directory chosen by mistake.
  if (process.platform !== 'win32' && info.mode & 0o077) throw Error('unsafe-directory')
  return dir
}
export async function readJson<T>(dir: string, name: string, fallback: T): Promise<T> {
  const path = join(dir, name + '.json')
  try {
    const st = await lstat(path)
    if (!st.isFile() || st.nlink !== 1) throw Error('unsafe-directory')
    if (process.platform !== 'win32' && st.mode & 0o077) await chmod(path, 0o600)
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw e
  }
}
export async function store(dir: string, name: string, data: unknown) {
  const temp = join(dir, randomUUID() + '.tmp')
  try {
    await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    await rename(temp, join(dir, name + '.json'))
  } finally {
    await unlink(temp).catch(() => {})
  }
}
function within(root: string, file: string) {
  const rel = relative(root, file)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
export async function safeFile(path: string, state: string, root = outbox()) {
  try {
    return await readOutboxFile(path, state, root)
  } catch (e) {
    if (e instanceof Error && e.message === '附件大小超限') throw e
    throw Error('unsafe-file')
  }
}
async function readOutboxFile(path: string, state: string, root: string) {
  const deny = () => {
    throw Error('unsafe-file')
  }
  if (
    !isAbsolute(path) ||
    !within(root, path) ||
    relative(root, path)
      .split(/[\\/]/)
      .some((seg) => seg.startsWith('.') || /[\u0000-\u001f]/.test(seg))
  )
    deny()
  const canonical = await realpath(path),
    allowed = await realpath(root)
  if (
    !within(allowed, canonical) ||
    allowed.split(/[\\/]/).some((seg) => /^\.(ssh|aws|gnupg)$/i.test(seg)) ||
    within(await realpath(state), canonical) ||
    canonical !== join(allowed, relative(root, path))
  )
    deny()
  if (
    (await lstat(root)).isSymbolicLink() ||
    relative(allowed, canonical)
      .split(/[\\/]/)
      .some((seg) => seg.startsWith('.'))
  )
    deny()
  if (
    /(?:^id_(?:rsa|ed25519)|^credentials|^secrets?|\.env(?:\.|$)|\.(pem|key|p12|pfx|keystore|kdbx|ovpn)$)/i.test(
      basename(canonical)
    )
  )
    deny()
  const fd = await open(canonical, fs.O_RDONLY | (fs.O_NOFOLLOW ?? 0) | (fs.O_NONBLOCK ?? 0))
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.nlink !== 1 || (await realpath(path)) !== canonical) deny()
    if (!stat.size || stat.size > LIMIT) throw Error('附件大小超限')
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) deny()
      offset += bytesRead
    }
    return bytes
  } finally {
    await fd.close()
  }
}
