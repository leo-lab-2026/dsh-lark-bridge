/**
 * Notification engine: owns the single read-only listener set and per-category
 * timing/denoise rules. Contract: docs/design/NOTIFICATIONS.md (v14).
 */
import { basename } from 'node:path'
import { renderOptions, renderTemplate, WORKSPACE_DROP_RULE } from './render.js'
import { baseSessionCode } from '../util.js'

const FINAL_ANSWER_CATEGORIES = new Set(['complete', 'stop:blocked', 'stop:max-tokens', 'stop:aborted', 'stop:interrupted'])
const IDLE_FAMILY = new Set(['complete', 'stop:blocked', 'stop:max-tokens', 'stop:aborted', 'stop:interrupted'])
const STOP_BY_KIND = {
  blocked: 'stop:blocked',
  'max-tokens': 'stop:max-tokens',
  aborted: 'stop:aborted',
  interrupted: 'stop:interrupted',
}
const DEFAULT_BLOCKED_REASON = 'DSH 目标阻塞（详见会话轮次）'

function defaultScheduler() {
  return {
    timeout(fn, ms) {
      const timer = setTimeout(fn, Math.max(0, Number(ms) || 0))
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearTimeout(timer)
    },
    interval(fn, ms) {
      const timer = setInterval(fn, Math.max(1, Number(ms) || 1))
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    },
  }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : part?.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join(' ')
  }
  if (content !== null && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (content.content !== undefined) return contentText(content.content)
  }
  return ''
}

function messageTextFromEvent(event) {
  const data = event?.data
  if (data === null || typeof data !== 'object') return ''
  if (event.type === 'user/message') return contentText(data.message?.content ?? data.content ?? data.message ?? data)
  if (event.type === 'assistant/message') {
    return contentText(data.message?.content ?? data.content ?? data.message ?? data)
  }
  return ''
}

/**
 * Tolerant parse of ask_user_question arguments.
 * @returns {{id: string, question: string, header?: string, options?: {label: string, description?: string}[]}[]}
 */
export function parseQuestions(raw) {
  let value
  try { value = JSON.parse(raw) } catch { return [] }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) value = value.questions
  if (!Array.isArray(value)) return []
  const questions = []
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.question !== 'string' || item.question.trim() === '') continue
    const parsed = {
      id: typeof item.id === 'string' ? item.id : `q${questions.length}`,
      question: item.question.trim(),
    }
    if (typeof item.header === 'string' && item.header.trim() !== '') parsed.header = item.header.trim()
    if (Array.isArray(item.options)) {
      const options = []
      for (const option of item.options) {
        if (option === null || typeof option !== 'object') continue
        if (typeof option.label !== 'string' || option.label.trim() === '') continue
        options.push({
          label: option.label.trim(),
          ...(typeof option.description === 'string' && option.description.trim() !== '' ? { description: option.description.trim() } : {}),
        })
      }
      parsed.options = options
    }
    questions.push(parsed)
  }
  return questions
}

/** Tolerant read of `blocked_reason` from an update_goal tool call. */
export function parseBlockedReason(raw) {
  let value
  try { value = JSON.parse(raw) } catch { return undefined }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (value.action !== 'blocked') return undefined
  if (typeof value.blocked_reason !== 'string') return undefined
  const reason = value.blocked_reason.trim()
  return reason === '' ? undefined : reason
}

export class NotificationEngine {
  /**
   * @param {object} options
   * @param {() => Record<string, any>} options.getConfig returns plain config (defaults resolved)
   * @param {(message: {category: string, text: string, sessionId?: string, workspace?: {title: string, path: string}, cwd?: string, broadcast?: boolean, idempotencyKey: string}) => unknown} options.dispatch
   * @param {object} [options.logger]
   * @param {{timeout: Function, interval: Function}} [options.scheduler]
   * @param {() => number} [options.now]
   * @param {(sessionId: string, cwd?: string) => {title?: string, path?: string}} [options.resolveWorkspace]
   * @param {() => string} [options.getWebUrl]
   * @param {(session: any) => string | undefined} [options.getSessionTitle]
   */
  constructor(options) {
    this.getConfig = options.getConfig
    this.dispatch = options.dispatch
    this.logger = options.logger
    this.scheduler = options.scheduler ?? defaultScheduler()
    this.now = options.now ?? Date.now
    this.resolveWorkspace = options.resolveWorkspace ?? ((_id, cwd) => ({ title: cwd ? basename(cwd) : '', path: cwd ?? '' }))
    this.getWebUrl = options.getWebUrl ?? (() => '')
    this.getSessionTitle = options.getSessionTitle ?? (() => undefined)
    this.disposed = false
    this.intervalDisposer = undefined
    this.meta = new Map()
    this.codes = new Map()
    this.codeOwners = new Map()
    this.pending = new Map()
    this.idleTimers = new Map()
    this.lastSent = new Map()
    this.lastThrottled = new Map()
    this.statuses = new Map()
    this.lastTurnEnds = new Map()
    this.blockedReasons = new Map()
    this.stallActivity = new Map()
    this.stallLastNotify = new Map()
    this.timers = new Set()
  }

  #cfg() {
    return this.getConfig() ?? {}
  }

  #cat(id) {
    const node = this.#cfg().categories?.[id]
    return node !== null && typeof node === 'object' ? node : {}
  }

  #enabled(id) {
    return this.#cat(id).enabled !== false
  }

  #num(id, key, fallback) {
    const value = this.#cat(id)?.[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
  }

  #scheduleTimeout(fn, ms) {
    let disposer
    disposer = this.scheduler.timeout(() => {
      this.timers.delete(disposer)
      if (!this.disposed) fn()
    }, ms)
    this.timers.add(disposer)
    return disposer
  }

  #cancelTimer(disposer) {
    if (typeof disposer === 'function') {
      this.timers.delete(disposer)
      try { disposer() } catch {}
    }
  }

  #observeSession(session, event) {
    if (session === null || typeof session !== 'object') return undefined
    const id = String(session.id ?? session.header?.id ?? '')
    if (id === '') return undefined
    let record = this.meta.get(id)
    if (record === undefined) {
      record = { id, cwd: '', title: id, lastUser: '', lastAssistant: '', subagent: false }
      this.meta.set(id, record)
    }
    const header = session.header
    if (header !== null && typeof header === 'object') {
      if (typeof header.cwd === 'string') record.cwd = header.cwd
      if (header.origin === 'subagent') record.subagent = true
    }
    if (typeof session.cwd === 'string' && record.cwd === '') record.cwd = session.cwd
    try {
      const snapshot = this.getSessionTitle(session)
      const title = typeof snapshot === 'string' ? snapshot : snapshot?.title ?? snapshot?.text ?? snapshot?.value
      if (typeof title === 'string' && title.trim() !== '') record.title = title.trim()
    } catch {}
    if (event !== undefined) {
      const text = messageTextFromEvent(event)
      if (event.type === 'user/message' && text.trim() !== '') record.lastUser = text.trim()
      if (event.type === 'assistant/message' && text.trim() !== '') record.lastAssistant = text.trim()
    }
    return record
  }

  #record(id) {
    return this.meta.get(String(id)) ?? { id: String(id), cwd: '', title: String(id), lastUser: '', lastAssistant: '', subagent: false }
  }

  /** Deterministic 6-hex code with in-process collision resolution. */
  sessionCode(sessionId) {
    const id = String(sessionId)
    const existing = this.codes.get(id)
    if (existing !== undefined) return existing
    for (let salt = 0; salt < 10000; salt++) {
      const code = baseSessionCode(id, salt === 0 ? '' : `:${salt}`)
      const owner = this.codeOwners.get(code)
      if (owner === undefined || owner === id) {
        this.codes.set(id, code)
        this.codeOwners.set(code, id)
        return code
      }
    }
    const fallback = String(this.codes.size % 0xffffff).padStart(6, '0')
    this.codes.set(id, fallback)
    return fallback
  }

  #commonVars(sessionId, extra = {}) {
    const record = this.#record(sessionId)
    const workspace = this.resolveWorkspace(sessionId, record.cwd) ?? {}
    const title = typeof workspace.title === 'string' && workspace.title !== '' ? workspace.title : (record.cwd ? basename(record.cwd) : '')
    const path = typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : record.cwd
    return {
      sessionId,
      sessionCode: this.sessionCode(sessionId),
      sessionTitle: record.title || sessionId,
      workspace: title,
      workspaceTitle: title,
      workspacePath: path,
      cwd: record.cwd,
      webUrl: this.getWebUrl() ?? '',
      time: new Date(this.now()).toTimeString().slice(0, 8),
      ...extra,
    }
  }

  #canNotify(category, sessionId) {
    if (!this.#enabled(category)) return false
    const record = this.#record(sessionId)
    if (record.subagent) {
      if (IDLE_FAMILY.has(category)) return false
      if (this.#cfg().includeSubagents !== true) return false
    }
    return true
  }

  #appendCode(text, sessionId, template) {
    if (typeof template === 'string' && template.includes('{sessionCode}')) return text
    const code = this.sessionCode(sessionId)
    return text === '' ? `会话码: #${code}` : `${text}\n会话码: #${code}`
  }

  #appendFinalAnswer(text, sessionId, category) {
    if (!FINAL_ANSWER_CATEGORIES.has(category)) return text
    const cfg = this.#cfg()
    if (cfg.includeFinalAnswer !== true) return text
    const record = this.#record(sessionId)
    if (!record.lastAssistant || record.lastAssistant.trim() === '') return text
    const max = Number.isFinite(cfg.finalAnswerMaxChars) && cfg.finalAnswerMaxChars >= 0 ? cfg.finalAnswerMaxChars : 6000
    let answer = record.lastAssistant
    if (answer.length > max) answer = max === 0 ? '' : `${answer.slice(0, Math.max(0, max - 1))}…`
    if (answer === '') return text
    return `${text}\n\n最终回复:\n${answer}`
  }

  #dispatch(category, sessionId, text, idempotencyKey, template) {
    const record = this.#record(sessionId)
    const workspace = this.resolveWorkspace(sessionId, record.cwd) ?? {}
    let body = this.#appendFinalAnswer(text, sessionId, category)
    body = this.#appendCode(body, sessionId, template)
    const message = {
      category,
      text: body,
      sessionId: String(sessionId),
      cwd: record.cwd,
      workspace: { title: workspace.title ?? '', path: workspace.path ?? '' },
      idempotencyKey,
    }
    try {
      const result = this.dispatch(message)
      if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
        result.catch(error => this.logger?.warn?.(`[lark-bridge] notify dispatch failed: ${error?.message ?? error}`))
      }
    } catch (error) {
      this.logger?.warn?.(`[lark-bridge] notify dispatch failed: ${error?.message ?? error}`)
    }
  }

  #emitCategory(category, sessionId, template, vars, idempotencyKey) {
    if (!this.#canNotify(category, sessionId)) return
    const cfg = this.#cfg()
    const debounceMs = this.#num(category, 'debounceMs', 0)
    const debounceKey = `${category}:${sessionId}`
    const now = this.now()
    const last = this.lastSent.get(debounceKey)
    if (debounceMs > 0 && last !== undefined && now - last < debounceMs) return
    this.lastSent.set(debounceKey, now)
    const text = renderTemplate(template, this.#commonVars(sessionId, vars), {
      dropEmptyOptionsLine: true,
      dropEmptyVarLine: WORKSPACE_DROP_RULE,
    })
    this.#dispatch(category, sessionId, text, idempotencyKey, template)
  }

  #notifyNow(category, sessionId, throttleKey, template, vars, idempotencyKey) {
    if (!this.#canNotify(category, sessionId)) return
    if (throttleKey !== undefined) {
      const windowMs = this.#num(category, 'throttleMs', this.#num(category, 'intervalMs', 0))
      const key = `${category}:${throttleKey}`
      const now = this.now()
      const last = this.lastThrottled.get(key)
      if (windowMs > 0 && last !== undefined && now - last < windowMs) return
      this.lastThrottled.set(key, now)
    }
    this.#emitCategory(category, sessionId, template, vars, idempotencyKey)
  }

  #key(...parts) {
    return parts.join(':')
  }

  #beginPause(category, key, sessionId, template, makeVars, idempotencyKey) {
    if (!this.#canNotify(category, sessionId)) return
    if (this.pending.has(key)) return
    const graceMs = this.#num(category, 'graceMs', 0)
    const disposer = this.#scheduleTimeout(() => {
      this.pending.delete(key)
      this.#emitCategory(category, sessionId, template, makeVars(), idempotencyKey)
    }, graceMs)
    this.pending.set(key, disposer)
  }

  #settlePause(key) {
    const disposer = this.pending.get(key)
    if (disposer === undefined) return
    this.pending.delete(key)
    this.#cancelTimer(disposer)
  }

  install(ctx) {
    this.ctx = ctx
    ctx.on('session/event', (session, event) => {
      try { this.onSessionEvent(session, event) } catch (error) { this.logger?.warn?.(`[lark-bridge] session/event handler failed: ${error?.message ?? error}`) }
    })
    ctx.on('agent/status', (payload) => {
      try { this.onAgentStatus(payload?.agent ?? payload, payload?.status) } catch (error) { this.logger?.warn?.(`[lark-bridge] agent/status handler failed: ${error?.message ?? error}`) }
    })
    const stallMs = this.#num('stall', 'stallMs', 600000)
    const intervalMs = Math.max(1000, Math.min(stallMs / 4, 60000))
    this.intervalDisposer = this.scheduler.interval(() => {
      try { this.tick() } catch (error) { this.logger?.warn?.(`[lark-bridge] notification tick failed: ${error?.message ?? error}`) }
    }, intervalMs)
  }

  onSessionEvent(session, event) {
    if (this.disposed) return
    const record = this.#observeSession(session, event)
    if (record === undefined) return
    const id = record.id
    if (event?.type === 'turn/end') {
      this.lastTurnEnds.set(id, { turn: event.data?.turn, reason: event.data?.reason ?? { kind: 'completed' } })
    }
    if (event?.type === 'tool/call' && event.data?.name === 'update_goal') {
      const reason = parseBlockedReason(event.data?.arguments)
      if (reason !== undefined) this.blockedReasons.set(id, reason)
    }
    this.stallActivity.set(id, this.now())

    const commonKeyPart = id
    if (event?.type === 'approval/asked') {
      const data = event.data ?? {}
      const approvalId = String(data.id ?? '')
      const key = this.#key('permission', id, approvalId)
      const tool = data.toolName ?? data.tool ?? ''
      const reason = data.reason ?? data.displayReason ?? ''
      this.#beginPause('permission', key, id, this.#cat('permission').template, () => ({ tool, reason }), `permission:${id}:${approvalId}`)
    } else if (event?.type === 'approval/decided') {
      this.#settlePause(this.#key('permission', id, String(event.data?.id ?? '')))
    } else if (event?.type === 'tool/call' && event.data?.name === 'ask_user_question') {
      const questions = parseQuestions(event.data.arguments)
      if (questions.length > 0) {
        const callId = String(event.data.callId ?? event.data.toolCallId ?? '')
        const key = this.#key('question', id, callId)
        const multiple = questions.length > 1
        const template = multiple ? (this.#cat('question').templateMultiple ?? this.#cat('question').template) : (this.#cat('question').template ?? '')
        const itemTemplate = this.#cat('question').itemTemplate ?? '{number}. {header}\n   {question}\n   Options: {options}'
        const vars = multiple
          ? { questions: questions.map((q, index) => renderTemplate(itemTemplate, {
            number: index + 1,
            header: q.header ?? '问题',
            question: q.question,
            options: renderOptions(q.options),
          }, { dropEmptyOptionsLine: true })).join('\n') }
          : { header: questions[0].header ?? '问题', question: questions[0].question, options: renderOptions(questions[0].options) }
        this.#beginPause('question', key, id, template, () => vars, `question:${id}:${callId}:${questions.map(q => q.id).join(',')}`)
      }
    } else if (event?.type === 'tool/result') {
      const block = event.data?.message?.content?.[0]
      const callId = block?.toolCallId ?? event.data?.toolCallId ?? event.data?.callId
      if (callId !== undefined) this.#settlePause(this.#key('question', id, String(callId)))
    } else if (event?.type === 'turn/end' && event.data?.reason?.kind === 'error') {
      const failure = event.data.reason.error ?? {}
      const hasStatus = typeof failure.status === 'number'
      const vars = {
        errorLabel: hasStatus ? `${failure.code ?? 'UNKNOWN'} (HTTP ${failure.status})` : (failure.code ?? 'UNKNOWN'),
        errorCode: failure.code ?? 'UNKNOWN',
        errorStatus: hasStatus ? `HTTP ${failure.status}` : '',
        errorMessage: failure.message ?? '',
        turn: event.data.turn,
      }
      this.#notifyNow('error', id, commonKeyPart, this.#cat('error').template, vars, `error:${id}:${event.data.turn}`)
    } else if (event?.type === 'llm/retry') {
      const data = event.data ?? {}
      const threshold = this.#num('retry', 'retryThreshold', 2)
      if (Number(data.retry) >= threshold) {
        const failure = data.failure ?? {}
        const hasStatus = typeof failure.status === 'number'
        const vars = {
          retry: data.retry,
          maxRetries: data.mode === 'normal' ? data.maxRetries : '',
          maxRetriesLabel: data.mode === 'normal' ? `/${data.maxRetries}` : '',
          delaySec: Math.max(0, Math.round(Number(data.delayMs ?? 0) / 1000)),
          provider: data.provider ?? '',
          mode: data.mode ?? '',
          errorLabel: hasStatus ? `${failure.code ?? 'UNKNOWN'} (HTTP ${failure.status})` : (failure.code ?? 'UNKNOWN'),
          errorCode: failure.code ?? 'UNKNOWN',
          errorStatus: hasStatus ? `HTTP ${failure.status}` : '',
          errorMessage: failure.message ?? '',
          turn: data.turn,
        }
        this.#notifyNow('retry', id, commonKeyPart, this.#cat('retry').template, vars, `retry:${id}:${data.turn}:${data.step}:${data.retry}`)
      }
    }
  }

  onAgentStatus(agentOrPayload, statusArg) {
    if (this.disposed) return
    const agent = agentOrPayload
    const status = statusArg ?? agent?.status
    const session = agent?.session
    if (session === undefined || session === null) return
    const record = this.#observeSession(session)
    if (record === undefined) return
    const id = record.id
    this.statuses.set(id, status)
    const existing = this.idleTimers.get(id)
    if (existing !== undefined) {
      this.#cancelTimer(existing)
      this.idleTimers.delete(id)
    }
    if (status === 'idle') {
      const idleGraceMs = this.#num('complete', 'idleGraceMs', 5000)
      const disposer = this.#scheduleTimeout(() => {
        this.idleTimers.delete(id)
        if (this.statuses.get(id) !== 'idle') return
        this.#settleIdle(id)
      }, idleGraceMs)
      this.idleTimers.set(id, disposer)
    } else if (status === 'running') {
      this.stallActivity.set(id, this.now())
    }
  }

  #settleIdle(id) {
    const last = this.lastTurnEnds.get(id)
    if (last === undefined) return
    const kind = last.reason?.kind
    if (kind === 'completed') {
      this.#notifyNow('complete', id, id, this.#cat('complete').template, { turn: last.turn }, `complete:${id}:${last.turn}`)
      return
    }
    const category = STOP_BY_KIND[kind]
    if (category === undefined) return
    if (kind === 'aborted' && (last.reason?.reason?.kind === 'user' || last.reason?.reason?.kind === 'parent')) return
    const vars = { turn: last.turn }
    if (kind === 'blocked') vars.reason = this.blockedReasons.get(id) ?? DEFAULT_BLOCKED_REASON
    if (kind === 'aborted') {
      const cause = last.reason?.reason
      vars.cancelCause = cause?.kind === 'hook' ? `hook (${cause.reason ?? ''})` : (cause?.kind ?? 'legacy')
    }
    this.#notifyNow(category, id, id, this.#cat(category).template, vars, `${category}:${id}:${last.turn}`)
  }

  tick() {
    if (this.disposed) return
    if (!this.#enabled('stall')) return
    const cfg = this.#cfg()
    if (cfg.includeSubagents !== true) {
      // subagent sessions are filtered in #canNotify below; still keep loop cheap.
    }
    const stallMs = this.#num('stall', 'stallMs', 600000)
    const repeatMs = this.#num('stall', 'repeatMs', 3600000)
    const now = this.now()
    for (const [id, lastActivity] of this.stallActivity) {
      if (this.statuses.get(id) !== 'running') continue
      const stalledFor = now - lastActivity
      if (stalledFor < stallMs) continue
      const previous = this.stallLastNotify.get(id)
      if (previous !== undefined && now - previous < repeatMs) continue
      if (!this.#canNotify('stall', id)) continue
      this.stallLastNotify.set(id, now)
      const template = this.#cat('stall').template
      this.#emitCategory('stall', id, template, { stalledMin: Math.floor(stalledFor / 60000) }, `stall:${id}:${now}`)
    }
  }

  /** Whole application tree is unloading: broadcast farewell once. */
  sendGoodbye() {
    if (this.disposed || !this.#enabled('goodbye')) return
    const template = this.#cat('goodbye').template
    const text = renderTemplate(template, { time: new Date(this.now()).toTimeString().slice(0, 8) })
    try {
      const result = this.dispatch({ category: 'goodbye', text, broadcast: true, idempotencyKey: `goodbye:${process.pid}` })
      if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
        result.catch(error => this.logger?.warn?.(`[lark-bridge] goodbye dispatch failed: ${error?.message ?? error}`))
      }
    } catch (error) {
      this.logger?.warn?.(`[lark-bridge] goodbye dispatch failed: ${error?.message ?? error}`)
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (typeof this.intervalDisposer === 'function') {
      try { this.intervalDisposer() } catch {}
      this.intervalDisposer = undefined
    }
    for (const disposer of this.timers) {
      try { disposer() } catch {}
    }
    this.timers.clear()
    this.pending.clear()
    this.idleTimers.clear()
  }
}
