import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp as fsMkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  captureMigrationInput, computeMigrationTargets, migrateChannels, migrateWorkspaceMapping,
  parsePatchKeys, readCapturedLayers, findResidualPlaintext, stripChannelSecrets,
  defaultMigrationState, writeMigrationState, readMigrationState, extractRowSnippet,
  isMigrationInputPresent,
} from '../migration.js'
import { credentialKeyFor } from '../util.js'

const mkdtemp = () => fsMkdtemp(join(tmpdir(), 'lark-mig-test-'))
const rmrf = dir => rm(dir, { recursive: true, force: true })

class FakeCredentials {
  constructor() { this.records = new Map(); this.writes = 0 }
  async describeRecord(key) {
    return this.records.has(key) ? { configured: true, kind: this.records.get(key).kind, writable: true } : { configured: false, writable: true }
  }
  async readRecord(key) { return this.records.get(key) }
  async modifyRecord(key, mutate) {
    const next = await mutate(this.records.get(key))
    this.records.set(key, next)
    this.writes += 1
    return next
  }
  async deleteRecord(key) { this.records.delete(key) }
}

test('legacy mapping schema is preserved while plaintext webhook fields move to credentials', async () => {
  const root = await mkdtemp()
  try {
    const dataDir = join(root, 'lark-bridge')
    await mkdir(dataDir, { recursive: true })
    const mapping = {
      version: 1,
      serverLabel: 'lab',
      updatedAt: '2026-01-01T00:00:00.000Z',
      docsRoot: { name: 'DSH-lab', token: 'root-token' },
      workspaces: {
        'ws-1': {
          id: 'ws-1', name: 'demo', path: '/repo/demo', groupName: 'lab-demo', chatId: 'oc_abc_123',
          docFolderToken: 'folder-token-1', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/old', webhookSecret: 'old-secret',
          status: 'ready', updatedAt: '2026-01-02T00:00:00.000Z', custom: 'keep-me',
        },
        'ws-2': { id: 'ws-2', name: 'plain', path: '/repo/plain', groupName: 'lab-plain', chatId: 'oc_plain', docFolderToken: 'f2' },
      },
    }
    await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify(mapping, null, 2))
    const credentials = new FakeCredentials()
    const result = await migrateWorkspaceMapping({ dataDir, credentials, now: 1234 })
    assert.equal(result.error, undefined)
    assert.equal(result.credentialsWritten, 1)
    const written = JSON.parse(await readFile(join(dataDir, 'workspaces.json'), 'utf8'))
    assert.equal(written.serverLabel, 'lab')
    assert.deepEqual(written.docsRoot, { name: 'DSH-lab', token: 'root-token' })
    assert.equal(written.workspaces['ws-1'].docFolderToken, 'folder-token-1')
    assert.equal(written.workspaces['ws-1'].custom, 'keep-me')
    assert.equal(written.workspaces['ws-1'].status, 'ready')
    assert.equal(written.workspaces['ws-1'].webhookUrl, undefined)
    assert.equal(written.workspaces['ws-1'].webhookSecret, undefined)
    const key = credentialKeyFor('workspace', 'ws-1')
    assert.equal(written.workspaces['ws-1'].webhookCredentialKey, key)
    assert.deepEqual(credentials.records.get(key), { kind: 'grant', payload: { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/old', secret: 'old-secret' } })
    assert.equal(written.workspaces['ws-2'].webhookCredentialKey, undefined)
    // idempotent re-run does not duplicate or overwrite
    const again = await migrateWorkspaceMapping({ dataDir, credentials, now: 9999 })
    assert.equal(again.error, undefined)
    assert.equal(again.credentialsWritten, 0)
    assert.equal(credentials.writes, 1)
    assert.equal(JSON.stringify(JSON.parse(await readFile(join(dataDir, 'workspaces.json'), 'utf8'))).includes('webhookSecret'), false)
  } finally { await rmrf(root) }
})

test('channels migration keeps route fields, first duplicate wins, canonical credentialKey, secrets cleared', async () => {
  const credentials = new FakeCredentials()
  const channels = [
    { chatId: 'oc_dup', name: 'first', cwdPrefixes: ['/a'], groupName: 'g1', workspaceId: 'ws-1', webhookUrl: 'https://hook/one', webhookSecret: 's1', webhookUrlExtra: undefined },
    { chatId: 'oc_dup', name: 'second', webhookUrl: 'https://hook/two', webhookSecret: 's2' },
    { chatId: 'oc_other', name: 'other', cwdPrefixes: [], workspaceId: 'ws-2', credentialKey: 'lark-bridge/legacy-bad' },
  ]
  const result = await migrateChannels({ channels, credentials })
  assert.equal(result.error, undefined)
  assert.equal(result.duplicates, 1)
  assert.equal(result.channels.length, 2)
  const first = result.channels[0]
  assert.equal(first.name, 'first')
  assert.deepEqual(first.cwdPrefixes, ['/a'])
  assert.equal(first.groupName, 'g1')
  assert.equal(first.workspaceId, 'ws-1')
  assert.equal(first.webhookUrl, undefined)
  assert.equal(first.webhookSecret, undefined)
  assert.equal(first.credentialKey, credentialKeyFor('channel', 'oc_dup'))
  assert.equal(credentials.records.get(first.credentialKey).payload.url, 'https://hook/one', 'first duplicate secret must win')
  assert.equal(credentials.records.has(credentialKeyFor('channel', 'oc_other')), false)
  assert.equal(result.channels[1].credentialKey, credentialKeyFor('channel', 'oc_other'))
  assert.equal(result.channelCredentials.oc_dup, first.credentialKey)
  assert.equal(stripChannelSecrets(channels).every(c => c.webhookUrl === undefined && c.webhookSecret === undefined), true)
})

test('computeMigrationTargets: explicit captured values win, security defaults false, empty channels explicit, A+ empty list degrades', () => {
  const current = { inboundMode: 'mentions', allowedSenderIds: [], allowPromptInjection: false, includeFinalAnswer: false, answerApprovals: false, channels: [{ chatId: 'oc_current', name: 'c', webhookUrl: 'https://x/current', webhookSecret: 's' }] }
  const layers = [
    { name: 'overlay', values: { includeFinalAnswer: true } },
    { name: 'home', values: { inboundMode: 'mentions', allowedSenderIds: ['ou_1'], channels: [] } },
    { name: 'bundle', values: { inboundMode: 'all', allowedSenderIds: ['ou_old'], channels: [{ chatId: 'oc_old', webhookUrl: 'https://x/old', webhookSecret: 'old' }] } },
  ]
  const migrated = [{ chatId: 'oc_old', name: 'old', cwdPrefixes: [], credentialKey: 'lark-bridge/channel-x' }]
  const targets = computeMigrationTargets({ currentConfig: current, layers, migratedChannels: migrated, captureMissing: false })
  assert.equal(targets.desired.inboundMode, 'mentions', 'explicit home mentions (same as default) must not fall back to old all')
  assert.deepEqual(targets.desired.allowedSenderIds, ['ou_1'])
  assert.equal(targets.desired.allowPromptInjection, true)
  assert.equal(targets.desired.includeFinalAnswer, false, 'security default fixed false even if overlay true')
  assert.equal(targets.desired.answerApprovals, false)
  assert.deepEqual(targets.desired.channels, migrated)
  assert.equal(targets.degraded, false)
  // A+ with empty allowlist degrades to mentions and marks pending guidance
  const layers2 = [{ name: 'bundle', values: { inboundMode: 'all', allowedSenderIds: [] } }]
  const t2 = computeMigrationTargets({ currentConfig: current, layers: layers2, migratedChannels: [], captureMissing: true })
  assert.equal(t2.desired.inboundMode, 'mentions')
  assert.equal(t2.desired.allowPromptInjection, false)
  assert.equal(t2.degraded, true)
  assert.deepEqual(t2.desired.channels, [])
  // Without a pre-migrated array, captured highest-explicit channels[] governs
  // the target even if the effective config currently has none (row replacement).
  const capturedChannels = [{ chatId: 'oc_cap', name: 'captured', webhookUrl: 'https://hook/old', webhookSecret: 's' }]
  const t3 = computeMigrationTargets({ currentConfig: { ...current, channels: [] }, layers: [{ name: 'profile', values: { channels: capturedChannels } }, { name: 'home', values: { inboundMode: 'mentions' } }], captureMissing: true })
  assert.deepEqual(t3.desired.channels, capturedChannels)
  assert.equal(t3.desired.allowPromptInjection, false, 'empty effective allowlist without captured list remains fail-closed')
})

test('parsePatchKeys/extractRowSnippet parses legacy rendered bundle patch and profile rows', () => {
  const bundle = `# old\n- insert:\n    - id: lark-bridge\n      name: dsh-lark-bridge\n      config:\n        serverLabel: lab\n        inboundMode: all\n        allowedSenderIds:\n          - ou_1\n          - ou_2\n        includeFinalAnswer: true\n        channels:\n          - chatId: oc_1\n            name: first\n            cwdPrefixes:\n              - /repo/a\n              - /repo/b\n            webhookUrl: "https://hook/one"\n            webhookSecret: "s1"\n- insert:\n    - id: other\n      name: x\n`
  const parsed = parsePatchKeys(bundle)
  assert.equal(parsed.inboundMode, 'all')
  assert.deepEqual(parsed.allowedSenderIds, ['ou_1', 'ou_2'])
  assert.equal(parsed.includeFinalAnswer, true)
  assert.equal(parsed.channels[0].chatId, 'oc_1')
  assert.deepEqual(parsed.channels[0].cwdPrefixes, ['/repo/a', '/repo/b'])
  assert.equal(parsed.channels[0].webhookSecret, 's1')
  const profile = `- id: lark-bridge\n  config:\n    includeFinalAnswer: true\n    allowedSenderIds: ["ou_9"]\n- id: other-plugin\n  config:\n    x: 1\n`
  const prof = parsePatchKeys(profile)
  assert.equal(prof.includeFinalAnswer, true)
  assert.deepEqual(prof.allowedSenderIds, ['ou_9'])
  assert.match(extractRowSnippet(profile, 'lark-bridge'), /allowedSenderIds/)
  assert.equal(extractRowSnippet(profile, 'lark-bridge').includes('other-plugin'), false)
})

test('captureMigrationInput writes migration-input files, meta, and reads layers in priority order; residual backup reported', async () => {
  const root = await mkdtemp()
  try {
    const dshHome = join(root, '.dsh')
    const dataDir = join(dshHome, 'lark-bridge')
    const bundleDir = join(dataDir, 'bundle')
    const profileDir = join(dshHome, 'profiles', 'web')
    await mkdir(bundleDir, { recursive: true })
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(bundleDir, 'cordis.patch.yml'), '- insert:\n    - id: lark-bridge\n      config:\n        inboundMode: all\n        allowedSenderIds: [ou_1]\n')
    await writeFile(join(dshHome, 'cordis.patch.yml'), '- id: lark-bridge\n  config:\n    includeFinalAnswer: true\n- id: other\n')
    await writeFile(join(profileDir, 'cordis.patch.yml'), '- id: lark-bridge\n  config:\n    inboundMode: mentions\n')
    await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify({ workspaces: { w: { id: 'w', webhookUrl: 'https://hook/old', webhookSecret: 's' } } }))
    await writeFile(join(dataDir, 'workspaces.json.bak-2026'), JSON.stringify({ secret: true }))
    const result = await captureMigrationInput({ dshHome, dataDir, profileDir, overlayPaths: [] })
    assert.equal(result.meta.overrideUnknown, false)
    assert.ok(result.copied.includes('bundle-patch.yml'))
    assert.ok(result.copied.includes('home-patch.yml'))
    assert.ok(result.copied.includes('profile-patch.yml'))
    assert.ok(result.copied.includes('workspaces.json'))
    const layers = await readCapturedLayers(dataDir)
    assert.deepEqual(layers.map(layer => layer.name), ['home', 'profile', 'bundle'])
    assert.equal(layers[0].values.includeFinalAnswer, true)
    assert.equal(layers[1].values.inboundMode, 'mentions')
    assert.equal(layers[2].values.inboundMode, 'all')
    const residual = await findResidualPlaintext(dataDir)
    assert.equal(residual.some(path => path.endsWith('workspaces.json.bak-2026')), true)
    // no input -> captureMissing path is represented by absence of migration-input
    const emptyHome = join(root, 'empty')
    await mkdir(join(emptyHome, 'lark-bridge'), { recursive: true })
    assert.equal(await isMigrationInputPresent(join(emptyHome, 'lark-bridge')), false)
    const noProfile = await captureMigrationInput({ dshHome: emptyHome, dataDir: join(emptyHome, 'lark-bridge'), profileDir: undefined })
    assert.equal(noProfile.meta.overrideUnknown, true)
  } finally { await rmrf(root) }
})

test('migration state per-key defaults and persistence', async () => {
  const root = await mkdtemp()
  try {
    const state = defaultMigrationState()
    assert.equal(state.keys.inboundMode, 'todo')
    assert.equal(state.keys.includeFinalAnswer, 'todo')
    assert.equal(state.phase, 'pending')
    state.keys.includeFinalAnswer = 'done'
    state.phase = 'writing'
    await writeMigrationState(root, state)
    const read = await readMigrationState(root)
    assert.equal(read.keys.includeFinalAnswer, 'done')
    assert.equal(read.phase, 'writing')
    const missing = await readMigrationState(join(root, 'none'))
    assert.equal(missing.phase, 'pending')
    assert.equal(missing.keys.inboundMode, 'todo')
  } finally { await rmrf(root) }
})
