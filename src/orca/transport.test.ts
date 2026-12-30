import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { cliPath, command, local, optionIntent, ordered } from './transport.ts'

const signal = new AbortController().signal
function restore(key: string, value?: string) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
test('native CLI selection and nested arrays keep their types in the fingerprint', () => {
  assert.equal(cliPath('win32'), 'orca.exe')
  assert.equal(cliPath('win32', 'app dir/orca.exe'), 'app dir/orca.exe')
  assert.throws(() => cliPath('win32', 'orca.CMD'), /native-cli-required/)
  assert.equal(cliPath('linux'), 'orca-ide')
  assert.equal(
    JSON.stringify(ordered({ b: [{ z: 1, a: 2 }, [3, 2]], a: 'x' })),
    '{"a":"x","b":[{"a":2,"z":1},[3,2]]}'
  )
  const value = optionIntent('chat', 0, 'fastMode', 'false')
  assert.equal(value.envelope.expectedRuntimeFence, 0)
  assert.equal(
    value.envelope.payloadFingerprint,
    createHash('sha256')
      .update(
        '{"fields":{"key":"fastMode","value":"false"},"method":"agentSession.setOption","sessionId":"chat"}'
      )
      .digest('hex')
  )
})
test('CLI carries literal argv, accepts a timeout verdict with exit 2, honors cancel and timeout', async () => {
  const prior = process.env.ORCA_CLI_COMMAND
  try {
    process.env.ORCA_CLI_COMMAND = process.execPath
    const args = ['--text=--now $HOME & <tag>', 'two words']
    const data = await command(
      [
        '-e',
        'console.log(JSON.stringify({ok:true,result:process.argv.slice(1)}));process.exitCode=2',
        '--',
        ...args
      ],
      signal
    )
    assert.deepEqual(data, [...args, '--environment', 'local', '--json'])
    await assert.rejects(command(['-e', 'console.log("bad response")', '--'], signal), /unavailable/)
    const wait = ['-e', 'setTimeout(()=>{},10000)', '--']
    await assert.rejects(command(wait, signal, 40), /Orca CLI/)
    const stop = new AbortController()
    const task = command(wait, stop.signal)
    stop.abort()
    await assert.rejects(task, { name: 'AbortError' })
  } finally {
    restore('ORCA_CLI_COMMAND', prior)
  }
})
test('socket transport authenticates, joins frames, checks identity and aborts', async () => {
  const prior = process.env.ORCA_USER_DATA_PATH
  const dir = await mkdtemp(join(tmpdir(), 'wx-'))
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\wx-' + randomUUID() : join(dir, 's')
  const kind = process.platform === 'win32' ? 'named-pipe' : 'unix'
  const server = createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', (chunk) => {
      const req = JSON.parse(chunk.toString())
      assert.equal(req.authToken, 'fixture')
      assert.equal(req.method, 'bots.list')
      if (req.params.mode === 'stall') return
      const id = req.params.mode === 'wrong' ? 'other' : req.id
      socket.write('{"ok":true,')
      socket.end('"id":' + JSON.stringify(id) + ',"result":{"bots":[]}}\n')
    })
  })
  try {
    await writeFile(
      join(dir, 'orca-runtime.json'),
      JSON.stringify({ authToken: 'fixture', transports: [{ kind, endpoint }] })
    )
    process.env.ORCA_USER_DATA_PATH = dir
    server.listen(endpoint)
    await once(server, 'listening')
    assert.deepEqual(await local('bots.list', {}, signal), { bots: [] })
    await assert.rejects(local('bots.list', { mode: 'wrong' }, signal), /mismatch/)
    await assert.rejects(local('bots.list', { mode: 'stall' }, AbortSignal.timeout(50)))
  } finally {
    restore('ORCA_USER_DATA_PATH', prior)
    await new Promise<void>((done) => server.close(() => done()))
    await rm(dir, { recursive: true, force: true })
  }
})
