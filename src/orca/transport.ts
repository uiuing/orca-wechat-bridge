import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export type Method =
  | 'bots.list'
  | 'agentSession.setOption'
  | 'agentSession.history'
  | 'agentSession.options'
  | 'agentSession.modelCatalog'
  | 'agentSession.create'
const max = 16 * 1024 * 1024
function result(raw: string) {
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw Error('Orca unavailable')
  }
  if (!value.ok)
    throw Error(
      'Orca · ' +
        String(value.error?.code ?? 'unknown')
          .replace(/[^a-z_]/gi, '')
          .slice(0, 60)
    )
  return value.result
}
export function cliPath(platform: NodeJS.Platform, configured?: string) {
  if (platform !== 'win32') return configured || (platform === 'linux' ? 'orca-ide' : 'orca')
  // Never pass message text through a command interpreter.
  if (configured && /\.(?:bat|cmd)$/i.test(configured)) throw Error('native-cli-required')
  return configured || 'orca.exe'
}
export function command(args: string[], signal: AbortSignal, timeout = 45000): Promise<any> {
  signal.throwIfAborted()
  const cli = cliPath(process.platform, process.env.ORCA_CLI_COMMAND)
  return new Promise((resolve, reject) => {
    execFile(
      cli,
      [...args, '--environment', 'local', '--json'],
      { timeout, signal, windowsHide: true, maxBuffer: max, encoding: 'utf8' },
      (err, stdout) => {
        if (signal.aborted) return reject(signal.reason)
        if (err && !stdout) return reject(Error('Orca CLI · ' + String(err.code ?? 'timeout')))
        // A normal wait timeout exits 2 and carries a usable JSON verdict.
        try {
          resolve(result(stdout))
        } catch (e) {
          reject(e)
        }
      }
    )
  })
}
// The desktop passes its own profile to trusted workers. Never look for another
// profile, use a network transport or pass the local RPC token to child argv.
export async function local(method: Method, params: unknown, signal: AbortSignal): Promise<any> {
  const profile = process.env.ORCA_USER_DATA_PATH
  if (!profile) throw Error('Orca profile unavailable')
  const meta = JSON.parse(
    await readFile(join(profile, 'orca-runtime.json'), { encoding: 'utf8', signal })
  )
  const endpoint = meta.transports?.find(
    (t: { kind: string }) => t.kind === (process.platform === 'win32' ? 'named-pipe' : 'unix')
  )?.endpoint
  if (!endpoint || !meta.authToken) throw Error('Orca socket unavailable')
  const id = randomUUID()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)])
  deadline.throwIfAborted()
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: endpoint, signal: deadline })
    socket.setEncoding('utf8')
    socket.once('connect', () =>
      socket.write(JSON.stringify({ id, method, params, authToken: meta.authToken }) + '\n')
    )
    let raw = ''
    socket.on('data', (chunk) => {
      raw += chunk
      if (raw.length > max) {
        socket.destroy()
        return reject(Error('Orca response limit'))
      }
      const end = raw.indexOf('\n')
      if (end < 0) return
      socket.destroy()
      try {
        const line = raw.slice(0, end)
        if (JSON.parse(line).id !== id) throw Error('Orca response mismatch')
        resolve(result(line))
      } catch (e) {
        reject(e)
      }
    })
    socket.once('error', () => reject(Error('Orca socket unavailable')))
    socket.once('close', () => reject(Error('Orca disconnected')))
  })
}
export function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, ordered(v)])
    )
  return value
}
export function optionIntent(
  sessionId: string,
  expectedRuntimeFence: number,
  key: string,
  value: string
) {
  const fields = { key, value }
  const payloadFingerprint = createHash('sha256')
    .update(JSON.stringify(ordered({ method: 'agentSession.setOption', sessionId, fields })))
    .digest('hex')
  return {
    ...fields,
    envelope: {
      sessionId,
      clientOperationId: Date.now() + '-' + randomUUID().replaceAll('-', ''),
      expectedRuntimeFence,
      payloadFingerprint
    }
  }
}
export function createIntent(folderId: string, agent: string, options: Record<string, string> = {}) {
  const sessionId = randomUUID(),
    fields = {
      worktree: 'folder:' + folderId,
      agent,
      ...(Object.keys(options).length ? { options } : {})
    }
  const payloadFingerprint = createHash('sha256')
    .update(JSON.stringify(ordered({ method: 'agentSession.create', sessionId, fields })))
    .digest('hex')
  return {
    ...fields,
    envelope: {
      sessionId,
      clientOperationId: Date.now() + '-' + randomUUID().replaceAll('-', ''),
      expectedRuntimeFence: null,
      payloadFingerprint
    }
  }
}
