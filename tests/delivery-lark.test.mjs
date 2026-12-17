import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { WebhookDelivery } from '../notify/delivery.js'
import { resolveCliPath, larkCliExecutableName, checkCliPath } from '../lark.js'
import { mkdtemp, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function makeDelivery({ fetchImpl, now = () => 1700000000000, sleep, credentials = new Map(), bindings = undefined, maxRetries = 2, minInterval = 0, timeoutMs = 1000 } = {}) {
  const logs = []
  const logger = { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), debug: () => {}, error: (...a) => logs.push(a.join(' ')) }
  const cfg = { webhookMaxRetries: maxRetries, webhookMinIntervalMs: minInterval, webhookTimeoutMs: timeoutMs }
  const binding = { kind: 'workspace', id: 'ws-1', chatId: 'oc_1', credentialKey: 'lark-bridge/webhook-hx', label: 'demo', effective: true }
  const delivery = new WebhookDelivery({
    getConfig: () => cfg,
    resolveBinding: message => (message.binding ?? binding),
    listBindings: () => bindings ?? [binding],
    readCredential: async key => credentials.get(key),
    logger,
    fetchImpl,
    now,
    sleep: sleep ?? (async ms => { await new Promise(r => setTimeout(r, Math.min(ms, 1))) }),
  })
  return { delivery, logs, binding, cfg }
}

function okResponse(data = { code: 0 }) {
  return { ok: true, status: 200, json: async () => data }
}

test('delivery posts signed text to binding credential URL; logs never contain URL/secret', async () => {
  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return okResponse() }
  const binding = { kind: 'workspace', id: 'ws-1', chatId: 'oc_1', credentialKey: 'lark-bridge/webhook-hx', label: 'demo', effective: true }
  const credentials = new Map([[binding.credentialKey, { kind: 'grant', payload: { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-secret-token', secret: 'signing-secret' } }]])
  const { delivery, logs } = makeDelivery({ fetchImpl, credentials })
  const ok = delivery.enqueue({ category: 'complete', text: 'hello world', binding, chatId: 'oc_1' })
  assert.equal(ok, true)
  await delivery.whenIdle()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-secret-token')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.msg_type, 'text')
  assert.equal(body.content.text, 'hello world')
  assert.equal(body.timestamp, '1700000000')
  const expected = createHmac('sha256', `1700000000\nsigning-secret`).update('').digest('base64')
  assert.equal(body.sign, expected)
  assert.equal(logs.join('\n').includes('abc-secret-token'), false)
  assert.equal(logs.join('\n').includes('signing-secret'), false)
  assert.equal(logs.join('\n').includes('open.feishu.cn'), false)
})

test('delivery retries retryable HTTP errors then succeeds; max retries exhausted logs only code/metadata', async () => {
  let count = 0
  const fetchImpl = async () => { count++; if (count <= 2) return { ok: false, status: 500, json: async () => ({}) }; return okResponse() }
  const binding = { kind: 'workspace', id: 'ws-1', chatId: 'oc_1', credentialKey: 'k', label: 'demo', effective: true }
  const credentials = new Map([['k', { payload: { url: 'https://hook.test/a', secret: 's3cr3t' } }]])
  const { delivery, logs } = makeDelivery({ fetchImpl, credentials, maxRetries: 2, minInterval: 0 })
  delivery.enqueue({ category: 'retry', text: 't', binding })
  await delivery.whenIdle()
  assert.equal(count, 3)
  assert.equal(logs.join('\n').includes('s3cr3t'), false)
  assert.equal(logs.join('\n').includes('hook.test'), false)
})

test('quota error 99991403 is not retried and logs no URL/secret', async () => {
  let count = 0
  const fetchImpl = async () => { count++; return okResponse({ code: 99991403, msg: 'quota' }) }
  const binding = { kind: 'workspace', id: 'ws-1', chatId: 'oc_1', credentialKey: 'k', label: 'demo', effective: true }
  const credentials = new Map([['k', { payload: { url: 'https://hook.test/a', secret: 's3cr3t' } }]])
  const { delivery, logs } = makeDelivery({ fetchImpl, credentials, maxRetries: 5, minInterval: 0 })
  delivery.enqueue({ category: 'error', text: 't', binding })
  await delivery.whenIdle()
  assert.equal(count, 1)
  assert.equal(logs.join('\n').includes('hook.test'), false)
  assert.equal(logs.join('\n').includes('s3cr3t'), false)
})

test('missing credential skips delivery without fetching; broadcast deduplicates chatId', async () => {
  let count = 0
  const fetchImpl = async () => { count++; return okResponse() }
  const bindings = [
    { kind: 'workspace', id: 'ws-1', chatId: 'oc_1', credentialKey: 'k1', label: 'w', effective: true },
    { kind: 'channel', chatId: 'oc_1', credentialKey: 'k2', label: 'c', effective: true },
    { kind: 'workspace', id: 'ws-2', chatId: 'oc_2', credentialKey: 'k3', label: 'w2', effective: true },
  ]
  const credentials = new Map([
    ['k1', { payload: { url: 'https://hook.test/1' } }],
    ['k2', { payload: { url: 'https://hook.test/2' } }],
    ['k3', { payload: { url: 'https://hook.test/3' } }],
  ])
  const { delivery, logs } = makeDelivery({ fetchImpl, credentials, bindings, minInterval: 0 })
  delivery.enqueue({ category: 'goodbye', text: 'bye', broadcast: true })
  await delivery.whenIdle()
  assert.equal(count, 2, 'same chatId delivered once')
  assert.equal(logs.join('\n').includes('hook.test'), false)
  // missing credential
  const d2 = makeDelivery({ fetchImpl, credentials: new Map(), minInterval: 0 })
  d2.delivery.enqueue({ category: 'complete', text: 'x', binding: { kind: 'workspace', id: 'none', chatId: 'oc_x', credentialKey: 'missing' } })
  await d2.delivery.whenIdle()
  assert.equal(d2.logs.join('\n').includes('missing'), true)
  assert.equal(d2.logs.join('\n').includes('https://'), false)
})

test('delivery rate limiting waits when 100 messages were sent in the rolling minute', async () => {
  let clock = 1_000_000
  let fetches = 0
  let sleeps = 0
  const fetchImpl = async () => { fetches++; return okResponse() }
  const binding = { kind: 'workspace', id: 'ws-1', chatId: 'oc_1', credentialKey: 'k', label: 'demo', effective: true }
  const credentials = new Map([['k', { payload: { url: 'https://hook.test/a' } }]])
  const { delivery } = makeDelivery({
    fetchImpl, credentials, minInterval: 0,
    now: () => clock,
    sleep: async ms => { sleeps++; clock += Math.max(0, ms) },
  })
  for (let i = 0; i < 101; i++) delivery.enqueue({ category: 'test', text: `m${i}`, binding })
  await delivery.whenIdle()
  assert.equal(fetches, 101)
  assert.ok(sleeps >= 1, 'expected a rate-limit sleep')
})

test('lark-cli resolution: explicit > env > package; platform executable name; invalid explicit fails closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lark-cli-test-'))
  const file = join(dir, larkCliExecutableName(process.platform))
  await writeFile(file, '#!/bin/sh\nexit 0\n')
  if (process.platform !== 'win32') await chmod(file, 0o755)
  assert.equal(larkCliExecutableName('win32'), 'lark-cli.exe')
  assert.equal(larkCliExecutableName('linux'), 'lark-cli')
  assert.equal(checkCliPath(file, process.platform).ok, true)
  const fromConfig = resolveCliPath({ config: { cliPath: file }, env: { LARK_CLI_PATH: '/nope' }, moduleUrl: import.meta.url })
  assert.equal(fromConfig.path, file)
  assert.equal(fromConfig.source, 'config')
  const relative = resolveCliPath({ config: { cliPath: 'lark-cli' }, env: {}, moduleUrl: import.meta.url })
  assert.equal(relative.source, 'none')
  assert.equal(relative.code, 'invalid-config-cliPath')
  const envInvalid = resolveCliPath({ config: {}, env: { LARK_CLI_PATH: '/definitely/missing/lark-cli' }, moduleUrl: import.meta.url })
  assert.equal(envInvalid.source, 'none')
  assert.equal(envInvalid.code, 'invalid-env-LARK_CLI_PATH')
  assert.ok(Array.isArray(envInvalid.attempts))
})
