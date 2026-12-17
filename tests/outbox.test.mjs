import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile, writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { enqueueRequest, OutboxWorker, OutboxHandlerError, outboxPaths, readOutboxResult, ensureOutboxDirs } from '../outbox.js'
import { makeTempDir, cleanupDir, FakeScheduler, flushMicrotasks } from './helpers.mjs'
import { uuidv7 } from '../util.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeWorker(dir, handlers, opts = {}) {
  return new OutboxWorker({ dataDir: dir, handlers, enableIntervals: false, activationId: opts.activationId ?? uuidv7(), now: opts.now, scheduler: opts.scheduler, hostname: opts.hostname, pid: opts.pid, leaseMs: opts.leaseMs })
}

test('expired PENDING request becomes expired result, claims/request removed, handler not called', async () => {
  const dir = await makeTempDir()
  try {
    let clock = 1000
    const req = await enqueueRequest(dir, { kind: 'send-text', target: 'chat:oc_abc', payload: { text: 'hello' } }, { now: clock, ttlMs: 100 })
    let calls = 0
    const worker = makeWorker(dir, { 'send-text': async () => { calls++ } }, { now: () => clock })
    clock = 5000
    await worker.scan()
    const result = await readOutboxResult(dir, req.id)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'expired')
    assert.equal(calls, 0)
    const p = outboxPaths(dir)
    assert.deepEqual(await readdir(p.requests), [])
    assert.deepEqual(await readdir(p.claims), [])
  } finally { await cleanupDir(dir) }
})

test('in-flight request is not expired when TTL passes; success result wins', async () => {
  const dir = await makeTempDir()
  try {
    let clock = 1000
    let release
    const gate = new Promise(resolve => { release = resolve })
    let calls = 0
    let startedResolve
    const started = new Promise(resolve => { startedResolve = resolve })
    const req = await enqueueRequest(dir, { kind: 'send-text', target: 'chat:oc_abc', payload: { text: 'slow' } }, { now: clock, ttlMs: 100 })
    const worker = makeWorker(dir, { 'send-text': async () => { calls++; startedResolve(); await gate; return { ok: true } } }, { now: () => clock })
    const scanPromise = worker.scan()
    await started
    clock = 100000
    await worker.scan() // in-flight -> returns early; must not expire or duplicate
    release()
    await scanPromise
    const result = await readOutboxResult(dir, req.id)
    assert.equal(result.ok, true)
    assert.equal(result.code, 'ok')
    assert.equal(calls, 1)
    const p = outboxPaths(dir)
    assert.deepEqual(await readdir(p.requests), [])
    assert.deepEqual(await readdir(p.claims), [])
  } finally { await cleanupDir(dir) }
})

test('retryable handler failure retries 1→2→3 then attempts-exhausted; result/claim/request cleaned', async () => {
  const dir = await makeTempDir()
  try {
    let clock = 0
    const req = await enqueueRequest(dir, { kind: 'workspace-set', target: 'workspace:ws1', payload: { id: 'ws1', name: 'demo' } }, { now: 0 })
    const attempts = []
    const worker = makeWorker(dir, {
      'workspace-set': async request => {
        attempts.push(request.id)
        throw new OutboxHandlerError('delivery-failed', 'temporary', { retryable: true })
      },
    }, { now: () => clock })
    await worker.scan() // attempt 1
    assert.equal(attempts.length, 1)
    const claims1 = await readdir(outboxPaths(dir).claims)
    assert.equal(claims1.length, 1)
    clock = 10
    await worker.scan() // attempt 2
    assert.equal(attempts.length, 2)
    clock = 20
    await worker.scan() // attempt 3 -> exhausted
    assert.equal(attempts.length, 3)
    const result = await readOutboxResult(dir, req.id)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'attempts-exhausted')
    assert.equal(result.attempts, 3)
    assert.deepEqual(await readdir(outboxPaths(dir).requests), [])
    assert.deepEqual(await readdir(outboxPaths(dir).claims), [])
  } finally { await cleanupDir(dir) }
})

test('result-existing crash cleanup does not re-execute, and protected results survive GC while request exists', async () => {
  const dir = await makeTempDir()
  try {
    const p = outboxPaths(dir)
    await ensureOutboxDirs(dir)
    const req = await enqueueRequest(dir, { kind: 'send-text', target: 'chat:oc_abc', payload: { text: 'done' } }, { now: 0, ttlMs: 1000 })
    // Simulate result written before crash; request still exists and no claims.
    const result = { id: req.id, gen: 1, ok: true, code: 'ok', message: '', attempts: 1, startedAt: 0, finishedAt: 10 }
    await writeFile(join(p.results, `${req.id}.json`), JSON.stringify(result))
    let calls = 0
    const worker = makeWorker(dir, { 'send-text': async () => { calls++ } }, { now: () => 10 })
    await worker.scan()
    assert.equal(calls, 0)
    assert.deepEqual(await readdir(p.requests), [])
    // Result is retained briefly for idempotent clients; the request is gone and nothing executed.
    const retained = await readOutboxResult(dir, req.id)
    assert.equal(retained.ok, true)

    // Protected: request still exists, result is 8 days old -> cleanup uses result, no re-execution.
    const req2 = await enqueueRequest(dir, { kind: 'send-text', target: 'chat:oc_abc', payload: { text: 'done2' } }, { now: 0, ttlMs: 7 * 86400000 })
    await writeFile(join(p.results, `${req2.id}.json`), JSON.stringify({ id: req2.id, gen: 1, ok: true, code: 'ok', attempts: 1, startedAt: 0, finishedAt: 10 }))
    let calls2 = 0
    const worker2 = makeWorker(dir, { 'send-text': async () => { calls2++ } }, { now: () => 8 * 86400000 })
    await worker2.scan()
    assert.equal(calls2, 0)
    assert.deepEqual(await readdir(p.requests), [])
  } finally { await cleanupDir(dir) }
})

test('result GC keeps newest 1000 unreferenced results', async () => {
  const dir = await makeTempDir()
  try {
    const p = outboxPaths(dir)
    await ensureOutboxDirs(dir)
    await enqueueRequest(dir, { kind: 'init', target: 'system:init', payload: {} }, { now: 0 })
    // Create 1005 unreferenced results directly.
    const now = 1000000
    for (let i = 0; i < 1005; i++) {
      const id = uuidv7(i + 1)
      await writeFile(join(p.results, `${id}.json`), JSON.stringify({ id, gen: 1, ok: true, code: 'ok', attempts: 1, startedAt: 0, finishedAt: now + i }))
    }
    const worker = makeWorker(dir, { init: async () => ({ ok: true }) }, { now: () => now + 2000 })
    await worker.scan()
    const remaining = await readdir(p.results)
    assert.equal(remaining.length, 1000)
  } finally { await cleanupDir(dir) }
})

test('concurrent generation: expired claim is taken over, stale worker drops its result and does not delete newer claim/request', async () => {
  const dir = await makeTempDir()
  try {
    let clock = 0
    let releaseOld
    const oldGate = new Promise(resolve => { releaseOld = resolve })
    let oldStarted = false
    const started = new Promise(resolve => {
      oldStarted = resolve
    })
    const req = await enqueueRequest(dir, { kind: 'send-text', target: 'chat:oc_abc', payload: { text: 'race' } }, { now: 0 })
    const worker1 = makeWorker(dir, {
      'send-text': async () => { oldStarted(); await oldGate; return { ok: true } },
    }, { now: () => clock, leaseMs: 100 })
    const scan1 = worker1.scan()
    await started
    clock = 200
    const worker2 = makeWorker(dir, {
      'send-text': async () => ({ ok: true }),
    }, { now: () => clock, leaseMs: 100 })
    await worker2.scan()
    const afterNew = await readOutboxResult(dir, req.id)
    assert.equal(afterNew.ok, true)
    assert.equal(afterNew.gen, 2)
    assert.deepEqual(await readdir(outboxPaths(dir).requests), [])
    releaseOld()
    await scan1
    const final = await readOutboxResult(dir, req.id)
    assert.equal(final.gen, 2, 'stale generation must not overwrite newer result')
    assert.equal(final.ok, true)
    assert.deepEqual(await readdir(outboxPaths(dir).claims), [])
  } finally { await cleanupDir(dir) }
})

test('replaceable latest-wins: superseded older not applied, newer applied; non-replaceable send-text never deduped', async () => {
  const dir = await makeTempDir()
  try {
    const applied = []
    const sent = []
    const r1 = await enqueueRequest(dir, { kind: 'workspace-set', target: 'workspace:ws1', payload: { id: 'ws1', name: 'old' } }, { now: 100 })
    const r2 = await enqueueRequest(dir, { kind: 'workspace-set', target: 'workspace:ws1', payload: { id: 'ws1', name: 'new' } }, { now: 200 })
    const s1 = await enqueueRequest(dir, { kind: 'send-text', target: 'chat:oc_abc', payload: { text: 'one' } }, { now: 100 })
    const s2 = await enqueueRequest(dir, { kind: 'send-text', target: 'chat:oc_abc', payload: { text: 'two' } }, { now: 200 })
    const worker = makeWorker(dir, {
      'workspace-set': async request => { applied.push(request.payload.name); return { ok: true } },
      'send-text': async request => { sent.push(request.payload.text); return { ok: true } },
    }, { now: () => 300 })
    // First scan handles one request; loop scans until all requests are drained.
    for (let i = 0; i < 8; i++) await worker.scan()
    const res1 = await readOutboxResult(dir, r1.id)
    const res2 = await readOutboxResult(dir, r2.id)
    assert.equal(res1.code, 'superseded')
    assert.equal(res1.supersededBy, r2.id)
    assert.equal(res2.ok, true)
    assert.deepEqual(applied, ['new'])
    assert.deepEqual(sent.sort(), ['one', 'two'])
    assert.ok(s1.id && s2.id)
  } finally { await cleanupDir(dir) }
})

test('invalid request JSON becomes invalid-request result and does not block others; target accepts oc_...', async () => {
  const dir = await makeTempDir()
  try {
    const p = outboxPaths(dir)
    await ensureOutboxDirs(dir)
    const badId = uuidv7(1)
    await writeFile(join(p.requests, `${badId}.json`), '{bad json')
    let calls = 0
    const good = await enqueueRequest(dir, { kind: 'send-text', target: 'chat:oc_abc_123', payload: { text: 'ok' } }, { now: 0 })
    const worker = makeWorker(dir, { 'send-text': async () => { calls++ } }, { now: () => 10 })
    await worker.scan()
    await worker.scan()
    const badResult = await readOutboxResult(dir, badId)
    assert.equal(badResult.ok, false)
    assert.equal(badResult.code, 'invalid-request')
    assert.equal(calls, 1)
    assert.deepEqual(await readdir(p.requests), [])
    assert.ok(good.id)
  } finally { await cleanupDir(dir) }
})

test('lock: live other PID refused, dead PID / same-PID previous activation taken over, release never deletes another owner lock', async () => {
  const dir = await makeTempDir()
  try {
    const p = outboxPaths(dir)
    await ensureOutboxDirs(dir)
    // live PID (current parent or self) -> refused
    await writeFile(p.lock, JSON.stringify({ hostname: (await import('node:os')).hostname(), pid: process.ppid, activationId: 'other', processStartMs: 1, acquiredAt: 1, heartbeatAt: 1 }))
    const w1 = makeWorker(dir, {}, { activationId: 'w1' })
    assert.equal(await w1.acquireLock(), false)
    // dead PID -> stale takeover
    await writeFile(p.lock, JSON.stringify({ hostname: (await import('node:os')).hostname(), pid: 999999, activationId: 'dead', processStartMs: 1, acquiredAt: 1, heartbeatAt: 1 }))
    assert.equal(await w1.acquireLock(), true)
    // release only deletes own lock
    await writeFile(p.lock, JSON.stringify({ hostname: (await import('node:os')).hostname(), pid: 123, activationId: 'someone-else', processStartMs: 1, acquiredAt: 1, heartbeatAt: 1 }))
    await w1.releaseLock()
    const still = JSON.parse(await readFile(p.lock, 'utf8'))
    assert.equal(still.activationId, 'someone-else')
    // same PID previous activation -> takeover; then own release removes
    await writeFile(p.lock, JSON.stringify({ hostname: (await import('node:os')).hostname(), pid: process.pid, activationId: 'old-activation', processStartMs: 1, acquiredAt: 1, heartbeatAt: 1 }))
    const w2 = makeWorker(dir, {}, { activationId: 'new-activation' })
    assert.equal(await w2.acquireLock(), true)
    assert.equal(JSON.parse(await readFile(p.lock, 'utf8')).activationId, 'new-activation')
    await w2.releaseLock()
    assert.equal(await readFile(p.lock, 'utf8').then(() => true, () => false), false)
  } finally { await cleanupDir(dir) }
})

test('timeout: maxExecutionMs aborts handler and writes execution-timeout terminal result', async () => {
  const dir = await makeTempDir()
  try {
    const scheduler = new FakeScheduler()
    const req = await enqueueRequest(dir, { kind: 'workspace-set', target: 'workspace:ws1', payload: { id: 'ws1' } }, { now: 0 })
    let aborted = false
    let startedResolve
    const started = new Promise(resolve => { startedResolve = resolve })
    const worker = new OutboxWorker({
      dataDir: dir,
      enableIntervals: true,
      scheduler,
      now: () => scheduler.now,
      activationId: 'timeout-worker',
      handlers: {
        'workspace-set': async (_request, { signal }) => {
          startedResolve()
          await new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')) }, { once: true })
          })
        },
      },
    })
    const scanPromise = worker.scan()
    await started
    // Claim lease is 60s; heartbeat runs every min(10s, 20s). Advance past maxExecutionMs (30s).
    await scheduler.advance(35000)
    await scanPromise
    assert.equal(aborted, true)
    const result = await readOutboxResult(dir, req.id)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'execution-timeout')
    await worker.stop()
    assert.deepEqual(await readdir(outboxPaths(dir).requests), [])
    assert.deepEqual(await readdir(outboxPaths(dir).claims), [])
  } finally { await cleanupDir(dir) }
})

test('old result lower than an expired newer claim is not terminal: newer attempt resumes and writes higher gen', async () => {
  const dir = await makeTempDir()
  try {
    const p = outboxPaths(dir)
    await ensureOutboxDirs(dir)
    const req = await enqueueRequest(dir, { kind: 'workspace-set', target: 'workspace:ws1', payload: { id: 'ws1' } }, { now: 0 })
    await writeFile(join(p.results, `${req.id}.json`), JSON.stringify({ id: req.id, gen: 1, ok: true, code: 'ok', attempts: 1, startedAt: 0, finishedAt: 10 }))
    const claim2 = {
      id: req.id, gen: 2, attempt: 2, activationId: 'crashed', hostname: 'h', pid: 1,
      claimedAt: 20, heartbeatAt: 20, leaseUntil: 100, maxExecutionMs: 30000,
    }
    await writeFile(join(p.claims, `${req.id}.2.json`), JSON.stringify(claim2))
    const calls = []
    const worker = makeWorker(dir, { 'workspace-set': async request => { calls.push(request.id); return { ok: true } } }, { now: () => 200 })
    await worker.scan()
    assert.equal(calls.length, 1, 'stale higher generation with expired lease must resume')
    const result = await readOutboxResult(dir, req.id)
    assert.equal(result.gen, 3)
    assert.equal(result.ok, true)
    assert.deepEqual(await readdir(p.requests), [])
    assert.deepEqual(await readdir(p.claims), [])
  } finally { await cleanupDir(dir) }
})
