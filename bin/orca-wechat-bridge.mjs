#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { Link } from '../src/ilink/client.ts'
import { upload } from '../src/ilink/media.ts'
import { defaultDir, privateDir, readJson, safeFile, outbox } from '../src/bridge/files.ts'
import { describe, language } from '../src/bridge/config.ts'
import { postProgress } from '../src/bridge/progress-ipc.ts'
import { quoteSender } from '../src/bridge/standalone-quotes.ts'
import { historyClient, historyOptions } from '../src/bridge/history-query.ts'

function report(status) {
  console.log(JSON.stringify({ status }))
  if (status !== 'accepted' && status !== 'duplicate') process.exitCode = 1
}
function parse(argv) {
  try {
    return parseArgs({
      args: argv,
      tokens: true,
      options: {
        text: { type: 'string' },
        file: { type: 'string', multiple: true },
        progress: { type: 'string' },
        event: { type: 'string' },
        'state-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' }
      }
    })
  } catch {
    if (process.argv.slice(2).some((arg) => /^--(?:progress|event)(?:=|$)/.test(arg))) {
      report('rejected')
    } else {
      console.error(
        language(process.env.LANG) === 'zh'
          ? '参数有误，请用 --help 查看用法。'
          : 'Invalid arguments. See --help for usage.'
      )
      process.exitCode = 2
    }
  }
}
const sendValues = new Set(['--text', '--file', '--progress', '--event', '--state-dir'])
const isHistoryOption = (arg) =>
  arg.startsWith('--') && Object.hasOwn(historyOptions, arg.slice(2).split('=', 1)[0])
const argv = []
let historyMode = false
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i]
  if (sendValues.has(arg) && i + 1 < process.argv.length) {
    const value = process.argv[++i]
    // Strict parseArgs rejects a separate flag-shaped string. Preserve the
    // literal text without treating later options as part of its value.
    if (arg === '--text' && isHistoryOption(value)) argv.push('--text=' + value)
    else argv.push(arg, value)
  } else {
    if (isHistoryOption(arg)) historyMode = true
    argv.push(arg)
  }
}
if (historyMode) {
  let result = { status: 'rejected' }
  try {
    const { tokens, values } = parseArgs({ tokens: true, options: historyOptions })
    const keys = tokens.map((t) => t.name)
    if (new Set(keys).size === keys.length && keys.every(Boolean)) result = await historyClient(values)
  } catch {
    // A malformed or inaccessible query must never become a send.
  }
  console.log(JSON.stringify(result))
  if (result.status !== 'ok') process.exitCode = 1
}
const args = historyMode ? undefined : parse(argv)
const values = args?.values
if (values && (values.progress !== undefined || values.event !== undefined)) {
  // Never read credentials or fall back to standalone delivery in this mode.
  const ids = [process.env.ORCA_AGENT_SESSION_ID, process.env.ORCA_SESSION_ID]
    .filter((id) => id !== undefined)
    .map((id) => id.replace(/^orca_session_id:/, ''))
  const keys = args.tokens.map((t) => t.name)
  if (
    !values.progress ||
    !values.event ||
    values.help ||
    !ids[0] ||
    ids.some((id) => id !== ids[0]) ||
    new Set(keys).size !== keys.length
  ) {
    report('rejected')
  } else {
    report(
      await postProgress(values['state-dir'] ?? defaultDir(), {
        ref: values.progress,
        event: values.event,
        sessionId: ids[0],
        text: values.text,
        file: values.file?.[0]
      })
    )
  }
} else if (values) await standalone(values)

async function standalone(values) {
  if (values.help || (!values.text && !values.file?.length)) {
    console.log(
      'orca-wechat-bridge [--text <text>] [--file <absolute path>]... [--state-dir <private directory>]'
    )
    console.log(
      'orca-wechat-bridge --progress <ref> --event <key> [--text <short>] [--file <absolute path>] [--state-dir <private directory>]'
    )
    console.log(
      'orca-wechat-bridge --history <ref> (--list [--query <keyword>] | --pending) [--limit <count>] [--cursor <cursor>]'
    )
    console.log('orca-wechat-bridge --history <ref> --get <id> [--offset <points>] [--length <points>]')
    console.log('Outbox: ' + outbox())
    if (!values.help) process.exitCode = 2
  } else {
    let lang = language(process.env.LANG)
    try {
      const dir = await privateDir(values['state-dir'] || defaultDir())
      const state = await readJson(dir, 'state', null)
      if (state?.config?.language === 'zh' || state?.config?.language === 'en') lang = state.config.language
      if (!state?.credentials?.token || !state.credentials.owner || state.expired)
        throw Error('登录已过期，请重新扫码')
      const link = new Link(state.credentials)
      const remember = values.text
        ? await quoteSender(dir, state.credentials).catch(() => undefined)
        : undefined
      const signal = AbortSignal.timeout(180000)
      if (values.text) {
        link.allowEmptyTextReceipt = true
        await link.text(values.text, signal, (id, text) => remember?.(id, text).catch(() => {}))
      }
      for (const path of values.file ?? []) {
        const bytes = await safeFile(path, dir)
        await link.send(await upload(link, path, bytes, signal), signal)
      }
      console.log(lang === 'zh' ? '已发送' : 'Sent')
    } catch (error) {
      console.error(describe(error)[lang === 'zh' ? 0 : 1])
      process.exitCode = 1
    }
  }
}
