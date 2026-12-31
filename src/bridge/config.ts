import { idleDefaults, type Binding } from './idle.ts'
import type { Incoming, Credentials } from '../ilink/client.ts'
export const configDefaults = {
  language: 'auto',
  defaultBot: '',
  retentionDays: 0,
  allowHome: false,
  botAliases: {} as Record<string, string>,
  progressUpdates: { bots: {} as Record<string, boolean> },
  formatOutboundMarkdown: true,
  idleCompaction: idleDefaults
}
export type Config = typeof configDefaults
export function config(input: Config): Config {
  const bool = (x: boolean) => {
    if (typeof x !== 'boolean') throw Error('invalid')
    return x
  }
  const number = (x: number, min = 1, max = 30000) => {
    if (!Number.isSafeInteger(x) || x < min || x > max) throw Error('invalid')
    return x
  }
  const i = input.idleCompaction
  const entries = Object.entries(input.botAliases).map(([alias, target]) => {
    if (typeof target !== 'string') throw Error('invalid')
    return [alias.trim(), target.trim()]
  })
  if (new Set(entries.map(([alias]) => alias.toLowerCase())).size !== entries.length)
    throw Error('duplicate-alias')
  if (
    !['auto', 'en', 'zh'].includes(input.language) ||
    typeof input.defaultBot !== 'string' ||
    entries.some(([a, b]) => !a || /[=\r\n@]/.test(a) || !b)
  )
    throw Error('invalid')
  const { bots } = input.progressUpdates
  if (!bots || typeof bots !== 'object' || Array.isArray(bots)) throw Error('invalid')
  return {
    progressUpdates: {
      bots: Object.fromEntries(Object.entries(bots).map(([id, on]) => [id, bool(on)]))
    },
    language: input.language,
    defaultBot: input.defaultBot,
    retentionDays: number(input.retentionDays, 0, 365),
    allowHome: bool(input.allowHome),
    botAliases: Object.fromEntries(entries),
    formatOutboundMarkdown: bool(input.formatOutboundMarkdown),
    idleCompaction: {
      enabled: bool(i.enabled),
      minContextTokens: number(i.minContextTokens / 1000, 1, 100000) * 1000,
      idleMinutes: number(i.idleMinutes)
    }
  }
}
export function restoreConfig(saved: Partial<Config> = {}): Config {
  return config({
    ...configDefaults,
    ...saved,
    retentionDays: Number.isInteger(saved.retentionDays) && saved.retentionDays! >= 1 &&
      saved.retentionDays! <= 365 ? saved.retentionDays! : 0,
    progressUpdates: { ...configDefaults.progressUpdates, ...saved.progressUpdates },
    idleCompaction: { ...configDefaults.idleCompaction, ...saved.idleCompaction }
  })
}
export function progressEnabled(c: Config, botId: string) {
  return c.progressUpdates.bots[botId] === true
}
export interface State {
  config: Config
  bindings: Record<string, Binding>
  enabled: boolean
  expired: boolean
  cursor: string
  credentials?: Credentials
  retention?: { generation: string; pairing: string; floor: number; seq: number }
  seen: string[]
  quotes: Record<string, string>
  logs: { at: number; zh: string; en: string }[]
  pending: {
    id: string
    history?: { generation: string; seq: number; messageAt: number; timeSource: 'received' | 'server' }
    message: Incoming
    originalContext?: boolean
    started?: boolean
    botId?: string
  }[]
}
export function initial(): State {
  return {
    config: structuredClone(configDefaults),
    bindings: {},
    enabled: false,
    expired: false,
    cursor: '',
    seen: [],
    quotes: {},
    logs: [],
    pending: []
  }
}
export function language(value = 'zh-CN') {
  return /^zh/i.test(value.trim() || 'zh-CN') ? 'zh' : 'en'
}
const messages: Record<string, [string, string]> = {
  'native-cli-required': ['请使用原生 Orca 可执行文件。', 'Use the native Orca executable.'],
  'no-bot': [
    '请先用 /bots 查看，再用 /use 选择可用的机器人。',
    'Use /bots, then /use to select an available bot.'
  ],
  'no-chat': ['请先在面板绑定对话，或发送 /new。', 'Bind a chat in the panel or send /new.'],
  'target-changed': ['目标已变更，请刷新后重试。', 'Target changed. Refresh and try again.'],
  'choice-unavailable': ['此选项不可用。', 'This option is unavailable.'],
  'agent-mismatch': [
    '对话与机器人使用的 Agent 不同，请重新绑定。',
    'Agent mismatch. Bind a matching chat.'
  ],
  'session-unavailable': [
    '读取对话设置失败，请刷新。',
    'Could not read chat settings. Refresh to retry.'
  ],
  'model-unknown': ['Orca 尚未报告对话模型。', 'Orca has not reported the chat model yet.'],
  'fast-unknown': ['Orca 尚未报告 Fast 支持情况。', 'Orca has not reported Fast support yet.'],
  'fast-unsupported': ['当前模型不支持 Fast。', 'This model does not support Fast.'],
  'fast-restricted': ['当前对话或账号不支持 Fast。', 'Fast is unavailable for this chat or account.'],
  'readback-failed': ['未能确认更改，请刷新后核对。', 'Could not verify the change. Refresh to check.'],
  'create-refused': ['Orca 未能创建对话。', 'Orca declined chat creation.'],
  'create-unverified': [
    '未验证新对话，请刷新列表。',
    'Could not verify the new chat. Refresh the list.'
  ],
  'reply-unverified': ['无法确认本轮回复，请在 Orca 查看。', 'Could not verify this reply. Check Orca.'],
  'send-refused': ['Orca 未接受消息。', 'Orca declined the message.'],
  'turn-failed': ['本轮失败或已中止，请在 Orca 查看。', 'Turn failed or stopped. Check Orca.'],
  'shared-turn': ['本轮合并了其他输入，请在 Orca 查看。', 'This turn included other input. Check Orca.'],
  'compact-unavailable': ['该会话未报告压缩能力。', 'Compaction is unavailable for this chat.'],
  'compact-unverified': ['未确认压缩成功。', 'Could not verify compaction.'],
  'duplicate-alias': ['别名重复，请修改后再保存。', 'Duplicate alias. Use a different name.'],
  'wait-timeout': ['本轮等待已超时，请在 Orca 查看进度。', 'Wait timed out. Check progress in Orca.'],
  'use-name': ['请发送 /use 机器人名称。', 'Send /use followed by the bot name.'],
  'no-transcript': ['没有收到文字或语音转写。', 'No text or voice transcript received.'],
  'empty-message': ['请在机器人名称后输入消息。', 'Enter a message after the bot name.'],
  附件大小超限: ['附件不能为空且不能超过 32 MiB。', 'Files must be non-empty and at most 32 MiB.'],
  busy: ['机器人正忙，请稍后重试。', 'Bot busy. Try again later.'],
  'compaction-busy': ['对话仍在工作，已跳过压缩。', 'Chat busy. Skipped compaction.'],
  'unsafe-file': [
    '文件未发送，请检查发件目录和文件权限。',
    'File withheld. Check the outbox and file permissions.'
  ],
  invalid: ['请检查输入值。', 'Check the input values.'],
  'unsafe-directory': ['请使用独立的私有目录。', 'Choose a dedicated private directory.'],
  '登录已过期，请重新扫码': ['登录已过期，请重新扫码。', 'Login expired. Scan again.'],
  '二维码已失效，请重新扫码': ['二维码已失效，请重新扫码。', 'QR expired. Scan again.'],
  '配对码已锁定，请稍后重试': ['配对码已锁定，请稍后重试。', 'Verification locked. Try later.'],
  '微信已绑定，请先在微信中解除原绑定': [
    '微信已绑定，请先在微信中解除原绑定。',
    'Unlink the existing account in WeChat first.'
  ],
  缺少附件链接: ['微信未提供附件链接。', 'WeChat did not provide an attachment link.'],
  附件密钥无效: ['无法解密微信附件。', 'Could not decrypt the WeChat attachment.'],
  附件过大: ['微信附件超过 32 MiB。', 'WeChat attachment exceeds 32 MiB.'],
  超过大小限制: ['响应超过大小限制。', 'Response exceeds the size limit.'],
  响应为空: ['未收到响应内容。', 'The response was empty.'],
  '拒绝非微信 CDN 地址': ['已拒绝非微信 CDN 的附件地址。', 'Attachment URL is outside the WeChat CDN.'],
  缺少上传地址: ['微信未提供上传地址。', 'WeChat did not provide an upload URL.'],
  附件下载失败: ['附件下载失败。', 'Could not download the attachment.'],
  微信附件上传失败: ['附件上传失败。', 'Could not upload the attachment.']
}
export function describe(error: unknown): [string, string] {
  if (error instanceof Error && error.name === 'AbortError')
    return ['消息传输已中止，请在 Orca 核对。', 'Delivery aborted. Check Orca.']
  const reason = error instanceof Error ? error.message : ''
  if (reason === 'timeout' || (error instanceof Error && error.name === 'TimeoutError'))
    return ['请求超时，请在 Orca 核对。', 'Request timed out. Check Orca.']
  if (Object.hasOwn(messages, reason)) return messages[reason]
  if (/^(?:Orca(?: CLI)? · [\w_]+|iLink HTTP \d+)$/.test(reason)) return [reason, reason]
  return ['操作失败，请检查连接和设置。', 'Operation failed. Check the connection and settings.']
}
