import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { initial } from './config.ts'
import { store } from './files.ts'

test('malformed standalone arguments give usage on stderr and progress flags always use JSON', async () => {
  for (const args of [
    ['--unknown'],
    ['--text'],
    ['--progress=invalid', '--unknown'],
    ['--event=ack', '--text']
  ]) {
    const failure = await promisify(execFile)(
      process.execPath,
      ['bin/orca-wechat-bridge.mjs', ...args],
      { timeout: 5000 }
    ).catch((e) => e)
    if (args.length === 1) {
      assert.equal(failure.code, 2)
      assert.equal(failure.stdout, '')
      assert.match(failure.stderr, /--help/)
    } else {
      assert.equal(failure.code, 1)
      assert.deepEqual(JSON.parse(failure.stdout), { status: 'rejected' })
      assert.equal(failure.stderr, '')
    }
  }
})

test('standalone CLI delivers only to the paired owner and rejects unsafe files or expired credentials', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wx-cli-'))
  try {
    const dir = join(home, 'state'),
      out = join(home, 'Downloads', 'WeChat Outbox')
    await mkdir(dir, { mode: 0o700 })
    await mkdir(out, { recursive: true })
    const file = join(out, 'test.txt')
    await writeFile(file, 'fixture')
    const state = initial()
    state.credentials = { owner: 'owner', token: 'fixture', context: 'sample', bot: 'bot' }
    state.config.language = 'en'
    await store(dir, 'state', state)
    const intercept = join(home, 'offline.mjs')
    await writeFile(
      intercept,
      `
    import assert from 'node:assert/strict'
    globalThis.fetch=async(url,init)=>{
      if(String(url).includes('/getuploadurl'))return Response.json({upload_param:'fixture'})
      if(String(url).includes('/c2c/upload?'))return new Response(null,{headers:{'x-encrypted-param':'uploaded'}})
      assert.ok(String(url).endsWith('/sendmessage'))
      const {msg}=JSON.parse(init.body)
      assert.equal(msg.to_user_id,'owner')
      assert.equal(msg.context_token,'sample')
      const item=msg.item_list[0]
      console.log(item.text_item?.text??item.file_item.file_name)
      return Response.json(item.file_item ? {} : {ret:0})
    }
  `
    )
    const run = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        [
          '--import',
          pathToFileURL(intercept).href,
          'bin/orca-wechat-bridge.mjs',
          '--state-dir',
          dir,
          ...args
        ],
        {
          env: {
            HOME: home,
            USERPROFILE: home,
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot
          },
          timeout: 10000
        }
      )
    const result = await run('--text', 'hello', '--file', file)
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), ['hello', 'test.txt', 'Sent'])
    assert.deepEqual((await run('--file', file)).stdout.trim().split(/\r?\n/), ['test.txt', 'Sent'])
    assert.deepEqual((await run('--text', '--list')).stdout.trim().split(/\r?\n/), ['--list', 'Sent'])
    await assert.rejects(run('--file', join(dir, 'state.json')), /File withheld/)
    await writeFile(file, '')
    await assert.rejects(run('--file', file), /32 MiB/)
    state.expired = true
    await store(dir, 'state', state)
    await assert.rejects(run('--text', 'hello'), /Login expired/)
    state.config.language = 'auto'
    await store(dir, 'state', state)
    await assert.rejects(run('--text', 'hello'), /登录已过期/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('history switches mixed with send arguments reject before opening the state directory', async () => {
  const home = await mkdtemp(join(tmpdir(), 'wx-query-'))
  const dir = join(home, 'unused')
  try {
    for (const args of [
      ['--text', '--list', '--history', 'bad', '--list'],
      ['--text=--list', '--history=bad', '--pending'],
      ['--file', 'sample', '--get=bad'],
      ['--text', 'sample', '--query', 'keyword'],
      ['--progress', 'ref', '--event', 'ack', '--text', '--query', '--list']
    ]) {
      const result = await promisify(execFile)(
        process.execPath,
        ['bin/orca-wechat-bridge.mjs', '--state-dir', dir, ...args],
        { env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH }, timeout: 5000 }
      ).catch((e) => e)
      assert.equal(result.code, 1)
      assert.deepEqual(JSON.parse(result.stdout), { status: 'rejected' })
      assert.equal(result.stderr, '')
      await assert.rejects(stat(dir), { code: 'ENOENT' })
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
