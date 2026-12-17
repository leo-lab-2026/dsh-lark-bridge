import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, resolveConfigDefaults } from '../config.js'
import { CATEGORY_KEYS, DEFAULT_TEMPLATES } from '../notify/templates.js'
import {
  channelCredentialId, credentialKeyFor, isCredentialKeyForScope,
  isValidTarget, parseTarget, uuidv7, isValidRequestId, validateRequest, validateRequestPayload,
  webhookCredentialId, redactText,
} from '../util.js'

const DEPRECATED = ['channels', 'cards', 'cardRecheckMs']

test('Config final schema: 30 top-level fields = 27 non-deprecated + 3 deprecated, 29 table fields', () => {
  const plain = resolveConfigDefaults()
  const top = Object.keys(plain)
  assert.equal(top.length, 30)
  const deprecated = top.filter(key => DEPRECATED.includes(key))
  assert.equal(deprecated.length, 3)
  assert.equal(top.length - deprecated.length, 27)
  // Table fields exclude channels (not listed in COMPLIANCE §4.2); cards/cardRecheckMs are listed deprecated.
  assert.equal(top.length - 1, 29)
  // No ghost legacy keys from the phase B/C schema.
  for (const removed of ['notifyTurnEnd', 'notifyQuestions', 'notifyApprovals', 'graceMs', 'debounceMs', 'webUrl', 'identity', 'bin']) {
    assert.equal(top.includes(removed), false, `${removed} must not be a final top-level field`)
  }
  assert.equal(Object.keys(Config.dict).length, 30)
})

test('categories: exactly 12 nodes, 11 enabled, watchdog disabled, volatile field exists', () => {
  const plain = resolveConfigDefaults()
  assert.deepEqual(Object.keys(plain.categories), CATEGORY_KEYS)
  assert.equal(CATEGORY_KEYS.length, 12)
  const enabled = Object.entries(plain.categories).filter(([, node]) => node.enabled === true).map(([id]) => id)
  assert.equal(enabled.length, 11)
  assert.equal(enabled.includes('watchdog'), false)
  assert.equal(plain.categories.watchdog.enabled, false)
  assert.equal(plain.categories.permission.graceMs, 500)
  assert.equal(plain.categories.permission.debounceMs, 3000)
  assert.equal(plain.categories.question.graceMs, 500)
  assert.equal(plain.categories.complete.idleGraceMs, 5000)
  assert.equal(plain.categories.complete.throttleMs, 1800000)
  assert.equal(plain.categories.retry.retryThreshold, 2)
  assert.equal(plain.categories.retry.intervalMs, 300000)
  assert.equal(plain.categories.stall.stallMs, 600000)
  assert.equal(plain.categories.stall.repeatMs, 3600000)
  assert.equal(plain.categories.error.throttleMs, 300000)
  assert.equal(plain.categories['stop:blocked'].throttleMs, 300000)
})

test('all 13 default templates match NOTIFICATIONS.md verbatim', () => {
  const c = resolveConfigDefaults().categories
  assert.equal(c.permission.template, '🔔 DSH 权限申请\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n工具: {tool}\n原因: {reason}\n→ {webUrl}')
  assert.equal(c.question.template, '❓ DSH 正在等待你的回答\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n{header}\n{question}\nOptions: {options}\n→ {webUrl}')
  assert.equal(c.question.templateMultiple, '❓ DSH 正在等待你的回答\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n\n{questions}\n→ {webUrl}')
  assert.equal(c.question.itemTemplate, '{number}. {header}\n   {question}\n   Options: {options}')
  assert.equal(c.error.template, '⚠️ DSH 会话出错停止\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n错误: [{errorLabel}]\n详情: {errorMessage}\n→ {webUrl}')
  assert.equal(c.complete.template, '✅ DSH 任务完成\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n轮次: {turn}\n→ {webUrl}')
  assert.equal(c['stop:blocked'].template, '🚫 DSH 目标阻塞\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n原因: {reason}\n→ {webUrl}')
  assert.equal(c['stop:max-tokens'].template, '✂️ DSH 输出达到令牌上限\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n轮次: {turn}\n→ {webUrl}')
  assert.equal(c['stop:aborted'].template, '🛑 DSH 轮次被中止\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n原因: {cancelCause}\n→ {webUrl}')
  assert.equal(c['stop:interrupted'].template, '⚠️ DSH 异常中断的轮次已闭合\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n轮次: {turn}\n→ {webUrl}')
  assert.equal(c.retry.template, '🔁 DSH 正在重试模型请求\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n重试: {retry}{maxRetriesLabel}\n退避: {delaySec}s\n错误: [{errorLabel}]\n详情: {errorMessage}\n→ {webUrl}')
  assert.equal(c.stall.template, '⏳ DSH 长时间无进展\n工作区: {workspace}\n会话: {sessionTitle} ({sessionId})\n停滞: {stalledMin} 分钟\n→ {webUrl}')
  assert.equal(c.goodbye.template, '👋 DSH 已正常退出\n时间: {time}')
  // 11 categories with templates (watchdog has no template in 0.6); plus
  // question.templateMultiple and question.itemTemplate = 13 literal templates.
  assert.equal(Object.keys(DEFAULT_TEMPLATES).length, 11)
})

test('behavior defaults match design', () => {
  const c = resolveConfigDefaults()
  assert.equal(c.inboundMode, 'mentions')
  assert.deepEqual(c.allowedSenderIds, [])
  assert.equal(c.allowPromptInjection, false)
  assert.equal(c.consumeBotEvents, true)
  assert.equal(c.allowPromptInjection, false)
  assert.equal(c.includeSubagents, false)
  assert.equal(c.includeFinalAnswer, false)
  assert.equal(c.finalAnswerMaxChars, 6000)
  assert.equal(c.fallbackToLiveSession, true)
  assert.equal(c.answerQuestions, true)
  assert.equal(c.answerApprovals, false)
  assert.equal(c.answerTimeoutMs, 600000)
  assert.equal(c.cards, false)
  assert.equal(c.cardRecheckMs, 600000)
  assert.equal(c.budgetWarnCalls, 50000)
  assert.equal(c.logMaxBytes, 5242880)
  assert.equal(c.smokeTest, false)
  assert.deepEqual(c.channels, [])
  assert.equal(c.serverLabel, '')
  assert.equal(c.docsRootName, '')
  assert.equal(c.dataDir, '')
  assert.equal(c.cliPath, '')
  assert.equal(c.webhookMaxRetries, 2)
  assert.equal(c.webhookMinIntervalMs, 220)
})

test('invalid inboundMode fails validation with a field error', () => {
  assert.throws(() => Config({ inboundMode: 'everyone' }), /inboundMode|union|value|expected/i)
})

test('credential key derivation is valid, stable, distinct and scoped to lark-bridge', () => {
  const a = webhookCredentialId('5c868e6a-1b59-4e7d-a1d5-0e4c1e9dcd8a')
  const b = channelCredentialId('oc_abcdef123456')
  const c = channelCredentialId('oc-abcdef123456')
  assert.match(a, /^webhook-h[0-9a-f]{32}$/)
  assert.match(b, /^channel-h[0-9a-f]{32}$/)
  assert.notEqual(b, c)
  assert.equal(credentialKeyFor('workspace', 'ws-1'), `lark-bridge/${webhookCredentialId('ws-1')}`)
  assert.equal(credentialKeyFor('channel', 'oc_1'), `lark-bridge/${channelCredentialId('oc_1')}`)
  assert.equal(isCredentialKeyForScope(`lark-bridge/${b}`), true)
  assert.equal(isCredentialKeyForScope(`webhook-h${'0'.repeat(32)}`), false)
})

test('target grammar accepts real Feishu ids and rejects URL/path/extra colon injection', () => {
  for (const good of ['chat:oc_abc123', 'workspace:5c868e6a-1b59-4e7d-a1d5-0e4c1e9dcd8a', 'doc:abc-_9', 'system:sync']) {
    assert.equal(isValidTarget(good), true, good)
  }
  for (const bad of ['chat:https://evil', 'chat:oc:abc', 'chat:oc/abc', 'chat:oc?x', 'chat:oc#x', 'chat:../x', 'chat:', 'chat:oc abc', 'user:123', 'chat@oc']) {
    assert.equal(isValidTarget(bad), false, bad)
  }
  assert.deepEqual(parseTarget('chat:oc_abc123'), { kind: 'chat', id: 'oc_abc123' })
})

test('UUIDv7 request IDs and request validation', () => {
  const id = uuidv7(1760000000000)
  assert.equal(isValidRequestId(id), true)
  const request = {
    version: 1, id, kind: 'send-text', target: 'chat:oc_abc', payload: { text: 'hello' },
    createdAt: 1760000000000, expiresAt: 1760000060000,
  }
  assert.equal(validateRequest(request), null)
  assert.equal(validateRequest({ ...request, target: 'chat:https://evil' }), 'invalid-target')
  assert.equal(validateRequest({ ...request, expiresAt: request.createdAt - 1 }), 'invalid-time')
  assert.equal(validateRequest({ ...request, payload: { text: 'x', url: 'https://x' } }), 'forbidden-field:url')
  assert.equal(validateRequest({ ...request, payload: { text: 'x', secret: 'y' } }), 'forbidden-field:secret')
  assert.equal(validateRequestPayload('send-text', { text: '' }), 'invalid-text')
  assert.equal(validateRequestPayload('workspace-set', { id: 'w', webhookUrl: 'x' }), 'forbidden-field:webhookUrl')
  assert.equal(validateRequestPayload('workspace-set', { id: 'w', path: 'https://evil' }), 'forbidden-value:path')
  assert.equal(validateRequestPayload('init', {}), null)
  assert.equal(validateRequestPayload('unknown', {}), 'unknown-kind')
})

test('redactText hides URLs and secret material', () => {
  const text = redactText('failed https://open.feishu.cn/open-apis/bot/v2/hook/secret-token?x=1 secret=abc sign=xyz', ['secret-token'])
  assert.equal(text.includes('open.feishu.cn'), false)
  assert.equal(text.includes('secret-token'), false)
  assert.equal(text.includes('abc'), false)
})
