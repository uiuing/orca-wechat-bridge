#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { Link } from '../src/ilink/client.ts'
import { upload } from '../src/ilink/media.ts'
import { defaultDir, privateDir, readJson, safeFile, outbox } from '../src/bridge/files.ts'
import { describe, language } from '../src/bridge/config.ts'

const { values } = parseArgs({
  options: {
    text: { type: 'string' },
    file: { type: 'string', multiple: true },
    'state-dir': { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }
})
if (values.help || (!values.text && !values.file?.length)) {
  console.log(
    'orca-wechat-bridge [--text <text>] [--file <absolute path>]... [--state-dir <private directory>]'
  )
  console.log('Outbox: ' + outbox())
  if (!values.help) process.exitCode = 2
} else {
  let lang = language(process.env.LANG ?? 'en')
  try {
    const dir = await privateDir(values['state-dir'] || defaultDir())
    const state = await readJson(dir, 'state', null)
    if (!state?.credentials?.token || !state.credentials.owner || state.expired)
      throw Error('登录已过期，请重新扫码')
    if (state.config.language !== 'auto') lang = state.config.language
    const link = new Link(state.credentials)
    const signal = AbortSignal.timeout(180000)
    if (values.text) await link.text(values.text, signal)
    for (const path of values.file ?? []) {
      const bytes = await safeFile(path, dir).catch(() => {
        throw Error('unsafe-file')
      })
      await link.send(await upload(link, path, bytes, signal), signal)
    }
    console.log(lang === 'zh' ? '已发送' : 'Sent')
  } catch (error) {
    console.error(describe(error)[lang === 'zh' ? 0 : 1])
    process.exitCode = 1
  }
}
