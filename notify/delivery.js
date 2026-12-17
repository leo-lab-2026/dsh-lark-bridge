/**
 * Host-side webhook delivery: bounded FIFO queue, per-bot 100/min + min
 * interval pacing, retries, Feishu callback signing. Secrets are read only
 * here (Host) and never included in logs/errors.
 */
import { createHmac } from 'node:crypto'
import { redactText } from '../util.js'

const RATE_WINDOW_MS = 60000
const RATE_LIMIT = 100
const MAX_QUEUE = 1000

function webhookSign(secret, timestamp) {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64')
}

class DeliveryError extends Error {
  constructor(message, { retryable = false, status, code } = {}) {
    super(message)
    this.name = 'DeliveryError'
    this.retryable = retryable
    if (status !== undefined) this.status = status
    if (code !== undefined) this.code = code
  }
}

export class WebhookDelivery {
  /**
   * @param {object} options
   * @param {() => Record<string, any>} options.getConfig
   * @param {(message: any) => any | undefined} options.resolveBinding
   * @param {() => any[]} options.listBindings
   * @param {(key: string) => Promise<any>} options.readCredential
   * @param {object} [options.logger]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {() => number} [options.now]
   * @param {(ms: number) => Promise<void>} [options.sleep]
   */
  constructor(options) {
    this.getConfig = options.getConfig
    this.resolveBinding = options.resolveBinding
    this.listBindings = options.listBindings
    this.readCredential = options.readCredential
    this.logger = options.logger
    this.fetchImpl = options.fetchImpl
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms))))
    this.queue = []
    this.draining = undefined
    this.lastSentAt = 0
    this.sentTimes = []
    this.closed = false
  }

  get size() {
    return this.queue.length
  }

  /** Resolve message binding/targets then enqueue. Returns false when dropped. */
  enqueue(message) {
    if (this.closed) return false
    const targets = []
    if (message.broadcast === true) {
      for (const binding of this.listBindings() ?? []) {
        if (binding?.effective === false) continue
        if (typeof binding?.credentialKey === 'string' && binding.credentialKey !== '') targets.push(binding)
      }
    } else {
      const binding = this.resolveBinding(message)
      if (binding !== undefined && binding !== null && typeof binding.credentialKey === 'string' && binding.credentialKey !== '') {
        targets.push(binding)
      }
    }
    if (targets.length === 0) {
      this.logger?.info?.(`[lark-bridge] notify ${message.category}: no effective webhook binding; skipped`)
      return false
    }
    const seenChats = new Set()
    let queued = false
    for (const binding of targets) {
      const chatId = String(binding.chatId ?? binding.id ?? '')
      if (chatId !== '' && seenChats.has(chatId)) continue
      if (chatId !== '') seenChats.add(chatId)
      if (this.queue.length >= MAX_QUEUE) {
        this.logger?.warn?.(`[lark-bridge] webhook queue full (${MAX_QUEUE}); dropping ${message.category}`)
        continue
      }
      this.queue.push({ text: String(message.text ?? ''), category: String(message.category ?? 'unknown'), binding })
      queued = true
    }
    if (queued) void this.#kick()
    return queued
  }

  #kick() {
    if (this.draining !== undefined) return this.draining
    this.draining = this.#drain().catch(error => {
      this.logger?.warn?.(`[lark-bridge] webhook drain failed: ${redactText(error?.message ?? error)}`)
    }).finally(() => {
      this.draining = undefined
      if (this.queue.length > 0 && !this.closed) void this.#kick()
    })
    return this.draining
  }

  /** Wait until the current queue has been drained (tests/status). */
  async whenIdle() {
    while (this.draining !== undefined || this.queue.length > 0) {
      if (this.draining !== undefined) await this.draining
      else await new Promise(resolve => setTimeout(resolve, 0))
    }
  }

  /** Direct single-attempt send for panel testWebhook (still Host-internal). */
  async postDirect(url, secret, text) {
    const cfg = this.getConfig() ?? {}
    const timeoutMs = Number.isFinite(cfg.webhookTimeoutMs) ? Math.max(1, cfg.webhookTimeoutMs) : 10000
    await this.#post(url, secret, text, timeoutMs)
    return { ok: true }
  }

  async #drain() {
    while (!this.closed && this.queue.length > 0) {
      const cfg = this.getConfig() ?? {}
      const minInterval = Number.isFinite(cfg.webhookMinIntervalMs) ? Math.max(0, cfg.webhookMinIntervalMs) : 220
      // Respect minimum spacing between sends.
      const since = this.now() - this.lastSentAt
      if (this.lastSentAt > 0 && since < minInterval) await this.sleep(minInterval - since)
      // Rolling 100-per-minute cap.
      const now = this.now()
      this.sentTimes = this.sentTimes.filter(t => now - t < RATE_WINDOW_MS)
      if (this.sentTimes.length >= RATE_LIMIT) {
        const wait = RATE_WINDOW_MS - (now - this.sentTimes[0]) + 1
        await this.sleep(Math.max(1, wait))
        continue
      }
      const item = this.queue.shift()
      if (item === undefined) break
      await this.#deliver(item, this.getConfig() ?? {})
    }
  }

  async #deliver(item, cfg) {
    const binding = item.binding
    const key = binding.credentialKey
    let record
    try {
      record = await this.readCredential(key)
    } catch (error) {
      this.logger?.warn?.(`[lark-bridge] credential read failed for ${binding.kind}:${binding.id ?? binding.chatId}: ${redactText(error?.message ?? error)}`)
      return
    }
    if (record === undefined || record === null) {
      this.logger?.info?.(`[lark-bridge] notify ${item.category}: credential missing for ${binding.kind}:${binding.id ?? binding.chatId}; skipped`)
      return
    }
    const payload = record.payload
    const url = typeof payload === 'string' ? undefined : payload?.url
    const secret = typeof payload === 'string' ? undefined : payload?.secret
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      this.logger?.warn?.(`[lark-bridge] notify ${item.category}: credential grant has no valid url; skipped`)
      return
    }
    const maxRetries = Number.isFinite(cfg.webhookMaxRetries) ? Math.max(0, Math.floor(cfg.webhookMaxRetries)) : 2
    const timeoutMs = Number.isFinite(cfg.webhookTimeoutMs) ? Math.max(1, cfg.webhookTimeoutMs) : 10000
    let lastCode = 'delivery-failed'
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        await this.#post(url, typeof secret === 'string' ? secret : '', item.text, timeoutMs)
        const sentAt = this.now()
        this.lastSentAt = sentAt
        this.sentTimes.push(sentAt)
        this.logger?.info?.(`[lark-bridge] notify ${item.category}: delivered via ${binding.kind}:${binding.id ?? binding.chatId}`)
        return
      } catch (error) {
        const deliveryError = error instanceof DeliveryError ? error : new DeliveryError('delivery-failed')
        lastCode = deliveryError.code ?? (deliveryError.status ? `http-${deliveryError.status}` : 'delivery-failed')
        if (!deliveryError.retryable || attempt >= maxRetries) break
        await this.sleep(Math.min(5000, 500 * 2 ** attempt))
      }
    }
    this.logger?.warn?.(`[lark-bridge] notify ${item.category}: delivery failed (${lastCode}) for ${binding.kind}:${binding.id ?? binding.chatId}`)
  }

  async #post(url, secret, text, timeoutMs) {
    const fetchImpl = typeof this.fetchImpl === 'function' ? this.fetchImpl : globalThis.fetch
    if (typeof fetchImpl !== 'function') throw new DeliveryError('fetch-unavailable')
    const body = { msg_type: 'text', content: { text } }
    if (secret !== '') {
      const timestamp = String(Math.floor(this.now() / 1000))
      body.timestamp = timestamp
      body.sign = webhookSign(secret, timestamp)
    }
    let response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      throw new DeliveryError(aborted ? 'webhook-timeout' : 'webhook-network', { retryable: true, code: aborted ? 'webhook-timeout' : 'webhook-network' })
    }
    let parsed
    try { parsed = await response.json() } catch { parsed = undefined }
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500
      throw new DeliveryError('webhook-http-error', { retryable, status: response.status, code: `http-${response.status}` })
    }
    const code = parsed?.code ?? parsed?.StatusCode
    if (code !== undefined && code !== 0) {
      const quota = code === 99991403 || code === 99991400
      throw new DeliveryError('webhook-api-error', { retryable: !quota && code === 429, code: `feishu-${code}` })
    }
  }

  close() {
    this.closed = true
    this.queue.length = 0
  }
}
