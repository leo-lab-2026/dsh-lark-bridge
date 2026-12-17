#!/usr/bin/env node
/**
 * dsh-feishu CLI — read-only diagnostics, local documents, and pending-ops
 * requests. It never reads credentials, never accepts webhook URL/secret, and
 * never writes workspaces.json/config.json/quota.json/migration.json.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import {
  atomicWriteJson,
  credentialKeyFor,
  ensureDir,
  pathExists,
  readJsonFile,
  redactText,
  redactValue,
  sanitizeFileName,
  sanitizeLabel,
  truncate,
  uuidv7,
} from '../util.js'
import { resolveCliPath } from '../lark.js'
import { buildDocsRootName, buildGroupName } from '../bridge.js'
import { captureMigrationInput } from '../migration.js'
import { enqueueRequest } from '../outbox.js'

function parseArgv(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') { args._.push(...argv.slice(i + 1)); break }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      const key = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      if (eq >= 0) { args[key] = token.slice(eq + 1); continue }
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) { args[key] = next; i++ } else args[key] = true
    } else {
      args._.push(token)
    }
  }
  return args
}

const parsed = parseArgv(process.argv.slice(2))
if (parsed.dshHome === undefined) parsed.dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const DSH_HOME = String(parsed.dshHome)
const DATA_DIR = parsed.dataDir !== undefined ? String(parsed.dataDir) : join(DSH_HOME, 'lark-bridge')
const JSON_OUT = parsed.json === true
const command = parsed._[0] ?? 'help'

function printJson(value) { process.stdout.write(`${JSON.stringify(redactValue(value), null, 2)}\n`) }
function fail(message, code = 1) { process.stderr.write(`dsh-feishu: ${redactText(message)}\n`); process.exitCode = code; throw new Error(message) }

function readConfigCache() {
  return readJsonFile(join(DATA_DIR, 'config.json'), {}).then(v => (v !== null && typeof v === 'object' ? v : {}))
}
function readMapping() {
  return readJsonFile(join(DATA_DIR, 'workspaces.json'), {}).then(v => (v !== null && typeof v === 'object' ? v : {}))
}
async function readMigration() {
  return readJsonFile(join(DATA_DIR, 'migration.json'), { present: false })
}
async function readQuota() {
  return readJsonFile(join(DATA_DIR, 'quota.json'), {})
}

function rowLine(row) {
  const folder = row.docFolder ?? (row.docFolderToken ? '✓' : '✗')
  return `- ${row.name ?? row.title ?? row.id}: group=${row.groupName ?? '-'} chat=${row.chatId ?? '-'} folder=${folder} webhook=${row.webhookConfigured ? '✓' : '✗'}${row.status ? ` status=${row.status}` : ''}`
}

async function commandStatus() {
  const config = await readConfigCache()
  const mapping = await readMapping()
  const migration = await readMigration()
  const quota = await readQuota()
  const workspaces = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({
    id,
    name: entry.name ?? id,
    path: entry.path ?? '',
    groupName: entry.groupName ?? '',
    chatId: entry.chatId ?? '',
    docFolder: entry.docFolderToken ? '✓' : '✗',
    webhookConfigured: config.workspaces?.[id]?.webhookConfigured === true,
    status: entry.status ?? '',
  }))
  const summary = {
    dshHome: DSH_HOME,
    dataDir: DATA_DIR,
    configSource: 'host-derived-cache',
    serverLabel: config.serverLabel ?? '(unset; hostname derived)',
    docsRootName: config.docsRootName ?? '(unset)',
    quotaBlocked: Number.isFinite(quota.blockedUntil) && quota.blockedUntil > Date.now(),
    quotaBlockedUntil: quota.blockedUntil ? new Date(quota.blockedUntil).toISOString() : null,
    chargedCallsThisMonth: quota.calls ?? 0,
    migration: migration?.present === false ? { present: false } : {
      present: true, phase: migration.phase, captureMissing: migration.captureMissing === true,
      overrideUnknown: migration.overrideUnknown === true, keys: migration.keys ?? {},
      securityFailClosed: migration.phase !== 'done' && ['allowPromptInjection', 'includeFinalAnswer', 'answerApprovals'].some(key => migration.keys?.[key] !== 'done'),
      residualPlaintext: migration.residualPlaintext ?? [],
    },
    cli: (() => {
      const info = resolveCliPath({ config: {}, env: process.env })
      return { configured: typeof info.path === 'string', source: info.source, ...(info.error ? { error: redactText(info.error) } : {}) }
    })(),
    workspaces,
  }
  if (JSON_OUT) { printJson(summary); return }
  console.log(`DSH_HOME: ${summary.dshHome} | dataDir: ${summary.dataDir}`)
  console.log(`server: ${summary.serverLabel} | docsRoot: ${summary.docsRootName}`)
  console.log(`quota: ${summary.quotaBlocked ? `BLOCKED until ${summary.quotaBlockedUntil}` : 'ok'} | charged calls: ${summary.chargedCallsThisMonth}`)
  console.log(`lark-cli: ${summary.cli.configured ? summary.cli.source : 'unavailable'}`)
  if (migration?.present !== false) console.log(`migration: ${migration.phase ?? '?'} captureMissing=${migration.captureMissing === true} keys=${JSON.stringify(migration.keys ?? {})}`)
  if (summary.migration?.securityFailClosed === true) console.log('security: fail-closed active (unverified includeFinalAnswer/answerApprovals/allowPromptInjection are suppressed at runtime)')
  if (workspaces.length === 0) console.log('(no mapped workspaces)')
  for (const row of workspaces) console.log(rowLine(row))
}

async function commandWebhookStatus() {
  const config = await readConfigCache()
  const mapping = await readMapping()
  const rows = []
  for (const [id, entry] of Object.entries(mapping.workspaces ?? {})) {
    rows.push({ kind: 'workspace', id, name: entry.name ?? id, chatId: entry.chatId ?? '', configured: config.workspaces?.[id]?.webhookConfigured === true })
  }
  for (const channel of Array.isArray(config.channels) ? config.channels : []) {
    if (channel === null || typeof channel !== 'object') continue
    rows.push({ kind: 'channel', chatId: channel.chatId, name: channel.name ?? 'channel', configured: channel.webhookConfigured === true })
  }
  if (JSON_OUT) { printJson({ dataDir: DATA_DIR, bindings: rows }); return }
  if (rows.length === 0) { console.log('no bindings; configure webhook in the plugin settings panel (write-only)'); return }
  for (const row of rows) console.log(`- ${row.kind}:${row.id ?? row.chatId} ${row.name} webhook=${row.configured ? 'configured' : 'not configured / unknown'} (change in settings panel)`)
}

async function commandWorkspaces() {
  const mapping = await readMapping()
  const rows = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({
    id, name: entry.name ?? id, path: entry.path ?? '', groupName: entry.groupName ?? '', chatId: entry.chatId ?? '',
    docFolderToken: entry.docFolderToken ? '✓' : '✗', webhookConfigured: false,
  }))
  if (JSON_OUT) { printJson({ workspaces: rows.map(row => ({ ...row, hasDocFolder: row.docFolderToken === '✓', docFolderToken: row.docFolderToken })) }); return }
  if (rows.length === 0) { console.log('no mapped workspaces'); return }
  for (const row of rows) console.log(rowLine(row))
}

function assertNoSecretArgs(args) {
  for (const key of ['webhook', 'webhookUrl', 'webhookSecret', 'url', 'secret']) {
    if (args[key] !== undefined) fail(`--${key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())} is not accepted: webhook URL/secret can only be entered in the plugin settings panel`, 2)
  }
}

async function findMappedWorkspace(selector) {
  const mapping = await readMapping()
  const entries = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({ id, name: entry.name ?? id, ...entry }))
  const found = entries.find(entry => entry.id === selector || entry.name === selector || entry.path === selector || basename(entry.path ?? '') === selector)
  return { mapping, found }
}

async function commandWorkspaceSet() {
  assertNoSecretArgs(parsed)
  const selector = String(parsed._[2] ?? '')
  if (selector === '') fail('usage: dsh-feishu workspace set <name|path|id> [--chat-id ID] [--folder-token TOKEN] [--group-name NAME]')
  const { mapping, found } = await findMappedWorkspace(selector)
  const payload = {}
  if (found !== undefined) {
    payload.id = found.id
    if (found.name) payload.name = found.name
    if (found.path) payload.path = found.path
  } else if (selector.includes('/') || selector.includes('\\')) {
    payload.path = selector
    payload.name = basename(selector)
  } else {
    payload.name = selector
  }
  if (typeof parsed.chatId === 'string') payload.chatId = parsed.chatId
  if (typeof parsed.groupName === 'string') payload.groupName = parsed.groupName
  if (typeof parsed.folderToken === 'string') payload.docFolderToken = parsed.folderToken
  const target = `workspace:${found?.id ?? 'resolve'}`
  const request = await enqueueRequest(DATA_DIR, { kind: 'workspace-set', target, payload })
  if (JSON_OUT) printJson({ enqueued: true, id: request.id, target: request.target })
  else console.log(`enqueued workspace-set ${request.id}; the Host applies it on its next scan (≤5s).`)
  void mapping
}

function runCliLark(args, { stdin, timeoutMs = 60000 } = {}) {
  const resolved = resolveCliPath({ config: {}, env: process.env })
  if (typeof resolved.path !== 'string') return Promise.reject(new Error(resolved.error ?? 'lark-cli unavailable'))
  return new Promise(resolvePromise => {
    let child
    try {
      child = spawn(resolved.path, args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
    } catch (error) { resolvePromise({ ok: false, error: error?.message ?? String(error) }); return }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch {} }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => { clearTimeout(timer); resolvePromise({ ok: false, error: error?.message ?? String(error) }) })
    child.on('close', code => {
      clearTimeout(timer)
      if (stdin !== undefined) { /* already written */ }
      if (code !== 0) {
        let message = stderr || stdout
        let apiCode
        try {
          const raw = `${stdout}\n${stderr}`
          const start = raw.indexOf('{')
          const end = raw.lastIndexOf('}')
          if (start >= 0 && end > start) {
            const parsed = JSON.parse(raw.slice(start, end + 1))
            if (typeof parsed?.error?.message === 'string' && parsed.error.message !== '') message = parsed.error.message
            if (parsed?.code !== undefined) apiCode = parsed.code
          }
        } catch {}
        resolvePromise({ ok: false, code: apiCode ?? code, error: truncate(redactText(message), 300) })
        return
      }
      try {
        // Some lark-cli commands print `[page N] fetching...` progress lines on
        // stdout before the final JSON object; tolerate that prefix/suffix.
        let data
        try { data = JSON.parse(stdout) } catch {
          const start = stdout.indexOf('{')
          const end = stdout.lastIndexOf('}')
          if (start < 0 || end <= start) throw new Error('no JSON object')
          data = JSON.parse(stdout.slice(start, end + 1))
        }
        const ok = data?.ok === true || (data?.ok === undefined && code === 0)
        resolvePromise({ ok, code: data?.code, error: data?.error?.message ?? data?.msg, data: data?.data ?? data, raw: data })
      } catch {
        resolvePromise({ ok: false, error: `invalid JSON output: ${truncate(redactText(stdout), 200)}` })
      }
    })
    if (stdin !== undefined) { child.stdin.write(stdin); child.stdin.end() } else child.stdin.end()
  })
}

const FOLDER_SEGMENT_MAX = 60

function sanitizeFolderName(value) {
  const cleaned = sanitizeLabel(value).replace(/[\\/]+/g, ' ').replace(/\s+/g, ' ').trim()
  return (cleaned || 'workspace').slice(0, FOLDER_SEGMENT_MAX)
}

function folderTokenFrom(data) {
  const value = data?.folder_token ?? data?.token ?? data?.file_token ?? data?.folder?.token
  return typeof value === 'string' && value !== '' ? value : ''
}

function chatIdFrom(data) {
  const value = data?.chat_id ?? data?.chat?.chat_id ?? data?.id ?? data?.chat?.id
  return typeof value === 'string' && value !== '' ? value : ''
}

async function larkAuthIdentity() {
  const result = await runCliLark(['auth', 'status'], { timeoutMs: 20000 })
  const raw = result?.raw ?? result?.data ?? {}
  return {
    appId: typeof raw.appId === 'string' ? raw.appId : '',
    userOpenId: typeof raw.identities?.user?.openId === 'string' ? raw.identities.user.openId : '',
  }
}

async function listDriveFolder(folderToken) {
  const args = ['drive', 'files', 'list', '--as', 'user', '--page-all', '--format', 'json']
  if (typeof folderToken === 'string' && folderToken !== '') args.push('--folder-token', folderToken)
  const result = await runCliLark(args)
  if (!result.ok) return { ok: false, error: result.error ?? 'drive list failed', files: [] }
  const files = result.data?.files ?? result.data?.items ?? []
  return { ok: true, files: Array.isArray(files) ? files : [] }
}

function findFolderInList(files, name) {
  return files.find(item => item?.name === name && (item?.type === 'folder' || item?.type === undefined))
}

async function createDriveFolder(name, parentToken) {
  const args = ['drive', '+create-folder', '--name', name, '--as', 'user', '--format', 'json']
  if (typeof parentToken === 'string' && parentToken !== '') args.push('--folder-token', parentToken)
  const result = await runCliLark(args)
  if (!result.ok) return { ok: false, error: result.error ?? 'create-folder failed', token: '' }
  return { ok: true, token: folderTokenFrom(result.data), data: result.data }
}

/**
 * Resolve/create the DSH docs root and a workspace folder path. `folderPath`
 * may contain `/`; every segment is ensured from the docs root downward.
 * Newly created folder tokens are appended to `created` for rollback.
 */
async function ensureDriveFolderPath({ rootName, rootToken, folderPath, create, created }) {
  let token = typeof rootToken === 'string' ? rootToken : ''
  if (token === '') {
    const rootList = await listDriveFolder('')
    if (!rootList.ok) return { ok: false, stage: 'root-list', error: rootList.error }
    const found = findFolderInList(rootList.files, rootName)
    if (found?.token) token = found.token
    else if (!create) return { ok: false, stage: 'root-missing', error: `docs root folder "${rootName}" not found; rerun with --create`, rootName }
    else {
      const made = await createDriveFolder(rootName, '')
      if (!made.ok || made.token === '') return { ok: false, stage: 'root-create', error: made.error ?? 'create-folder returned no token', rootName }
      token = made.token
      created.push({ token, name: rootName, kind: 'docs-root' })
    }
  }
  if (folderPath === null || folderPath === undefined || folderPath === '') {
    return { ok: true, token, rootToken: token, rootName, folderPath: '' }
  }
  const segments = String(folderPath).split('/').map(sanitizeFolderName).filter(segment => segment !== '')
  if (segments.length === 0) return { ok: false, stage: 'folder-path', error: 'folder path is empty after sanitization' }
  let parent = token
  for (const segment of segments) {
    const listing = await listDriveFolder(parent)
    if (!listing.ok) return { ok: false, stage: 'folder-list', error: listing.error, folderPath }
    const found = findFolderInList(listing.files, segment)
    if (found?.token) { parent = found.token; continue }
    if (!create) return { ok: false, stage: 'folder-missing', error: `folder "${segment}" not found under docs root "${rootName}"; rerun with --create`, rootName, missing: segment }
    const made = await createDriveFolder(segment, parent)
    if (!made.ok || made.token === '') return { ok: false, stage: 'folder-create', error: made.error ?? 'create-folder returned no token', missing: segment }
    parent = made.token
    created.push({ token: parent, name: segment, kind: 'folder' })
  }
  return { ok: true, token: parent, rootToken: token, rootName, folderPath: segments.join('/') }
}

async function deleteCreatedResources({ chatId, createdFolders }) {
  const warnings = []
  for (const item of [...(createdFolders ?? [])].reverse()) {
    try {
      const result = await runCliLark(['drive', '+delete', '--file-token', item.token, '--type', 'folder', '--as', 'user', '--yes', '--format', 'json'], { timeoutMs: 30000 })
      if (!result.ok) warnings.push(`folder ${item.name}: ${result.error ?? 'delete failed'}`)
    } catch (error) { warnings.push(`folder ${item.name}: ${error?.message ?? String(error)}`) }
  }
  if (typeof chatId === 'string' && chatId !== '') {
    try {
      const result = await runCliLark(['api', 'DELETE', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, '--as', 'user', '--format', 'json'], { timeoutMs: 30000 })
      if (!result.ok) warnings.push(`chat ${chatId}: ${result.error ?? 'delete failed'}`)
    } catch (error) { warnings.push(`chat ${chatId}: ${error?.message ?? String(error)}`) }
  }
  return warnings.map(w => redactText(w))
}

async function findChatByName(groupName) {
  for (const identity of ['user', 'bot']) {
    const result = await runCliLark(['im', '+chat-search', '--query', groupName, '--as', identity, '--format', 'json'])
    if (!result.ok) continue
    const chats = result.data?.chats ?? result.data?.items ?? []
    const exact = Array.isArray(chats) ? chats.find(chat => chat?.name === groupName && typeof (chat.chat_id ?? chat.id) === 'string') : undefined
    if (exact !== undefined) return { chatId: exact.chat_id ?? exact.id, identity }
  }
  return { chatId: '', identity: '' }
}

async function createUserChat(groupName, identity) {
  const args = ['im', '+chat-create', '--name', groupName, '--type', 'private', '--as', 'user', '--format', 'json']
  if (typeof identity.appId === 'string' && identity.appId !== '') args.push('--bots', identity.appId)
  const result = await runCliLark(args)
  if (!result.ok) return { ok: false, chatId: '', error: result.error ?? 'chat-create failed' }
  return { ok: true, chatId: chatIdFrom(result.data), data: result.data }
}

async function commandRoute() {
  assertNoSecretArgs(parsed)
  const groupArg = parsed._[1] !== undefined ? String(parsed._[1]) : ''
  const folderArg = parsed._[2] !== undefined ? String(parsed._[2]) : ''
  const create = parsed.create === true || parsed.create === 'true'
  const keepPartial = parsed.keepPartial === true || parsed.keepPartial === 'true'
  const mapping = await readMapping()
  const workspaces = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({ id, name: entry.name ?? id, path: entry.path ?? '', ...entry }))
  let workspace = workspaces.find(entry => entry.name === groupArg || entry.id === groupArg || entry.groupName === groupArg || basename(entry.path ?? '') === groupArg)
  if (workspace === undefined && !create) {
    fail(`no mapped workspace matches "${groupArg}"; run dsh-feishu workspace set first or use --create`)
  }
  const config = await readConfigCache()
  const serverLabel = sanitizeLabel(mapping.serverLabel || config.serverLabel || 'dsh') || 'dsh'
  const docsRootName = sanitizeLabel(mapping.docsRoot?.name || config.docsRootName || `DSH-${serverLabel}`) || `DSH-${serverLabel}`
  let groupName
  let folderPath
  let workspaceId
  let workspaceName
  let workspacePath
  if (workspace !== undefined) {
    workspaceId = workspace.id
    workspaceName = workspace.name
    workspacePath = workspace.path ?? ''
    groupName = groupArg || workspace.groupName || `${serverLabel}-${workspace.name}`
    if (folderArg !== '') folderPath = folderArg
    else if (typeof workspace.docFolderToken === 'string' && workspace.docFolderToken !== '') folderPath = null
    else folderPath = workspace.name
  } else {
    workspaceId = uuidv7()
    workspaceName = groupArg || folderArg || 'workspace'
    workspacePath = ''
    groupName = groupArg || `${serverLabel}-${workspaceName}`
    // One argument: group and workspace folder share the name. Two arguments:
    // first is the group, second is the (possibly nested) folder path.
    folderPath = folderArg || groupArg || workspaceName
  }
  if (groupName === '') fail('usage: dsh-feishu route <group> [folder] [--create] [--keep-partial]')
  const cli = resolveCliPath({ config: {}, env: process.env })
  if (typeof cli.path !== 'string') fail(`lark-cli unavailable: ${cli.error ?? ''}`)
  const createdFolders = []
  let createdChatId = ''
  let chatId = ''
  let chatCreated = false
  let folderToken = ''
  let folderCreated = false
  let rootToken = typeof mapping.docsRoot?.token === 'string' ? mapping.docsRoot.token : ''
  let rolledBack = false
  const rollback = async () => {
    if (keepPartial || rolledBack) return []
    rolledBack = true
    return await deleteCreatedResources({ chatId: createdChatId, createdFolders })
  }
  try {
    const foundChat = await findChatByName(groupName)
    chatId = foundChat.chatId
    if (chatId === '') {
      if (!create) fail(`group "${groupName}" not found; add --create to create it (requires lark-cli permissions)`)
      const identity = await larkAuthIdentity()
      const created = await createUserChat(groupName, identity)
      if (!created.ok || created.chatId === '') {
        fail(`could not create group "${groupName}": ${created.error ?? 'lark-cli returned no chat id'}`)
      }
      chatId = created.chatId
      createdChatId = chatId
      chatCreated = true
    }
    if (folderPath === null) {
      // Existing mapping already carries a docFolderToken; reuse it without
      // requiring a Drive listing/root token lookup.
      folderToken = typeOf(workspace.docFolderToken)
      folderCreated = false
    } else {
      const ensured = await ensureDriveFolderPath({ rootName: docsRootName, rootToken, folderPath, create, created: createdFolders })
      if (!ensured.ok) {
        const warnings = await rollback()
        const suffix = warnings.length > 0 ? `; rollback warnings: ${warnings.join('; ')}` : (keepPartial && (chatCreated || createdFolders.length > 0) ? '; --keep-partial retained created resources' : '')
        fail(`${ensured.error}${suffix}`)
      }
      folderToken = ensured.token
      folderCreated = createdFolders.length > 0
      rootToken = ensured.rootToken || rootToken
    }
    const payload = {
      id: workspaceId,
      name: workspaceName,
      ...(workspacePath !== '' ? { path: workspacePath } : {}),
      groupName,
      chatId,
      docFolderToken: folderToken,
      docsRootName,
      ...(rootToken !== '' ? { docsRootToken: rootToken } : {}),
    }
    let request
    try {
      request = await enqueueRequest(DATA_DIR, { kind: 'workspace-set', target: `workspace:${workspaceId}`, payload })
    } catch (error) {
      const warnings = await rollback()
      const suffix = warnings.length > 0 ? `; rollback warnings: ${warnings.join('; ')}` : (keepPartial && (chatCreated || createdFolders.length > 0) ? '; --keep-partial retained created resources' : '')
      fail(`could not enqueue workspace-set: ${error?.message ?? String(error)}${suffix}`)
    }
    const result = {
      ok: true,
      workspace: { id: workspaceId, name: workspaceName, path: workspacePath },
      group: { name: groupName, chatId, created: chatCreated },
      folder: { name: folderPath === null ? '' : folderPath, docFolderToken: folderToken, created: folderCreated, rootName: docsRootName, docsRootToken: rootToken, nested: typeof folderPath === 'string' && folderPath.includes('/') },
      requestId: request.id,
    }
    if (JSON_OUT) printJson(result)
    else {
      console.log(`route queued: workspace ${workspaceName} (${workspaceId}) -> group ${groupName} (${chatId})`)
      console.log(`folder: ${folderPath ?? '(existing token)'} (${folderToken}) under docs root ${docsRootName} (${rootToken})${folderCreated ? ' [created]' : ' [existing]'}`)
      if (chatCreated) console.log(`group created: ${groupName} [created]`)
      console.log('下一步：在本群设置 → 群机器人 添加自定义机器人，然后打开 DSH 插件设置页（Plugins → dsh-lark-bridge）填入 webhook URL/secret（只写、不回显）。')
    }
  } catch (error) {
    // fail() throws after setting stderr/exitCode; cleanup is handled at the
    // point of failure for expected errors. Unexpected errors after creating
    // resources still attempt a best-effort rollback.
    try {
      if (!rolledBack && !keepPartial && (createdChatId !== '' || createdFolders.length > 0)) {
        const warnings = await rollback()
        if (warnings.length > 0 && typeof error?.message === 'string') error.message += `; rollback warnings: ${warnings.join('; ')}`
      }
    } catch {}
    throw error
  }
}

function typeOf(value) {
  return typeof value === 'string' ? value : ''
}

async function commandInit() {
  await ensureDir(join(DATA_DIR, 'pending-ops', 'requests'), 0o700)
  const request = await enqueueRequest(DATA_DIR, { kind: 'init', target: 'system:init', payload: {} })
  if (JSON_OUT) printJson({ enqueued: true, id: request.id, dataDir: DATA_DIR })
  else console.log(`initialized data dir ${DATA_DIR}; queued init ${request.id}. Configure behavior and webhook in DSH plugin settings.`)
}

async function commandSync() {
  const dryRun = parsed.dryRun === true || parsed.dryRun === 'true'
  const cli = resolveCliPath({ config: {}, env: process.env })
  if (typeof cli.path !== 'string') fail(`lark-cli unavailable for sync discovery: ${cli.error ?? ''}`)
  let mapping = await readMapping()
  let entries = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({ id, ...entry }))
  let seedRequestId
  let seeded = false
  // A fresh Host may not have mapped its registered workspaces yet. Queue the
  // Host-side registry sync first, then briefly wait for its mapping skeleton
  // so this same invocation can discover groups/folders with lark-cli.
  if (entries.length === 0 && !dryRun) {
    const seed = await enqueueRequest(DATA_DIR, { kind: 'sync', target: 'system:sync', payload: {} })
    seedRequestId = seed.id
    const deadline = Date.now() + 2500
    while (Date.now() < deadline) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 150))
      mapping = await readMapping()
      entries = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({ id, ...entry }))
      if (entries.length > 0) { seeded = true; break }
    }
    if (entries.length === 0) {
      const result = {
        ok: true, dryRun: false, seeded: true, seedRequestId, mappingCount: 0,
        discovered: { groups: 0, folders: 0 }, updates: [],
        note: 'Host has not applied the registry sync yet (or has no registered workspaces); rerun sync after the Host is running.',
      }
      if (JSON_OUT) printJson(result)
      else {
        console.log(`sync seed queued: ${seedRequestId}; no mapped workspaces yet — rerun sync after Host applies the seed request.`)
      }
      return
    }
  }
  const config = await readConfigCache()
  const serverLabel = sanitizeLabel(mapping.serverLabel || config.serverLabel || 'dsh') || 'dsh'
  const docsRootName = sanitizeLabel(mapping.docsRoot?.name || config.docsRootName || buildDocsRootName(serverLabel)) || buildDocsRootName(serverLabel)
  let rootToken = typeof mapping.docsRoot?.token === 'string' ? mapping.docsRoot.token : ''
  let rootDiscovered = false
  if (rootToken === '') {
    const rootList = await listDriveFolder('')
    if (rootList.ok) {
      const rootFolder = findFolderInList(rootList.files, docsRootName)
      if (rootFolder?.token) { rootToken = rootFolder.token; rootDiscovered = true }
    }
  }
  const updates = []
  const rows = []
  let discoveredGroups = 0
  let discoveredFolders = 0
  for (const entry of entries) {
    const id = String(entry.id ?? '')
    if (id === '') continue
    const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : id
    const groupName = typeof entry.groupName === 'string' && entry.groupName !== '' ? entry.groupName : buildGroupName(serverLabel, name)
    const payload = { id, name, groupName }
    if (typeof entry.path === 'string' && entry.path !== '') payload.path = entry.path
    const fields = []
    const foundChat = await findChatByName(groupName)
    if (foundChat.chatId !== '' && foundChat.chatId !== (entry.chatId ?? '')) {
      payload.chatId = foundChat.chatId
      fields.push('chatId')
      discoveredGroups += 1
    }
    let folderToken = typeof entry.docFolderToken === 'string' ? entry.docFolderToken : ''
    if (folderToken === '' && rootToken !== '') {
      const listing = await listDriveFolder(rootToken)
      if (listing.ok) {
        const folder = findFolderInList(listing.files, sanitizeFolderName(name))
        if (folder?.token) {
          folderToken = folder.token
          payload.docFolderToken = folder.token
          fields.push('docFolderToken')
          discoveredFolders += 1
        }
      }
    }
    if (rootDiscovered && rootToken !== '') {
      payload.docsRootName = docsRootName
      payload.docsRootToken = rootToken
      fields.push('docsRoot')
    }
    // Persist a newly discovered root token even when all entries already have
    // their own fields: applyWorkspaceSet stores docsRoot on the first update.
    const needsUpdate = fields.length > 0
    rows.push({
      id, name, groupName,
      chatId: payload.chatId ?? entry.chatId ?? '',
      docFolderToken: payload.docFolderToken ?? entry.docFolderToken ?? '',
      status: entry.status ?? '',
      discovered: fields,
    })
    if (needsUpdate) updates.push(payload)
  }
  let requestId
  if (!dryRun && updates.length > 0) {
    const request = await enqueueRequest(DATA_DIR, { kind: 'sync', target: 'system:sync', payload: { workspaces: updates } })
    requestId = request.id
  }
  const result = {
    ok: true, dryRun, seeded, mappingCount: rows.length,
    discovered: { groups: discoveredGroups, folders: discoveredFolders },
    updates: rows.filter(row => row.discovered.length > 0).map(row => ({ id: row.id, fields: row.discovered })),
    workspaces: rows,
    ...(seedRequestId !== undefined ? { seedRequestId } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(updates.length === 0 ? { note: dryRun ? 'dry-run: no requests queued' : 'mapping already in sync; no requests queued' } : {}),
  }
  if (JSON_OUT) printJson(result)
  else {
    console.log(`sync ${dryRun ? '(dry-run) ' : ''}mapped=${rows.length} discovered: groups=${discoveredGroups} folders=${discoveredFolders}${requestId ? ` queued=${requestId}` : ''}${seedRequestId ? ` seed=${seedRequestId}` : ''}`)
    for (const row of rows) {
      const changes = row.discovered.length > 0 ? ` [${row.discovered.join(', ')}]` : ''
      console.log(`- ${row.name}: group=${row.groupName} chat=${row.chatId || '-'} folder=${row.docFolderToken ? '✓' : '✗'}${changes}`)
    }
    if (updates.length === 0) console.log(result.note ?? 'mapping already in sync; no requests queued')
    else if (dryRun) console.log('dry-run: above updates were discovered but not queued')
  }
}

function slugify(text) {
  const ascii = String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return ascii || createHash('sha1').update(String(text ?? 'doc')).digest('hex').slice(0, 8)
}

async function docsPaths() {
  const dir = join(DATA_DIR, 'docs')
  const index = join(dir, 'index.json')
  return { dir, index, indexData: (await readJsonFile(index, { version: 1, docs: {} })) ?? { version: 1, docs: {} } }
}

async function commandDocList() {
  const { indexData } = await docsPaths()
  const docs = Object.values(indexData.docs ?? {})
  if (JSON_OUT) { printJson({ docs: docs.map(d => ({ hash: d.hash, title: d.title, workspace: d.workspace, status: d.status, docUrl: d.docUrl ?? '', file: d.file })) }); return }
  if (docs.length === 0) { console.log('no documents'); return }
  for (const doc of docs) console.log(`- [${doc.status}] ${doc.title} (${doc.workspace}) ${doc.docUrl ?? ''}`)
}

async function readDocContent() {
  if (typeof parsed.content === 'string') return parsed.content
  if (parsed.file !== undefined) {
    if (parsed.file === '-') return await readStdin()
    return await readFile(resolve(String(parsed.file)), 'utf8')
  }
  return undefined
}

function readStdin() {
  return new Promise(resolvePromise => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { data += chunk })
    process.stdin.on('end', () => resolvePromise(data))
  })
}

async function createFeishuDoc({ title, content, folderToken }) {
  if (typeof folderToken !== 'string' || folderToken === '') return { ok: false, error: 'no docFolderToken' }
  let result
  try {
    result = await runCliLark(['docs', '+create', '--as', 'user', '--doc-format', 'markdown', '--parent-token', folderToken, '--title', title, '--content', '-', '--format', 'json'], { stdin: content, timeoutMs: 120000 })
  } catch (error) {
    return { ok: false, error: redactText(error?.message ?? String(error)) }
  }
  if (!result.ok) return { ok: false, error: result.error ?? 'docs +create failed' }
  const doc = result.data?.document ?? result.data ?? {}
  const url = doc.url ?? doc.document_url
  const token = doc.document_id ?? doc.token
  if (typeof url !== 'string' && typeof token !== 'string') return { ok: false, error: 'docs +create returned no url/token' }
  return { ok: true, url: typeof url === 'string' ? url : `https://feishu.cn/docx/${token}`, token: token ?? '' }
}

async function commandDocPush() {
  const selector = String(parsed._[1] ?? '')
  if (selector === '') fail('usage: dsh-feishu doc-push <workspace> --title T (--file PATH|- | --content TEXT)')
  const mapping = await readMapping()
  const workspace = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({ id, name: entry.name ?? id, ...entry })).find(entry => entry.id === selector || entry.name === selector || entry.path === selector)
  if (workspace === undefined) fail(`workspace "${selector}" is not mapped; cannot archive a document`)
  const content = await readDocContent()
  if (typeof content !== 'string' || content.trim() === '') fail('doc-push requires non-empty --file/--content/stdin')
  const title = typeof parsed.title === 'string' && parsed.title.trim() !== '' ? parsed.title.trim() : `${workspace.name} ${new Date().toISOString().slice(0, 10)}`
  const hash = createHash('sha256').update(`${workspace.id}\n${title}\n${content}`).digest('hex')
  const { dir, index, indexData } = await docsPaths()
  const existing = indexData.docs?.[hash]
  if (existing?.status === 'published' && parsed.force !== true) {
    if (JSON_OUT) printJson({ ok: true, status: 'published', reused: true, docUrl: existing.docUrl ?? '' })
    else console.log(`already published: ${existing.docUrl ?? ''}`)
    return
  }
  const date = new Date().toISOString().slice(0, 10)
  const folder = join(dir, sanitizeFileName(workspace.name))
  await ensureDir(folder, 0o700)
  const file = join(folder, `${date}-${slugify(title)}.md`)
  await writeFile(file, content, 'utf8')
  const record = {
    hash, workspace: workspace.name, workspaceId: workspace.id, title, file, createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(), status: 'pending_feishu_doc', docUrl: '', docToken: '', attempts: (existing?.attempts ?? 0) + 1,
  }
  indexData.docs = { ...(indexData.docs ?? {}), [hash]: record }
  await atomicWriteJson(index, indexData, { mode: 0o600 })

  let created = { ok: false, error: 'no docFolderToken configured for workspace' }
  if (typeof workspace.docFolderToken === 'string' && workspace.docFolderToken !== '') {
    created = await createFeishuDoc({ title, content, folderToken: workspace.docFolderToken })
  }
  let status
  let outboxText
  if (created.ok) {
    record.status = 'published'; record.docUrl = created.url; record.docToken = created.token
    status = 'published'
    outboxText = `[文档] ${title}\n已归档到飞书文档：${created.url}`
  } else {
    status = 'pending_feishu_doc'
    outboxText = `[文档] ${title}\n本地已归档：${basename(file)}\n未能创建飞书文档（${truncate(redactText(created.error ?? 'unavailable'), 160)}）；已发送文本备查，稍后可运行 dsh-feishu doc-backfill 补归档。\n\n${truncate(content, 10000)}`
  }
  record.updatedAt = new Date().toISOString()
  indexData.docs[hash] = record
  await atomicWriteJson(index, indexData, { mode: 0o600 })
  const request = await enqueueRequest(DATA_DIR, { kind: 'send-text', target: `workspace:${workspace.id}`, payload: { text: outboxText.slice(0, 11900) } })
  const output = { ok: true, status, file, docUrl: record.docUrl ?? '', requestId: request.id, ...(status === 'published' ? {} : { reason: redactText(created.error ?? 'no folder token') }) }
  if (JSON_OUT) printJson(output)
  else console.log(JSON.stringify(output))
}

async function commandDocBackfill() {
  const limit = Number.isFinite(Number(parsed.limit)) ? Math.max(1, Number(parsed.limit)) : 10
  const mapping = await readMapping()
  const { indexData } = await docsPaths()
  const docs = Object.values(indexData.docs ?? {}).filter(doc => doc.status !== 'published')
  if (docs.length === 0) { console.log('no pending documents'); return }
  const workspaces = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({ id, name: entry.name ?? id, ...entry }))
  let done = 0
  for (const doc of docs.slice(0, limit)) {
    const workspace = workspaces.find(item => item.id === doc.workspaceId || item.name === doc.workspace)
    if (workspace === undefined) { console.error(`[backfill] workspace mapping gone: ${doc.workspace}`); continue }
    const folderToken = workspace.docFolderToken ?? ''
    if (folderToken === '') { console.error(`[backfill] no docFolderToken for ${workspace.name}; set one via workspace set`); continue }
    let content
    try { content = await readFile(doc.file, 'utf8') } catch { console.error(`[backfill] missing local file for ${doc.title}`); continue }
    const created = await createFeishuDoc({ title: doc.title, content, folderToken })
    if (!created.ok) { console.error(`[backfill] ${doc.title}: ${created.error}`); continue }
    doc.status = 'published'; doc.docUrl = created.url; doc.docToken = created.token ?? ''; doc.updatedAt = new Date().toISOString()
    indexData.docs[doc.hash] = doc
    await atomicWriteJson(join(DATA_DIR, 'docs', 'index.json'), indexData, { mode: 0o600 })
    const request = await enqueueRequest(DATA_DIR, { kind: 'send-text', target: `workspace:${workspace.id}`, payload: { text: `[文档] ${doc.title}\n已补归档到飞书文档：${created.url}` } })
    done += 1
    console.log(`backfilled: ${doc.title} -> ${created.url} (notify ${request.id})`)
  }
  console.log(`backfilled ${done} document(s)`)
}

async function commandDocSmoke() {
  const selector = parsed._[1] !== undefined ? String(parsed._[1]) : (parsed.workspace !== undefined ? String(parsed.workspace) : '')
  const dryRun = parsed.dryRun === true || parsed.dryRun === 'true'
  const mapping = await readMapping()
  const entries = Object.entries(mapping.workspaces ?? {}).map(([id, entry]) => ({ id, name: entry.name ?? id, ...entry }))
  const workspace = selector !== ''
    ? entries.find(entry => entry.id === selector || entry.name === selector || entry.path === selector)
    : entries.find(entry => typeof entry.docFolderToken === 'string' && entry.docFolderToken !== '')
  if (workspace === undefined) {
    fail(selector !== ''
      ? `doc-smoke: workspace "${selector}" is not mapped`
      : 'doc-smoke: no mapped workspace with docFolderToken; run route/workspace set and persist a folder first, or pass <workspace>')
  }
  const folderToken = typeof workspace.docFolderToken === 'string' ? workspace.docFolderToken : ''
  if (folderToken === '') fail(`doc-smoke: workspace "${workspace.name}" has no docFolderToken; run route --create or workspace set --folder-token first`)
  const title = typeof parsed.title === 'string' && parsed.title.trim() !== '' ? parsed.title.trim() : `DSH lark-bridge doc-smoke ${new Date().toISOString()}`
  const content = `# doc-smoke\n\nCreated by \`dsh-feishu doc-smoke\` at ${new Date().toISOString()}.\n\nThis is a disposable smoke document that verifies the lark-cli native document creation chain; it is safe to delete.\n`
  if (dryRun) {
    // Exercise the real (or stub) lark-cli argument/JSON path without creating
    // a document and without touching credentials or outbox.
    const result = await runCliLark([
      'docs', '+create', '--as', 'user', '--doc-format', 'markdown',
      '--parent-token', folderToken, '--title', title, '--content', '-', '--dry-run', '--format', 'json',
    ], { stdin: content, timeoutMs: 60000 })
    if (!result.ok) fail(`doc-smoke dry-run failed: ${result.error ?? 'lark-cli docs +create --dry-run failed'}`)
    const summary = {
      ok: true, dryRun: true, larkCliCall: true, published: false,
      workspaceId: workspace.id, workspace: workspace.name, folderToken, title,
      note: 'lark-cli docs +create --dry-run succeeded; no document created and no outbox request queued',
    }
    if (JSON_OUT) printJson(summary)
    else console.log(`doc-smoke dry-run OK: workspace=${workspace.name} folder=${folderToken} title="${title}" (lark-cli docs +create --dry-run; no document created)`)
    return
  }
  const created = await createFeishuDoc({ title, content, folderToken })
  if (!created.ok) fail(`doc-smoke native creation failed: ${created.error ?? 'unknown error'}`)
  const request = await enqueueRequest(DATA_DIR, {
    kind: 'send-text',
    target: `workspace:${workspace.id}`,
    payload: { text: `[文档] ${title}\n已创建原生文档：${created.url}\n（doc-smoke 测试文档，可删除）` },
  })
  const summary = {
    ok: true, dryRun: false, larkCliCall: true, published: true,
    workspaceId: workspace.id, workspace: workspace.name, folderToken, title,
    docUrl: created.url, requestId: request.id,
  }
  if (JSON_OUT) printJson(summary)
  else {
    console.log(`doc-smoke OK: created "${title}" in workspace ${workspace.name}`)
    console.log(`doc: ${created.url}`)
    console.log(`outbox notification queued: ${request.id}`)
  }
}

async function commandHealth() {
  const cli = resolveCliPath({ config: {}, env: process.env })
  const dataDirExists = await pathExists(DATA_DIR)
  const result = { ok: true, dshHome: DSH_HOME, dataDir: DATA_DIR, dataDirExists, node: process.versions.node, larkCli: { configured: typeof cli.path === 'string', source: cli.source, attempts: cli.attempts }, pendingOps: join(DATA_DIR, 'pending-ops') }
  if (JSON_OUT) printJson(result)
  else {
    console.log(`dsh-feishu health: node=${result.node} dataDir=${result.dataDir} (${dataDirExists ? 'exists' : 'not initialized'})`)
    console.log(`lark-cli: ${result.larkCli.configured ? `configured (${result.larkCli.source})` : 'unavailable'}`)
  }
}

async function commandMigrateCapture() {
  const dshHome = String(parsed.dshHome)
  const dataDir = parsed.dataDir !== undefined ? String(parsed.dataDir) : join(dshHome, 'lark-bridge')
  const profileDir = parsed.profileDir !== undefined ? String(parsed.profileDir) : (process.env.DSH_PROFILE_DIR ?? undefined)
  const overlayPaths = []
  const rawOverlay = parsed.overlay
  if (typeof rawOverlay === 'string') overlayPaths.push(rawOverlay)
  else if (Array.isArray(rawOverlay)) overlayPaths.push(...rawOverlay)
  const result = await captureMigrationInput({ dshHome, dataDir, profileDir, overlayPaths: overlayPaths.length > 0 ? overlayPaths : undefined, oldBundlePath: typeof parsed.oldBundle === 'string' ? parsed.oldBundle : undefined })
  const summary = { ok: true, inputDir: result.inputDir, capturedAt: result.meta.capturedAt, overrideUnknown: result.meta.overrideUnknown, copied: result.copied, missing: result.meta.missing }
  if (JSON_OUT) printJson(summary)
  else {
    console.log(`migration capture ready: ${result.inputDir}`)
    console.log(`copied: ${result.copied.join(', ') || '(none)'}`)
    if (result.meta.overrideUnknown) console.log('warning: some override layers could not be located (overrideUnknown=true)')
    console.log('下一步：移除旧 v0.5 link 并安装 0.6 包；新插件首次激活会消费 migration-input/。')
    console.log('提示：migration-input 含明文敏感数据（POSIX 0600/目录 0700；Windows 依赖 ACL），成功后自动删除。')
  }
}

function printHelp() {
  console.log(`dsh-feishu — Feishu/Lark bridge CLI (v0.6)

Usage: node <bundle>/bin/dsh-feishu.mjs <command> [options]
Requires Node.js matching engines.node (24.22.3+).

Commands:
  status [--json]                       Read-only diagnostics (redacted)
  webhook status [--json]               Binding webhook configured/effective status (no URL)
  workspaces [--json]                   List mapped workspaces (redacted)
  workspace set <name|path|id> [--chat-id ID] [--folder-token TOKEN] [--group-name NAME]
                                        Enqueue a non-secret mapping update (Host applies)
  route <group> [folder] [--create] [--keep-partial]
                                        Match/create group + Drive folder chain, enqueue binding
  init                                  Prepare pending-ops and enqueue init
  sync [--dry-run]                      Read-only lark-cli discovery of mapped groups/folders; enqueue updates
  doc-push <workspace> --title T (--file PATH|- | --content TEXT)
  doc-backfill [--limit N]              Retry pending native document creation
  doc-list [--json]
  doc-smoke [workspace] [--dry-run]     Real lark-cli document creation check (--dry-run previews)
  migrate-capture [--dsh-home DIR] [--data-dir DIR] [--profile-dir DIR] [--overlay PATH]
                                        Prepare v0.5 -> v0.6 capture (used by install.sh --migrate)
  health [--json]

Global options: --dsh-home DIR, --data-dir DIR, --json
Removed: webhook set --url/--secret, workspace set --webhook-url/--webhook-secret, route --webhook.
Webhook URL/secret are accepted only by the plugin settings panel (write-only credentials).`)
}

async function main() {
  switch (command) {
    case 'status': await commandStatus(); break
    case 'webhook':
      if (parsed._[1] === 'set') fail('webhook set has been removed: enter webhook URL/secret only in the plugin settings panel', 2)
      if (parsed._[1] === 'status' || parsed._[1] === undefined) await commandWebhookStatus()
      else fail('usage: dsh-feishu webhook status')
      break
    case 'workspaces': await commandWorkspaces(); break
    case 'workspace':
      if (parsed._[1] === 'set') await commandWorkspaceSet()
      else fail('usage: dsh-feishu workspace set <selector> ...')
      break
    case 'route': await commandRoute(); break
    case 'init': await commandInit(); break
    case 'sync': await commandSync(); break
    case 'doc-push': await commandDocPush(); break
    case 'doc-backfill': await commandDocBackfill(); break
    case 'doc-list': await commandDocList(); break
    case 'doc-smoke': await commandDocSmoke(); break
    case 'migrate-capture': await commandMigrateCapture(); break
    case 'health': await commandHealth(); break
    case 'help': case '--help': case '-h': printHelp(); break
    default: fail(`unknown command: ${command}`, 2)
  }
}

main().catch(error => {
  process.stderr.write(`dsh-feishu: ${redactText(error?.message ?? error)}\n`)
  process.exitCode = process.exitCode || 1
})
