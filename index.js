/**
 * dsh-lark-bridge — Feishu/Lark bridge and notification plugin for DSH 0.3.0.
 * Public entry: name, Config, apply(ctx, config).
 */
import { basename, join } from 'node:path'
import { homedir } from 'node:os'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Config, readConfig } from './config.js'
import {
  baseSessionCode,
  credentialKeyFor,
  credentialKeyForBinding,
  isPidAlive,
  pathExists,
  readJsonFile,
  redactText,
  safeJson,
  sanitizeLabel,
  truncate,
  uuidv7,
} from './util.js'
import { BridgeService } from './bridge.js'
import { NotificationEngine } from './notify/engine.js'
import { WebhookDelivery } from './notify/delivery.js'
import { EventConsumer, resolveCliPath, runLarkCommand, parseLarkJson } from './lark.js'
import { OutboxWorker, OutboxHandlerError, defaultScheduler } from './outbox.js'
import { handlePanelRpc } from './panel.js'
import {
  captureMigrationInput,
  chooseCapturedValue,
  computeMigrationTargets,
  defaultMigrationState,
  findResidualPlaintext,
  isMigrationInputPresent,
  migrateChannels,
  migrateWorkspaceMapping,
  readCapturedLayers,
  readMigrationState,
  removeMigrationInput,
  writeMigrationState,
} from './migration.js'

export const name = 'lark-bridge'
export { Config }
// Cordis service access (notably the credentials traceable proxy) requires the
// dependency to be declared for this plugin's context. Optional services are
// resolved through per-service ctx.inject() scopes below: DSH 0.3's Cordis
// rejects direct ctx.<service> reads for non-injected services.
export const inject = ['credentials']

const TRACKED_KEYS = ['inboundMode', 'allowedSenderIds', 'allowPromptInjection', 'includeFinalAnswer', 'answerApprovals', 'channels', 'workspaces']
const SECURITY_KEYS = ['allowPromptInjection', 'includeFinalAnswer', 'answerApprovals']
const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : 'unknown'
  } catch { return 'unknown' }
})()

/**
 * Read the root fiber lifecycle state without the raw Cordis `ctx.root`
 * property: DSH 0.3 rejects non-injected access with
 * `cannot get property "root" without inject`. `ctx.fiber` is always
 * available; walking its parent-context chain reaches the root fiber.
 * @param {any} ctx plugin/Cordis context
 * @returns {number|undefined} root fiber state, or undefined if unavailable
 */
export function rootFiberStateOf(ctx) {
  try {
    let fiber = ctx?.fiber
    const seen = new Set()
    for (let i = 0; fiber && i < 128; i++) {
      if (seen.has(fiber)) break
      seen.add(fiber)
      const parentFiber = fiber.parent?.fiber
      if (!parentFiber || parentFiber === fiber) break
      fiber = parentFiber
    }
    return fiber?.state
  } catch { return undefined }
}

function safeGet(ctx, key) {
  try {
    if (ctx === undefined || ctx === null) return undefined
    if (typeof ctx.get === 'function') {
      const value = ctx.get(key)
      if (value !== undefined) return value
    }
  } catch {}
  try { return ctx?.[key] } catch { return undefined }
}

function makeLogger(ctx) {
  const base = ctx?.logger ?? safeGet(ctx, 'logger')
  const wrap = (level) => (...args) => {
    try {
      if (typeof base?.[level] === 'function') base[level](...args)
      else if (base !== undefined && level === 'info' && typeof base.info === 'function') base.info(...args)
    } catch {}
  }
  return { debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error') }
}

function ensureArray(value) {
  return Array.isArray(value) ? value : []
}

function stripChannelSecrets(channels) {
  if (!Array.isArray(channels)) return []
  return channels.map(entry => {
    if (entry === null || typeof entry !== 'object') return entry
    const copy = { ...entry }
    delete copy.webhookUrl
    delete copy.webhookSecret
    return copy
  })
}

function errorMessage(error) {
  return truncate(redactText(error?.message ?? String(error)), 200)
}

/**
 * Host plugin entry. Every resource/timer is owned by ctx.effect or ctx.on so
 * disable/re-enable and HMR unwind cleanly.
 */
export function apply(ctx, config) {
  const logger = makeLogger(ctx)
  const scheduler = defaultScheduler()
  const activationId = uuidv7()
  const rootActiveState = rootFiberStateOf(ctx)
  let disposed = false
  let migrationState
  let securityFailClosed = false
  let consumer
  let skillProviderDisposer
  let skillConflict
  let commandDisposer
  let panelDispose
  let outbox
  let delivery
  let bridge
  let engine
  let cliInfo = { source: 'none', attempts: [], error: 'not resolved' }

  const rawCfg = () => readConfig(config)
  const dataDirOf = (plain) => {
    const configured = typeof plain.dataDir === 'string' ? plain.dataDir.trim() : ''
    if (configured !== '') return configured
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    return join(home, 'lark-bridge')
  }

  // Security fail-closed overlay: only active while a migration exists and a
  // security key is not verified done. Fresh installs are unaffected.
  const liveConfig = () => {
    const plain = rawCfg()
    if (migrationState !== undefined && migrationState.phase !== 'done' && securityFailClosed) {
      for (const key of SECURITY_KEYS) {
        if (migrationState.keys?.[key] !== 'done') plain[key] = false
      }
    }
    return plain
  }

  // Captured through scoped injection so Cordis 0.3 does not reject optional
  // service reads (e.g. `cannot get property "agents" without inject`).
  const injectedOptional = Object.create(null)
  const optionalService = (name) => injectedOptional[name] ?? safeGet(ctx, name)
  const services = {
    get credentials() { return safeGet(ctx, 'credentials') },
    get workspaceRegistry() { return optionalService('workspaceRegistry') },
    get agents() { return optionalService('agents') },
    get sessionController() { return optionalService('sessionController') },
    get sessionTitle() { return optionalService('sessionTitle') },
    get configEditor() { return optionalService('configEditor') },
    get skills() { return optionalService('skills') },
    get commands() { return optionalService('commands') },
    get subprocess() { return optionalService('subprocess') },
    get webApp() { return optionalService('webApp') },
    get connection() { return safeGet(ctx, 'connection') },
    get webServer() { return safeGet(ctx, 'webServer') },
  }

  const captureOptionalServices = () => {
    if (typeof ctx.inject !== 'function') return
    for (const name of ['workspaceRegistry', 'agents', 'sessionController', 'sessionTitle', 'configEditor', 'skills', 'commands', 'subprocess', 'webApp']) {
      try {
        ctx.inject([name], (scope) => {
          let value
          try { value = scope?.[name] } catch { return }
          if (value === undefined) return
          injectedOptional[name] = value
          try {
            if (typeof scope?.effect === 'function') {
              scope.effect(() => () => {
                if (injectedOptional[name] === value) delete injectedOptional[name]
              }, `lark-bridge: optional service ${name}`)
            }
          } catch {}
        })
      } catch {}
    }
  }
  captureOptionalServices()

  // Resolve lark-cli eagerly; failures disable only lark-cli dependent paths.
  try {
    cliInfo = resolveCliPath({ config: rawCfg(), env: process.env, platform: process.platform, moduleUrl: import.meta.url })
  } catch (error) {
    cliInfo = { source: 'none', attempts: [], code: error?.code ?? 'cli-resolution-failed', error: errorMessage(error) }
  }
  if (cliInfo.error !== undefined) logger.warn(`[lark-bridge] ${cliInfo.error}`)

  const getWebUrl = () => {
    try {
      const advertised = services.webApp?.getAdvertisedUrl?.()
      if (typeof advertised === 'string' && advertised !== '') return advertised
    } catch {}
    return process.env.DSH_WEB_URL ?? ''
  }

  // ---- delivery / engine / bridge wiring ----------------------------------
  const broadcastBindings = () => {
    if (bridge === undefined) return []
    const channels = bridge.channelEntries().map(entry => ({
      kind: 'channel', chatId: entry.chatId, id: entry.chatId, name: entry.name,
      credentialKey: entry.credentialKey, label: entry.name, effective: true,
    }))
    const channelChats = new Set(channels.map(channel => channel.chatId))
    const workspaces = bridge.workspaceEntries()
      .filter(entry => entry.chatId !== '' && !channelChats.has(entry.chatId))
      .map(entry => ({
        kind: 'workspace', id: entry.id, chatId: entry.chatId, name: entry.name,
        credentialKey: entry.credentialKey, label: entry.name, effective: true,
      }))
    return [...workspaces, ...channels]
  }

  const resolveDeliveryBinding = (message) => {
    if (bridge === undefined) return undefined
    if (message?.binding != null) return message.binding
    if (typeof message?.chatId === 'string' && message.chatId !== '') return bridge.bindingByChatId(message.chatId)
    if (typeof message?.cwd === 'string' && message.cwd !== '') return bridge.bindingForCwd(message.cwd)
    if (typeof message?.workspace?.path === 'string' && message.workspace.path !== '') return bridge.bindingForCwd(message.workspace.path)
    if (typeof message?.sessionId === 'string' && message.sessionId !== '') return bridge.bindingForSession(message.sessionId, message.cwd)
    return undefined
  }

  const dispatchNotification = (message) => {
    if (delivery === undefined) return false
    if (message.broadcast === true) return delivery.enqueue({ ...message, broadcast: true })
    const binding = resolveDeliveryBinding(message)
    if (binding === undefined) {
      logger.info(`[lark-bridge] notify ${message.category}: no binding for session ${message.sessionId ?? '?'}; skipped`)
      return false
    }
    return delivery.enqueue({ ...message, binding, chatId: binding.chatId })
  }

  const resolveWorkspaceForNotify = (sessionId, cwdHint) => {
    let cwd = cwdHint
    if (typeof cwd !== 'string' || cwd === '') {
      try {
        const agent = services.agents?.get?.(sessionId)
        cwd = agent?.session?.header?.cwd
      } catch {}
    }
    const workspaces = bridge?.workspaceList() ?? []
    let best
    let bestLen = 0
    for (const ws of workspaces) {
      if (typeof ws.path !== 'string' || ws.path === '' || typeof cwd !== 'string' || cwd === '') continue
      const normalized = ws.path.replace(/[\\/]+$/, '')
      if (cwd === normalized || cwd.startsWith(`${normalized}/`) || cwd.startsWith(`${normalized}\\`)) {
        if (normalized.length > bestLen) { best = ws; bestLen = normalized.length }
      }
    }
    if (best !== undefined) return { title: best.title, path: best.path }
    return { title: cwd ? basename(cwd) : '', path: cwd ?? '' }
  }

  // Dynamic service accessors keep optional services working even if injected
  // after this plugin's apply begins.
  const bridgeCtx = { get: (key) => safeGet(ctx, key) }
  for (const key of ['credentials', 'workspaceRegistry', 'agents', 'sessionController', 'sessionTitle']) {
    Object.defineProperty(bridgeCtx, key, { get: () => services[key], enumerable: true })
  }

  bridge = new BridgeService({
    getConfig: liveConfig,
    dataDir: dataDirOf(rawCfg()),
    ctx: bridgeCtx,
    logger,
    reply: (chatId, text) => {
      if (delivery === undefined) return false
      return delivery.enqueue({ category: 'reply', chatId, text })
    },
    codeOf: (sessionId) => {
      try { return engine?.sessionCode(sessionId) ?? baseSessionCode(sessionId) } catch { return baseSessionCode(sessionId) }
    },
    postDirect: async (url, secret, text) => delivery.postDirect(url, secret, text),
  })

  engine = new NotificationEngine({
    getConfig: liveConfig,
    logger,
    scheduler,
    dispatch: dispatchNotification,
    resolveWorkspace: resolveWorkspaceForNotify,
    getWebUrl,
    getSessionTitle: (session) => {
      try { return services.sessionTitle?.get?.(session) } catch { return undefined }
    },
  })

  delivery = new WebhookDelivery({
    getConfig: liveConfig,
    resolveBinding: resolveDeliveryBinding,
    listBindings: broadcastBindings,
    readCredential: async (key) => {
      const credentials = services.credentials
      if (credentials === undefined || typeof credentials.readRecord !== 'function') return undefined
      return credentials.readRecord(key)
    },
    logger,
  })

  const dataDir = dataDirOf(rawCfg())
  const handlers = {
    'send-text': async (request, { signal }) => {
      if (signal?.aborted) throw new OutboxHandlerError('aborted', 'aborted')
      const binding = bridge.bindingForTarget(request.target)
      if (binding === undefined) throw new OutboxHandlerError('no-binding', 'target has no effective binding')
      const credentials = services.credentials
      if (credentials === undefined || typeof credentials.readRecord !== 'function') throw new OutboxHandlerError('no-credential', 'credentials service unavailable')
      const record = await credentials.readRecord(binding.credentialKey)
      const url = record?.payload?.url
      const secret = record?.payload?.secret
      if (typeof url !== 'string' || url === '') throw new OutboxHandlerError('no-credential', 'webhook credential missing')
      try {
        await delivery.postDirect(url, typeof secret === 'string' ? secret : '', request.payload.text)
      } catch (error) {
        throw new OutboxHandlerError(error?.code ?? 'delivery-failed', errorMessage(error), { retryable: error?.retryable === true })
      }
      return { ok: true }
    },
    'workspace-set': async (request) => {
      const result = await bridge.applyWorkspaceSet(request.payload)
      if (result?.ok !== true) throw new OutboxHandlerError(result?.code ?? 'apply-failed', result?.message ?? 'workspace-set failed')
      return result.value ?? { ok: true }
    },
    init: async () => {
      await bridge.refreshConfigCache()
      return { ok: true }
    },
    sync: async (request) => {
      const result = await bridge.applySync(request.payload ?? {})
      return result?.value ?? { ok: true }
    },
  }

  outbox = new OutboxWorker({
    dataDir,
    handlers,
    logger,
    activationId,
    scheduler,
  })

  // ---- migration worker ---------------------------------------------------
  const migrationSummary = () => {
    if (migrationState === undefined) return { present: false, phase: 'idle', keys: {} }
    return {
      present: true,
      phase: migrationState.phase,
      capturedAt: migrationState.capturedAt ?? 0,
      captureMissing: migrationState.captureMissing === true,
      overrideUnknown: migrationState.overrideUnknown === true,
      securityFailClosed: migrationState.phase !== 'done' && securityFailClosed === true,
      keys: { ...(migrationState.keys ?? {}) },
      residualPlaintext: Array.isArray(migrationState.residualPlaintext) ? migrationState.residualPlaintext : [],
      completedAt: migrationState.completedAt ?? null,
    }
  }

  const buildStatus = () => {
    const cfg = liveConfig()
    const categories = Object.entries(cfg.categories ?? {}).filter(([, node]) => node?.enabled === true).map(([id]) => id)
    const bindings = broadcastBindings().map(binding => ({
      kind: binding.kind,
      id: binding.id,
      chatId: binding.chatId,
      label: binding.label,
      credentialKey: binding.credentialKey,
    }))
    const info = {
      name,
      version: PLUGIN_VERSION,
      dataDir,
      serverLabel: bridge.serverLabel(cfg),
      cli: {
        configured: typeof cliInfo.path === 'string' && cliInfo.path !== '',
        source: cliInfo.source,
        ...(typeof cliInfo.path === 'string' ? { path: cliInfo.path } : {}),
        ...(cliInfo.code !== undefined ? { code: cliInfo.code } : {}),
      },
      inboundMode: cfg.inboundMode,
      allowPromptInjection: cfg.allowPromptInjection === true,
      answerQuestions: cfg.answerQuestions === true,
      answerApprovals: cfg.answerApprovals === true,
      enabledCategories: categories,
      bindings,
      ...(skillConflict === undefined ? {} : { skillConflict }),
      migration: migrationSummary(),
      securityFailClosed,
      outbox: { pending: outbox?.inFlight === undefined ? 'idle' : 'busy', queue: delivery?.size ?? 0 },
    }
    return info
  }

  const statusText = () => {
    const info = buildStatus()
    const lines = [
      `dsh-lark-bridge ${info.version} | dataDir: ${info.dataDir}`,
      `serverLabel: ${info.serverLabel} | inboundMode: ${info.inboundMode} | promptInjection: ${info.allowPromptInjection ? 'on' : 'off'}`,
      `lark-cli: ${info.cli.configured ? `${info.cli.source} (${info.cli.path})` : `unavailable (${info.cli.code ?? 'none'})`}`,
      `Q&A: questions=${info.answerQuestions ? 'on' : 'off'} approvals=${info.answerApprovals ? 'on' : 'off'}`,
      `categories(${info.enabledCategories.length}/11): ${info.enabledCategories.join(', ') || '(none)'}`,
      `bindings: ${info.bindings.length === 0 ? '(none)' : info.bindings.map(b => `${b.kind}:${b.id ?? b.chatId}`).join(', ')}`,
      ...(info.skillConflict === undefined ? [] : [
        `skillConflict: ${info.skillConflict.source}/${info.skillConflict.provider}${info.skillConflict.locator ? ` (${info.skillConflict.locator})` : ''} shadows the bundled dsh-lark-bridge skill; remove or rename the older filesystem skill and refresh/restart.`,
      ]),
      `migration: ${info.migration.present ? `${info.migration.phase}${info.migration.captureMissing ? ' (captureMissing)' : ''} | keys=${JSON.stringify(info.migration.keys)}` : 'none'}`,
      `securityFailClosed: ${info.securityFailClosed ? 'true' : 'false'}`,
    ]
    return lines.join('\n')
  }

  const finalizeMigrationState = async (state) => {
    state.residualPlaintext = await findResidualPlaintext(dataDir)
    const allDone = TRACKED_KEYS.every(key => state.keys[key] === 'done')
    if (allDone && state.keys.workspaces === 'done') {
      state.phase = 'done'
      state.completedAt = state.completedAt ?? Date.now()
      await removeMigrationInput(dataDir)
    } else if (state.keys.channels === 'pending' || state.keys.includeFinalAnswer === 'pending' || state.keys.answerApprovals === 'pending' || state.keys.allowPromptInjection === 'pending') {
      state.phase = 'pending'
    } else if (state.phase !== 'writing') {
      state.phase = 'pending'
    }
    securityFailClosed = state.phase !== 'done' && SECURITY_KEYS.some(key => state.keys[key] !== 'done')
    migrationState = state
    await writeMigrationState(dataDir, state).catch(() => {})
  }

  const verifyAgainstLive = (state, live) => {
    const targets = state._targets ?? {}
    for (const key of TRACKED_KEYS) {
      if (key === 'workspaces') continue
      if (key === 'channels') {
        const target = targets.channels
        const actual = stripChannelSecrets(live.channels ?? [])
        if (safeJson(actual) === safeJson(target)) state.keys.channels = 'done'
        else if (state.keys.channels === 'writing') state.keys.channels = 'pending'
        continue
      }
      const target = targets[key]
      if (target === undefined) continue
      if (safeJson(live[key]) === safeJson(target)) state.keys[key] = 'done'
      else if (state.keys[key] === 'writing') state.keys[key] = 'pending'
    }
  }

  const runMigration = async () => {
    if (disposed) return
    const stateExists = await pathExists(join(dataDir, 'migration.json'))
    const hasInput = await isMigrationInputPresent(dataDir)
    const mappingRaw = await readJsonFile(join(dataDir, 'workspaces.json'), undefined)
    const plain = rawCfg()
    const hasPlainChannels = ensureArray(plain.channels).some(entry => entry !== null && typeof entry === 'object' && ((typeof entry.webhookUrl === 'string' && entry.webhookUrl !== '') || (typeof entry.webhookSecret === 'string' && entry.webhookSecret !== '')))
    const mappingText = safeJson(mappingRaw ?? {})
    const hasPlainWorkspaces = mappingText.includes('webhookUrl') || mappingText.includes('webhookSecret')
    if (!stateExists && !hasInput && !hasPlainChannels && !hasPlainWorkspaces) return

    let state
    try {
      state = stateExists ? await readMigrationState(dataDir) : defaultMigrationState()
    } catch {
      state = defaultMigrationState()
    }
    if (state.phase === 'done' && !hasPlainChannels && !hasPlainWorkspaces) {
      migrationState = state
      securityFailClosed = false
      return
    }
    migrationState = state
    securityFailClosed = true
    state.captureMissing = !hasInput
    let meta
    if (hasInput) {
      meta = await readJsonFile(join(migrationPathsInput(dataDir), 'meta.json'), undefined)
      if (meta !== null && typeof meta === 'object') {
        state.capturedAt = Number(meta.capturedAt) || state.capturedAt
        state.overrideUnknown = meta.overrideUnknown === true
      }
    }
    if (state.keys.workspaces !== 'done') {
      const work = await migrateWorkspaceMapping({ dataDir, credentials: services.credentials })
      if (work.error !== undefined) {
        state.keys.workspaces = work.conflict ? 'manual' : 'failed'
      } else {
        state.keys.workspaces = 'done'
      }
    }
    const layers = hasInput ? await readCapturedLayers(dataDir) : []
    const currentConfig = rawCfg()
    // Prefer the highest captured explicit channels[] (even []), matching the
    // value-selection table; fall back to the effective array when no capture
    // layer mentions it. A higher row's partial config must not hide legacy
    // channels[] that still need credential extraction and sanitization.
    const capturedChannels = chooseCapturedValue(layers, 'channels')
    const channelsSource = capturedChannels.found && Array.isArray(capturedChannels.value)
      ? capturedChannels.value
      : (Array.isArray(currentConfig.channels) ? currentConfig.channels : [])
    const channelRes = await migrateChannels({ channels: channelsSource, credentials: services.credentials })
    if (channelRes.error !== undefined) {
      state.keys.channels = 'pending'
    } else {
      state.channelCredentials = { ...(state.channelCredentials ?? {}), ...channelRes.channelCredentials }
    }
    const targets = computeMigrationTargets({
      currentConfig,
      layers,
      migratedChannels: channelRes.error === undefined ? channelRes.channels : currentConfig.channels,
      captureMissing: state.captureMissing,
    })
    state._targets = { ...targets.desired, channels: stripChannelSecrets(targets.desired.channels), workspacesDone: state.keys.workspaces === 'done' }
    state.targetDegraded = targets.degraded === true
    // Already-done channels with no plaintext and matching shape can be marked done without an edit.
    if (channelRes.error === undefined) {
      const sameChannels = safeJson(stripChannelSecrets(currentConfig.channels ?? [])) === safeJson(state._targets.channels)
      if (sameChannels && (state.keys.channels === 'todo' || state.keys.channels === 'writing' || state.keys.channels === 'pending')) state.keys.channels = 'done'
      else if (!sameChannels) state.keys.channels = state.keys.channels === 'done' ? 'pending' : (state.keys.channels === 'writing' ? 'writing' : 'todo')
    }
    const keysToWrite = []
    for (const key of ['inboundMode', 'allowedSenderIds', 'allowPromptInjection', 'includeFinalAnswer', 'answerApprovals']) {
      if (safeJson(currentConfig[key]) === safeJson(targets.desired[key])) {
        if (state.keys[key] !== 'done') state.keys[key] = 'done'
      } else if (state.keys[key] !== 'failed' && state.keys[key] !== 'manual') {
        keysToWrite.push(key)
      }
    }
    if (state.keys.channels === 'todo' || state.keys.channels === 'writing') keysToWrite.push('channels')
    if (keysToWrite.length === 0) {
      verifyAgainstLive(state, currentConfig)
      // Any key still not matching its target must be pending (or done if target matches).
      for (const key of ['inboundMode', 'allowedSenderIds', 'allowPromptInjection', 'includeFinalAnswer', 'answerApprovals']) {
        if (safeJson(currentConfig[key]) !== safeJson(targets.desired[key]) && state.keys[key] === 'done') state.keys[key] = 'pending'
      }
      await finalizeMigrationState(state)
      return
    }
    for (const key of keysToWrite) state.keys[key] = 'writing'
    state.phase = 'writing'
    state.writerActivationId = activationId
    state.writerEpoch = (state.writerEpoch ?? 0) + 1
    state._targets = { ...targets.desired, channels: stripChannelSecrets(targets.desired.channels), workspacesDone: state.keys.workspaces === 'done' }
    migrationState = state
    securityFailClosed = true
    await writeMigrationState(dataDir, state).catch(() => {})

    const editor = services.configEditor
    const entry = (() => { try { return ctx?.fiber?.entry } catch { return undefined } })()
    const patch = {
      inboundMode: targets.desired.inboundMode,
      allowedSenderIds: targets.desired.allowedSenderIds,
      allowPromptInjection: targets.desired.allowPromptInjection,
      includeFinalAnswer: false,
      answerApprovals: false,
      channels: state._targets.channels,
    }
    let editError
    if (editor === undefined || typeof editor.edit !== 'function' || entry === undefined) {
      editError = 'configEditor unavailable'
    } else {
      try {
        // Do not await inside an effect disposer; this is an async worker task.
        await editor.edit(entry, current => ({ ...current, ...patch }))
      } catch (error) {
        editError = errorMessage(error)
      }
    }
    if (disposed) return
    if (editError !== undefined) {
      // Row-level rejection: only writing keys remain pending; already-done stay done.
      for (const key of keysToWrite) {
        if (state.keys[key] === 'writing') state.keys[key] = 'pending'
      }
      state.phase = 'pending'
      securityFailClosed = SECURITY_KEYS.some(key => state.keys[key] !== 'done')
      migrationState = state
      await finalizeMigrationState(state)
      return
    }
    const live = rawCfg()
    verifyAgainstLive(state, live)
    for (const key of keysToWrite) {
      if (state.keys[key] === 'writing') state.keys[key] = 'pending'
    }
    await finalizeMigrationState(state)
  }

  const migrationPathsInput = (dir) => join(dir, 'migration-input')

  // ---- skill provider -----------------------------------------------------
  const registerSkill = async () => {
    const skills = services.skills
    if (skills === undefined || typeof skills.registerProvider !== 'function') return
    try {
      const entryPath = fileURLToPath(new URL('./skills/dsh-lark-bridge/SKILL.md', import.meta.url))
      let raw = ''
      try { raw = await readFile(entryPath, 'utf8') } catch { return }
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
      if (match === null) return
      const front = match[1]
      const nameMatch = /^name:\s*['"]?([^'"\r\n]+)['"]?\s*$/m.exec(front)
      const descMatch = /^description:\s*['"]?([^'"\r\n]+)['"]?\s*$/m.exec(front)
      const skillName = nameMatch?.[1]?.trim()
      const skillDesc = descMatch?.[1]?.trim()
      if (!skillName || !skillDesc) return
      const content = raw.slice(match[0].length).trim()
      const candidate = {
        name: skillName,
        description: skillDesc,
        invocation: { modelInvocable: true, userInvocable: true },
        provider: 'dsh-lark-bridge',
        source: 'bundled',
        // DSH 0.3.0 dsh-skill BUNDLED_SKILL_RANK = 600 (we intentionally do not
        // import @deepseek-ai/dsh-skill; see COMPLIANCE §3.1/§8.1).
        rank: 600,
        locator: entryPath,
        resourceBase: { kind: 'opaque', description: 'Lark bridge guide; use /lark-notify or dsh-feishu commands.' },
      }
      const provider = {
        name: 'dsh-lark-bridge',
        list: async () => [candidate],
        get: async () => {
          const { rank: _rank, locator: _locator, ...summary } = candidate
          return { ...summary, content }
        },
      }
      const dispose = skills.registerProvider(() => provider)
      if (typeof dispose === 'function') {
        skillProviderDisposer = dispose
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => { try { dispose() } catch {} }, 'lark-bridge: skill provider')
        }
      }
      // A pre-0.6 filesystem skill with the same name can win the agent-scoped
      // skill merge and leave users invoking stale instructions. Agent-scoped
      // filesystem providers are not visible to host-level skills.list(), so
      // probe the known DSH skill roots in addition to the host-layer catalog.
      // Surface the conflict in status/log; never touch the user's skill files.
      skillConflict = undefined
      try {
        const roots = []
        const seenRoots = new Set()
        const addRoot = (source, root) => {
          if (typeof root !== 'string' || root === '') return
          const key = `${source}\u0000${root}`
          if (seenRoots.has(key)) return
          seenRoots.add(key)
          roots.push({ source, root })
        }
        addRoot('user-agents', join(homedir(), '.agents', 'skills'))
        addRoot('user-dsh', join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'skills'))
        const addProjectRoot = (projectPath) => {
          if (typeof projectPath !== 'string' || projectPath === '') return
          addRoot('project-agents', join(projectPath, '.agents', 'skills'))
          addRoot('project-dsh', join(projectPath, '.dsh', 'skills'))
        }
        try {
          const workspaces = await Promise.resolve(services.workspaceRegistry?.list?.() ?? [])
          for (const workspace of Array.isArray(workspaces) ? workspaces : []) addProjectRoot(workspace?.path)
        } catch {}
        try {
          const bindings = await bridge.listBindings()
          for (const entry of Array.isArray(bindings) ? bindings : []) addProjectRoot(entry?.workspacePath)
        } catch {}
        for (const { source, root } of roots) {
          const locator = join(root, skillName, 'SKILL.md')
          if (await pathExists(locator)) {
            skillConflict = { provider: 'filesystem', source, locator }
            break
          }
        }
        if (skillConflict === undefined) {
          const listed = typeof skills.list === 'function' ? await skills.list() : undefined
          const winner = Array.isArray(listed) ? listed.find(item => item?.name === skillName) : undefined
          if (winner !== undefined && (winner.provider !== 'dsh-lark-bridge' || winner.source !== 'bundled')) {
            skillConflict = {
              provider: typeof winner.provider === 'string' ? winner.provider : '',
              source: typeof winner.source === 'string' ? winner.source : '',
              ...(typeof winner.locator === 'string' ? { locator: winner.locator } : {}),
            }
          }
        }
        if (skillConflict !== undefined) {
          logger.warn(`[lark-bridge] skill conflict: ${skillName} is shadowed by ${skillConflict.source}/${skillConflict.provider}${skillConflict.locator === undefined ? '' : ` at ${skillConflict.locator}`}; remove or rename the older filesystem skill to use the bundled guide.`)
        }
      } catch {}
    } catch (error) {
      logger.warn(`[lark-bridge] skill registration failed: ${errorMessage(error)}`)
    }
  }

  // ---- slash commands (optional) -----------------------------------------
  const registerCommands = () => {
    const commands = services.commands
    if (commands === undefined || typeof commands.register !== 'function') return
    try {
      const dispose = commands.register({
        name: 'lark-notify',
        description: 'Feishu/Lark bridge: test [text] | status | route. Webhook secrets are configured only in the settings panel.',
        input: { hint: 'test [text] | status | route' },
        recordInput: false,
        handler: async (invocation) => {
          const input = String(invocation?.rawInput ?? '').trim()
          if (input === '' || input === 'status') return { kind: 'success', text: statusText() }
          if (input === 'route' || input.startsWith('route ')) return { kind: 'success', text: '请在终端运行 dsh-feishu route <group> [folder] [--create] 建立绑定；webhook 请在本插件设置面板填写。' }
          if (input === 'test' || input.startsWith('test ')) {
            const text = input.slice('test'.length).trim() || 'dsh-lark-bridge 测试通知'
            const ok = delivery.enqueue({ category: 'test', broadcast: true, text })
            return ok ? { kind: 'success', text: '测试通知已加入发送队列。' } : { kind: 'error', text: '没有可用的已配置 webhook 绑定；请先在设置面板配置。' }
          }
          return { kind: 'error', text: '用法: /lark-notify test [text] | status | route（setup 已由设置面板取代）' }
        },
      })
      if (typeof dispose === 'function') {
        commandDisposer = dispose
        if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { dispose() } catch {} }, 'lark-bridge: command')
      }
    } catch (error) {
      logger.warn(`[lark-bridge] command registration failed: ${errorMessage(error)}`)
    }
  }

  // ---- panel RPC ----------------------------------------------------------
  const registerPanel = () => {
    if (typeof ctx.inject !== 'function') return
    try {
      ctx.inject(['connection', 'webServer'], (scope) => {
        try {
          const dispose = scope.connection.rpc.handle('/lark-bridge', (method, payload, signal, peer) => handlePanelRpc({
            getConfig: () => liveConfig(),
            getBindings: () => bridge.listBindings(),
            getPanelState: async () => ({
              cli: {
                configured: typeof cliInfo.path === 'string' && cliInfo.path !== '',
                source: cliInfo.source,
                ...(typeof cliInfo.path === 'string' ? { path: cliInfo.path } : {}),
              },
              migration: migrationSummary(),
              capabilities: {
                configWritable: services.configEditor !== undefined,
                credentialsWritable: services.credentials !== undefined,
              },
            }),
            setWebhook: (input) => bridge.setWebhook(input),
            clearWebhook: (input) => bridge.clearWebhook(input),
            testWebhook: (input) => bridge.testWebhook(input),
            updateConfig: async (patch) => {
              const editor = services.configEditor
              const entry = (() => { try { return ctx.fiber?.entry } catch { return undefined } })()
              if (editor === undefined || typeof editor.edit !== 'function' || entry === undefined) {
                return { ok: false, code: 'editor-unavailable', message: 'Configuration cannot be saved in this profile' }
              }
              try {
                await editor.edit(entry, current => ({ ...current, ...patch }))
                return { ok: true, value: { saved: true } }
              } catch (error) {
                return { ok: false, code: 'config-write-failed', message: errorMessage(error) }
              }
            },
            logger,
          }, method, payload, signal, peer))
          if (typeof scope.effect === 'function' && typeof dispose === 'function') {
            scope.effect(() => () => { try { dispose() } catch {} }, 'lark-bridge: panel rpc')
          }
          panelDispose = dispose
        } catch (error) {
          logger.warn(`[lark-bridge] panel RPC registration failed: ${errorMessage(error)}`)
        }
      })
    } catch (error) {
      logger.warn(`[lark-bridge] panel injection failed: ${errorMessage(error)}`)
    }
  }

  // ---- lifecycle / listeners / timers ------------------------------------
  engine.install(ctx)
  bridge.install(ctx)
  registerPanel()

  let bootstrapPromise
  const bootstrap = async () => {
    try {
      await bridge.ensureMapping()
    } catch (error) {
      logger.warn(`[lark-bridge] mapping load failed: ${errorMessage(error)}`)
    }
    if (disposed) return
    await registerSkill()
    registerCommands()
    try { await bridge.refreshConfigCache() } catch {}
    if (disposed) return
    // Load existing migration state before outbox/consumer work starts.
    try {
      if (await pathExists(join(dataDir, 'migration.json'))) {
        migrationState = await readMigrationState(dataDir)
        securityFailClosed = migrationState.phase !== 'done' && SECURITY_KEYS.some(key => migrationState.keys[key] !== 'done')
      }
    } catch {}
    if (disposed) return
    try { await outbox.start() } catch (error) { logger.warn(`[lark-bridge] outbox start failed: ${errorMessage(error)}`) }
    if (disposed) return
    await runMigration().catch(error => logger.warn(`[lark-bridge] migration failed: ${errorMessage(error)}`))
    if (disposed) return
    // lark-cli event consumer (optional; needs subprocess + resolved CLI).
    if (liveConfig().consumeBotEvents === true && typeof cliInfo.path === 'string' && cliInfo.path !== '' && services.subprocess !== undefined) {
      consumer = new EventConsumer({
        subprocess: services.subprocess,
        cliPath: cliInfo.path,
        logger,
        onEvent: (payload) => { void bridge.handleInboundMessage(payload).catch(error => logger.warn(`[lark-bridge] inbound handler failed: ${errorMessage(error)}`)) },
        onStatus: () => {},
        scheduler,
      })
      consumer.start()
    }
    if (liveConfig().smokeTest === true) {
      delivery.enqueue({ category: 'test', broadcast: true, text: 'dsh-lark-bridge 测试通知' })
    }
  }
  bootstrapPromise = bootstrap()

  // Main effect: cleanup is idempotent and awaitable for outbox/drain, but it
  // never awaits a migration edit (which would deadlock with config restart).
  ctx.effect(() => async () => {
    if (disposed) return
    disposed = true
    try {
      if (consumer !== undefined) { const c = consumer; consumer = undefined; await c.stop() }
    } catch {}
    try {
      const currentRoot = rootFiberStateOf(ctx)
      if (rootActiveState !== undefined && currentRoot !== undefined && currentRoot !== rootActiveState) engine.sendGoodbye()
    } catch {}
    try { engine.dispose() } catch {}
    try { bridge.dispose() } catch {}
    try { await delivery.whenIdle() } catch {}
    try { delivery.close() } catch {}
    // Never await bootstrap/migration here: configEditor.edit() may be what is
    // restarting this plugin, and waiting for it from disposal would deadlock.
    try { await outbox.stop() } catch {}
    try { if (typeof panelDispose === 'function') await panelDispose() } catch {}
    try { if (typeof commandDisposer === 'function') commandDisposer() } catch {}
    try { if (typeof skillProviderDisposer === 'function') skillProviderDisposer() } catch {}
  }, 'lark-bridge: lifecycle')

  return { bridge, engine, outbox, delivery, buildStatus, statusText }
}
