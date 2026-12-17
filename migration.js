/**
 * Migration v0.5 -> v0.6 (docs/design/COMPLIANCE-DESIGN.md §5.4/§6.2).
 *
 * The capture step runs before the old bundle is removed. The runtime phase
 * runs on Host activation, persists per-key state, and removes plaintext from
 * workspaces.json and Config.channels[]. It never touches credentials through
 * CLI and never reports completion when a security-key write could not be
 * verified.
 */
import { copyFile, readdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  atomicWriteJson,
  credentialKeyFor,
  ensureDir,
  pathExists,
  readJsonFile,
  safeJson,
  truncate,
} from './util.js'

const TRACKED = ['inboundMode', 'allowedSenderIds', 'allowPromptInjection', 'includeFinalAnswer', 'answerApprovals', 'channels', 'workspaces']
const SECURITY_KEYS = ['allowPromptInjection', 'includeFinalAnswer', 'answerApprovals']
const MIGRATION_INPUT_MARKER = 'migration-input'

export function migrationPaths(dataDir) {
  return {
    input: join(dataDir, MIGRATION_INPUT_MARKER),
    state: join(dataDir, 'migration.json'),
  }
}

export function defaultMigrationState() {
  return {
    version: 1,
    phase: 'pending',
    capturedAt: 0,
    captureMissing: false,
    overrideUnknown: false,
    channelCredentials: {},
    keys: Object.fromEntries(TRACKED.map(key => [key, 'todo'])),
    residualPlaintext: [],
    completedAt: null,
    writerActivationId: null,
    writerEpoch: 0,
  }
}

export async function readMigrationState(dataDir) {
  const raw = await readJsonFile(migrationPaths(dataDir).state, undefined)
  const base = defaultMigrationState()
  if (raw === null || typeof raw !== 'object') return base
  return {
    ...base,
    ...raw,
    keys: { ...base.keys, ...(raw.keys ?? {}) },
    channelCredentials: { ...(raw.channelCredentials ?? {}) },
    residualPlaintext: Array.isArray(raw.residualPlaintext) ? raw.residualPlaintext : [],
  }
}

export async function writeMigrationState(dataDir, state) {
  const target = migrationPaths(dataDir).state
  await ensureDir(dataDir, 0o700)
  await atomicWriteJson(target, state, { mode: 0o600 })
  return state
}

/** Minimal row extraction for a patch list; used only for migration capture. */
export function extractRowSnippet(text, id) {
  const lines = String(text ?? '').split(/\r?\n/)
  const idPattern = new RegExp(`^\\s*(?:-\\s*)?id:\\s*['"]?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*$`)
  let index = lines.findIndex(line => idPattern.test(line) || new RegExp(`^-\\s+id:\\s*['"]?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*$`).test(line))
  if (index < 0) {
    index = lines.findIndex(line => new RegExp(`^\\s*-\\s+id:\\s*['"]?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*$`).test(line))
  }
  if (index < 0) return ''
  let start = index
  while (start > 0 && !/^\s*-\s+/.test(lines[start])) start--
  // If the id line itself starts the row (`- id: ...`), keep start at it.
  if (/^\s*-\s+/.test(lines[index])) start = index
  let indent = (lines[start].match(/^\s*/) ?? [''])[0].length
  let end = start + 1
  for (; end < lines.length; end++) {
    const line = lines[end]
    if (line.trim() === '') continue
    const lineIndent = (line.match(/^\s*/) ?? [''])[0].length
    if (lineIndent <= indent && /^\s*-\s+/.test(line)) break
  }
  return lines.slice(start, end).join('\n')
}

/**
 * Parse a minimal YAML patch subset used by legacy rendered patches:
 * scalar values, inline JSON arrays/objects, simple block lists.
 * Returns a flat map of the `lark-bridge` row config keys.
 */
export function parsePatchKeys(text, id = 'lark-bridge') {
  const snippet = extractRowSnippet(text, id)
  if (snippet === '') return {}
  const lines = snippet.split(/\r?\n/)
  const config = {}
  const configIndex = lines.findIndex(line => /^\s*config:\s*$/.test(line))
  if (configIndex < 0) return config
  const configIndent = (lines[configIndex].match(/^\s*/) ?? [''])[0].length
  let currentKey
  let i = configIndex + 1
  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '' || line.trim().startsWith('#')) { i++; continue }
    const indent = (line.match(/^\s*/) ?? [''])[0].length
    if (indent <= configIndent) break
    const entry = /^(\s*)([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line)
    if (entry !== null) {
      const [, , key, rawValue] = entry
      currentKey = key
      if (rawValue === '' || rawValue.startsWith('#')) {
        config[key] = []
      } else {
        config[key] = parseScalar(rawValue)
      }
      i++
      continue
    }
    const listItem = /^(\s*)-\s*(.*)$/.exec(line)
    if (listItem !== null && currentKey !== undefined && Array.isArray(config[currentKey])) {
      const itemIndent = listItem[1].length
      const value = listItem[2].trim()
      const mapStart = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(value)
      if (mapStart !== null) {
        const object = {}
        let lastField
        const readField = (key, raw) => {
          lastField = key
          if (raw === '' || raw.startsWith('#')) object[key] = []
          else object[key] = parseScalar(raw)
        }
        readField(mapStart[1], mapStart[2])
        i++
        while (i < lines.length) {
          const nested = lines[i]
          if (nested.trim() === '' || nested.trim().startsWith('#')) { i++; continue }
          const nestedIndent = (nested.match(/^\s*/) ?? [''])[0].length
          if (nestedIndent <= itemIndent) break
          const nestedEntry = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(nested.trim())
          if (nestedEntry !== null) {
            readField(nestedEntry[1], nestedEntry[2])
            i++
            continue
          }
          // Nested block list under an object field (e.g. cwdPrefixes:).
          const nestedItem = /^\s*-\s*(.*)$/.exec(nested)
          if (nestedItem !== null && lastField !== undefined && Array.isArray(object[lastField])) {
            object[lastField].push(parseScalar(nestedItem[1].trim()))
          }
          i++
        }
        config[currentKey].push(object)
        continue
      }
      if (value.startsWith('{') || value.startsWith('[')) {
        const parsed = parseLooseValue(value)
        config[currentKey].push(parsed ?? value)
      } else config[currentKey].push(parseScalar(value))
      i++
      continue
    }
    i++
  }
  return config
}

function parseLooseValue(raw) {
  const value = String(raw).trim()
  try { return JSON.parse(value) } catch {}
  // single-quoted YAML scalar
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'")
  // double-quoted YAML scalar
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null' || value === '~') return null
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

function parseScalar(raw) {
  const value = String(raw).trim()
  if (value.startsWith('[') || value.startsWith('{')) return parseLooseValue(value)
  return parseLooseValue(value)
}

/**
 * Capture legacy bundle data before the old link is removed.
 * The destination is migration-input/ under the bridge dataDir.
 */
export async function captureMigrationInput(options) {
  const dshHome = options.dshHome
  const dataDir = options.dataDir ?? join(dshHome, 'lark-bridge')
  const profileDir = options.profileDir
  const oldBundle = options.oldBundlePath ?? join(dataDir, 'bundle')
  const inputDir = migrationPaths(dataDir).input
  await ensureDir(inputDir, 0o700)
  const meta = { capturedAt: Date.now(), oldBundlePath: oldBundle, oldVersion: '', overrideUnknown: false, missing: [] }
  const copied = []
  const copyIfExists = async (source, name) => {
    try {
      if (!(await pathExists(source))) { meta.missing.push(name); return false }
      await copyFile(source, join(inputDir, name))
      copied.push(name)
      return true
    } catch (error) {
      meta.missing.push(`${name}:${error?.code ?? 'copy-failed'}`)
      return false
    }
  }
  const bundlePatch = join(oldBundle, 'cordis.patch.yml')
  await copyIfExists(bundlePatch, 'bundle-patch.yml')
  // profile/home/overlay rows
  let overrideUnknown = false
  if (typeof profileDir === 'string' && profileDir !== '') {
    const profilePatch = join(profileDir, 'cordis.patch.yml')
    try {
      const text = await readFile(profilePatch, 'utf8')
      const row = extractRowSnippet(text, 'lark-bridge')
      if (row !== '') {
        const { writeFile } = await import('node:fs/promises')
        await writeFile(join(inputDir, 'profile-patch.yml'), `${row}\n`, { mode: 0o600 })
        copied.push('profile-patch.yml')
      }
    } catch { meta.missing.push('profile-patch.yml') }
  } else {
    overrideUnknown = true
  }
  const homePatch = join(dshHome, 'cordis.patch.yml')
  try {
    const text = await readFile(homePatch, 'utf8')
    const row = extractRowSnippet(text, 'lark-bridge')
    if (row !== '') {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(join(inputDir, 'home-patch.yml'), `${row}\n`, { mode: 0o600 })
      copied.push('home-patch.yml')
    }
  } catch { /* optional */ }
  const overlays = []
  for (const overlayPath of options.overlayPaths ?? []) {
    try {
      const text = await readFile(overlayPath, 'utf8')
      const row = extractRowSnippet(text, 'lark-bridge')
      if (row !== '') overlays.push({ path: overlayPath, row })
    } catch { overrideUnknown = true }
  }
  if (overlays.length > 0) {
    await atomicWriteJson(join(inputDir, 'overlays.json'), overlays, { mode: 0o600 })
    copied.push('overlays.json')
  }
  if (options.overlayPaths === undefined) overrideUnknown = true
  for (const [sourceName, destName] of [
    [join(dataDir, 'workspaces.json'), 'workspaces.json'],
    [join(dataDir, 'config.json'), 'config.json'],
    [join(dataDir, 'quota.json'), 'quota.json'],
    [join(dataDir, 'state.json'), 'state.json'],
  ]) await copyIfExists(sourceName, destName)
  try {
    const info = await stat(join(oldBundle, 'package.json'))
    meta.oldVersion = 'unknown'
    void info
  } catch {}
  meta.overrideUnknown = overrideUnknown
  await atomicWriteJson(join(inputDir, 'meta.json'), meta, { mode: 0o600 })
  return { inputDir, meta, copied }
}

/** Read captured layer values for the tracked keys, highest priority first. */
export async function readCapturedLayers(dataDir) {
  const inputDir = migrationPaths(dataDir).input
  const layers = []
  try {
    const overlays = await readJsonFile(join(inputDir, 'overlays.json'), [])
    for (const item of Array.isArray(overlays) ? overlays : []) {
      if (typeof item?.row === 'string') layers.push({ name: 'overlay', values: parsePatchKeys(item.row) })
    }
  } catch {}
  for (const [file, name] of [['home-patch.yml', 'home'], ['profile-patch.yml', 'profile'], ['bundle-patch.yml', 'bundle']]) {
    try {
      const text = await readFile(join(inputDir, file), 'utf8')
      layers.push({ name, values: parsePatchKeys(text) })
    } catch {}
  }
  return layers
}

export async function isMigrationInputPresent(dataDir) {
  return pathExists(migrationPaths(dataDir).input)
}

export async function removeMigrationInput(dataDir) {
  await rm(migrationPaths(dataDir).input, { recursive: true, force: true }).catch(() => {})
}

/** Write a credentials grant unless a record already exists at the key. */
export async function ensureGrant(credentials, key, payload) {
  if (credentials === undefined || credentials === null) return { ok: false, code: 'no-credentials-service' }
  try {
    const existing = await credentials.describeRecord(key)
    if (existing?.configured === true) {
      const record = await credentials.readRecord(key)
      if (record?.kind === 'grant' && record.payload?.url === payload.url && (record.payload?.secret ?? '') === (payload.secret ?? '')) {
        return { ok: true, existing: true }
      }
      // Never overwrite an existing credential silently.
      return { ok: true, existing: true, conflict: false }
    }
    await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload }))
    return { ok: true, existing: false }
  } catch (error) {
    return { ok: false, code: error?.code ?? 'credential-write-failed', message: truncate(error?.message ?? String(error), 160) }
  }
}

/**
 * Migrate workspaces.json plaintext webhook fields to credentials.
 * Preserves EVERY other field of each workspace entry and the mapping top level.
 */
export async function migrateWorkspaceMapping({ dataDir, credentials, now = Date.now() }) {
  const path = join(dataDir, 'workspaces.json')
  const mapping = await readJsonFile(path, undefined)
  const result = { migrated: false, credentialsWritten: 0, workspaces: 0, residual: [], conflict: false, error: undefined }
  if (mapping === null || typeof mapping !== 'object' || mapping.workspaces === null || typeof mapping.workspaces !== 'object') return result
  for (const [workspaceId, entry] of Object.entries(mapping.workspaces)) {
    if (entry === null || typeof entry !== 'object') continue
    result.workspaces += 1
    const url = typeof entry.webhookUrl === 'string' ? entry.webhookUrl : ''
    const secret = typeof entry.webhookSecret === 'string' ? entry.webhookSecret : ''
    const key = credentialKeyFor('workspace', workspaceId)
    if (entry.webhookCredentialKey !== undefined && entry.webhookCredentialKey !== key) {
      result.conflict = true
      result.error = `workspace ${workspaceId} has non-canonical webhookCredentialKey`
    }
    if (url !== '') {
      const write = await ensureGrant(credentials, key, { url, ...(secret !== '' ? { secret } : {}) })
      if (!write.ok) {
        result.error = write.code ?? 'credential-write-failed'
        return result
      }
      if (write.existing === false) result.credentialsWritten += 1
      result.migrated = true
    }
    // Even without plaintext, canonicalize the key reference if the record exists.
    if (entry.webhookCredentialKey !== undefined || url !== '') entry.webhookCredentialKey = key
    if (url !== '' || secret !== '') {
      delete entry.webhookUrl
      delete entry.webhookSecret
      entry.updatedAt = new Date(now).toISOString()
      result.migrated = true
    }
  }
  if (result.migrated && result.error === undefined) {
    await atomicWriteJson(path, mapping, { mode: 0o600 })
    // Re-read and confirm plaintext is gone.
    const check = await readJsonFile(path, {})
    const remaining = JSON.stringify(check ?? {})
    if (remaining.includes('webhookUrl') || remaining.includes('webhookSecret')) {
      result.error = 'workspaces-plaintext-still-present'
    }
  }
  return result
}

/**
 * Build the migrated channels array and write channel credentials.
 * Returns { channels, channelCredentials, migrated, credentialsWritten, error }.
 */
export async function migrateChannels({ channels, credentials }) {
  const result = { channels: [], channelCredentials: {}, migrated: false, credentialsWritten: 0, error: undefined, duplicates: 0 }
  if (!Array.isArray(channels)) return result
  const seen = new Set()
  for (const entry of channels) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.chatId !== 'string' || entry.chatId === '') continue
    if (seen.has(entry.chatId)) { result.duplicates += 1; continue }
    seen.add(entry.chatId)
    const key = credentialKeyFor('channel', entry.chatId)
    const url = typeof entry.webhookUrl === 'string' ? entry.webhookUrl : ''
    const secret = typeof entry.webhookSecret === 'string' ? entry.webhookSecret : ''
    if (url !== '') {
      const write = await ensureGrant(credentials, key, { url, ...(secret !== '' ? { secret } : {}) })
      if (!write.ok) { result.error = write.code ?? 'credential-write-failed'; return result }
      if (write.existing === false) result.credentialsWritten += 1
    }
    const next = {
      chatId: entry.chatId,
      name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : 'channel',
      cwdPrefixes: Array.isArray(entry.cwdPrefixes) ? entry.cwdPrefixes.filter(p => typeof p === 'string' && p !== '') : [],
      ...(typeof entry.groupName === 'string' && entry.groupName !== '' ? { groupName: entry.groupName } : {}),
      ...(typeof entry.workspaceId === 'string' && entry.workspaceId !== '' ? { workspaceId: entry.workspaceId } : {}),
      credentialKey: key,
    }
    if (url !== '' || secret !== '') result.migrated = true
    result.channels.push(next)
    result.channelCredentials[entry.chatId] = key
  }
  // Even if no plaintext existed, ensure canonical arrays are available when channels existed.
  if (result.channels.length > 0 && result.migrated === false) result.migrated = true
  return result
}

/** Scan dataDir for legacy plaintext backup files; returns paths only. */
export async function findResidualPlaintext(dataDir) {
  const result = []
  try {
    const names = await readdir(dataDir)
    for (const name of names) {
      if (/\.bak(?:[.-]|$)/i.test(name) || /\.backup/i.test(name) || /^workspaces\.json\.\d+/.test(name)) {
        result.push(join(dataDir, name))
      }
    }
  } catch {}
  return result
}

/** Extract desired explicit values from captured layers (highest first). */
export function chooseCapturedValue(layers, key) {
  for (const layer of layers ?? []) {
    const values = layer?.values ?? {}
    if (Object.prototype.hasOwnProperty.call(values, key)) return { found: true, value: values[key], layer: layer.name }
  }
  return { found: false }
}

/**
 * Compute target values and next config for migration. Pure over inputs; used
 * by runtime worker and tests.
 */
export function computeMigrationTargets({ currentConfig, layers, migratedChannels, captureMissing }) {
  const inbound = chooseCapturedValue(layers, 'inboundMode')
  const allow = chooseCapturedValue(layers, 'allowedSenderIds')
  const channelsCap = chooseCapturedValue(layers, 'channels')
  const inboundModeRaw = inbound.found ? inbound.value : currentConfig.inboundMode
  const allowedRaw = allow.found ? allow.value : currentConfig.allowedSenderIds
  let inboundMode = inboundModeRaw === 'all' ? 'all' : 'mentions'
  let allowedSenderIds = Array.isArray(allowedRaw) ? allowedRaw.filter(x => typeof x === 'string' && x !== '') : []
  let allowPromptInjection = allowedSenderIds.length > 0
  const degraded = inboundMode === 'all' && allowedSenderIds.length === 0
  if (degraded) inboundMode = 'mentions'
  // The captured highest-explicit channels[] governs migration even when a
  // higher row replaces the effective config (row-level replacement). Only
  // when no captured layer mentions channels do we fall back to effective.
  const capturedChannels = channelsCap.found && Array.isArray(channelsCap.value) ? channelsCap.value : undefined
  const channels = migratedChannels !== undefined
    ? migratedChannels
    : (capturedChannels ?? (Array.isArray(currentConfig.channels) ? currentConfig.channels : []))
  const next = {
    ...currentConfig,
    inboundMode,
    allowedSenderIds,
    allowPromptInjection,
    includeFinalAnswer: false,
    answerApprovals: false,
    channels,
  }
  return { desired: { inboundMode, allowedSenderIds, allowPromptInjection, includeFinalAnswer: false, answerApprovals: false, channels }, next, degraded }
}

/** Compare effective config against per-key targets and mark done/pending. */
export function verifyKeyStates(state, effective) {
  for (const key of TRACKED) {
    if (state.keys[key] === 'failed' || state.keys[key] === 'manual') continue
    if (key === 'channels') {
      const target = state._targets?.channels
      if (Array.isArray(effective.channels) && Array.isArray(target) && safeJson(stripChannelSecrets(effective.channels)) === safeJson(target)) state.keys.channels = 'done'
      else if (effective.channels !== undefined) state.keys.channels = state.keys.channels === 'done' ? 'pending' : (state.keys.channels === 'todo' ? 'todo' : 'pending')
      continue
    }
    if (key === 'workspaces') {
      if (state._targets?.workspacesDone === true) state.keys.workspaces = 'done'
      continue
    }
    const target = state._targets?.[key]
    if (target === undefined) continue
    if (safeJson(effective[key]) === safeJson(target)) state.keys[key] = 'done'
    else if (state.keys[key] !== 'todo') state.keys[key] = 'pending'
  }
}

export function stripChannelSecrets(channels) {
  if (!Array.isArray(channels)) return channels
  return channels.map(entry => {
    if (entry === null || typeof entry !== 'object') return entry
    const copy = { ...entry }
    delete copy.webhookUrl
    delete copy.webhookSecret
    return copy
  })
}

/** True when any security-relevant key is not yet verified done. */
export function securityWritePending(state) {
  return SECURITY_KEYS.some(key => state?.keys?.[key] !== doneState(key))
}

function doneState(key) { return 'done' }

/** Remove sensitive keys from a config clone before handing to configEditor. */
export function stripSecretsFromChannels(channels) {
  return stripChannelSecrets(channels)
}
