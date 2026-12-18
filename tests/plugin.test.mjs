import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { apply, rootFiberStateOf } from '../index.js'
import { resolveConfigDefaults } from '../config.js'
import { credentialKeyFor } from '../util.js'
import { makeTempDir, cleanupDir, createFakeCtx } from './helpers.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

class FakeCredentials {
  constructor() { this.records = new Map(); this.writes = 0 }
  async describeRecord(key) { return this.records.has(key) ? { configured: true, kind: 'grant', writable: true } : { configured: false, writable: true } }
  async readRecord(key) { return this.records.get(key) }
  async modifyRecord(key, mutate) { const next = await mutate(this.records.get(key)); this.records.set(key, next); this.writes++; return next }
  async deleteRecord(key) { this.records.delete(key) }
}

class FakeEditor {
  constructor(config) { this.config = config; this.calls = []; this.reject = false; this.rejectMessage = 'overridden' }
  async edit(entry, change) {
    if (this.reject === true) throw new Error(this.rejectMessage)
    const next = change({ ...this.config })
    for (const [key, value] of Object.entries(next)) this.config[key] = value
    this.calls.push(next)
  }
}

async function setupPlugin(options = {}) {
  const root = await makeTempDir()
  const dataDir = join(root, 'lark-bridge')
  await mkdir(dataDir, { recursive: true })
  const config = JSON.parse(JSON.stringify(resolveConfigDefaults()))
  Object.assign(config, {
    dataDir,
    serverLabel: 'lab',
    botOpenId: 'ou_bot',
    botName: 'BridgeBot',
    inboundMode: 'mentions',
    allowedSenderIds: ['ou_ok'],
    allowPromptInjection: true,
    ...(options.config ?? {}),
  })
  if (options.mapping !== undefined) await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify(options.mapping, null, 2))
  const credentials = new FakeCredentials()
  for (const [key, value] of options.credentials ?? []) credentials.records.set(key, value)
  const ctx = createFakeCtx({ blockedDirect: options.strictServices ?? [] })
  ctx.services.set('credentials', credentials)
  ctx.credentials = credentials
  const editor = new FakeEditor(config)
  if (options.rejectEditor === true) { editor.reject = true }
  ctx.services.set('configEditor', editor)
  ctx.configEditor = editor
  ctx.services.set('agents', { list: () => [], get: () => undefined })
  ctx.agents = ctx.services.get('agents')
  ctx.services.set('sessionController', { prompt: async () => ({ ok: true }) })
  ctx.sessionController = ctx.services.get('sessionController')
  ctx.services.set('sessionTitle', { get: () => undefined })
  ctx.sessionTitle = ctx.services.get('sessionTitle')
  ctx.services.set('workspaceRegistry', { list: () => options.workspaceList ?? [{ id: 'ws-1', path: '/repo/demo', title: 'demo' }] })
  ctx.workspaceRegistry = ctx.services.get('workspaceRegistry')
  ctx.services.set('webApp', { getAdvertisedUrl: () => 'http://127.0.0.1:3080' })
  ctx.webApp = ctx.services.get('webApp')
  ctx.services.set('webServer', {})
  ctx.webServer = {}
  let panelChannel
  let panelHandler
  ctx.services.set('connection', { rpc: { handle: (channel, handler) => { panelChannel = channel; panelHandler = handler; return async () => {} } } })
  ctx.connection = ctx.services.get('connection')
  let skillProvider
  ctx.services.set('skills', {
    registerProvider: factory => { skillProvider = factory({ invalidate() {} }); return () => {} },
    list: async () => options.skillList ?? [],
  })
  ctx.skills = ctx.services.get('skills')
  let command
  ctx.services.set('commands', { register: definition => { command = definition; return () => {} } })
  ctx.commands = ctx.services.get('commands')
  const result = apply(ctx, config)
  await sleep(80)
  return { root, dataDir, config, credentials, ctx, editor, result, panelChannel, panelHandler: () => panelHandler, skillProvider: () => skillProvider, command: () => command }
}

test('plugin activation: exports, panel channel, skill, command, status and owner-only RPC; dispose releases timers/lock', async () => {
  const mapping = { version: 1, serverLabel: 'lab', docsRoot: { name: 'DSH-lab', token: 'root' }, workspaces: { 'ws-1': { id: 'ws-1', name: 'demo', path: '/repo/demo', groupName: 'lab-demo', chatId: 'oc_w', docFolderToken: 'folder-1' } } }
  const p = await setupPlugin({ mapping })
  const originalFetch = globalThis.fetch
  const fetchCalls = []
  globalThis.fetch = async (url, init) => { fetchCalls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ code: 0 }) } }
  try {
    assert.equal(p.panelChannel, '/lark-bridge')
    assert.equal(typeof p.panelHandler(), 'function')
    const handler = p.panelHandler()
    const owner = { principal: { kind: 'owner' } }
    const nonOwner = { principal: { kind: 'viewer' } }
    const forbidden = await handler('listBindings', {}, new AbortController().signal, nonOwner)
    assert.equal(forbidden.ok, false)
    assert.equal(forbidden.error.code, 'lark-bridge/forbidden')
    const listed = await handler('listBindings', {}, new AbortController().signal, owner)
    assert.equal(listed.ok, true)
    assert.equal(listed.value.bindings.length, 1)
    assert.equal(listed.value.bindings[0].binding.id, 'ws-1')
    assert.equal(listed.value.bindings[0].credential.configured, false)
    // set webhook via owner RPC -> credential written at canonical key, response write-only
    const set = await handler('setWebhook', { binding: { kind: 'workspace', id: 'ws-1' }, url: 'https://open.feishu.cn/open-apis/bot/v2/hook/token-xyz', secret: 'sec-xyz' }, new AbortController().signal, owner)
    assert.equal(set.ok, true)
    assert.equal(JSON.stringify(set).includes('token-xyz'), false)
    assert.equal(p.credentials.records.get(credentialKeyFor('workspace', 'ws-1')).payload.secret, 'sec-xyz')
    const testResult = await handler('testWebhook', { binding: { kind: 'workspace', id: 'ws-1' } }, new AbortController().signal, owner)
    assert.equal(testResult.ok, true)
    assert.equal(testResult.value.ok, true)
    assert.equal(fetchCalls.length, 1)
    assert.equal(JSON.stringify(testResult).includes('token-xyz'), false)
    // skill / command
    const skill = await p.skillProvider().get()
    assert.equal(skill.name, 'dsh-lark-bridge')
    assert.match(skill.content, /webhook/)
    assert.equal(p.command().name, 'lark-notify')
    const status = p.result.buildStatus()
    assert.equal(status.cli.configured, false, 'no cli configured in test')
    assert.equal(status.migration.present, false)
    assert.equal(status.bindings.length, 1)
    assert.equal(JSON.stringify(status).includes('token-xyz'), false)
    // state file config cache contains no URL/secret
    const cache = await readFile(join(p.dataDir, 'config.json'), 'utf8')
    assert.equal(cache.includes('token-xyz'), false)
    assert.equal(cache.includes('sec-xyz'), false)
    // dispose releases timers and owner.lock
    await p.ctx.disposeAll()
    await sleep(50)
    assert.equal(await stat(join(p.dataDir, 'pending-ops', 'owner.lock')).then(() => true, () => false), false)
    const pending = await stat(join(p.dataDir, 'pending-ops', 'requests')).then(() => true, () => false)
    assert.equal(pending, true)
  } finally {
    globalThis.fetch = originalFetch
    await cleanupDir(p.root)
  }
})

test('migration on activation: plaintext migrated to credentials, rejected configEditor write leaves pending + fail-closed security defaults', async () => {
  const mapping = {
    version: 1, serverLabel: 'lab', updatedAt: '2026-01-01T00:00:00.000Z', docsRoot: { name: 'DSH-lab', token: 'root' },
    workspaces: { 'ws-1': { id: 'ws-1', name: 'demo', path: '/repo/demo', groupName: 'lab-demo', chatId: 'oc_w', docFolderToken: 'folder-keep', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/old-ws', webhookSecret: 'old-ws-secret', status: 'ready', updatedAt: '2026-01-02T00:00:00.000Z' } },
  }
  const p = await setupPlugin({
    mapping,
    rejectEditor: true,
    config: {
      includeFinalAnswer: true,
      answerApprovals: true,
      allowPromptInjection: true,
      allowedSenderIds: ['ou_ok'],
      channels: [{ chatId: 'oc_c', name: 'legacy', cwdPrefixes: ['/repo/legacy'], groupName: 'g', workspaceId: 'ws-1', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/old-ch', webhookSecret: 'old-ch-secret' }],
    },
  })
  try {
    // workspaces file: secret removed, fields preserved, canonical key added
    const migrated = JSON.parse(await readFile(join(p.dataDir, 'workspaces.json'), 'utf8'))
    assert.equal(migrated.workspaces['ws-1'].webhookUrl, undefined)
    assert.equal(migrated.workspaces['ws-1'].webhookSecret, undefined)
    assert.equal(migrated.workspaces['ws-1'].docFolderToken, 'folder-keep')
    assert.equal(migrated.workspaces['ws-1'].status, 'ready')
    assert.equal(migrated.docsRoot.token, 'root')
    assert.equal(migrated.workspaces['ws-1'].webhookCredentialKey, credentialKeyFor('workspace', 'ws-1'))
    // credentials both written
    assert.equal(p.credentials.records.get(credentialKeyFor('workspace', 'ws-1')).payload.url.endsWith('/old-ws'), true)
    assert.equal(p.credentials.records.get(credentialKeyFor('channel', 'oc_c')).payload.secret, 'old-ch-secret')
    // migration state paused pending (editor rejected) and security fail-closed
    const state = JSON.parse(await readFile(join(p.dataDir, 'migration.json'), 'utf8'))
    assert.equal(state.captureMissing, true)
    assert.equal(state.phase, 'pending')
    assert.equal(state.keys.workspaces, 'done')
    assert.equal(['pending', 'manual'].includes(state.keys.includeFinalAnswer), true)
    assert.equal(['pending', 'manual'].includes(state.keys.answerApprovals), true)
    // Effective allowPromptInjection already matched the migration target (true), so it is verified done.
    assert.equal(state.keys.allowPromptInjection, 'done')
    assert.equal(['pending', 'manual'].includes(state.keys.channels), true)
    assert.equal(state.channelCredentials.oc_c, credentialKeyFor('channel', 'oc_c'))
    assert.equal(p.editor.calls.length, 0)
    const status = p.result.buildStatus()
    assert.equal(status.securityFailClosed, true)
    assert.equal(status.migration.phase, 'pending')
    // Live runtime config must fail closed for the three security keys while pending.
    assert.equal(p.result.bridge.getConfig ? p.result.bridge.getConfig().includeFinalAnswer : false, false)
    assert.equal(p.result.bridge.getConfig().answerApprovals, false)
    assert.equal(p.result.bridge.getConfig().allowPromptInjection, true)
    // status text contains no webhook URL or secrets
    const text = p.result.statusText()
    assert.equal(text.includes('open.feishu.cn'), false)
    assert.equal(text.includes('old-ws-secret'), false)
    assert.equal(text.includes('old-ch-secret'), false)
    await p.ctx.disposeAll()
    await sleep(30)
  } finally { await cleanupDir(p.root) }
})

test('plugin: optional services are captured through inject scopes under strict Cordis access (active-session list/prompt regression)', async () => {
  const mapping = {
    version: 1, serverLabel: 'lab', docsRoot: { name: 'DSH-lab', token: 'root' },
    workspaces: { 'ws-1': { id: 'ws-1', name: 'demo', path: '/repo/demo', groupName: 'lab-demo', chatId: 'oc_w', docFolderToken: 'folder-1' } },
  }
  // Emulate DSH 0.3 Cordis: direct ctx.agents / ctx.sessionController /
  // ctx.sessionTitle / ctx.workspaceRegistry access throws without inject.
  const p = await setupPlugin({ mapping, strictServices: ['agents', 'sessionController', 'sessionTitle', 'workspaceRegistry'] })
  try {
    p.ctx.services.get('agents').list = () => [{ id: 'sess-1', session: { header: { id: 'sess-1', cwd: '/repo/demo' } } }]
    p.ctx.services.get('sessionTitle').get = () => ({ title: 'Real active session' })
    let prompted
    p.ctx.services.get('sessionController').prompt = async (request) => { prompted = request; return { ok: true } }
    const message = (text) => ({
      type: 'im.message.receive_v1',
      message_id: `m-${Math.random().toString(16).slice(2)}`,
      chat_id: 'oc_w', sender_id: 'ou_ok', sender_type: 'user', message_type: 'text',
      content: JSON.stringify({ text }),
      mentions: [{ name: 'BridgeBot', open_id: 'ou_bot' }], mentionedBot: true,
    })
    const list = await p.result.bridge.handleInboundMessage(message('@BridgeBot list'))
    assert.equal(list.action, 'list')
    const picked = await p.result.bridge.handleInboundMessage(message('@BridgeBot 1 hello from Feishu'))
    assert.equal(picked.action, 'prompt')
    assert.equal(prompted?.sessionId, 'sess-1')
    assert.equal(prompted?.content?.[0]?.text, 'hello from Feishu')
  } finally {
    await p.ctx.disposeAll()
    await sleep(30)
    await cleanupDir(p.root)
  }
})

test('plugin: waterfall listeners are global+prepended; root state avoids ctx.root; status reports package version', async () => {
  const mapping = {
    version: 1, serverLabel: 'lab', docsRoot: { name: 'DSH-lab', token: 'root' },
    workspaces: { 'ws-1': { id: 'ws-1', name: 'demo', path: '/repo/demo', groupName: 'lab-demo', chatId: 'oc_w', docFolderToken: 'folder-1' } },
  }
  // Real DSH 0.3 Cordis rejects ctx.root without inject; the helper must walk
  // the fiber parent chain instead of touching ctx.root.
  let rootTouched = false
  const fakeCtx = {
    get root() { rootTouched = true; throw new Error('cannot get property "root" without inject') },
    fiber: { state: 1, parent: { fiber: { state: 2, parent: { fiber: { state: 5, parent: { fiber: { state: 5 } } } } } } },
  }
  assert.equal(rootFiberStateOf(fakeCtx), 5)
  assert.equal(rootTouched, false)
  const p = await setupPlugin({ mapping })
  try {
    for (const name of ['user-questions/request', 'approval/request']) {
      const registrations = p.ctx.eventListeners.filter(entry => entry.name === name)
      assert.equal(registrations.length >= 1, true, `missing listener for ${name}`)
      const options = registrations.at(-1).options
      assert.equal(options?.global, true, `${name} listener must be global`)
      assert.equal(options?.prepend, true, `${name} listener must be prepended before the DSH Web answerer`)
    }
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    const status = p.result.buildStatus()
    assert.equal(status.version, manifest.version)
    assert.equal(p.result.statusText().includes(`dsh-lark-bridge ${manifest.version}`), true)
  } finally {
    await p.ctx.disposeAll()
    await sleep(30)
    await cleanupDir(p.root)
  }
})

test('plugin: old filesystem skill shadowing the bundled guide is surfaced in status, never modified', async () => {
  const project = await makeTempDir()
  const oldSkillDir = join(project, '.agents', 'skills', 'dsh-lark-bridge')
  await mkdir(oldSkillDir, { recursive: true })
  await writeFile(join(oldSkillDir, 'SKILL.md'), '---\nname: dsh-lark-bridge\ndescription: old\n---\nold skill\n')
  const mapping = {
    version: 1, serverLabel: 'lab', docsRoot: { name: 'DSH-lab', token: 'root' },
    workspaces: { 'ws-1': { id: 'ws-1', name: 'demo', path: project, groupName: 'lab-demo', chatId: 'oc_w', docFolderToken: 'folder-1' } },
  }
  const p = await setupPlugin({
    mapping,
    workspaceList: [{ id: 'ws-1', path: project, title: 'demo' }],
  })
  try {
    const status = p.result.buildStatus()
    assert.deepEqual(status.skillConflict, { provider: 'filesystem', source: 'project-agents', locator: join(oldSkillDir, 'SKILL.md') })
    assert.match(p.result.statusText(), /skillConflict: project-agents\/filesystem \(.*SKILL\.md\) shadows the bundled dsh-lark-bridge skill/)
    // Host-layer-only catalog conflict fallback (when no filesystem file is under the scanned roots).
    const hostLocator = '/home/tester/.agents/skills/dsh-lark-bridge/SKILL.md'
    const hostConflict = await setupPlugin({
      mapping: { ...mapping, workspaces: { 'ws-1': { ...mapping.workspaces['ws-1'], path: '/nonexistent/project' } } },
      skillList: [{ name: 'dsh-lark-bridge', provider: 'filesystem', source: 'user-agents', locator: hostLocator }],
    })
    try {
      assert.match(hostConflict.result.statusText(), /skillConflict: user-agents\/filesystem \(.*SKILL\.md\) shadows the bundled dsh-lark-bridge skill/)
    } finally {
      await hostConflict.ctx.disposeAll()
      await sleep(30)
      await cleanupDir(hostConflict.root)
    }
    // The bundled provider wins → no conflict noise.
    const clean = await setupPlugin({
      mapping: { ...mapping, workspaces: { 'ws-1': { ...mapping.workspaces['ws-1'], path: '/repo/demo' } } },
      skillList: [{ name: 'dsh-lark-bridge', provider: 'dsh-lark-bridge', source: 'bundled' }],
    })
    try {
      assert.equal(clean.result.buildStatus().skillConflict, undefined)
      assert.equal(clean.result.statusText().includes('skillConflict:'), false)
    } finally {
      await clean.ctx.disposeAll()
      await sleep(30)
      await cleanupDir(clean.root)
    }
  } finally {
    await p.ctx.disposeAll()
    await sleep(30)
    await cleanupDir(p.root)
    await cleanupDir(project)
  }
})
