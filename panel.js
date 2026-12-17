/**
 * Owner-only Host panel RPC (`/lark-bridge` over ctx.connection.rpc).
 * Contract: docs/design/COMPLIANCE-DESIGN.md §4.3.2 (v14).
 */
import { redactText, redactValue, safeJson } from './util.js'

const ALLOWED_UPDATE_KEYS = new Set([
  'serverLabel', 'docsRootName', 'inboundMode', 'allowedSenderIds', 'allowPromptInjection',
  'consumeBotEvents', 'workspaceSync', 'autoDiscover', 'sendTimeoutMs', 'webhookTimeoutMs',
  'webhookMaxRetries', 'webhookMinIntervalMs', 'includeSubagents', 'includeFinalAnswer',
  'finalAnswerMaxChars', 'fallbackToLiveSession', 'answerQuestions', 'answerApprovals',
  'answerTimeoutMs', 'budgetWarnCalls', 'logMaxBytes', 'categories',
])

function failure(code, message, details = {}) {
  return { ok: false, error: { code, message, details } }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function validateBindingRef(value) {
  if (!isPlainObject(value)) return undefined
  if (value.kind === 'workspace' && typeof value.id === 'string' && value.id.trim() !== '' && value.id.length <= 256 && !value.id.includes('/')) {
    return { kind: 'workspace', id: value.id }
  }
  if (value.kind === 'channel' && typeof value.chatId === 'string' && value.chatId.trim() !== '' && value.chatId.length <= 256 && !value.chatId.includes('/')) {
    return { kind: 'channel', chatId: value.chatId }
  }
  return undefined
}

export function validateWebhookInput(payload) {
  if (!isPlainObject(payload)) return { error: 'invalid-payload' }
  const binding = validateBindingRef(payload.binding)
  if (binding === undefined) return { error: 'invalid-binding' }
  if (typeof payload.url !== 'string' || payload.url.length < 8 || payload.url.length > 4096) return { error: 'invalid-url' }
  let parsed
  try { parsed = new URL(payload.url) } catch { return { error: 'invalid-url' } }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { error: 'invalid-url' }
  if (parsed.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return { error: 'https-required' }
  if (payload.secret !== undefined && (typeof payload.secret !== 'string' || payload.secret.length > 1024)) return { error: 'invalid-secret' }
  return { binding, url: payload.url, secret: payload.secret ?? '' }
}

function sanitizeConfigForPanel(config) {
  const output = {}
  for (const [key, value] of Object.entries(config ?? {})) {
    if (key === 'channels') {
      output.channels = Array.isArray(value) ? value.map(entry => {
        if (!isPlainObject(entry)) return entry
        const copy = { ...entry }
        delete copy.webhookUrl
        delete copy.webhookSecret
        return copy
      }) : []
    } else {
      output[key] = value
    }
  }
  return output
}

/**
 * Handle one RPC call on `/lark-bridge`.
 * @param {object} host Host facade supplied by index.js
 * @param {Function} host.getConfig plain live config
 * @param {Function} host.getBindings async ()=>bindings metadata
 * @param {Function} host.getPanelState async ()=>extra state (cli/migration/capabilities)
 * @param {Function} host.setWebhook async ({binding,url,secret})=>result
 * @param {Function} host.clearWebhook async ({binding})=>result
 * @param {Function} host.testWebhook async ({binding})=>result
 * @param {Function} host.updateConfig async (patch)=>result
 * @param {object} [host.logger]
 */
export async function handlePanelRpc(host, method, payload, signal, peer) {
  // FIRST line: owner-only authorization. Never inspect/touch payload before this.
  if (peer?.principal?.kind !== 'owner') {
    return failure('lark-bridge/forbidden', 'owner access required')
  }
  if (signal?.aborted) return failure('lark-bridge/cancelled', 'request cancelled')
  try {
    switch (method) {
      case 'listBindings': {
        const bindings = await host.getBindings()
        return { ok: true, value: { bindings } }
      }
      case 'getBinding': {
        const binding = validateBindingRef(payload?.binding)
        if (binding === undefined) return failure('lark-bridge/invalid-binding', 'invalid binding reference')
        const bindings = await host.getBindings()
        const found = bindings.find(item => bindingEquals(item.binding, binding))
        if (found === undefined) return failure('lark-bridge/not-found', 'binding not found')
        return { ok: true, value: found }
      }
      case 'setWebhook': {
        const input = validateWebhookInput(payload)
        if (input.error !== undefined) return failure(`lark-bridge/${input.error}`, `invalid webhook input: ${input.error}`)
        const result = await host.setWebhook(input)
        return normalizeHostResult(result)
      }
      case 'clearWebhook': {
        const binding = validateBindingRef(payload?.binding)
        if (binding === undefined) return failure('lark-bridge/invalid-binding', 'invalid binding reference')
        const result = await host.clearWebhook({ binding })
        return normalizeHostResult(result)
      }
      case 'testWebhook': {
        const binding = validateBindingRef(payload?.binding)
        if (binding === undefined) return failure('lark-bridge/invalid-binding', 'invalid binding reference')
        const result = await host.testWebhook({ binding })
        return normalizeHostResult(result, true)
      }
      case 'getPanelState': {
        const [bindings, extra] = await Promise.all([host.getBindings(), host.getPanelState()])
        return {
          ok: true,
          value: {
            config: sanitizeConfigForPanel(host.getConfig()),
            bindings,
            cli: extra?.cli ?? { configured: false },
            migration: extra?.migration ?? {},
            capabilities: extra?.capabilities ?? {},
          },
        }
      }
      case 'updateConfig': {
        if (!isPlainObject(payload?.patch)) return failure('lark-bridge/invalid-payload', 'patch must be an object')
        const patch = {}
        for (const [key, value] of Object.entries(payload.patch)) {
          if (!ALLOWED_UPDATE_KEYS.has(key)) return failure('lark-bridge/field-not-allowed', `field ${key} cannot be edited through the panel`)
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') return failure('lark-bridge/invalid-payload', 'invalid field')
          if (!isSafeJson(value)) return failure('lark-bridge/invalid-payload', `field ${key} must be JSON data`)
          patch[key] = value
        }
        const result = await host.updateConfig(patch)
        return normalizeHostResult(result)
      }
      default:
        return failure('lark-bridge/unknown-method', 'unknown method')
    }
  } catch (error) {
    const message = redactText(error?.message ?? 'panel request failed')
    host.logger?.warn?.(`[lark-bridge] panel RPC ${method} failed: ${message}`)
    return failure('lark-bridge/internal', 'panel request failed')
  }
}

function bindingEquals(a, b) {
  if (a?.kind !== b?.kind) return false
  if (a.kind === 'workspace') return a.id === b.id
  return a.chatId === b.chatId
}

function normalizeHostResult(result, includeTest = false) {
  if (result === null || typeof result !== 'object') return failure('lark-bridge/internal', 'invalid host result')
  if (result.ok === false) {
    const code = typeof result.code === 'string' ? result.code : 'lark-bridge/failed'
    return failure(code.startsWith('lark-bridge/') ? code : `lark-bridge/${code}`, redactText(result.message ?? 'operation failed'))
  }
  const value = result.value ?? result
  // Defense-in-depth: never pass URL/secret-shaped fields through a panel response.
  const safe = redactValue(value, [], 0)
  if (includeTest && safe.message !== undefined) safe.message = redactText(safe.message)
  return { ok: true, value: safe }
}

function isSafeJson(value, depth = 0) {
  if (depth > 10) return false
  if (value === null) return true
  const type = typeof value
  if (type === 'string' || type === 'boolean') return true
  if (type === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(item => isSafeJson(item, depth + 1))
  if (type === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return false
      if (!isSafeJson(item, depth + 1)) return false
    }
    return true
  }
  return false
}

export function safePanelErrorJson(value) {
  return safeJson(value)
}
