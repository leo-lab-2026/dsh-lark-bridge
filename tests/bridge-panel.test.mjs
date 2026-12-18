import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BridgeService, evaluateInboundAccess, normalizeInboundEvent, answerFromText, approvalDecisionFromText } from '../bridge.js'
import { resolveConfigDefaults } from '../config.js'
import { handlePanelRpc } from '../panel.js'
import { credentialKeyFor, credentialKeyForBinding } from '../util.js'
import { makeTempDir, cleanupDir } from './helpers.mjs'

class FakeCredentials {
  constructor() { this.records = new Map(); this.writes = 0 }
  async describeRecord(key) { return this.records.has(key) ? { configured: true, kind: 'grant', writable: true } : { configured: false, writable: true } }
  async readRecord(key) { return this.records.get(key) }
  async modifyRecord(key, mutate) { const next = await mutate(this.records.get(key)); this.records.set(key, next); this.writes++; return next }
  async deleteRecord(key) { this.records.delete(key) }
}

function baseConfig(overrides = {}) {
  const cfg = JSON.parse(JSON.stringify(resolveConfigDefaults()))
  Object.assign(cfg, { dataDir: '', botOpenId: 'ou_bot', botName: 'BridgeBot', inboundMode: 'mentions', allowedSenderIds: ['ou_ok'], allowPromptInjection: true }, overrides)
  return cfg
}

function makeMessage(overrides = {}) {
  return {
    type: 'im.message.receive_v1',
    message_id: 'm-' + Math.random().toString(16).slice(2),
    chat_id: 'oc_w',
    sender_id: 'ou_ok',
    sender_type: 'user',
    message_type: 'text',
    content: JSON.stringify({ text: '@BridgeBot hello' }),
    mentions: [{ name: 'BridgeBot', open_id: 'ou_bot' }],
    mentionedBot: true,
    ...overrides,
  }
}

async function setup(overrides = {}, options = {}) {
  const dir = await makeTempDir()
  const dataDir = join(dir, 'lark-bridge')
  await mkdir(dataDir, { recursive: true })
  const cfg = baseConfig(overrides)
  const mapping = {
    version: 1, serverLabel: 'lab', docsRoot: { name: 'DSH-lab', token: 'root' }, workspaces: {
      'ws-1': { id: 'ws-1', name: 'demo', path: '/repo/demo', groupName: 'lab-demo', chatId: 'oc_w', docFolderToken: 'f1', webhookCredentialKey: credentialKeyFor('workspace', 'ws-1') },
      'ws-ishadow': { id: 'ws-ishadow', name: 'shadowed', path: '/repo/shadow', groupName: 'lab-shadow', chatId: 'oc_shadow', docFolderToken: 'f2' },
    },
  }
  if (options.writeMapping !== false) await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify(mapping, null, 2))
  const credentials = new FakeCredentials()
  if (options.seedCredentials !== false) {
    credentials.records.set(credentialKeyFor('workspace', 'ws-1'), { kind: 'grant', payload: { url: 'https://hook/ws1', secret: 'ws-secret' } })
    credentials.records.set(credentialKeyFor('workspace', 'ws-ishadow'), { kind: 'grant', payload: { url: 'https://hook/shadow-ws', secret: 'ws-secret' } })
    credentials.records.set(credentialKeyFor('channel', 'oc_shadow'), { kind: 'grant', payload: { url: 'https://hook/shadow-ch', secret: 'ch-secret' } })
  }
  const prompts = []
  const replies = []
  const sessions = [
    { id: 'sess-1', session: { id: 'sess-1', header: { id: 'sess-1', cwd: '/repo/demo', origin: undefined, createdAt: 1 } } },
  ]
  const ctx = {
    agents: { list: () => options.sessions ?? sessions, get: id => (options.sessions ?? sessions).find(a => a.id === id) },
    sessionController: { prompt: async (request, signal) => { prompts.push(request); return { ok: true } } },
    sessionTitle: { get: () => ({ title: 'Demo session' }) },
    workspaceRegistry: { list: () => options.workspaces ?? [{ id: 'ws-1', path: '/repo/demo', title: 'demo' }, { id: 'ws-ishadow', path: '/repo/shadow', title: 'shadowed' }] },
    credentials,
    get(name) { return this[name] },
  }
  const bridge = new BridgeService({
    getConfig: () => cfg,
    dataDir,
    ctx,
    reply: (chatId, text) => { replies.push({ chatId, text }); return true },
    codeOf: id => (id === 'sess-1' ? 'abcdef' : ''),
    postDirect: async () => ({ ok: true }),
  })
  await bridge.ensureMapping()
  return { dir, dataDir, cfg, mapping, credentials, prompts, replies, ctx, bridge, sessions }
}

test('evaluateInboundAccess: default A + empty allowlist is fail-closed, positive and negative matrix', () => {
  const cfg = baseConfig()
  const base = { config: cfg, senderId: 'ou_ok', senderType: 'user', mentionedBot: true, action: 'prompt', hasBinding: true }
  assert.equal(evaluateInboundAccess(base).allow, true)
  assert.equal(evaluateInboundAccess({ ...base, duplicate: true }).reason, 'ignore')
  assert.equal(evaluateInboundAccess({ ...base, senderType: 'app' }).reason, 'ignore')
  assert.equal(evaluateInboundAccess({ ...base, hasBinding: false }).reason, 'unknown-chat')
  assert.equal(evaluateInboundAccess({ ...base, mentionedBot: false }).reason, 'not-mentioned')
  assert.equal(evaluateInboundAccess({ ...base, senderId: 'ou_other' }).reason, 'sender-not-allowed')
  const empty = baseConfig({ allowedSenderIds: [] })
  assert.equal(evaluateInboundAccess({ ...base, config: empty }).reason, 'sender-not-allowed')
  assert.equal(evaluateInboundAccess({ ...base, config: baseConfig({ allowPromptInjection: false }) }).reason, 'injection-disabled')
  assert.equal(evaluateInboundAccess({ ...base, action: 'answer-question', config: baseConfig({ answerQuestions: false }) }).reason, 'questions-disabled')
  assert.equal(evaluateInboundAccess({ ...base, action: 'answer-approval', config: baseConfig({ answerApprovals: false }) }).reason, 'approvals-disabled')
  assert.equal(evaluateInboundAccess({ ...base, action: 'answer-approval', config: baseConfig({ answerApprovals: true }) }).allow, true)
  assert.equal(evaluateInboundAccess({ ...base, action: 'cards' }).reason, 'unsupported-action')
  // A+ mode still requires non-empty allowlist
  assert.equal(evaluateInboundAccess({ ...base, mentionedBot: false, config: baseConfig({ inboundMode: 'all', allowedSenderIds: [] }) }).reason, 'sender-not-allowed')
})

test('binding resolution: channel > workspace by chatId, CWD longest prefix, empty-prefix fallback, independent credential keys', async () => {
  const s = await setup({ channels: [
    { chatId: 'oc_shadow', name: 'shadow-channel', cwdPrefixes: ['/repo/project'], groupName: 'g', workspaceId: 'ws-ishadow', credentialKey: 'lark-bridge/bad' },
    { chatId: 'oc_fallback', name: 'fallback', cwdPrefixes: [], groupName: 'g2' },
  ] })
  try {
    const shadow = s.bridge.bindingByChatId('oc_shadow')
    assert.equal(shadow.kind, 'channel')
    assert.equal(shadow.credentialKey, credentialKeyFor('channel', 'oc_shadow'))
    const ws = s.bridge.bindingByChatId('oc_w')
    assert.equal(ws.kind, 'workspace')
    assert.equal(ws.credentialKey, credentialKeyFor('workspace', 'ws-1'))
    assert.equal(s.bridge.bindingForCwd('/repo/project/sub').kind, 'channel')
    assert.equal(s.bridge.bindingForCwd('/repo/project/sub').chatId, 'oc_shadow')
    assert.equal(s.bridge.bindingForCwd('/repo/demo/sub').kind, 'workspace')
    assert.equal(s.bridge.bindingForCwd('/repo/demo/sub').chatId, 'oc_w')
    assert.equal(s.bridge.bindingForCwd('/unknown/path').kind, 'channel', 'empty-prefix channel is catch-all fallback')
    assert.equal(s.bridge.bindingForCwd('/unknown/path').chatId, 'oc_fallback')
    const bindings = await s.bridge.listBindings()
    const wsShadow = bindings.find(b => b.binding.kind === 'workspace' && b.binding.id === 'ws-ishadow')
    assert.equal(wsShadow.effective, false)
    assert.deepEqual(wsShadow.shadowedBy, { kind: 'channel', chatId: 'oc_shadow' })
    assert.equal(wsShadow.credential.configured, true)
    const chShadow = bindings.find(b => b.binding.kind === 'channel' && b.binding.chatId === 'oc_shadow')
    assert.equal(chShadow.effective, true)
    assert.equal(J(Object.keys(wsShadow)).includes('webhookUrl'), false)
    assert.equal(JSON.stringify(bindings).includes('hook/'), false)
  } finally { await cleanupDir(s.dir) }
})

function J(v) { return JSON.parse(JSON.stringify(v)) }

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('inbound negative gates cause zero prompt/reply/mapping/outbox/state side effects and unknown chat never discovers', async () => {
  const s = await setup({ allowedSenderIds: ['ou_ok'], allowPromptInjection: true, inboundMode: 'mentions', botOpenId: 'ou_bot', botName: 'BridgeBot' })
  try {
    const mapBefore = await readFile(join(s.dataDir, 'workspaces.json'), 'utf8')
    const mapMtime = (await stat(join(s.dataDir, 'workspaces.json'))).mtimeMs
    const cases = [
      makeMessage({ chat_id: 'oc_unknown' }),
      makeMessage({ mentionedBot: false, mentions: [], content: JSON.stringify({ text: 'hello without mention' }) }),
      makeMessage({ sender_id: 'ou_intruder' }),
      makeMessage({ sender_type: 'app' }),
    ]
    for (const message of cases) {
      const result = await s.bridge.handleInboundMessage(message)
      assert.equal(result.allow, false, JSON.stringify(result))
    }
    assert.equal(s.prompts.length, 0)
    assert.equal(s.replies.length, 0)
    assert.equal(await readFile(join(s.dataDir, 'workspaces.json'), 'utf8'), mapBefore)
    assert.equal((await stat(join(s.dataDir, 'workspaces.json'))).mtimeMs, mapMtime)
    // Empty allowlist is fail-closed even for a valid mentioned message.
    // Non-text messages from an allowed sender receive a guidance reply, never a prompt.
    const image = await s.bridge.handleInboundMessage(makeMessage({ message_type: 'image', content: '{}' }))
    assert.equal(image.action, 'unsupported-type')
    assert.equal(s.prompts.length, 0)
    const empty = await setup({ allowedSenderIds: [], allowPromptInjection: true })
    try {
      const r = await empty.bridge.handleInboundMessage(makeMessage({ mentionedBot: true }))
      assert.equal(r.allow, false)
      assert.equal(r.reason, 'sender-not-allowed')
      assert.equal(empty.prompts.length, 0)
    } finally { await cleanupDir(empty.dir) }
    // allowPromptInjection=false blocks prompts but not answer path (tested separately).
    const noInject = await setup({ allowPromptInjection: false })
    try {
      const r = await noInject.bridge.handleInboundMessage(makeMessage())
      assert.equal(r.allow, false)
      assert.equal(r.reason, 'injection-disabled')
      assert.equal(noInject.prompts.length, 0)
    } finally { await cleanupDir(noInject.dir) }
  } finally { await cleanupDir(s.dir) }
})

test('inbound prompt: allowed sender + mention + injection on → sessionController.prompt; list/#code/numeric/use', async () => {
  const s = await setup()
  try {
    const r = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot hello world' }) }))
    assert.equal(r.allow, true)
    assert.equal(r.action, 'prompt')
    assert.equal(s.prompts.length, 1)
    assert.equal(s.prompts[0].sessionId, 'sess-1')
    assert.equal(s.prompts[0].mode, 'queue')
    assert.equal(s.prompts[0].content[0].text, 'hello world')
    assert.ok(s.prompts[0].requestId)
    assert.equal(s.replies.at(-1).chatId, 'oc_w')
    // list
    const listResult = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot list' }) }))
    assert.equal(listResult.action, 'list')
    assert.match(s.replies.at(-1).text, /Demo session/)
    assert.match(s.replies.at(-1).text, /#abcdef/)
    // numeric selection from list
    const numResult = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot 1 second message' }) }))
    assert.equal(numResult.action, 'prompt')
    assert.equal(s.prompts.at(-1).content[0].text, 'second message')
    // use then plain message
    const useResult = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot use 1' }) }))
    assert.equal(useResult.action, 'use')
    const plain = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot follow up' }) }))
    assert.equal(plain.action, 'prompt')
    assert.equal(s.prompts.at(-1).content[0].text, 'follow up')
    // #code routing
    const codeResult = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot #abcdef by code' }) }))
    assert.equal(codeResult.action, 'prompt')
    assert.equal(s.prompts.at(-1).content[0].text, 'by code')
    // duplicate delivery ignored
    const duplicate = makeMessage({ content: JSON.stringify({ text: '@BridgeBot duplicate' }) })
    assert.equal((await s.bridge.handleInboundMessage(duplicate)).action, 'prompt')
    const before = s.prompts.length
    const dup = await s.bridge.handleInboundMessage(duplicate)
    assert.equal(dup.allow, false)
    assert.equal(dup.reason, 'duplicate')
    assert.equal(s.prompts.length, before)
  } finally { await cleanupDir(s.dir) }
})

test('inbound A+ non-explicit chatter with no resolvable target is ignored silently', async () => {
  const noSessions = []
  const s = await setup({ inboundMode: 'all', allowPromptInjection: true }, { sessions: noSessions })
  try {
    const r = await s.bridge.handleInboundMessage(makeMessage({ mentionedBot: false, mentions: [], content: JSON.stringify({ text: 'casual chatter' }) }))
    assert.equal(r.allow, true)
    assert.equal(r.action, 'ignored-chatter')
    assert.equal(s.replies.length, 0)
    assert.equal(s.prompts.length, 0)
  } finally { await cleanupDir(s.dir) }
})

test('question waterfall: answerQuestions + allowlist answers from Feishu; browser answer cleans pending', async () => {
  const s = await setup({ answerQuestions: true })
  try {
    let browserResolve
    const next = () => new Promise(resolve => { browserResolve = resolve })
    const waterfall = s.bridge.handleQuestionRequest({ agent: { session: s.sessions[0].session }, questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }] }, next)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(s.replies.length, 1)
    assert.match(s.replies[0].text, /继续吗/)
    const answerMessage = makeMessage({ content: JSON.stringify({ text: '@BridgeBot 1' }) })
    const handled = await s.bridge.handleInboundMessage(answerMessage)
    assert.equal(handled.action, 'answer-question')
    const answer = await waterfall
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['是'] }] })
    browserResolve({ answers: [{ id: 'q1', selected: ['否'] }] })
    // A second question answered in browser: pending cleared, no stuck entry.
    const wf2 = s.bridge.handleQuestionRequest({ agent: { session: s.sessions[0].session }, questions: [{ id: 'q2', question: '浏览器？' }] }, async () => ({ answers: [{ id: 'q2', selected: ['浏览器'] }] }))
    assert.deepEqual(await wf2, { answers: [{ id: 'q2', selected: ['浏览器'] }] })
    assert.equal(s.bridge.pending.size, 0)
  } finally { await cleanupDir(s.dir) }
})

test('approval waterfall: answerApprovals=false delegates to next; true accepts allowed-once/rejected, bad text re-prompts', async () => {
  const disabled = await setup({ answerApprovals: false })
  try {
    let called = 0
    const out = await disabled.bridge.handleApprovalRequest({ agent: { session: disabled.sessions[0].session }, toolName: 'bash' }, async () => { called++; return 'rejected' })
    assert.equal(out, 'rejected')
    assert.equal(called, 1)
    assert.equal(disabled.replies.length, 0)
  } finally { await cleanupDir(disabled.dir) }
  const s = await setup({ answerApprovals: true })
  try {
    let browserResolve
    const wf = s.bridge.handleApprovalRequest({ agent: { session: s.sessions[0].session }, toolName: 'bash', reason: 'danger' }, () => new Promise(resolve => { browserResolve = resolve }))
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.match(s.replies[0].text, /等待授权/)
    const bad = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot maybe' }) }))
    assert.equal(bad.action, 'answer-approval-invalid')
    const good = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot 允许' }) }))
    assert.equal(good.action, 'answer-approval')
    assert.equal(await wf, 'allowed-once')
    browserResolve('rejected')
  } finally { await cleanupDir(s.dir) }
})

test('question timeout: announces expiry, rejects late bare answers without forwarding, explicit routes still work', async () => {
  const s = await setup({ answerQuestions: true, answerTimeoutMs: 200 })
  try {
    let browserResolve
    const next = () => new Promise(resolve => { browserResolve = resolve })
    const waterfall = s.bridge.handleQuestionRequest({
      agent: { session: s.sessions[0].session },
      questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }],
    }, next)
    assert.equal(s.replies.length, 1)
    assert.match(s.replies[0].text, /需要你回复/)
    await waitFor(() => s.replies.length >= 2)
    assert.equal(s.bridge.pending.size, 0)
    assert.equal(s.replies.length, 2)
    assert.match(s.replies[1].text, /\[DSH sess-1\] ⏰ 等待回答超时（1 秒）/)
    // The old bare numeric answer must not become a prompt/routing command.
    const late = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot 1' }) }))
    assert.equal(late.action, 'expired-pending')
    assert.equal(late.pendingKind, 'question')
    assert.match(s.replies.at(-1).text, /飞书等待回答已超时，刚才的消息未转发/)
    assert.equal(s.prompts.length, 0)
    // Explicit targeting still works after the timeout notice.
    const explicit = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot #abcdef please continue' }) }))
    assert.equal(explicit.action, 'prompt')
    assert.equal(explicit.sessionId, 'sess-1')
    assert.equal(s.prompts.length, 1)
    assert.equal(s.prompts[0].content[0].text, 'please continue')
    browserResolve({ answers: [{ id: 'q1', selected: ['是'] }] })
    await waterfall
  } finally { await cleanupDir(s.dir) }
})

test('approval timeout: announces expiry and blocks late approval words from being treated as prompts', async () => {
  const s = await setup({ answerApprovals: true, answerTimeoutMs: 200 })
  try {
    let browserResolve
    const next = () => new Promise(resolve => { browserResolve = resolve })
    const waterfall = s.bridge.handleApprovalRequest({
      agent: { session: s.sessions[0].session }, toolName: 'bash', reason: 'danger',
    }, next)
    assert.match(s.replies[0].text, /等待授权/)
    await waitFor(() => s.replies.length >= 2)
    assert.equal(s.bridge.pending.size, 0)
    assert.match(s.replies.at(-1).text, /\[DSH sess-1\] ⏰ 等待授权超时（1 秒）/)
    const late = await s.bridge.handleInboundMessage(makeMessage({ content: JSON.stringify({ text: '@BridgeBot 允许' }) }))
    assert.equal(late.action, 'expired-pending')
    assert.equal(late.pendingKind, 'approval')
    assert.match(s.replies.at(-1).text, /飞书等待授权已超时，刚才的消息未转发/)
    assert.equal(s.prompts.length, 0)
    browserResolve('rejected')
    assert.equal(await waterfall, 'rejected')
  } finally { await cleanupDir(s.dir) }
})

test('panel RPC: non-owner forbidden with zero side effects; owner write-only setter, shadowed workspace, no secret leakage, allowlist', async () => {
  const s = await setup({ channels: [{ chatId: 'oc_shadow', name: 'shadow-channel', cwdPrefixes: [], credentialKey: 'lark-bridge/legacy' }] })
  try {
    const hostCalls = []
    const host = {
      getConfig: () => s.cfg,
      getBindings: () => s.bridge.listBindings(),
      getPanelState: async () => ({ cli: { configured: true, source: 'config', path: 'C:/secret/path' }, migration: { present: false, phase: 'idle' }, capabilities: { configWritable: true, credentialsWritable: true } }),
      setWebhook: async input => { hostCalls.push('set'); return s.bridge.setWebhook(input) },
      clearWebhook: async input => { hostCalls.push('clear'); return s.bridge.clearWebhook(input) },
      testWebhook: async input => { hostCalls.push('test'); return s.bridge.testWebhook(input) },
      updateConfig: async patch => { hostCalls.push('update'); return { ok: true, value: { saved: true } } },
      logger: { warn() {}, info() {} },
    }
    const owner = { principal: { kind: 'owner' } }
    const nonOwner = { principal: { kind: 'share-viewer' } }
    const forbidden = await handlePanelRpc(host, 'listBindings', {}, new AbortController().signal, nonOwner)
    assert.equal(forbidden.ok, false)
    assert.equal(forbidden.error.code, 'lark-bridge/forbidden')
    assert.equal(hostCalls.length, 0)
    const forbiddenSet = await handlePanelRpc(host, 'setWebhook', { binding: { kind: 'workspace', id: 'ws-1' }, url: 'https://hook/new', secret: 'new-secret' }, new AbortController().signal, nonOwner)
    assert.equal(forbiddenSet.ok, false)
    assert.equal(hostCalls.length, 0)
    // listBindings has workspace + channel, metadata only
    const list = await handlePanelRpc(host, 'listBindings', {}, new AbortController().signal, owner)
    assert.equal(list.ok, true)
    assert.equal(list.value.bindings.length, 3)
    assert.equal(JSON.stringify(list).includes('hook/'), false)
    assert.equal(JSON.stringify(list).includes('secret'), false)
    // set webhook: write-only, no URL/secret echoed, record written to canonical key
    const set = await handlePanelRpc(host, 'setWebhook', { binding: { kind: 'workspace', id: 'ws-1' }, url: 'https://open.feishu.cn/open-apis/bot/v2/hook/new-url-token', secret: 'brand-new-secret' }, new AbortController().signal, owner)
    assert.equal(set.ok, true)
    assert.equal(set.value.effective, true)
    assert.equal(JSON.stringify(set).includes('hook/new-url-token'), false)
    assert.equal(JSON.stringify(set).includes('brand-new-secret'), false)
    const record = s.credentials.records.get(credentialKeyFor('workspace', 'ws-1'))
    assert.deepEqual(record.payload, { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/new-url-token', secret: 'brand-new-secret' })
    // shadowed workspace reports effective false + shadowedBy; still writes to its own canonical key
    const shadowSet = await handlePanelRpc(host, 'setWebhook', { binding: { kind: 'workspace', id: 'ws-ishadow' }, url: 'https://hook/what', secret: 's' }, new AbortController().signal, owner)
    assert.equal(shadowSet.ok, true)
    assert.equal(shadowSet.value.effective, false)
    assert.deepEqual(shadowSet.value.shadowedBy, { kind: 'channel', chatId: 'oc_shadow' })
    assert.equal(JSON.stringify(shadowSet).includes('hook/what'), false)
    // channel set uses channel key and wins
    const chSet = await handlePanelRpc(host, 'setWebhook', { binding: { kind: 'channel', chatId: 'oc_shadow' }, url: 'https://hook/channel', secret: 'c' }, new AbortController().signal, owner)
    assert.equal(chSet.ok, true)
    assert.equal(chSet.value.effective, true)
    assert.equal(s.credentials.records.get(credentialKeyFor('channel', 'oc_shadow')).payload.url, 'https://hook/channel')
    // unknown binding, invalid URL, secret field forbidden? invalid URL rejected
    const unknown = await handlePanelRpc(host, 'clearWebhook', { binding: { kind: 'workspace', id: 'nope' } }, new AbortController().signal, owner)
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'lark-bridge/binding-not-found')
    const badUrl = await handlePanelRpc(host, 'setWebhook', { binding: { kind: 'workspace', id: 'ws-1' }, url: 'http://evil.example/x', secret: 's' }, new AbortController().signal, owner)
    assert.equal(badUrl.ok, false)
    // testWebhook output never echoes url/secret
    const tested = await handlePanelRpc(host, 'testWebhook', { binding: { kind: 'workspace', id: 'ws-1' } }, new AbortController().signal, owner)
    assert.equal(tested.ok, true)
    assert.equal(tested.value.ok, true)
    assert.equal(JSON.stringify(tested).includes('open.feishu.cn'), false)
    // clear
    const cleared = await handlePanelRpc(host, 'clearWebhook', { binding: { kind: 'workspace', id: 'ws-1' } }, new AbortController().signal, owner)
    assert.equal(cleared.ok, true)
    assert.equal(s.credentials.records.has(credentialKeyFor('workspace', 'ws-1')), false)
    // getPanelState: no webhookUrl/webhookSecret payload
    const panel = await handlePanelRpc(host, 'getPanelState', {}, new AbortController().signal, owner)
    assert.equal(panel.ok, true)
    assert.equal(JSON.stringify(panel).includes('hook/'), false)
    assert.equal(JSON.stringify(panel).includes('brand-new-secret'), false)
    assert.equal(panel.value.bindings.every(b => b.credential && typeof b.credential.configured === 'boolean'), true)
    // updateConfig rejects path/channels keys before host
    const rejected = await handlePanelRpc(host, 'updateConfig', { patch: { cliPath: '/tmp/x' } }, new AbortController().signal, owner)
    assert.equal(rejected.ok, false)
    assert.equal(hostCalls.filter(x => x === 'update').length, 0)
    const okUpdate = await handlePanelRpc(host, 'updateConfig', { patch: { includeFinalAnswer: true } }, new AbortController().signal, owner)
    assert.equal(okUpdate.ok, true)
    assert.equal(hostCalls.filter(x => x === 'update').length, 1)
    // unknown method / malformed payload
    assert.equal((await handlePanelRpc(host, 'doEvil', {}, new AbortController().signal, owner)).error.code, 'lark-bridge/unknown-method')
    assert.equal((await handlePanelRpc(host, 'setWebhook', { binding: { kind: 'workspace', id: 'ws-1' }, url: 123 }, new AbortController().signal, owner)).ok, false)
  } finally { await cleanupDir(s.dir) }
})

test('normalizeInboundEvent supports flattened and nested Feishu payloads; answer parsing helpers', () => {
  const nested = {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_42' } },
      message: {
        message_id: 'om_1', chat_id: 'oc_1', message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 hi' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Bot' }],
        root_id: 'om_root',
      },
    },
  }
  const n = normalizeInboundEvent(nested)
  assert.equal(n.chatId, 'oc_1')
  assert.equal(n.senderId, 'ou_42')
  assert.equal(n.text, '@_user_1 hi')
  assert.equal(n.mentions.length, 1)
  assert.equal(n.rootId, 'om_root')
  assert.equal(normalizeInboundEvent({ type: 'other/event' }), undefined)
  assert.deepEqual(answerFromText([{ id: 'q', options: [{ label: 'A' }, { label: 'B' }] }], '2'), { answers: [{ id: 'q', selected: ['B'] }] })
  assert.deepEqual(answerFromText([{ id: 'q', options: [{ label: 'A' }] }], 'custom'), { answers: [{ id: 'q', selected: [], custom: 'custom' }] })
  assert.equal(approvalDecisionFromText('允许'), 'allowed-once')
  assert.equal(approvalDecisionFromText('拒绝'), 'rejected')
  assert.equal(approvalDecisionFromText('what'), undefined)
})

test('applyWorkspaceSet provisions a synthetic route binding and honors explicit mapping field updates', async () => {
  const s = await setup()
  try {
    const id = '01a28341-2b59-7000-9f00-11a028d34ce8'
    const first = await s.bridge.applyWorkspaceSet({
      id, name: 'DSH-lark-live-route-20261217', groupName: 'DSH-lark-live-route-20261217',
      chatId: 'oc_drill', docFolderToken: 'fld_token_1', docsRootName: 'DSH-lark-live-20261217', docsRootToken: 'root_token_1',
    })
    assert.equal(first.ok, true)
    assert.equal(first.value.workspaceId, id)
    const created = s.bridge.mapping.workspaces[id]
    assert.equal(created.name, 'DSH-lark-live-route-20261217')
    assert.equal(created.chatId, 'oc_drill')
    assert.equal(created.docFolderToken, 'fld_token_1')
    assert.equal(created.status, 'ready')
    assert.deepEqual(s.bridge.mapping.docsRoot, { name: 'DSH-lark-live-20261217', token: 'root_token_1' })
    // Explicit name/path/groupName changes must win over the previous mapping
    // fields (regression: spread order used to keep stale values).
    const second = await s.bridge.applyWorkspaceSet({ id, name: 'renamed-route', path: '/new/path', groupName: 'renamed-group' })
    assert.equal(second.ok, true)
    assert.equal(s.bridge.mapping.workspaces[id].name, 'renamed-route')
    assert.equal(s.bridge.mapping.workspaces[id].path, '/new/path')
    assert.equal(s.bridge.mapping.workspaces[id].groupName, 'renamed-group')
    assert.equal(s.bridge.mapping.workspaces[id].docFolderToken, 'fld_token_1', 'unspecified fields preserved')
    // Unknown id without an explicit name must still fail closed.
    const bad = await s.bridge.applyWorkspaceSet({ id: 'unknown-synthetic-id' })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'workspace-not-found')
  } finally { await cleanupDir(s.dir) }
})
