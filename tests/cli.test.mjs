import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempDir, cleanupDir } from './helpers.mjs'

const HERE = fileURLToPath(new URL('..', import.meta.url))
const CLI = resolve(HERE, 'bin', 'dsh-feishu.mjs')

function run(args, options = {}) {
  const env = {
    ...process.env,
    DSH_HOME: options.dshHome ?? '',
    LARK_CLI_PATH: options.larkCliPath ?? '',
    ...(options.stubState !== undefined ? { LARK_STUB_STATE: options.stubState } : {}),
    ...(options.stubLog !== undefined ? { LARK_STUB_LOG: options.stubLog } : {}),
  }
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd ?? HERE,
    encoding: 'utf8',
    env,
    timeout: 30000,
  })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

async function makeLarkStub(root, state) {
  const stubDir = join(root, 'lark-stub-bin')
  await mkdir(stubDir, { recursive: true })
  const stubPath = fileURLToPath(new URL('./lark-stub.cjs', import.meta.url))
  const launcher = `require(${JSON.stringify(stubPath)})\n`
  for (const command of ['docs', 'im', 'drive', 'auth']) await writeFile(join(stubDir, command), launcher, 'utf8')
  const statePath = join(root, 'lark-stub-state.json')
  const logPath = join(root, 'lark-stub-log.jsonl')
  await writeFile(statePath, JSON.stringify(state), 'utf8')
  await writeFile(logPath, '', 'utf8')
  return { stubDir, statePath, logPath, larkCliPath: process.execPath }
}

async function setupCli(options = {}) {
  const root = await makeTempDir()
  const dshHome = join(root, '.dsh')
  const dataDir = join(dshHome, 'lark-bridge')
  await mkdir(dataDir, { recursive: true })
  const mapping = {
    version: 1, serverLabel: 'lab', docsRoot: { name: 'DSH-lab', token: 'root' }, workspaces: {
      'ws-1': { id: 'ws-1', name: 'demo', path: '/repo/demo', groupName: 'lab-demo', chatId: 'oc_w', docFolderToken: options.folderToken ?? '', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/old', webhookSecret: 'top-secret', status: 'ready', updatedAt: '2026-01-01T00:00:00.000Z' },
    },
  }
  await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify(mapping, null, 2))
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ version: 1, serverLabel: 'lab', docsRootName: 'DSH-lab', docsRootToken: 'root', workspaces: { 'ws-1': { webhookConfigured: true } } }, null, 2))
  return { root, dshHome, dataDir }
}

test('CLI status/workspaces redact webhookUrl/secret and expose only derived config facts', async () => {
  const c = await setupCli()
  try {
    const status = run(['status', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
    assert.equal(status.code, 0, status.stderr)
    const parsed = JSON.parse(status.stdout)
    assert.equal(parsed.configSource, 'host-derived-cache')
    assert.equal(parsed.workspaces[0].name, 'demo')
    assert.equal(parsed.workspaces[0].webhookConfigured, true)
    assert.equal(status.stdout.includes('open.feishu.cn'), false)
    assert.equal(status.stdout.includes('top-secret'), false)
    assert.equal(status.stdout.includes('webhookUrl'), false)
    const ws = run(['workspaces', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
    assert.equal(ws.code, 0)
    assert.equal(ws.stdout.includes('top-secret'), false)
    assert.equal(ws.stdout.includes('open.feishu.cn'), false)
    const hook = run(['webhook', 'status', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
    assert.equal(hook.code, 0)
    assert.equal(hook.stdout.includes('open.feishu.cn'), false)
  } finally { await cleanupDir(c.root) }
})

test('CLI rejects removed secret-bearing options and never writes them', async () => {
  const c = await setupCli()
  try {
    for (const args of [
      ['webhook', 'set', '--url', 'https://x', '--secret', 's'],
      ['workspace', 'set', 'demo', '--chat-id', 'oc_new', '--webhook-url', 'https://x'],
      ['workspace', 'set', 'demo', '--chat-id', 'oc_new', '--webhook-secret', 's'],
      ['route', 'lab-demo', '--webhook', 'https://x'],
    ]) {
      const r = run([...args, '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
      assert.notEqual(r.code, 0, args.join(' '))
      assert.match(r.stderr, /removed|not accepted|webhook URL\/secret only|settings panel/i)
    }
    // no request files created by rejected commands
    await assert.rejects(stat(join(c.dataDir, 'pending-ops', 'requests')))
  } finally { await cleanupDir(c.root) }
})

test('CLI workspace set enqueues immutable request; Host mapping file untouched; target allows oc_ ids; --json redacted', async () => {
  const c = await setupCli()
  try {
    const before = await readFile(join(c.dataDir, 'workspaces.json'), 'utf8')
    const r = run(['workspace', 'set', 'demo', '--chat-id', 'oc_new_123', '--folder-token', 'folder-xyz', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
    assert.equal(r.code, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.enqueued, true)
    assert.equal(out.target, 'workspace:ws-1')
    assert.equal(r.stdout.includes('open.feishu.cn'), false)
    assert.equal(r.stdout.includes('webhook'), false)
    assert.equal(await readFile(join(c.dataDir, 'workspaces.json'), 'utf8'), before)
    const files = await readdir(join(c.dataDir, 'pending-ops', 'requests'))
    assert.equal(files.length, 1)
    const request = JSON.parse(await readFile(join(c.dataDir, 'pending-ops', 'requests', files[0]), 'utf8'))
    assert.equal(request.version, 1)
    assert.equal(request.kind, 'workspace-set')
    assert.equal(request.payload.chatId, 'oc_new_123')
    assert.equal(request.payload.docFolderToken, 'folder-xyz')
    assert.equal(JSON.stringify(request).includes('webhookUrl'), false)
    assert.equal(JSON.stringify(request).includes('top-secret'), false)
    // No Host claim/result/lock written by CLI
    for (const dir of ['claims', 'results']) await assert.rejects(stat(join(c.dataDir, 'pending-ops', dir)))
    await assert.rejects(stat(join(c.dataDir, 'pending-ops', 'owner.lock')))
  } finally { await cleanupDir(c.root) }
})

test('CLI doc-push archives locally and enqueues Host send-text fallback without secrets; doc-list works', async () => {
  const c = await setupCli({ folderToken: '' })
  try {
    const r = run(['doc-push', 'demo', '--title', 'Smoke Doc', '--content', '# Hello\nbody text', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
    assert.equal(r.code, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.ok, true)
    assert.equal(out.status, 'pending_feishu_doc')
    assert.equal(typeof out.requestId, 'string')
    assert.equal(r.stdout.includes('top-secret'), false)
    const docs = JSON.parse(await readFile(join(c.dataDir, 'docs', 'index.json'), 'utf8'))
    const record = Object.values(docs.docs)[0]
    assert.equal(record.title, 'Smoke Doc')
    assert.equal(record.status, 'pending_feishu_doc')
    const content = await readFile(record.file, 'utf8')
    assert.match(content, /body text/)
    const requests = await readdir(join(c.dataDir, 'pending-ops', 'requests'))
    assert.equal(requests.length, 1)
    const request = JSON.parse(await readFile(join(c.dataDir, 'pending-ops', 'requests', requests[0]), 'utf8'))
    assert.equal(request.kind, 'send-text')
    assert.equal(request.target, 'workspace:ws-1')
    assert.match(request.payload.text, /Smoke Doc/)
    assert.equal(JSON.stringify(request).includes('top-secret'), false)
    const list = run(['doc-list', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
    assert.equal(list.code, 0)
    assert.match(list.stdout, /Smoke Doc/)
    // doc-smoke is a real native-document check: without a mapped folder token it fails closed.
    const smoke = run(['doc-smoke', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
    assert.notEqual(smoke.code, 0)
    assert.match(smoke.stderr, /no mapped workspace with docFolderToken/)
  } finally { await cleanupDir(c.root) }
})

test('CLI migrate-capture creates migration-input before removal and reports without secret values', async () => {
  const c = await setupCli()
  try {
    await mkdir(join(c.dataDir, 'bundle'), { recursive: true })
    await writeFile(join(c.dataDir, 'bundle', 'cordis.patch.yml'), '- insert:\n    - id: lark-bridge\n      config:\n        inboundMode: all\n        allowedSenderIds: [ou_1]\n        channels:\n          - chatId: oc_1\n            webhookUrl: "https://hook/secret"\n            webhookSecret: "hidden"\n')
    await writeFile(join(c.dataDir, 'workspaces.json.bak-old'), '{"webhookSecret":"backup-secret"}')
    const r = run(['migrate-capture', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir])
    assert.equal(r.code, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.ok, true)
    assert.ok(out.copied.includes('bundle-patch.yml'))
    assert.ok(out.copied.includes('workspaces.json'))
    assert.equal(r.stdout.includes('hook/secret'), false)
    assert.equal(r.stdout.includes('hidden'), false)
    assert.equal(r.stdout.includes('backup-secret'), false)
    const files = await readdir(join(c.dataDir, 'migration-input'))
    assert.ok(files.includes('bundle-patch.yml'))
    assert.ok(files.includes('meta.json'))
    assert.equal(files.includes('overlays.json'), false)
  } finally { await cleanupDir(c.root) }
})

test('CLI help/health and unknown command exit codes', async () => {
  const help = run(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /migrate-capture/)
  assert.match(help.stdout, /Webhook URL\/secret are accepted only by the plugin settings panel/)
  const unknown = run(['not-a-command'])
  assert.notEqual(unknown.code, 0)
  assert.match(unknown.stderr, /unknown command/)
})

test('CLI sync discovers group/folder read-only via lark-cli and queues sync update without writing Host files', async () => {
  const c = await setupCli()
  try {
    await writeFile(join(c.dataDir, 'workspaces.json'), JSON.stringify({
      version: 1, serverLabel: 'lab', docsRoot: { name: 'DSH-lab', token: '' },
      workspaces: { 'ws-1': { id: 'ws-1', name: 'demo', path: '/repo/demo', groupName: 'lab-demo', chatId: '', docFolderToken: '', status: 'needs_group' } },
    }, null, 2))
    await writeFile(join(c.dataDir, 'config.json'), JSON.stringify({ version: 1, serverLabel: 'lab', docsRootName: 'DSH-lab', docsRootToken: '' }, null, 2))
    const stub = await makeLarkStub(c.root, {
      rootFiles: [{ name: 'DSH-lab', type: 'folder', token: 'root_found' }],
      folders: { root_found: [{ name: 'demo', type: 'folder', token: 'folder_found' }] },
      chats: [{ name: 'lab-demo', chat_id: 'oc_found' }],
    })
    const mappingBefore = await readFile(join(c.dataDir, 'workspaces.json'), 'utf8')
    const configBefore = await readFile(join(c.dataDir, 'config.json'), 'utf8')
    const args = ['sync', '--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir]
    const options = { cwd: stub.stubDir, larkCliPath: stub.larkCliPath, stubState: stub.statePath, stubLog: stub.logPath }
    // dry-run: same discovery, no request and no Host file writes
    const dry = run([...args, '--dry-run'], options)
    assert.equal(dry.code, 0, dry.stderr)
    const dryOut = JSON.parse(dry.stdout)
    assert.equal(dryOut.dryRun, true)
    assert.equal(dryOut.discovered.groups, 1)
    assert.equal(dryOut.discovered.folders, 1)
    assert.deepEqual(dryOut.updates[0].fields.sort(), ['chatId', 'docFolderToken', 'docsRoot'])
    await assert.rejects(stat(join(c.dataDir, 'pending-ops', 'requests')))
    assert.equal(await readFile(join(c.dataDir, 'workspaces.json'), 'utf8'), mappingBefore)
    // real discovery run queues one sync request for the Host
    const r = run(args, options)
    assert.equal(r.code, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.ok, true)
    assert.equal(out.mappingCount, 1)
    assert.equal(out.workspaces[0].chatId, 'oc_found')
    assert.equal(out.workspaces[0].docFolderToken, 'folder_found')
    assert.equal(typeof out.requestId, 'string')
    assert.equal(await readFile(join(c.dataDir, 'workspaces.json'), 'utf8'), mappingBefore, 'CLI must not write Host mapping')
    assert.equal(await readFile(join(c.dataDir, 'config.json'), 'utf8'), configBefore, 'CLI must not write Host cache')
    const requestFiles = await readdir(join(c.dataDir, 'pending-ops', 'requests'))
    assert.equal(requestFiles.length, 1)
    const request = JSON.parse(await readFile(join(c.dataDir, 'pending-ops', 'requests', requestFiles[0]), 'utf8'))
    assert.equal(request.kind, 'sync')
    assert.equal(request.target, 'system:sync')
    assert.equal(request.payload.workspaces[0].id, 'ws-1')
    assert.equal(request.payload.workspaces[0].chatId, 'oc_found')
    assert.equal(request.payload.workspaces[0].docFolderToken, 'folder_found')
    assert.equal(request.payload.workspaces[0].docsRootToken, 'root_found')
    assert.equal(JSON.stringify(request).includes('webhook'), false)
    assert.equal(JSON.stringify(request).includes('top-secret'), false)
    const calls = (await readFile(stub.logPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert.equal(calls.some(call => call.command === 'im' && call.argv.includes('+chat-search')), true)
    assert.equal(calls.some(call => call.command === 'drive' && call.argv.includes('+create-folder')), false, 'sync discovery must be read-only')
  } finally { await cleanupDir(c.root) }
})

test('CLI doc-smoke exercises lark-cli docs +create (dry-run and real) and queues outbox notification', async () => {
  const c = await setupCli({ folderToken: 'folder_xyz' })
  try {
    const stub = await makeLarkStub(c.root, { docToken: 'dox_smoke_1', docUrl: 'https://stub.feishu.cn/docx/dox_smoke_1' })
    const base = ['--json', '--dsh-home', c.dshHome, '--data-dir', c.dataDir]
    const options = { cwd: stub.stubDir, larkCliPath: stub.larkCliPath, stubState: stub.statePath, stubLog: stub.logPath }
    const dry = run(['doc-smoke', '--dry-run', ...base], options)
    assert.equal(dry.code, 0, dry.stderr)
    const dryOut = JSON.parse(dry.stdout)
    assert.equal(dryOut.ok, true)
    assert.equal(dryOut.dryRun, true)
    assert.equal(dryOut.larkCliCall, true)
    assert.equal(dryOut.published, false)
    assert.equal(dryOut.folderToken, 'folder_xyz')
    await assert.rejects(stat(join(c.dataDir, 'pending-ops', 'requests')))
    const real = run(['doc-smoke', '--title', 'Stub smoke doc', ...base], options)
    assert.equal(real.code, 0, real.stderr)
    const realOut = JSON.parse(real.stdout)
    assert.equal(realOut.ok, true)
    assert.equal(realOut.published, true)
    assert.equal(realOut.larkCliCall, true)
    assert.equal(realOut.workspace, 'demo')
    assert.equal(realOut.title, 'Stub smoke doc')
    assert.equal(realOut.docx, undefined)
    assert.equal(typeof realOut.requestId, 'string')
    // --json redacts URL-shaped values by design; the human-readable mode prints the doc link.
    assert.notEqual(realOut.docUrl, 'https://stub.feishu.cn/docx/dox_smoke_1')
    const human = run(['doc-smoke', '--title', 'Human smoke doc', '--dsh-home', c.dshHome, '--data-dir', c.dataDir], options)
    assert.equal(human.code, 0, human.stderr)
    assert.match(human.stdout, /doc-smoke OK: created "Human smoke doc"/)
    assert.match(human.stdout, /https:\/\/stub\.feishu\.cn\/docx\/dox_smoke_1/)
    assert.equal(human.stdout.includes('top-secret'), false)
    const requestFiles = await readdir(join(c.dataDir, 'pending-ops', 'requests'))
    assert.equal(requestFiles.length, 2)
    const requests = await Promise.all(requestFiles.map(async name => JSON.parse(await readFile(join(c.dataDir, 'pending-ops', 'requests', name), 'utf8'))))
    assert.equal(requests.every(request => request.kind === 'send-text' && request.target === 'workspace:ws-1'), true)
    assert.equal(requests.some(request => /已创建原生文档/.test(request.payload.text)), true)
    assert.equal(requests.some(request => request.payload.text.includes('top-secret')), false)
    const calls = (await readFile(stub.logPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert.equal(calls.filter(call => call.command === 'docs' && call.argv.includes('+create')).length, 3)
    assert.equal(calls.some(call => call.argv.includes('--dry-run')), true)
    assert.equal(calls.some(call => call.argv.includes('--parent-token') && call.argv.includes('folder_xyz')), true)
  } finally { await cleanupDir(c.root) }
})
