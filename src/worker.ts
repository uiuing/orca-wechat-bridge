import type { OrcaWorkerApi } from 'orca/worker'
import { defaultDir } from './bridge/files.ts'
import { Runtime } from './bridge/runtime.ts'
import { config, describe, type Config } from './bridge/config.ts'
import { choices, type Field } from './orca/client.ts'
import { activeContext } from './orca/turn.ts'
let runtime: Runtime | undefined

export function request(r: Runtime, input: Record<string, unknown>, s: AbortSignal) {
  const run = () => {
    s.throwIfAborted()
    return dispatch(r, input, s)
  }
  // Only connection transitions and short local writes share this lock.
  return ['login', 'verify', 'start', 'stop', 'drain', 'logout', 'configure', 'historyAccess'].includes(
    String(input.action)
  )
    ? r.lifecycle.run('actions', run)
    : run()
}
async function dispatch(r: Runtime, input: Record<string, unknown>, s: AbortSignal) {
  const { state, bridge } = r
  const { client } = bridge
  const action = input.action
  if (action === 'view') return r.snapshot()
  if (action === 'historyAccess') {
    const bot = input.bot
    if (typeof bot !== 'string' || !Object.hasOwn(state.bindings, bot) || typeof input.allowed !== 'boolean')
      throw Error('invalid')
    const b = state.bindings[bot]
    if (
      !state.config.retentionDays ||
      !b.historyId ||
      b.historyId !== input.binding ||
      b.id !== input.chat ||
      !r.history.scope(bot) ||
      (input.allowed && (state.expired || process.platform === 'win32'))
    )
      throw Error('target-changed')
    await r.history.access(bot, b, input.allowed)
    return r.snapshot()
  }
  if (action === 'configure') {
    const patch = input.patch as Partial<Config>
    const object = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value)
    if (!object(patch)) throw Error('invalid')
    const progress = patch.progressUpdates
    if (progress !== undefined && (!object(progress) || !object(progress.bots))) throw Error('invalid')
    const next = config({
      ...state.config,
      ...patch,
      progressUpdates: { bots: { ...state.config.progressUpdates.bots, ...progress?.bots } }
    })
    if (Object.hasOwn(patch, 'retentionDays')) {
      if (
        Object.keys(patch).length !== 1 ||
        (next.retentionDays < state.config.retentionDays && input.confirmDays !== state.config.retentionDays)
      )
        throw Error('invalid')
      await r.history.configure(next.retentionDays)
      return r.snapshot()
    }
    if (!next.allowHome)
      for (const [key, b] of Object.entries(state.bindings))
        if (b.home) {
          bridge.clock.clear(key)
          delete state.bindings[key]
          void r.history.revoke(key)
        }
    if (patch.idleCompaction) for (const b of Object.values(state.bindings)) b.checked = false
    state.config = next
    if (patch.progressUpdates || patch.allowHome !== undefined) await r.syncProgress()
    if (patch.idleCompaction) bridge.armAll()
    await r.save()
    if (patch.allowHome !== undefined) r.history.store.sweep()
    return r.snapshot()
  }
  if (action === 'login') await r.pairLogin()
  else if (action === 'verify') {
    if (!r.code || !/^\d{4,10}$/.test(String(input.code))) throw Error('invalid')
    r.code(String(input.code))
    r.code = undefined
    r.change()
  } else if (action === 'start') await r.start()
  else if (action === 'stop' || action === 'drain') await r.stop(action === 'drain')
  else if (action === 'logout') await r.logout()
  else {
    const bots = await client.bots(s)
    if (action === 'bots') return bots.map(({ id, name, paused }) => ({ id, name, paused }))
    const bot = bots.find((b) => b.id === input.bot)
    if (!bot) throw Error('no-bot')
    if (action === 'inspect') {
      const binding = state.bindings[bot.id]
      const [chats, catalog, page, current] = await Promise.all([
        client.chats(bot, s),
        client.catalog(bot, s).catch(() => undefined),
        binding ? client.history(binding.id, s, 1).catch(() => undefined) : undefined,
        binding ? client.session(bot, binding.id, s) : undefined
      ])
      s.throwIfAborted()
      // A failed launch catalog must not hide independent session controls.
      const choice = choices(bot, catalog ?? { agents: [], models: [] }, current)
      if (!catalog) {
        choice.options.model = []
        choice.options.effort = []
      }
      return {
        chats,
        bindingId: binding?.id,
        catalogUnavailable: !catalog,
        choice,
        fastMessage: choice.fastIssue ? describe(Error(choice.fastIssue)) : undefined,
        usage: activeContext(page),
        live: current
          ? [
              current.model,
              current.effort,
              current.serviceTier ?? (typeof current.fastMode === 'boolean' ? 'Fast ' + current.fastMode : '')
            ]
              .filter(Boolean)
              .join(' · ')
          : ''
      }
    }
    if (bridge.queue.pending.has(bot.id)) throw Error('busy')
    await bridge.queue.run(bot.id, async () => {
      switch (action) {
        case 'default':
          state.config.defaultBot = bot.id
          break
        case 'set': {
          const field = input.field as Field
          if (!['agent', 'model', 'fast', 'effort'].includes(field)) throw Error('invalid')
          const id = field === 'fast' ? (await bridge.target(bot, s)).b.id : undefined
          if (field === 'fast' && input.chat !== undefined && input.chat !== id) throw Error('target-changed')
          await client.set(bot, field, String(input.value), s, id)
          break
        }
        case 'bind':
        case 'create':
          if (action === 'bind' && !input.chat) throw Error('invalid')
          await bridge.bind(bot, action === 'create' ? '' : String(input.chat), s)
          break
        case 'unbind':
          bridge.clock.clear(bot.id)
          delete state.bindings[bot.id]
          void r.history.revoke(bot.id)
          bridge.progress?.recheck()
          break
        default:
          throw Error('invalid')
      }
      await r.save()
      if (action === 'unbind') r.history.store.sweep()
    })
  }
  return r.snapshot()
}
export default async function activate(orca: OrcaWorkerApi) {
  const dir = await orca.settings.get('stateDir')
  const r = (runtime = new Runtime(typeof dir === 'string' && dir ? dir : defaultDir()))
  const cached = await orca.storage.get('locale')
  r.hostLanguage = typeof cached === 'string' && cached.trim() ? cached : 'zh-CN'
  let status = ''
  r.change = () => {
    const key = r.mode + r.locale
    if (key !== status) {
      status = key
      const expired = r.mode === 'expired',
        zh = r.locale === 'zh'
      void orca.host
        .call('statusBar.update', {
          id: 'connection',
          text: expired ? (zh ? '微信 · 请重新扫码' : 'WeChat · Scan again') : zh ? '微信' : 'WeChat',
          tone: expired ? 'warning' : r.mode === 'online' ? 'success' : 'neutral',
          visible: expired || r.mode === 'online'
        })
        .catch(() => {})
    }
    orca.panels.post('changed')
  }
  r.notify = (body) => {
    void orca.host
      .call('notifications.show', { title: r.locale === 'zh' ? 'Orca 微信桥接' : 'WeChat Bridge', body })
      .catch(() => {})
  }
  await r.init()
  r.change()
  orca.panels.handle('bridge', async (data, { signal }) => {
    const input = (data ?? {}) as Record<string, unknown>
    try {
      if (typeof input.locale === 'string' && input.locale !== r.hostLanguage) {
        r.hostLanguage = input.locale
        await orca.storage.set('locale', input.locale)
        r.change()
      }
      const result = await request(r, input, signal)
      return JSON.parse(JSON.stringify(result))
    } catch (e) {
      const pair = describe(e)
      return { error: pair[r.locale === 'zh' ? 0 : 1] }
    }
  })
}
export async function deactivate() {
  const r = runtime
  if (r) await r.lifecycle.run('actions', () => r.stop(false, true))
  runtime = undefined
}
