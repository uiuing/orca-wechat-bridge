import { chmod, lstat, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { privateDir } from './files.ts'

export type ProgressStatus = 'accepted' | 'duplicate' | 'conflict' | 'closed' | 'rejected'
const limit = 16384

type SocketName = 'p.sock' | 'q.sock' | 'h.sock'
async function endpoint(dir: string, name: SocketName) {
  if (process.platform === 'win32') throw Error('unsupported')
  const info = await lstat(dir)
  const path = join(await privateDir(dir), name)
  // Some Node versions silently truncate long Unix socket addresses.
  if (Buffer.byteLength(path) > 103 || (info.mode & 0o777) !== 0o700) throw Error('unsafe-directory')
  return path
}
async function socketInfo(path: string) {
  const st = await lstat(path)
  if (!st.isSocket() || st.uid !== process.getuid!()) throw Error('invalid')
  return st
}
async function removeStale(path: string) {
  const old = await socketInfo(path).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  if (!old) return
  // Recover after an unclean exit. Never replace a live listener or an unrelated file.
  const stale = await new Promise<boolean>((resolve) => {
    const probe = createConnection({ path, signal: AbortSignal.timeout(500) })
    probe.once('connect', () => {
      probe.destroy()
      resolve(false)
    })
    probe.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'ECONNREFUSED'))
  })
  if (!stale || (await socketInfo(path)).ino !== old.ino) throw Error('busy')
  await unlink(path)
}

export function listenProgress(
  dir: string,
  submit: (data: unknown, signal: AbortSignal) => Promise<ProgressStatus>,
  failed?: () => void
) {
  return listenLocal(dir, 'p.sock', submit, failed)
}

export async function listenLocal(
  dir: string,
  name: SocketName,
  submit: (data: unknown, signal: AbortSignal) => Promise<string>,
  failed?: () => void
) {
  const path = await endpoint(dir, name)
  await removeStale(path)
  const clients = new Set<Socket>()
  let ready = false
  const server = createServer((socket) => {
    if (!ready) return socket.destroy()
    clients.add(socket)
    const connection = new AbortController()
    const disconnect = () => {
      connection.abort()
      socket.destroy()
    }
    // Keep reading until the response so an early peer close cancels admission.
    const timer = setTimeout(disconnect, 3000)
    socket.on('error', disconnect)
    socket.once('end', disconnect)
    socket.once('close', () => {
      connection.abort()
      clearTimeout(timer)
      clients.delete(socket)
    })
    let raw = ''
    let submitted = false
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      if (submitted) return disconnect()
      raw += chunk
      if (Buffer.byteLength(raw) > limit) return socket.destroy()
      if (!raw.includes('\n')) return
      submitted = true
      const respond = (status: string) => {
        if (connection.signal.aborted) return
        if (name === 'h.sock' && status.startsWith('{') && Buffer.byteLength(status) < 32768)
          socket.end(status + '\n')
        else socket.end(JSON.stringify({ status: name === 'h.sock' ? 'rejected' : status }) + '\n')
      }
      try {
        void submit(JSON.parse(raw), connection.signal).then(respond, () => respond('rejected'))
      } catch {
        respond('rejected')
      }
    })
  })
  server.maxConnections = 16
  // net.Server.close unlinks synchronously even during a process exit event.
  // SIGKILL cannot run handlers, so the next listener also probes for a stale socket.
  const onExit = () => server.close()
  const close = () => {
    process.removeListener('exit', onExit)
    ready = false
    for (const socket of clients) socket.destroy()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  process.once('exit', onExit)
  server.on('error', () => {
    void close()
    failed?.()
  })
  try {
    await chmod(path, 0o600)
    if (((await socketInfo(path)).mode & 0o777) !== 0o600) throw Error('invalid')
    ready = true
    return close
  } catch (error) {
    await close()
    throw error
  }
}

export async function postProgress(dir: string, request: object): Promise<ProgressStatus> {
  const status = await postLocal(dir, 'p.sock', request)
  return status === 'accepted' || status === 'duplicate' || status === 'conflict' || status === 'closed'
    ? status
    : 'rejected'
}

export async function postLocal(dir: string, name: SocketName, request: object): Promise<string> {
  if (process.platform === 'win32') return 'closed'
  try {
    const raw = JSON.stringify(request) + '\n'
    if (Buffer.byteLength(raw) > limit) return 'rejected'
    const path = await endpoint(dir, name)
    if (((await socketInfo(path)).mode & 0o777) !== 0o600) return 'rejected'
    return await new Promise<string>((resolve) => {
      const socket = createConnection({ path, signal: AbortSignal.timeout(name === 'q.sock' ? 500 : 3500) })
      socket.once('error', () => resolve('closed'))
      socket.once('close', () => resolve('closed'))
      socket.once('connect', () => socket.write(raw))
      socket.setEncoding('utf8')
      let reply = ''
      socket.on('data', (chunk) => {
        reply += chunk
        if (Buffer.byteLength(reply) > (name === 'h.sock' ? 32768 : 128)) {
          resolve('rejected')
          return socket.destroy()
        }
        if (!reply.includes('\n')) return
        try {
          const { status } = JSON.parse(reply)
          if (name === 'h.sock') return resolve(reply.trim())
          resolve(typeof status === 'string' ? status : 'rejected')
        } catch {
          resolve('rejected')
        } finally {
          socket.destroy()
        }
      })
    })
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'closed' : 'rejected'
  }
}
