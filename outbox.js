/**
 * Outbox v2.2 implementation (docs/design/OUTBOX.md).
 *
 * - CLI: immutable request files only (`enqueueRequest`).
 * - Host: OutboxWorker owns claims/results/owner.lock.
 * - Execution fence: each attempt is a unique claim generation published with
 *   an atomic link/exclusive create. Terminal writes and cleanup re-check the
 *   generation and request/result preconditions.
 */
import { createHash } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import { readdir, readFile, rename, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  atomicWriteJson,
  ensureDir,
  isValidRequestId,
  publishNewFile,
  readJsonFile,
  safeJson,
  truncate,
  uuidv7,
  validateRequest,
} from './util.js'

export const OUTBOX_VERSION = 1
export const MAX_REQUEST_BYTES = 64 * 1024
export const MAX_PENDING_REQUESTS = 1000
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_ATTEMPTS = 3
export const LEASE_MS = 60000
export const HEARTBEAT_MS = 10000
export const SCAN_MS = 5000
export const MAX_EXECUTION_MS = 30000
export const KIND_EXECUTION_MS = Object.freeze({
  'send-text': 120000,
  'workspace-set': 30000,
  init: 30000,
  sync: 120000,
})
export const REPLACEABLE_KINDS = new Set(['workspace-set', 'init', 'sync'])
const READY_RESULT_GRACE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_RESULTS = 1000

export class OutboxRequestError extends Error {
  constructor(code, message) {
    super(message ?? code)
    this.name = 'OutboxRequestError'
    this.code = code
  }
}

export class OutboxHandlerError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message ?? code)
    this.name = 'OutboxHandlerError'
    this.code = code
    this.retryable = retryable
  }
}

export function defaultScheduler() {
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

export function outboxPaths(dataDir) {
  const root = join(dataDir, 'pending-ops')
  return {
    root,
    requests: join(root, 'requests'),
    claims: join(root, 'claims'),
    results: join(root, 'results'),
    quarantine: join(root, 'requests-quarantine'),
    lock: join(root, 'owner.lock'),
  }
}

export async function ensureOutboxDirs(dataDir) {
  const p = outboxPaths(dataDir)
  await ensureDir(p.root, 0o700)
  await ensureDir(p.requests, 0o700)
  await ensureDir(p.claims, 0o700)
  await ensureDir(p.results, 0o700)
  return p
}

function requestPath(dataDir, id) {
  return join(outboxPaths(dataDir).requests, `${id}.json`)
}
function claimPath(dataDir, id, gen) {
  return join(outboxPaths(dataDir).claims, `${id}.${gen}.json`)
}
function resultPath(dataDir, id) {
  return join(outboxPaths(dataDir).results, `${id}.json`)
}

async function listJsonNames(dir) {
  try {
    return (await readdir(dir)).filter(name => name.endsWith('.json') && !name.includes('.tmp-'))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

export async function countPendingRequests(dataDir) {
  return (await listJsonNames(outboxPaths(dataDir).requests)).length
}

/**
 * CLI-side immutable request creation. Validates before touching the Host's
 * claims/results/lock and never reads credentials.
 */
export async function enqueueRequest(dataDir, input, { now = Date.now(), ttlMs = DEFAULT_TTL_MS, id } = {}) {
  if (input === null || typeof input !== 'object') throw new OutboxRequestError('invalid-request', 'request must be an object')
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > 7 * 86400000) throw new OutboxRequestError('invalid-ttl', 'ttlMs must be between 1ms and 7 days')
  const requestId = id ?? uuidv7(now)
  const request = {
    version: OUTBOX_VERSION,
    id: requestId,
    kind: input.kind,
    target: input.target,
    payload: input.payload ?? {},
    createdAt: now,
    expiresAt: now + ttlMs,
  }
  const error = validateRequest(request)
  if (error !== null) throw new OutboxRequestError(error, `invalid request: ${error}`)
  // CLI creates only the request directory; claims/results/owner.lock are Host-owned.
  await ensureDir(outboxPaths(dataDir).requests, 0o700)
  if (await countPendingRequests(dataDir) >= MAX_PENDING_REQUESTS) {
    throw new OutboxRequestError('queue-full', `pending request limit ${MAX_PENDING_REQUESTS} reached`)
  }
  const json = `${JSON.stringify(request, null, 2)}\n`
  if (Buffer.byteLength(json, 'utf8') > MAX_REQUEST_BYTES) throw new OutboxRequestError('request-too-large', 'request exceeds 64 KiB')
  const created = await publishNewFile(requestPath(dataDir, requestId), json, { mode: 0o600 })
  if (!created) throw new OutboxRequestError('duplicate-id', `request ${requestId} already exists`)
  return request
}

export async function readOutboxResult(dataDir, id) {
  if (!isValidRequestId(id)) return undefined
  return readJsonFile(resultPath(dataDir, id), undefined)
}

export async function listOutboxResults(dataDir) {
  const dir = outboxPaths(dataDir).results
  const names = await listJsonNames(dir)
  const results = []
  for (const name of names) {
    const value = await readJsonFile(join(dir, name), undefined)
    if (value !== null && typeof value === 'object') results.push(value)
  }
  return results
}

export class OutboxWorker {
  /**
   * @param {object} options
   * @param {string} options.dataDir
   * @param {Record<string, (request: any, context: {signal: AbortSignal, worker: OutboxWorker}) => Promise<any>>} options.handlers
   * @param {object} [options.logger]
   * @param {string} [options.activationId]
   * @param {() => number} [options.now]
   * @param {{timeout: Function, interval: Function}} [options.scheduler]
   * @param {string} [options.hostname]
   * @param {number} [options.pid]
   * @param {boolean} [options.enableIntervals] default true; tests may pass false and call scan()
   */
  constructor(options) {
    this.dataDir = options.dataDir
    this.handlers = options.handlers ?? {}
    this.logger = options.logger
    this.activationId = options.activationId ?? uuidv7()
    this.now = options.now ?? Date.now
    this.scheduler = options.scheduler ?? defaultScheduler()
    this.hostname = options.hostname ?? osHostname()
    this.pid = options.pid ?? process.pid
    this.processStartMs = Math.round(this.now() - process.uptime() * 1000)
    this.enableIntervals = options.enableIntervals !== false
    this.scanMs = options.scanMs ?? SCAN_MS
    this.leaseMs = options.leaseMs ?? LEASE_MS
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS
    this.maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS
    this.paths = outboxPaths(options.dataDir)
    this.lockHeld = false
    this.lockTimer = undefined
    this.scanTimer = undefined
    this.inFlight = undefined
    this.stopped = false
    this.started = false
  }

  #log(level, message) {
    const logger = this.logger
    if (logger !== undefined && typeof logger[level] === 'function') logger[level](`[lark-bridge] ${message}`)
  }

  async start() {
    if (this.started) return
    this.started = true
    this.stopped = false
    await ensureOutboxDirs(this.dataDir)
    if (this.stopped) return
    if (this.enableIntervals) {
      this.scanTimer = this.scheduler.interval(() => { void this.scan().catch(error => this.#log('warn', `outbox scan error: ${truncate(error?.message ?? error, 200)}`)) }, this.scanMs)
    }
    await this.scan()
  }

  async stop() {
    if (this.stopped) return
    this.stopped = true
    if (typeof this.scanTimer === 'function') {
      try { this.scanTimer() } catch {}
      this.scanTimer = undefined
    }
    if (this.inFlight !== undefined) {
      try { this.inFlight.abort.abort(new Error('outbox-worker-stopped')) } catch {}
      try { await this.inFlight.promise } catch {}
    }
    this.#stopLockHeartbeat()
    await this.releaseLock().catch(error => this.#log('warn', `outbox release lock failed: ${truncate(error?.message ?? error, 200)}`))
  }

  /** Read lock file content; undefined if absent/unparsable. */
  async #readLock() {
    return readJsonFile(this.paths.lock, undefined)
  }

  async #writeOwnLock() {
    const now = this.now()
    const data = {
      hostname: this.hostname,
      pid: this.pid,
      processStartMs: this.processStartMs,
      activationId: this.activationId,
      acquiredAt: this.lockAcquiredAt ?? now,
      heartbeatAt: now,
    }
    await atomicWriteJson(this.paths.lock, data, { mode: 0o600 })
  }

  #startLockHeartbeat() {
    if (!this.enableIntervals || !this.lockHeld) return
    this.#stopLockHeartbeat()
    this.lockTimer = this.scheduler.interval(() => {
      if (!this.lockHeld || this.stopped) return
      void (async () => {
        const current = await this.#readLock()
        if (current?.activationId !== this.activationId) {
          this.lockHeld = false
          this.#stopLockHeartbeat()
          return
        }
        await this.#writeOwnLock()
      })().catch(() => {})
    }, Math.max(1000, this.heartbeatMs))
  }

  #stopLockHeartbeat() {
    if (typeof this.lockTimer === 'function') {
      try { this.lockTimer() } catch {}
    }
    this.lockTimer = undefined
  }

  /**
   * Acquire owner.lock. Returns true when this activation may scan.
   * Stale same-host locks are atomically renamed to a unique tombstone, then
   * re-checked before publishing a new lock. Claim generation remains the
   * execution/terminal fence even if two hosts race on the lock.
   */
  async acquireLock() {
    if (this.lockHeld) return true
    await ensureOutboxDirs(this.dataDir)
    for (let attempt = 0; attempt < 4; attempt++) {
      const now = this.now()
      const candidate = {
        hostname: this.hostname,
        pid: this.pid,
        processStartMs: this.processStartMs,
        activationId: this.activationId,
        acquiredAt: now,
        heartbeatAt: now,
      }
      if (await publishNewFile(this.paths.lock, `${JSON.stringify(candidate, null, 2)}\n`, { mode: 0o600 })) {
        this.lockAcquiredAt = now
        this.lockHeld = true
        this.#startLockHeartbeat()
        return true
      }
      const existing = await this.#readLock()
      if (existing === null || typeof existing !== 'object') {
        this.#log('warn', 'owner.lock unreadable or corrupt; refusing to consume outbox')
        return false
      }
      if (existing.hostname !== this.hostname) {
        this.#log('warn', `owner.lock held by another hostname (${String(existing.hostname)}); cross-machine dataDir is unsupported`)
        return false
      }
      if (existing.activationId === this.activationId) {
        this.lockAcquiredAt = existing.acquiredAt ?? now
        this.lockHeld = true
        this.#startLockHeartbeat()
        return true
      }
      const samePid = existing.pid === this.pid
      const liveOtherPid = !samePid && Number.isInteger(existing.pid) && existing.pid > 0 && (() => {
        try { process.kill(existing.pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
      })()
      if (liveOtherPid) return false
      // Stale candidate (dead PID, or same-PID previous activation after dispose).
      const tombstone = `${this.paths.lock}.reap.${this.activationId}.${now}`
      try {
        await rename(this.paths.lock, tombstone)
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      const moved = await readJsonFile(tombstone, undefined)
      const movedExpected = moved !== null && typeof moved === 'object' && moved.activationId === existing.activationId && moved.pid === existing.pid
      if (!movedExpected) {
        // A newer live lock was moved: best-effort restore it and back off.
        try { await rename(tombstone, this.paths.lock) } catch {}
        return false
      }
      await unlink(tombstone).catch(() => {})
      // loop: publishNewFile competes with any other taker
    }
    return false
  }

  async releaseLock() {
    this.#stopLockHeartbeat()
    if (!this.lockHeld) return
    this.lockHeld = false
    try {
      const current = await this.#readLock()
      if (current?.activationId === this.activationId) await unlink(this.paths.lock).catch(() => {})
    } catch {}
  }

  async #listClaims() {
    const dir = this.paths.claims
    const names = await listJsonNames(dir)
    const byId = new Map()
    let unreadable = 0
    for (const name of names) {
      const match = /^([0-9a-f-]{36})\.(\d+)\.json$/.exec(name)
      if (match === null) continue
      const [, id, genText] = match
      const full = join(dir, name)
      const value = await readJsonFile(full, undefined)
      if (value === null || typeof value !== 'object' || value.id !== id || value.gen !== Number(genText)) {
        unreadable += 1
        continue
      }
      const list = byId.get(id) ?? []
      list.push({ ...value, path: full })
      byId.set(id, list)
    }
    for (const list of byId.values()) list.sort((a, b) => b.gen - a.gen)
    return { byId, unreadable }
  }

  async #claimsFor(id) {
    const dir = this.paths.claims
    const names = await listJsonNames(dir)
    const prefix = `${id}.`
    const claims = []
    for (const name of names) {
      if (!name.startsWith(prefix)) continue
      const match = /^([0-9a-f-]{36})\.(\d+)\.json$/.exec(name)
      if (match === null) continue
      const value = await readJsonFile(join(dir, name), undefined)
      if (value !== null && typeof value === 'object' && value.id === id) claims.push({ ...value, path: join(dir, name) })
    }
    return claims.sort((a, b) => b.gen - a.gen)
  }

  async #deleteClaims(id, maxGen = Infinity) {
    const claims = await this.#claimsFor(id)
    for (const claim of claims) {
      if (claim.gen <= maxGen) await unlink(claim.path).catch(() => {})
    }
  }

  async #deleteRequest(id) {
    await unlink(requestPath(this.dataDir, id)).catch(() => {})
  }

  async #writeResult(id, result) {
    await atomicWriteJson(resultPath(this.dataDir, id), result, { mode: 0o600 })
  }

  async #createClaim(request, gen, attempt, maxExecutionMs) {
    const now = this.now()
    const claim = {
      id: request.id,
      gen,
      attempt,
      activationId: this.activationId,
      hostname: this.hostname,
      pid: this.pid,
      processStartMs: this.processStartMs,
      claimedAt: now,
      heartbeatAt: now,
      leaseUntil: now + this.leaseMs,
      maxExecutionMs,
    }
    const path = claimPath(this.dataDir, request.id, gen)
    const created = await publishNewFile(path, `${JSON.stringify(claim, null, 2)}\n`, { mode: 0o600 })
    return created ? { ...claim, path } : undefined
  }

  async #rewriteOwnClaim(claim) {
    const current = await readJsonFile(claim.path, undefined)
    if (current?.activationId !== this.activationId || current?.gen !== claim.gen) return false
    const { path: _path, ...data } = claim
    await atomicWriteJson(claim.path, data, { mode: 0o600 })
    return true
  }

  async #latestResult(id) {
    return readJsonFile(resultPath(this.dataDir, id), undefined)
  }

  async #listRequestsRaw() {
    const dir = this.paths.requests
    const names = await listJsonNames(dir)
    return names.map(name => ({ name, path: join(dir, name) }))
  }

  /**
   * Scanner + optional single execution. Serial per activation; a scan while an
   * in-flight task is running returns early (the timer will run again).
   */
  async scan() {
    if (this.stopped) return
    if (this.inFlight !== undefined) return
    if (!(await this.acquireLock())) return
    await ensureOutboxDirs(this.dataDir)
    const now = this.now()

    // 1) Remove orphan claims whose request no longer exists.
    const { byId: claimsById, unreadable } = await this.#listClaims()
    if (unreadable > 0) this.#log('warn', `found ${unreadable} unreadable claim file(s); will re-check next scan`)
    const requestFiles = await this.#listRequestsRaw()
    const requestIds = new Set()
    for (const file of requestFiles) {
      const id = file.name.slice(0, -5)
      if (isValidRequestId(id)) requestIds.add(id)
    }
    for (const [id, claims] of claimsById) {
      if (!requestIds.has(id)) {
        for (const claim of claims) await unlink(claim.path).catch(() => {})
      }
    }

    const requests = []
    for (const file of requestFiles) {
      const id = file.name.slice(0, -5)
      if (!isValidRequestId(id)) {
        await unlink(file.path).catch(() => {})
        continue
      }
      const value = await readJsonFile(file.path, undefined)
      requests.push({ id, file: file.path, value, validation: value === undefined ? 'invalid-json' : validateRequest(value) })
    }
    requests.sort((a, b) => {
      const at = Number(a.value?.createdAt ?? 0)
      const bt = Number(b.value?.createdAt ?? 0)
      if (at !== bt) return at - bt
      return a.id.localeCompare(b.id)
    })

    const liveRequestMap = new Map()
    for (const item of requests) if (item.value !== null && typeof item.value === 'object') liveRequestMap.set(item.id, item.value)

    let candidate
    for (const item of requests) {
      const claims = await this.#claimsFor(item.id)
      const maxClaim = claims[0]
      const result = await this.#latestResult(item.id)
      const currentNow = this.now()

      // Invalid request -> invalid-request result (scanner terminal; gen = max claim gen or 0).
      if (item.validation !== null) {
        if (maxClaim !== undefined) {
          // Let the live worker (if any) see the result and drop; never overwrite with higher gen.
        }
        const gen = maxClaim?.gen ?? 0
        const existing = result
        if (existing === undefined || (existing.gen ?? 0) < gen || gen === 0) {
          await this.#writeResult(item.id, { id: item.id, gen, ok: false, code: 'invalid-request', message: truncate(item.validation ?? 'invalid', 120), attempts: 0, startedAt: 0, finishedAt: currentNow })
        }
        await this.#deleteClaims(item.id, gen)
        await this.#deleteRequest(item.id)
        continue
      }
      const request = item.value

      // Existing result terminal cleanup, unless a newer claim supersedes it.
      if (result !== undefined && result !== null && typeof result === 'object') {
        const resultGen = Number.isFinite(result.gen) ? result.gen : 0
        if (maxClaim !== undefined && maxClaim.gen > resultGen) {
          // A newer generation exists. While its lease is live, wait. If it
          // expired without producing a result, resume from the next generation
          // (or exhaust attempts); the old lower-gen result is not terminal.
          if (maxClaim.leaseUntil >= currentNow) continue
          if (maxClaim.attempt >= this.maxAttempts) {
            await this.#writeResult(item.id, { id: item.id, gen: maxClaim.gen, ok: false, code: 'attempts-exhausted', message: 'max attempts reached', attempts: maxClaim.attempt, startedAt: maxClaim.claimedAt ?? 0, finishedAt: currentNow })
            await this.#deleteClaims(item.id, maxClaim.gen)
            await this.#deleteRequest(item.id)
            continue
          }
          if (REPLACEABLE_KINDS.has(request.kind)) {
            let latest
            for (const [otherId, other] of liveRequestMap) {
              if (other.kind !== request.kind || other.target !== request.target || otherId === item.id) continue
              if (latest === undefined || Number(other.createdAt) > Number(latest.createdAt) || (Number(other.createdAt) === Number(latest.createdAt) && otherId.localeCompare(latest.id) > 0)) latest = other
            }
            if (latest !== undefined && (Number(latest.createdAt) > Number(request.createdAt) || (Number(latest.createdAt) === Number(request.createdAt) && latest.id.localeCompare(request.id) > 0))) {
              await this.#writeResult(item.id, { id: item.id, gen: maxClaim.gen, ok: true, code: 'superseded', message: 'superseded by newer request', supersededBy: latest.id, attempts: maxClaim.attempt, startedAt: 0, finishedAt: currentNow })
              await this.#deleteClaims(item.id, maxClaim.gen)
              await this.#deleteRequest(item.id)
              continue
            }
          }
          candidate = { request, gen: maxClaim.gen + 1, attempt: maxClaim.attempt + 1 }
          break
        }
        await this.#deleteClaims(item.id, resultGen)
        await this.#deleteRequest(item.id)
        continue
      }

      // Live claim: wait for lease expiry; expiry never preempts a live unexpired claim.
      if (maxClaim !== undefined && maxClaim.leaseUntil >= currentNow) continue

      if (maxClaim !== undefined && maxClaim.attempt >= this.maxAttempts) {
        await this.#writeResult(item.id, { id: item.id, gen: maxClaim.gen, ok: false, code: 'attempts-exhausted', message: 'max attempts reached', attempts: maxClaim.attempt, startedAt: maxClaim.claimedAt ?? 0, finishedAt: currentNow })
        await this.#deleteClaims(item.id, maxClaim.gen)
        await this.#deleteRequest(item.id)
        continue
      }

      // TTL expiry only for unclaimed request (no claims). Claimed/abandoned requests are governed by attempts/lease.
      if (maxClaim === undefined && currentNow >= request.expiresAt) {
        await this.#writeResult(item.id, { id: item.id, gen: 0, ok: false, code: 'expired', message: 'request expired', attempts: 0, startedAt: 0, finishedAt: currentNow })
        await this.#deleteRequest(item.id)
        continue
      }

      // replaceable latest-wins before claiming/retrying.
      if (REPLACEABLE_KINDS.has(request.kind)) {
        let latest
        for (const [otherId, other] of liveRequestMap) {
          if (other.kind !== request.kind || other.target !== request.target) continue
          if (otherId === request.id) continue
          if (latest === undefined || Number(other.createdAt) > Number(latest.createdAt) || (Number(other.createdAt) === Number(latest.createdAt) && otherId.localeCompare(latest.id) > 0)) latest = other
        }
        if (latest !== undefined && (Number(latest.createdAt) > Number(request.createdAt) || (Number(latest.createdAt) === Number(request.createdAt) && latest.id.localeCompare(request.id) > 0))) {
          await this.#writeResult(item.id, { id: item.id, gen: maxClaim?.gen ?? 0, ok: true, code: 'superseded', message: 'superseded by newer request', supersededBy: latest.id, attempts: maxClaim?.attempt ?? 0, startedAt: 0, finishedAt: currentNow })
          await this.#deleteClaims(item.id, maxClaim?.gen ?? 0)
          await this.#deleteRequest(item.id)
          continue
        }
      }

      const nextGen = (maxClaim?.gen ?? 0) + 1
      const nextAttempt = (maxClaim?.attempt ?? 0) + 1
      candidate = { request, gen: nextGen, attempt: nextAttempt }
      break
    }

    // 2) Execute at most one candidate. Further requests wait for the next scan.
    if (candidate !== undefined) {
      await this.#execute(candidate.request, candidate.gen, candidate.attempt)
    }

    // 3) Result GC: never evict a result while its request or any claim exists.
    await this.#collectResults()
  }

  async #execute(request, gen, attempt) {
    const maxExecutionMs = KIND_EXECUTION_MS[request.kind] ?? MAX_EXECUTION_MS
    const claim = await this.#createClaim(request, gen, attempt, maxExecutionMs)
    if (claim === undefined) return // another activation won this generation
    const abort = new AbortController()
    let settled = false
    let superseded = false
    let timedOut = false
    let handlerResult
    let handlerError
    let resolvePromise
    const promise = new Promise(resolve => { resolvePromise = resolve })
    const clearTimers = () => {
      if (typeof heartbeatDisposer === 'function') { try { heartbeatDisposer() } catch {} }
      if (typeof timeoutDisposer === 'function') { try { timeoutDisposer() } catch {} }
    }
    let heartbeatDisposer
    let timeoutDisposer
    const state = { abort, promise }
    this.inFlight = state

    if (this.enableIntervals) {
      heartbeatDisposer = this.scheduler.interval(() => {
        if (settled) return
        void (async () => {
          const claims = await this.#claimsFor(request.id)
          const max = claims[0]
          if (max === undefined || max.gen !== claim.gen || max.activationId !== this.activationId) {
            superseded = true
            abort.abort(new Error('claim-superseded'))
            return
          }
          const now = this.now()
          claim.heartbeatAt = now
          claim.leaseUntil = now + this.leaseMs
          const ok = await this.#rewriteOwnClaim(claim).catch(() => false)
          if (!ok) {
            superseded = true
            abort.abort(new Error('claim-lost'))
          }
        })()
      }, Math.max(1, Math.min(this.heartbeatMs, Math.floor(this.leaseMs / 3))))
      timeoutDisposer = this.scheduler.timeout(() => {
        if (settled) return
        timedOut = true
        abort.abort(new Error('execution-timeout'))
      }, maxExecutionMs)
    }

    try {
      const handler = this.handlers[request.kind]
      if (typeof handler !== 'function') throw new OutboxHandlerError('no-handler', `no handler for ${request.kind}`)
      handlerResult = await handler(request, { signal: abort.signal, worker: this })
    } catch (error) {
      handlerError = error
    }

    settled = true
    clearTimers()
    if (this.inFlight === state) this.inFlight = undefined
    const finishedAt = this.now()
    const baseResult = { id: request.id, gen: claim.gen, attempts: claim.attempt, startedAt: claim.claimedAt, finishedAt }

    const dropIfNotOwner = async () => {
      // Re-read claims/request/existing result before any terminal write or cleanup.
      const claims = await this.#claimsFor(request.id)
      const max = claims[0]
      const own = claims.find(c => c.gen === claim.gen && c.activationId === this.activationId)
      const req = await readFile(requestPath(this.dataDir, request.id), 'utf8').then(() => true, () => false)
      const existing = await this.#latestResult(request.id)
      if (max !== undefined && max.gen > claim.gen) return true
      if (own === undefined) return true
      if (!req) return true
      if (existing !== undefined && existing !== null && Number(existing.gen ?? 0) >= claim.gen) return true
      return false
    }

    try {
      if (superseded || await dropIfNotOwner()) {
        // A higher generation or another terminal result won; discard local result.
        return
      }
      if (timedOut) {
        await this.#writeResult(request.id, { ...baseResult, ok: false, code: 'execution-timeout', message: 'execution exceeded maxExecutionMs' })
        await this.#finishCleanup(request.id, claim.gen)
        return
      }
      if (handlerError !== undefined) {
        const err = handlerError instanceof OutboxHandlerError ? handlerError : new OutboxHandlerError('apply-failed', truncate(handlerError?.message ?? 'apply failed', 160))
        const retryable = err.retryable === true && handlerError instanceof OutboxHandlerError
        if (retryable && claim.attempt < this.maxAttempts) {
          // Leave this claim in place with an expired lease; the next scan creates attempt+1.
          claim.leaseUntil = this.now() - 1
          claim.heartbeatAt = this.now()
          await this.#rewriteOwnClaim(claim).catch(() => {})
          return
        }
        const code = retryable ? 'attempts-exhausted' : err.code
        await this.#writeResult(request.id, { ...baseResult, ok: false, code, message: truncate(err.message ?? err.code, 160) })
        await this.#finishCleanup(request.id, claim.gen)
        return
      }
      // A handler may explicitly return {@link ok:false} to signal failure.
      if (handlerResult !== null && typeof handlerResult === 'object' && handlerResult.ok === false) {
        const code = typeof handlerResult.code === 'string' ? handlerResult.code : 'apply-failed'
        const retryable = handlerResult.retryable === true
        if (retryable && claim.attempt < this.maxAttempts) {
          claim.leaseUntil = this.now() - 1
          claim.heartbeatAt = this.now()
          await this.#rewriteOwnClaim(claim).catch(() => {})
          return
        }
        await this.#writeResult(request.id, { ...baseResult, ok: false, code: retryable ? 'attempts-exhausted' : code, message: truncate(handlerResult.message ?? code, 160) })
        await this.#finishCleanup(request.id, claim.gen)
        return
      }
      await this.#writeResult(request.id, { ...baseResult, ok: true, code: 'ok', message: '' })
      await this.#finishCleanup(request.id, claim.gen)
    } catch (error) {
      this.#log('warn', `outbox terminal handling failed for ${request.id}: ${truncate(error?.message ?? error, 200)}`)
    } finally {
      resolvePromise()
    }
  }

  async #finishCleanup(id, ownGen) {
    // After writing result, re-check claims: a higher gen appearing concurrently
    // keeps its claim/request for that worker; cleanup only <= ownGen.
    const claims = await this.#claimsFor(id)
    const max = claims[0]
    await this.#deleteClaims(id, ownGen)
    if (max === undefined || max.gen <= ownGen) await this.#deleteRequest(id)
  }

  async #collectResults() {
    const dir = this.paths.results
    const names = await listJsonNames(dir)
    const entries = []
    for (const name of names) {
      const id = name.slice(0, -5)
      if (!isValidRequestId(id)) {
        await unlink(join(dir, name)).catch(() => {})
        continue
      }
      const value = await readJsonFile(join(dir, name), undefined)
      if (value === null || typeof value !== 'object') continue
      // Protect any result while its request or a claim still exists.
      if (await readFile(requestPath(this.dataDir, id), 'utf8').then(() => true, () => false)) continue
      const claims = await this.#claimsFor(id)
      if (claims.length > 0) continue
      entries.push({ id, path: join(dir, name), finishedAt: Number.isFinite(value.finishedAt) ? value.finishedAt : 0 })
    }
    const now = this.now()
    const keep = new Set()
    let kept = 0
    for (const entry of [...entries].sort((a, b) => b.finishedAt - a.finishedAt)) {
      if (now - entry.finishedAt > READY_RESULT_GRACE_MS) continue
      if (kept >= MAX_RESULTS) continue
      keep.add(entry.id)
      kept++
    }
    for (const entry of entries) {
      if (!keep.has(entry.id)) await unlink(entry.path).catch(() => {})
    }
  }
}

export function outboxDigest(value) {
  return createHash('sha256').update(safeJson(value)).digest('hex').slice(0, 16)
}
