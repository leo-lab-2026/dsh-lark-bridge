/**
 * Bridge service: workspace mapping, channel/workspace routing, inbound safety
 * gates, conversation continuation, and Feishu question/approval answerers.
 * Contract: docs/design/COMPLIANCE-DESIGN.md §6/§10 (v14).
 */
import { createHash, randomUUID } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import { basename, join } from 'node:path'
import {
  atomicWriteJson,
  credentialKeyFor,
  credentialKeyForBinding,
  ensureDir,
  longestPrefixMatch,
  readJsonFile,
  redactText,
  sanitizeLabel,
  stringList,
  truncate,
  uuidv7,
  isCredentialKeyForScope,
} from './util.js'

const IDLE_PENDING = new Set(['question', 'approval'])

/** Normalize a 0.5 event or flattened lark-cli event to the fields we use. */
export function normalizeInboundEvent(payload) {
  if (payload === null || typeof payload !== 'object') return undefined
  let type = payload.type
  let source = payload
  if (payload.event !== undefined && typeof payload.event === 'object') {
    type = type ?? payload.header?.event_type
    const message = payload.event.message ?? {}
    source = {
      type: payload.header?.event_type ?? 'im.message.receive_v1',
      message_id: message.message_id,
      chat_id: message.chat_id,
      message_type: message.message_type,
      content: message.content,
      mentions: message.mentions,
      root_id: message.root_id,
      parent_id: message.parent_id,
      reply_to: message.parent_id,
      sender_type: payload.event.sender?.sender_type,
      sender_id: payload.event.sender?.sender_id?.open_id ?? payload.event.sender?.sender_id?.user_id ?? payload.event.sender?.sender_id?.union_id,
    }
  }
  if (type !== undefined && type !== 'im.message.receive_v1') return undefined
  let text = ''
  let mentions = Array.isArray(source.mentions) ? source.mentions : []
  let content = source.content
  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (typeof parsed.text === 'string') text = parsed.text
        else if (typeof parsed.content === 'string') text = parsed.content
        else text = trimmed
      } catch {
        text = content
      }
    } else {
      text = content
    }
  } else if (content !== null && typeof content === 'object') {
    text = typeof content.text === 'string' ? content.text : ''
  }
  const messageId = source.message_id ?? payload.message_id ?? ''
  const chatId = source.chat_id ?? payload.chat_id ?? ''
  const senderId = source.sender_id ?? payload.sender_id ?? ''
  const senderType = source.sender_type ?? payload.sender_type ?? 'user'
  if (typeof chatId !== 'string' || chatId === '' || typeof messageId !== 'string' || messageId === '') return undefined
  return {
    type: 'im.message.receive_v1',
    messageId,
    chatId,
    senderId: String(senderId),
    senderType: String(senderType),
    messageType: source.message_type ?? payload.message_type ?? 'text',
    content,
    text,
    mentions,
    rootId: source.root_id ?? payload.root_id,
    replyTo: source.reply_to ?? payload.reply_to ?? source.parent_id ?? payload.parent_id,
    mentionedBot: typeof payload.mentionedBot === 'boolean' ? payload.mentionedBot : undefined,
  }
}

/**
 * Pure inbound gate (§10.1 steps 1–5). No side effects. Caller checks binding
 * existence and then performs actions only when allow===true.
 */
export function evaluateInboundAccess({ config, senderId, senderType, isSelfBot = false, mentionedBot, action, hasBinding = true, duplicate = false }) {
  if (duplicate === true || senderType !== 'user' || isSelfBot === true) return { allow: false, reason: 'ignore' }
  if (hasBinding !== true) return { allow: false, reason: 'unknown-chat' }
  if (config.inboundMode === 'mentions' && mentionedBot !== true) return { allow: false, reason: 'not-mentioned' }
  const allowed = stringList(config.allowedSenderIds)
  if (allowed.length === 0 || !allowed.includes(String(senderId ?? ''))) return { allow: false, reason: 'sender-not-allowed' }
  if (action === 'prompt' || action === 'list' || action === 'use') {
    if (config.allowPromptInjection !== true) return { allow: false, reason: 'injection-disabled' }
  } else if (action === 'answer-question') {
    if (config.answerQuestions !== true) return { allow: false, reason: 'questions-disabled' }
  } else if (action === 'answer-approval') {
    if (config.answerApprovals !== true) return { allow: false, reason: 'approvals-disabled' }
  } else {
    return { allow: false, reason: 'unsupported-action' }
  }
  return { allow: true, reason: 'ok' }
}

function optionsOf(question) {
  if (!Array.isArray(question?.options)) return []
  return question.options.map(option => {
    if (typeof option === 'string') return { label: option }
    return { label: typeof option?.label === 'string' ? option.label : String(option?.label ?? '') }
  }).filter(option => option.label !== '')
}

/** Parse a Feishu text answer into AskUserQuestionAnswer for the given request. */
export function answerFromText(questions, rawText) {
  const list = Array.isArray(questions) ? questions : []
  if (list.length === 0) return undefined
  const text = String(rawText ?? '').trim()
  if (text === '') return undefined
  const answers = list.map((question, index) => {
    const id = typeof question?.id === 'string' ? question.id : `q${index}`
    const options = optionsOf(question)
    if (index === 0 && options.length > 0) {
      const numeric = /^\d{1,2}(?:\s*[,，、]\s*\d{1,2})*$/.test(text)
      if (numeric) {
        const selected = text.split(/\s*[,，、]\s*/).map(part => options[Number(part) - 1]?.label).filter(Boolean)
        if (selected.length > 0) return { id, selected }
      }
      const exact = options.find(option => option.label === text)
      if (exact !== undefined) return { id, selected: [exact.label] }
    }
    return { id, selected: [], custom: text }
  })
  return { answers }
}

/** Parse approval reply text into ApprovalOutcome or undefined. */
export function approvalDecisionFromText(rawText) {
  const text = String(rawText ?? '').trim()
  if (/^(允许|同意|批准|allow|yes|y|1)$/i.test(text)) return 'allowed-once'
  if (/^(拒绝|不同意|deny|no|n|2)$/i.test(text)) return 'rejected'
  return undefined
}

export function buildGroupName(serverLabel, workspaceTitle) {
  const label = sanitizeLabel(serverLabel)
  const title = sanitizeLabel(workspaceTitle) || 'workspace'
  const raw = label !== '' ? `${label}-${title}` : title
  if (raw.length <= 60) return raw
  const suffix = createHash('sha1').update(raw).digest('hex').slice(0, 6)
  return `${raw.slice(0, 53)}-${suffix}`
}

export function buildDocsRootName(serverLabel) {
  return `DSH-${sanitizeLabel(serverLabel) || 'host'}`
}

/** A late answer this long after a Feishu wait times out is still recognized as late. */
const LATE_ANSWER_WINDOW_MS = 10 * 60 * 1000

export class BridgeService {
  /**
   * @param {object} options
   * @param {() => Record<string, any>} options.getConfig plain live config
   * @param {string} options.dataDir
   * @param {object} options.ctx host context (agents, sessionController, workspaceRegistry, sessionTitle, credentials)
   * @param {object} [options.logger]
   * @param {(chatId: string, text: string) => unknown} [options.reply]
   * @param {(sessionId: string) => string} [options.codeOf]
   * @param {(url: string, secret: string, text: string) => Promise<{ok: boolean, code?: string}>} [options.postDirect]
   * @param {() => number} [options.now]
   */
  constructor(options) {
    this.getConfig = options.getConfig
    this.dataDir = options.dataDir
    this.ctx = options.ctx ?? {}
    this.logger = options.logger
    this.reply = options.reply
    this.codeOf = options.codeOf ?? (() => '')
    this.postDirect = options.postDirect
    this.now = options.now ?? Date.now
    this.mapping = undefined
    this.pending = new Map()
    this.expiredPending = new Map()
    this.handledIds = new Set()
    this.lastLists = new Map()
    this.currentBySender = new Map()
    this.disposed = false
    if (this.ctx.workspaceRegistry === undefined) {
      try { this.ctx.workspaceRegistry = this.ctx.get?.('workspaceRegistry') } catch {}
    }
    if (this.ctx.agents === undefined) {
      try { this.ctx.agents = this.ctx.get?.('agents') } catch {}
    }
    if (this.ctx.sessionController === undefined) {
      try { this.ctx.sessionController = this.ctx.get?.('sessionController') } catch {}
    }
    if (this.ctx.sessionTitle === undefined) {
      try { this.ctx.sessionTitle = this.ctx.get?.('sessionTitle') } catch {}
    }
    if (this.ctx.credentials === undefined) {
      try { this.ctx.credentials = this.ctx.get?.('credentials') } catch {}
    }
  }

  #log(level, message) {
    const fn = this.logger?.[level]
    if (typeof fn === 'function') fn(`[lark-bridge] ${redactText(message)}`)
  }

  mappingPath() { return join(this.dataDir, 'workspaces.json') }

  defaultMapping() {
    const cfg = this.getConfig()
    const serverLabel = this.serverLabel(cfg)
    return {
      version: 1,
      serverLabel,
      docsRoot: { name: this.docsRootName(cfg, serverLabel), token: '' },
      workspaces: {},
      updatedAt: new Date(this.now()).toISOString(),
    }
  }

  serverLabel(cfg = this.getConfig()) {
    const explicit = sanitizeLabel(cfg.serverLabel ?? '')
    if (explicit !== '') return explicit
    return sanitizeLabel(osHostname().split('.')[0] ?? '') || 'dsh'
  }

  docsRootName(cfg = this.getConfig(), serverLabel = this.serverLabel(cfg)) {
    const explicit = sanitizeLabel(cfg.docsRootName ?? '')
    return explicit !== '' ? explicit : buildDocsRootName(serverLabel)
  }

  async ensureMapping() {
    if (this.mapping !== undefined) return this.mapping
    const raw = await readJsonFile(this.mappingPath(), undefined)
    if (raw !== null && typeof raw === 'object') {
      this.mapping = {
        ...this.defaultMapping(),
        ...raw,
        docsRoot: { ...(this.defaultMapping().docsRoot), ...(raw.docsRoot ?? {}) },
        workspaces: raw.workspaces !== null && typeof raw.workspaces === 'object' ? raw.workspaces : {},
      }
    } else {
      this.mapping = this.defaultMapping()
    }
    return this.mapping
  }

  async reloadMapping() {
    this.mapping = undefined
    return this.ensureMapping()
  }

  async saveMapping(mapping = this.mapping) {
    await ensureDir(this.dataDir, 0o700)
    mapping.updatedAt = new Date(this.now()).toISOString()
    await atomicWriteJson(this.mappingPath(), mapping, { mode: 0o600 })
    this.mapping = mapping
  }

  workspaceList() {
    let list = []
    try { list = this.ctx.workspaceRegistry?.list?.() ?? [] } catch { list = [] }
    if (Array.isArray(list) && list.length > 0) {
      return list.map(item => ({
        id: String(item.id ?? ''),
        path: String(item.path ?? ''),
        title: String(item.title ?? item.name ?? basename(String(item.path ?? ''))),
      })).filter(item => item.id !== '')
    }
    return Object.entries(this.mapping?.workspaces ?? {}).map(([id, entry]) => ({
      id,
      path: String(entry?.path ?? ''),
      title: String(entry?.name ?? basename(String(entry?.path ?? ''))),
    })).filter(item => item.id !== '')
  }

  /** Raw channel entries from live Config, first chatId wins, no plaintext usage. */
  channelEntries() {
    const cfg = this.getConfig()
    const channels = Array.isArray(cfg.channels) ? cfg.channels : []
    const seen = new Set()
    const result = []
    for (const item of channels) {
      if (item === null || typeof item !== 'object' || typeof item.chatId !== 'string' || item.chatId === '') continue
      if (seen.has(item.chatId)) continue
      seen.add(item.chatId)
      result.push({
        chatId: item.chatId,
        name: typeof item.name === 'string' && item.name !== '' ? item.name : 'channel',
        cwdPrefixes: Array.isArray(item.cwdPrefixes) ? item.cwdPrefixes.filter(p => typeof p === 'string' && p !== '') : [],
        groupName: typeof item.groupName === 'string' ? item.groupName : '',
        workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : '',
        credentialKey: credentialKeyFor('channel', item.chatId),
        legacyCredentialKey: typeof item.credentialKey === 'string' ? item.credentialKey : '',
      })
    }
    return result
  }

  workspaceEntries() {
    const workspaces = this.mapping?.workspaces ?? {}
    return Object.entries(workspaces).filter(([, entry]) => entry !== null && typeof entry === 'object').map(([id, entry]) => ({
      id,
      name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : basename(String(entry.path ?? id)),
      path: typeof entry.path === 'string' ? entry.path : '',
      chatId: typeof entry.chatId === 'string' ? entry.chatId : '',
      groupName: typeof entry.groupName === 'string' ? entry.groupName : '',
      docFolderToken: typeof entry.docFolderToken === 'string' ? entry.docFolderToken : '',
      credentialKey: credentialKeyFor('workspace', id),
      legacyCredentialKey: typeof entry.webhookCredentialKey === 'string' ? entry.webhookCredentialKey : '',
    }))
  }

  #channelBinding(entry) {
    return {
      kind: 'channel',
      chatId: entry.chatId,
      name: entry.name,
      groupName: entry.groupName || entry.name,
      cwdPrefixes: entry.cwdPrefixes,
      workspaceId: entry.workspaceId || undefined,
      credentialKey: entry.credentialKey,
      label: entry.name,
    }
  }

  #workspaceBinding(entry) {
    return {
      kind: 'workspace',
      id: entry.id,
      name: entry.name,
      groupName: entry.groupName || entry.name,
      chatId: entry.chatId,
      path: entry.path,
      cwdPrefixes: entry.path !== '' ? [entry.path] : [],
      credentialKey: entry.credentialKey,
      label: entry.name,
    }
  }

  /** Effective binding by chatId: explicit channel > workspace mapping. */
  bindingByChatId(chatId) {
    if (typeof chatId !== 'string' || chatId === '') return undefined
    const channel = this.channelEntries().find(entry => entry.chatId === chatId)
    if (channel !== undefined) return this.#channelBinding(channel)
    const workspace = this.workspaceEntries().find(entry => entry.chatId === chatId)
    return workspace !== undefined ? this.#workspaceBinding(workspace) : undefined
  }

  /** Effective binding by CWD: channel longest prefix > workspace longest prefix > empty-prefix channel fallback. */
  bindingForCwd(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return undefined
    const channels = this.channelEntries()
    let bestChannel
    let bestLen = 0
    for (const channel of channels) {
      const length = longestPrefixMatch(cwd, channel.cwdPrefixes)
      if (length > bestLen) { bestChannel = channel; bestLen = length }
    }
    if (bestChannel !== undefined) return this.#channelBinding(bestChannel)
    let bestWorkspace
    bestLen = 0
    for (const workspace of this.workspaceEntries()) {
      if (workspace.chatId === '') continue
      const length = longestPrefixMatch(cwd, [workspace.path])
      if (length > bestLen) { bestWorkspace = workspace; bestLen = length }
    }
    if (bestWorkspace !== undefined) return this.#workspaceBinding(bestWorkspace)
    const fallback = channels.find(channel => channel.cwdPrefixes.length === 0)
    return fallback !== undefined ? this.#channelBinding(fallback) : undefined
  }

  bindingForSession(sessionId, cwdHint) {
    let cwd = cwdHint
    if (typeof cwd !== 'string' || cwd === '') {
      try {
        const agent = this.ctx.agents?.get?.(sessionId)
        cwd = agent?.session?.header?.cwd
      } catch {}
    }
    return this.bindingForCwd(cwd)
  }

  /** Is this binding shadowed by a channel with the same chatId? */
  effectiveness(binding) {
    if (binding?.kind === 'workspace' && typeof binding.chatId === 'string' && binding.chatId !== '') {
      const channel = this.channelEntries().find(entry => entry.chatId === binding.chatId)
      if (channel !== undefined) return { effective: false, shadowedBy: { kind: 'channel', chatId: channel.chatId } }
    }
    return { effective: true }
  }

  /** Resolve a BindingRef to its canonical binding or undefined. */
  resolveBindingRef(ref) {
    if (ref === null || typeof ref !== 'object') return undefined
    if (ref.kind === 'channel' && typeof ref.chatId === 'string') {
      const entry = this.channelEntries().find(item => item.chatId === ref.chatId)
      return entry !== undefined ? this.#channelBinding(entry) : undefined
    }
    if (ref.kind === 'workspace' && typeof ref.id === 'string') {
      const entry = this.workspaceEntries().find(item => item.id === ref.id)
      return entry !== undefined ? this.#workspaceBinding(entry) : undefined
    }
    return undefined
  }

  /** Binding used for an outbox target (`workspace:<id>` or `chat:<chatId>`). */
  bindingForTarget(target) {
    if (typeof target !== 'string') return undefined
    const index = target.indexOf(':')
    if (index < 0) return undefined
    const kind = target.slice(0, index)
    const id = target.slice(index + 1)
    if (kind === 'chat') return this.bindingByChatId(id)
    if (kind === 'workspace') {
      const workspace = this.workspaceEntries().find(item => item.id === id)
      if (workspace === undefined) return undefined
      if (workspace.chatId !== '') {
        const channel = this.channelEntries().find(item => item.chatId === workspace.chatId)
        if (channel !== undefined) return this.#channelBinding(channel)
      }
      return this.#workspaceBinding(workspace)
    }
    return undefined
  }

  /** Outbox send-text target resolution (chat:<id> or workspace:<id>). */
  resolveDeliveryBinding(message) {
    if (message?.chatId !== undefined) return this.bindingByChatId(message.chatId)
    if (message?.binding != null) return message.binding
    if (typeof message?.cwd === 'string' && message.cwd !== '') return this.bindingForCwd(message.cwd)
    if (typeof message?.sessionId === 'string' && message.sessionId !== '') return this.bindingForSession(message.sessionId, message.cwd)
    return undefined
  }

  async credentialStatus(key) {
    try {
      const info = await this.ctx.credentials?.describeRecord?.(key)
      return {
        configured: info?.configured === true,
        ...(info?.kind !== undefined ? { kind: info.kind } : {}),
        writable: info?.writable === true,
      }
    } catch {
      return { configured: false, writable: false }
    }
  }

  async listBindings() {
    await this.ensureMapping()
    const channels = this.channelEntries()
    const channelByChat = new Map(channels.map(channel => [channel.chatId, channel]))
    const output = []
    for (const workspace of this.workspaceEntries()) {
      const binding = this.#workspaceBinding(workspace)
      const shadow = workspace.chatId !== '' ? channelByChat.get(workspace.chatId) : undefined
      const credential = await this.credentialStatus(binding.credentialKey)
      output.push({
        binding: { kind: 'workspace', id: workspace.id },
        label: workspace.name,
        groupName: workspace.groupName || workspace.name,
        ...(workspace.path !== '' ? { workspacePath: workspace.path } : {}),
        ...(workspace.docFolderToken !== '' ? { docFolderToken: workspace.docFolderToken } : {}),
        credential,
        effective: shadow === undefined,
        ...(shadow !== undefined ? { shadowedBy: { kind: 'channel', chatId: shadow.chatId } } : {}),
      })
    }
    for (const channel of channels) {
      const binding = this.#channelBinding(channel)
      const credential = await this.credentialStatus(binding.credentialKey)
      output.push({
        binding: { kind: 'channel', chatId: channel.chatId },
        label: channel.name,
        groupName: channel.groupName || channel.name,
        cwdPrefixes: channel.cwdPrefixes,
        ...(channel.workspaceId !== '' ? { workspaceId: channel.workspaceId } : {}),
        credential,
        effective: true,
      })
    }
    return output
  }

  async #requireBinding(ref) {
    await this.ensureMapping()
    return this.resolveBindingRef(ref)
  }

  async setWebhook({ binding: ref, url, secret }) {
    await this.ensureMapping()
    const binding = await this.#requireBinding(ref)
    if (binding === undefined) return { ok: false, code: 'binding-not-found', message: 'binding not found' }
    if (!isCredentialKeyForScope(binding.credentialKey)) return { ok: false, code: 'invalid-credential-key', message: 'derived credential key is invalid' }
    const credentials = this.ctx.credentials
    if (credentials === undefined || typeof credentials.modifyRecord !== 'function') return { ok: false, code: 'credentials-unavailable', message: 'credentials service is unavailable' }
    const payload = { url, ...(typeof secret === 'string' && secret !== '' ? { secret } : {}) }
    try {
      await credentials.modifyRecord(binding.credentialKey, async () => ({ kind: 'grant', payload }))
      this.#cacheWebhookConfigured(binding.credentialKey, true)
      return { ok: true, value: this.effectiveness(binding) }
    } catch (error) {
      return { ok: false, code: 'credential-write-failed', message: truncate(redactText(error?.message ?? 'write failed', [url, secret]), 200) }
    }
  }

  async clearWebhook({ binding: ref }) {
    await this.ensureMapping()
    const binding = await this.#requireBinding(ref)
    if (binding === undefined) return { ok: false, code: 'binding-not-found', message: 'binding not found' }
    const credentials = this.ctx.credentials
    if (credentials === undefined || typeof credentials.deleteRecord !== 'function') return { ok: false, code: 'credentials-unavailable', message: 'credentials service is unavailable' }
    try {
      await credentials.deleteRecord(binding.credentialKey)
      this.#cacheWebhookConfigured(binding.credentialKey, false)
      return { ok: true, value: this.effectiveness(binding) }
    } catch (error) {
      return { ok: false, code: 'credential-delete-failed', message: truncate(redactText(error?.message ?? 'delete failed'), 200) }
    }
  }

  async testWebhook({ binding: ref }) {
    await this.ensureMapping()
    const binding = await this.#requireBinding(ref)
    if (binding === undefined) return { ok: false, code: 'binding-not-found', message: 'binding not found' }
    const eff = this.effectiveness(binding)
    const credentials = this.ctx.credentials
    if (credentials === undefined || typeof credentials.readRecord !== 'function') return { ok: false, code: 'credentials-unavailable', message: 'credentials service is unavailable' }
    let record
    try { record = await credentials.readRecord(binding.credentialKey) } catch { record = undefined }
    const url = record?.payload?.url
    const secret = record?.payload?.secret
    if (typeof url !== 'string' || url === '') {
      return { ok: true, value: { ok: false, code: 'not-configured', message: 'webhook credential is not configured', ...eff } }
    }
    try {
      const result = await this.postDirect?.(url, typeof secret === 'string' ? secret : '', 'DSH Lark Bridge 测试通知')
      if (result?.ok) return { ok: true, value: { ok: true, ...eff } }
      return { ok: true, value: { ok: false, code: result?.code ?? 'delivery-failed', message: 'test webhook delivery failed', ...eff } }
    } catch (error) {
      return { ok: true, value: { ok: false, code: 'delivery-failed', message: truncate(redactText(error?.message ?? 'test failed', [url, typeof secret === 'string' ? secret : '']), 160), ...eff } }
    }
  }

  #cacheWebhookConfigured() {
    // Best-effort derived cache; never stores URL/secret.
    void (async () => {
      try {
        await this.ensureMapping()
        const cfg = this.getConfig()
        const serverLabel = this.serverLabel(cfg)
        const workspaces = {}
        for (const workspace of this.workspaceEntries()) {
          const configured = (await this.credentialStatus(workspace.credentialKey)).configured
          workspaces[workspace.id] = { webhookConfigured: configured }
        }
        const channels = []
        for (const channel of this.channelEntries()) {
          const configured = (await this.credentialStatus(channel.credentialKey)).configured
          channels.push({ chatId: channel.chatId, name: channel.name, webhookConfigured: configured })
        }
        await atomicWriteJson(join(this.dataDir, 'config.json'), {
          version: 1,
          serverLabel,
          docsRootName: this.docsRootName(cfg, serverLabel),
          docsRootToken: this.mapping?.docsRoot?.token ?? '',
          updatedAt: new Date(this.now()).toISOString(),
          workspaces,
          channels,
        }, { mode: 0o600 })
      } catch {}
    })()
  }

  async refreshConfigCache() {
    await this.#cacheWebhookConfigured()
  }

  /** Apply non-secret workspace metadata from an outbox workspace-set/host action. */
  async applyWorkspaceSet(payload = {}) {
    await this.ensureMapping()
    const cfg = this.getConfig()
    const serverLabel = this.serverLabel(cfg)
    const registry = this.workspaceList()
    let workspaceId = typeof payload.id === 'string' && payload.id !== '' ? payload.id : undefined
    if (workspaceId === undefined) {
      const byPath = payload.path ? registry.find(ws => ws.path === payload.path) : undefined
      const byName = payload.name ? registry.find(ws => ws.title === payload.name) : undefined
      workspaceId = byPath?.id ?? byName?.id
    }
    if (workspaceId === undefined) return { ok: false, code: 'workspace-not-found', message: 'workspace not found' }
    const current = this.mapping.workspaces[workspaceId] ?? {}
    const ws = registry.find(item => item.id === workspaceId)
    // A synthetic workspace mapping may be provisioned by `dsh-feishu route
    // --create` before any DSH workspace has that id. Explicit id + name is
    // required for such a new entry; arbitrary bare workspace-set requests
    // still fail closed.
    if (ws === undefined && current.id === undefined && (typeof payload.id !== 'string' || payload.id === '' || typeof payload.name !== 'string' || payload.name === '')) {
      return { ok: false, code: 'workspace-not-found', message: 'workspace not found' }
    }
    const title = ws?.title ?? (typeof payload.name === 'string' && payload.name !== '' ? payload.name : (current.name ?? workspaceId))
    const wsPath = ws?.path ?? (typeof payload.path === 'string' ? payload.path : (current.path ?? ''))
    const next = {
      ...current,
      id: workspaceId,
      name: typeof payload.name === 'string' && payload.name !== '' ? payload.name : (current.name ?? title),
      path: typeof payload.path === 'string' && payload.path !== '' ? payload.path : (current.path ?? wsPath),
      groupName: typeof payload.groupName === 'string' && payload.groupName !== '' ? payload.groupName : (current.groupName ?? buildGroupName(serverLabel, title)),
      updatedAt: new Date(this.now()).toISOString(),
    }
    if (typeof payload.chatId === 'string') next.chatId = payload.chatId
    if (typeof payload.docFolderToken === 'string') next.docFolderToken = payload.docFolderToken
    if (typeof payload.status === 'string') next.status = payload.status
    if (typeof payload.docsRootName === 'string' && payload.docsRootName !== '') this.mapping.docsRoot = { name: sanitizeLabel(payload.docsRootName), token: this.mapping.docsRoot?.token ?? '' }
    if (typeof payload.docsRootToken === 'string') this.mapping.docsRoot = { name: this.mapping.docsRoot?.name ?? this.docsRootName(cfg, serverLabel), token: payload.docsRootToken }
    if (typeof payload.status !== 'string' || payload.status === '') {
      if (next.chatId === '') {
        if (next.status === undefined || next.status === 'ready' || next.status === 'needs_folder' || next.status === 'needs_webhook') next.status = 'needs_group'
      } else if (['needs_group', 'needs_folder', 'needs_webhook', 'ready'].includes(next.status) || next.status === undefined) {
        next.status = next.docFolderToken ? 'ready' : 'needs_folder'
      }
    }
    this.mapping.serverLabel = serverLabel
    this.mapping.workspaces[workspaceId] = next
    await this.saveMapping(this.mapping)
    await this.refreshConfigCache()
    return { ok: true, value: { workspaceId } }
  }

  async applySync(payload = {}) {
    const list = Array.isArray(payload.workspaces) ? payload.workspaces : []
    await this.ensureMapping()
    const cfg = this.getConfig()
    const serverLabel = this.serverLabel(cfg)
    const registry = this.workspaceList()
    let created = 0
    let updated = 0
    for (const entry of list) {
      if (payload.dryRun === true) continue
      const result = await this.applyWorkspaceSet(entry)
      if (result.ok === true) updated += 1
    }
    if (payload.dryRun !== true) {
      const now = new Date(this.now()).toISOString()
      for (const workspace of registry) {
        const current = this.mapping.workspaces[workspace.id]
        if (current === undefined) {
          // New DSH workspaces get a non-secret mapping skeleton; group creation/webhook
          // attachment stays explicit (sync never creates chats or invents credentials).
          this.mapping.workspaces[workspace.id] = {
            id: workspace.id,
            name: workspace.title,
            path: workspace.path,
            groupName: buildGroupName(serverLabel, workspace.title),
            chatId: '',
            docFolderToken: '',
            status: 'needs_group',
            updatedAt: now,
          }
          created += 1
        } else {
          // Preserve every existing field (docFolderToken/chatId/webhookCredentialKey/custom).
          let changed = false
          if (typeof workspace.title === 'string' && workspace.title !== '' && current.name !== workspace.title) { current.name = workspace.title; changed = true }
          if (typeof workspace.path === 'string' && workspace.path !== '' && current.path !== workspace.path) { current.path = workspace.path; changed = true }
          if (changed) { current.updatedAt = now; updated += 1 }
        }
      }
      this.mapping.serverLabel = serverLabel
      this.mapping.docsRoot = { name: this.docsRootName(cfg, serverLabel), token: this.mapping.docsRoot?.token ?? '' }
      await this.saveMapping(this.mapping)
      await this.refreshConfigCache()
    }
    return { ok: true, value: { updated, created, dryRun: payload.dryRun === true } }
  }

  #reply(chatId, text) {
    if (typeof this.reply === 'function') {
      try {
        const result = this.reply(chatId, text)
        if (result !== null && typeof result === 'object' && typeof result.catch === 'function') result.catch(() => {})
      } catch (error) {
        this.#log('warn', `reply failed: ${error?.message ?? error}`)
      }
    }
  }

  #mentionsBot(normalized, cfg) {
    if (normalized.mentionedBot === true) return true
    const botOpenId = typeof cfg.botOpenId === 'string' ? cfg.botOpenId.trim() : ''
    const botName = typeof cfg.botName === 'string' ? cfg.botName.trim() : ''
    if (botOpenId !== '') {
      for (const mention of normalized.mentions ?? []) {
        if (mention?.id?.open_id === botOpenId || mention?.open_id === botOpenId || mention?.id === botOpenId) return true
      }
    }
    if (botName !== '') {
      if (normalized.text.includes(`@${botName}`) || (normalized.mentions ?? []).some(m => m?.name === botName)) return true
    }
    // If no bot identity is configured yet, a platform-delivered mention entry is
    // the best available local evidence; bare messages remain rejected in A mode.
    if (botOpenId === '' && botName === '') {
      if ((normalized.mentions ?? []).length > 0) return true
    }
    return false
  }

  #stripMentions(normalized, cfg) {
    let text = normalized.text
    for (const mention of normalized.mentions ?? []) {
      if (typeof mention?.key === 'string' && mention.key !== '') text = text.split(mention.key).join(' ')
      if (typeof mention?.name === 'string' && mention.name !== '') text = text.split(`@${mention.name}`).join(' ')
    }
    if (typeof cfg.botName === 'string' && cfg.botName !== '') text = text.split(`@${cfg.botName}`).join(' ')
    return text.replace(/\s+/g, ' ').trim()
  }

  #liveSessionsForChat(chatId, cfg) {
    const result = []
    let agents = []
    try { agents = this.ctx.agents?.list?.() ?? [] } catch { agents = [] }
    const seen = new Set()
    for (const agent of agents) {
      const session = agent?.session
      if (session === undefined || session === null) continue
      if (session.header?.origin === 'subagent') continue
      const sessionId = String(session.header?.id ?? session.id ?? agent.id ?? agent.session?.id ?? '')
      if (sessionId === '' || seen.has(sessionId)) continue
      const cwd = String(session.header?.cwd ?? '')
      const binding = this.bindingForCwd(cwd)
      if (binding === undefined || binding.chatId !== chatId) continue
      seen.add(sessionId)
      let title = sessionId
      try {
        const snapshot = this.ctx.sessionTitle?.get?.(session)
        const candidate = typeof snapshot === 'string' ? snapshot : snapshot?.title ?? snapshot?.text ?? snapshot?.value
        if (typeof candidate === 'string' && candidate.trim() !== '') title = candidate.trim()
      } catch {}
      result.push({ sessionId, cwd, title, binding })
    }
    return result
  }

  #latestPendingForChat(chatId) {
    let newest
    for (const entry of this.pending.values()) {
      if (entry.chatId !== chatId) continue
      if (newest === undefined || entry.createdAt > newest.createdAt) newest = entry
    }
    return newest
  }

  #settlePending(entry, value) {
    if (entry === undefined || entry.settled) return
    entry.settled = true
    if (entry.timer !== undefined) { try { entry.timer() } catch {} }
    this.pending.delete(entry.requestId)
    entry.resolve(value)
  }

  #expiredPendingForChat(chatId) {
    const marker = this.expiredPending.get(chatId)
    if (marker === undefined) return undefined
    if (this.now() - marker.expiredAt > LATE_ANSWER_WINDOW_MS) {
      this.expiredPending.delete(chatId)
      return undefined
    }
    return marker
  }

  #announcePendingTimeout(entry, cfg, timeoutMs) {
    if (this.disposed) return
    // A newer pending request for this chat is now the one Feishu answers.
    if (this.#latestPendingForChat(entry.chatId) !== undefined) return
    this.expiredPending.set(entry.chatId, {
      kind: entry.kind,
      sessionId: entry.sessionId,
      expiredAt: this.now(),
    })
    const seconds = Math.max(1, Math.round(timeoutMs / 1000))
    const label = entry.kind === 'question' ? '回答' : '授权'
    const item = entry.kind === 'question' ? '问题' : '审批'
    this.#reply(entry.chatId, `[DSH ${entry.sessionId}] ⏰ 等待${label}超时（${seconds} 秒）。飞书不再接收此${item}；${item}仍保留在 DSH 侧，请到 DSH Web 继续处理，或重新发起${item}并在时限内回复。`)
  }

  /** Create a pending Feishu question/approval and send its prompt text. */
  #awaitFeishu(kind, request, session, chatId, binding, cfg) {
    const requestId = uuidv7(this.now())
    const createdAt = this.now()
    let resolvePromise
    const promise = new Promise(resolve => { resolvePromise = resolve })
    const entry = { requestId, kind, sessionId: String(session.header?.id ?? session.id ?? ''), chatId, binding, createdAt, request, resolve: resolvePromise, timer: undefined, settled: false }
    const timeoutMs = Math.max(1, Number(cfg.answerTimeoutMs) || 600000)
    const timer = setTimeout(() => {
      if (entry.settled) return
      this.#settlePending(entry, undefined)
      this.#announcePendingTimeout(entry, cfg, timeoutMs)
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    entry.timer = () => clearTimeout(timer)
    entry.promise = promise
    this.expiredPending.delete(chatId)
    this.pending.set(requestId, entry)
    const title = entry.sessionId
    let text
    if (kind === 'question') {
      const questions = Array.isArray(request.questions) ? request.questions : []
      const lines = [`[DSH ${title}] ❓ 需要你回复`]
      for (const q of questions.slice(0, 4)) {
        if (typeof q?.question === 'string') lines.push(truncate(q.question, 400))
        optionsOf(q).forEach((opt, index) => lines.push(`${index + 1}. ${opt.label}`))
      }
      lines.push('直接文字回复序号/选项/答案即可')
      text = lines.join('\n')
    } else {
      const reason = typeof request.displayReason === 'object' && request.displayReason !== null ? (request.displayReason.zh ?? request.displayReason.en ?? '') : (request.displayReason ?? request.reason ?? '')
      text = [`[DSH ${title}] ⏳ 等待授权：${truncate(request.toolName ?? 'unknown', 80)}`, ...(String(reason) !== '' ? [`原因：${truncate(String(reason), 200)}`] : []), '回复「允许」或「拒绝」'].join('\n')
    }
    this.#reply(chatId, text)
    return entry
  }

  async handleQuestionRequest(request, next) {
    const cfg = this.getConfig()
    if (this.disposed || cfg.answerQuestions !== true) return await next()
    const allowed = stringList(cfg.allowedSenderIds)
    if (allowed.length === 0) return await next()
    const session = request?.agent?.session
    if (session === undefined || session === null || session.header?.origin === 'subagent') return await next()
    const binding = this.bindingForCwd(String(session.header?.cwd ?? ''))
    if (binding === undefined || typeof binding.chatId !== 'string' || binding.chatId === '') return await next()
    const entry = this.#awaitFeishu('question', request, session, binding.chatId, binding, cfg)
    const browserPromise = Promise.resolve().then(() => next())
    browserPromise.then(() => this.#settlePending(entry, undefined), () => this.#settlePending(entry, undefined))
    const first = await Promise.race([entry.promise, browserPromise])
    if (first === undefined) return await browserPromise
    return first
  }

  async handleApprovalRequest(request, next) {
    const cfg = this.getConfig()
    if (this.disposed || cfg.answerApprovals !== true) return await next()
    const allowed = stringList(cfg.allowedSenderIds)
    if (allowed.length === 0) return await next()
    const session = request?.agent?.session
    if (session === undefined || session === null || session.header?.origin === 'subagent') return await next()
    const binding = this.bindingForCwd(String(session.header?.cwd ?? ''))
    if (binding === undefined || typeof binding.chatId !== 'string' || binding.chatId === '') return await next()
    const entry = this.#awaitFeishu('approval', request, session, binding.chatId, binding, cfg)
    const browserPromise = Promise.resolve().then(() => next())
    browserPromise.then(() => this.#settlePending(entry, undefined), () => this.#settlePending(entry, undefined))
    const first = await Promise.race([entry.promise, browserPromise])
    if (first === undefined) return await browserPromise
    return first
  }

  install(ctx) {
    // Keep the service-access facade passed at construction. `ctx` here is
    // the raw Cordis context, where un-injected service reads (agents,
    // sessionController, sessionTitle, ...) throw; the facade resolves those
    // optional services through scoped inject scopes.
    // DSH 0.3 dispatches these waterfalls on an agent-scoped carrier and its
    // Web answerer is an earlier listener that does not call next() once it
    // accepts a request. Register globally and prepended so Feishu gets the
    // first chance; our handlers race `next()` so the Web UI can still answer.
    ctx.on('user-questions/request', (request, next) => this.handleQuestionRequest(request, next), { global: true, prepend: true })
    ctx.on('approval/request', (request, next) => this.handleApprovalRequest(request, next), { global: true, prepend: true })
  }

  dispose() {
    this.disposed = true
    for (const entry of [...this.pending.values()]) this.#settlePending(entry, undefined)
    this.expiredPending.clear()
  }

  /** List active root sessions in this group. */
  #listForChat(chatId, cfg) {
    const sessions = this.#liveSessionsForChat(chatId, cfg)
    return sessions
  }

  #sendSessionList(chatId, senderKey) {
    const cfg = this.getConfig()
    const rows = this.#listForChat(chatId, cfg)
    const order = rows.map(row => row.sessionId)
    this.lastLists.set(senderKey, { at: this.now(), order })
    if (rows.length === 0) {
      this.#reply(chatId, '当前群里没有活跃会话。')
      return
    }
    const lines = ['当前活跃会话：']
    rows.forEach((row, index) => {
      const code = this.codeOf(row.sessionId) || '------'
      lines.push(`${index + 1}. ${row.title} (#${code})`)
    })
    lines.push('发送「序号 内容」或「#会话码 内容」继续会话；「use 序号」设为默认。')
    this.#reply(chatId, lines.join('\n'))
  }

  #resolvePromptTarget(normalized, text, senderKey, chatId, cfg) {
    const sessions = this.#liveSessionsForChat(chatId, cfg)
    const byId = new Map(sessions.map(row => [row.sessionId, row]))
    const codeMatch = text.match(/#([0-9a-f]{6})\b/i)
    if (codeMatch !== null) {
      const code = codeMatch[1].toLowerCase()
      const found = sessions.find(row => (this.codeOf(row.sessionId) || '').toLowerCase() === code)
      if (found !== undefined) return { sessionId: found.sessionId, stripped: text.replace(codeMatch[0], '').trim(), explicit: true }
      return { error: `找不到会话码 #${codeMatch[1]}；发送 list 查看当前会话。` }
    }
    const numeric = text.match(/^(\d{1,2})(?:[\s.、:：,，-]+([\s\S]*))?$/)
    if (numeric !== null) {
      const list = this.lastLists.get(senderKey)
      if (list !== undefined && this.now() - list.at < 10 * 60 * 1000) {
        const sessionId = list.order[Number(numeric[1]) - 1]
        if (sessionId !== undefined && byId.has(sessionId)) return { sessionId, stripped: (numeric[2] ?? '').trim(), explicit: true }
        return { error: `序号 ${numeric[1]} 超出列表范围，发送 list 重新查看。` }
      }
    }
    const current = this.currentBySender.get(senderKey)
    if (current !== undefined && byId.has(current)) return { sessionId: current, stripped: text, explicit: false }
    const waitingIds = new Set()
    for (const entry of this.pending.values()) {
      if (entry.chatId === chatId && byId.has(entry.sessionId)) waitingIds.add(entry.sessionId)
    }
    if (waitingIds.size === 1) {
      const [sessionId] = waitingIds
      return { sessionId, stripped: text, explicit: false }
    }
    if (waitingIds.size > 1) return { needList: true, message: '当前有多个会话等待输入，无法判断发给哪个；请发送 #会话码 内容，或先发送 list。' }
    if (cfg.fallbackToLiveSession === true && sessions.length === 1) return { sessionId: sessions[0].sessionId, stripped: text, explicit: false }
    if (sessions.length > 1) return { needList: true, message: '当前有多个活跃会话，无法判断发给哪个；请发送 #会话码 内容，或先发送 list。' }
    return { error: '当前没有等待输入的会话；请先在 DSH 中发起或继续一轮对话。' }
  }

  /**
   * Handle one normalized inbound message. All gates run before any mapping /
   * state / outbox / lark-cli / prompt side effect.
   */
  async handleInboundMessage(rawPayload) {
    if (this.disposed) return { allow: false, reason: 'disposed' }
    const normalized = normalizeInboundEvent(rawPayload)
    if (normalized === undefined) return { allow: false, reason: 'ignored-event' }
    const cfg = this.getConfig()
    const messageId = normalized.messageId
    if (this.handledIds.has(messageId)) return { allow: false, reason: 'duplicate' }
    if (normalized.senderType !== 'user') return { allow: false, reason: 'non-user' }
    const binding = this.bindingByChatId(normalized.chatId)
    const mentionedBot = this.#mentionsBot(normalized, cfg)
    const baseArgs = {
      config: cfg,
      senderId: normalized.senderId,
      senderType: normalized.senderType,
      isSelfBot: false,
      mentionedBot,
      hasBinding: binding !== undefined,
      duplicate: false,
    }
    // Check base access independently of the action so pending answers use their own switch.
    if (binding === undefined) return { allow: false, reason: 'unknown-chat' }
    if (cfg.inboundMode === 'mentions' && mentionedBot !== true) return { allow: false, reason: 'not-mentioned' }
    const allowed = stringList(cfg.allowedSenderIds)
    if (allowed.length === 0 || !allowed.includes(String(normalized.senderId))) return { allow: false, reason: 'sender-not-allowed' }
    this.handledIds.add(messageId)
    if (this.handledIds.size > 1000) {
      const first = this.handledIds.values().next().value
      if (first !== undefined) this.handledIds.delete(first)
    }
    if (normalized.messageType !== 'text') {
      if (cfg.inboundMode !== 'all') this.#reply(normalized.chatId, '当前仅支持文本回复。')
      return { allow: true, action: 'unsupported-type' }
    }
    let text = this.#stripMentions(normalized, cfg)
    if (text === '') {
      if (cfg.inboundMode !== 'all') this.#reply(normalized.chatId, '请 @机器人 或在群里直接发送内容；发送 list 查看会话。')
      return { allow: true, action: 'empty' }
    }
    const lower = text.toLowerCase()
    const senderKey = `${normalized.senderId}|${normalized.chatId}`

    // Explicit list / use control commands require the same fail-closed prompt gate.
    if (['list', 'ls', 'sessions', '会话', '会话列表', '列表'].includes(lower)) {
      const gate = evaluateInboundAccess({ ...baseArgs, action: 'list' })
      if (!gate.allow) return gate
      this.expiredPending.delete(normalized.chatId)
      this.#sendSessionList(normalized.chatId, senderKey)
      return { allow: true, action: 'list' }
    }
    const useMatch = lower.match(/^(?:use|switch|choose|选|用)\s*(\d{1,2})$/)
    if (useMatch !== null) {
      const gate = evaluateInboundAccess({ ...baseArgs, action: 'use' })
      if (!gate.allow) return gate
      this.expiredPending.delete(normalized.chatId)
      const list = this.lastLists.get(senderKey)
      const sessionId = list?.order[Number(useMatch[1]) - 1]
      if (sessionId === undefined) {
        this.#reply(normalized.chatId, '先发送 list 获取会话编号，再回复「use 序号」。')
        return { allow: true, action: 'use-invalid' }
      }
      this.currentBySender.set(senderKey, sessionId)
      this.#reply(normalized.chatId, `已设为默认会话：${sessionId}。之后直接发内容即可。`)
      return { allow: true, action: 'use' }
    }

    // Pending Feishu answers for questions/approvals.
    const pending = this.#latestPendingForChat(normalized.chatId)
    if (pending !== undefined) {
      const action = pending.kind === 'question' ? 'answer-question' : 'answer-approval'
      const gate = evaluateInboundAccess({ ...baseArgs, action })
      if (!gate.allow) return gate
      if (pending.kind === 'question') {
        const questions = Array.isArray(pending.request?.questions) ? pending.request.questions : []
        const answer = answerFromText(questions, text)
        if (answer === undefined) {
          this.#reply(normalized.chatId, '请直接回复选项序号、选项文字或自定义答案。')
          return { allow: true, action: 'answer-question-invalid' }
        }
        this.#settlePending(pending, answer)
        this.#reply(normalized.chatId, `已回复该问题：${truncate(text, 120)}`)
        return { allow: true, action: 'answer-question' }
      }
      const decision = approvalDecisionFromText(text)
      if (decision === undefined) {
        this.#reply(normalized.chatId, '请回复「允许」或「拒绝」。')
        return { allow: true, action: 'answer-approval-invalid' }
      }
      this.#settlePending(pending, decision)
      this.#reply(normalized.chatId, decision === 'allowed-once' ? '已允许该操作。' : '已拒绝该操作。')
      return { allow: true, action: 'answer-approval' }
    }

    // A timed-out Feishu question/approval is no longer pending. Do not let a
    // late bare answer (for example "1" or "允许") silently become a prompt or
    // session-selection command; explain the timeout once, then allow retries.
    const expired = this.#expiredPendingForChat(normalized.chatId)
    if (expired !== undefined) {
      const explicitRoute = text.startsWith('#')
        || /^(?:use|switch|choose|选|用)\s*\d{1,2}(?:\s|$)/i.test(text)
        || /^\d{1,2}(?:[\s.、:：,，-]+\S)/.test(text)
        || normalized.replyTo !== undefined || normalized.rootId !== undefined
      this.expiredPending.delete(normalized.chatId)
      if (explicitRoute !== true) {
        const label = expired.kind === 'question' ? '回答' : '授权'
        const item = expired.kind === 'question' ? '问题' : '审批'
        this.#reply(normalized.chatId, `[DSH ${expired.sessionId}] ⏰ 飞书等待${label}已超时，刚才的消息未转发。请到 DSH Web 处理，或重新发起${item}后在时限内回复。`)
        return { allow: true, action: 'expired-pending', pendingKind: expired.kind }
      }
    }

    // Prompt injection path requires allowPromptInjection && allowed list.
    const gate = evaluateInboundAccess({ ...baseArgs, action: 'prompt' })
    if (!gate.allow) return gate
    const explicit = /^(?:#|use\b|switch\b|choose\b|list\b|ls\b|sessions\b|\d{1,2}(?:[\s.、:：,，-]|$))/i.test(text)
      || normalized.replyTo !== undefined || normalized.rootId !== undefined
    const target = this.#resolvePromptTarget(normalized, text, senderKey, normalized.chatId, cfg)
    if (target.error !== undefined || target.needList === true) {
      if (cfg.inboundMode === 'all' && explicit !== true) return { allow: true, action: 'ignored-chatter' }
      this.#reply(normalized.chatId, target.error ?? `${target.message}\n发送 list 查看会话。`)
      return { allow: true, action: target.error !== undefined ? 'target-error' : 'need-list' }
    }
    const content = (target.stripped ?? '').trim()
    if (content === '') {
      this.#reply(normalized.chatId, '收到了空指令；请带上要发送给会话的内容。')
      return { allow: true, action: 'empty-command' }
    }
    const sessionController = this.ctx.sessionController
    if (sessionController === undefined || typeof sessionController.prompt !== 'function') {
      this.#reply(normalized.chatId, '当前 DSH 会话服务不可用，无法转发。')
      return { allow: true, action: 'prompt-unavailable' }
    }
    try {
      await sessionController.prompt({
        requestId: uuidv7(this.now()),
        sessionId: target.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: content }],
      }, AbortSignal.timeout(15000))
      this.#reply(normalized.chatId, `已转给会话 ${truncate(target.sessionId, 12)}，继续执行中。`)
      return { allow: true, action: 'prompt', sessionId: target.sessionId }
    } catch (error) {
      this.#log('warn', `prompt injection failed: ${truncate(redactText(error?.message ?? error), 200)}`)
      this.#reply(normalized.chatId, `转发失败：${truncate(redactText(error?.message ?? error), 200)}`)
      return { allow: true, action: 'prompt-failed' }
    }
  }
}
