/**
 * Shared utilities: canonical credential identifiers, redaction, atomic file IO,
 * request validation and small IDs. Pure Node builtins.
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const CREDENTIAL_SCOPE = 'lark-bridge'

/** Deterministic SHA-256 hex digest. */
export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

/**
 * Collision-resistant credential id for a workspace. Output matches the DSH
 * credential id segment grammar `^[a-z][a-z0-9-]*$`.
 */
export function webhookCredentialId(rawWorkspaceId) {
  return `webhook-h${sha256Hex(rawWorkspaceId).slice(0, 32)}`
}

/** Collision-resistant credential id for a legacy channel. */
export function channelCredentialId(chatId) {
  return `channel-h${sha256Hex(chatId).slice(0, 32)}`
}

/** Full `<scope>/<id>` credential key (validated at use time by credentials). */
export function credentialKeyFor(kind, rawId) {
  const id = kind === 'channel' ? channelCredentialId(rawId) : webhookCredentialId(rawId)
  return `${CREDENTIAL_SCOPE}/${id}`
}

/** Credential key for a BindingRef. */
export function credentialKeyForBinding(binding) {
  if (binding?.kind === 'channel') return credentialKeyFor('channel', binding.chatId)
  if (binding?.kind === 'workspace') return credentialKeyFor('workspace', binding.id)
  throw new TypeError('invalid BindingRef')
}

export function isCredentialKeyForScope(key) {
  return typeof key === 'string' && key.startsWith(`${CREDENTIAL_SCOPE}/`) && /^lark-bridge\/[a-z][a-z0-9-]*$/.test(key)
}

/** 6-hex session code with deterministic base; caller handles collisions. */
export function baseSessionCode(sessionId, salt = '') {
  return createHash('sha1').update(`${String(sessionId)}${salt}`).digest('hex').slice(0, 6)
}

/** RFC 9562-like UUIDv7 built from timestamp + random bits. */
export function uuidv7(now = Date.now()) {
  const ts = Math.max(0, Math.floor(Number(now) || 0)).toString(16).padStart(12, '0').slice(-12)
  const bytes = randomBytes(16)
  const variant = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${ts.slice(0, 8)}-${ts.slice(8, 12)}-7000-${((variant << 8) | bytes[9]).toString(16).padStart(4, '0')}-${hex.slice(20, 32)}`
}

export function isValidRequestId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

/** Target grammar from OUTBOX §1; the only colon is the kind delimiter. */
export function isValidTarget(value) {
  if (typeof value !== 'string') return false
  return /^(workspace|chat|doc|system):[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
}

export function parseTarget(target) {
  if (!isValidTarget(target)) return undefined
  const index = target.indexOf(':')
  return { kind: target.slice(0, index), id: target.slice(index + 1) }
}

const FORBIDDEN_KEY = /^(url|webhookurl|webhooksecret|secret|token|password|apikey|authorization|credential)$/i
function findForbiddenKey(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenKey(item, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) return key
    const found = findForbiddenKey(item, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Validate payload for an outbox request kind. Returns null when valid or an
 * error code string. Text payloads may include normal document links, but no
 * URL/secret-shaped fields are ever accepted anywhere.
 */
export function validateRequestPayload(kind, payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return 'invalid-payload'
  const bad = findForbiddenKey(payload)
  if (bad !== undefined) return `forbidden-field:${bad}`
  if (kind === 'send-text') {
    const keys = Object.keys(payload)
    if (keys.some(key => key !== 'text')) return 'unexpected-field'
    if (typeof payload.text !== 'string' || payload.text.trim() === '' || payload.text.length > 12000) return 'invalid-text'
    return null
  }
  if (kind === 'workspace-set') {
    const allowed = new Set(['id', 'name', 'path', 'chatId', 'groupName', 'docFolderToken', 'docsRootName', 'docsRootToken', 'status'])
    for (const [key, value] of Object.entries(payload)) {
      if (!allowed.has(key)) return `unexpected-field:${key}`
      if (typeof value !== 'string' || value.length > 2048) return `invalid-field:${key}`
      if (value.includes('://') || value.includes('webhook')) return `forbidden-value:${key}`
    }
    return null
  }
  if (kind === 'init' || kind === 'sync') {
    const keys = Object.keys(payload)
    if (keys.some(key => key !== 'dryRun' && key !== 'workspaces')) return 'unexpected-field'
    if (payload.dryRun !== undefined && typeof payload.dryRun !== 'boolean') return 'invalid-dryRun'
    if (payload.workspaces !== undefined) {
      if (!Array.isArray(payload.workspaces) || payload.workspaces.length > 1000) return 'invalid-workspaces'
      for (const entry of payload.workspaces) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return 'invalid-workspaces'
        const err = validateRequestPayload('workspace-set', entry)
        if (err !== null) return err
      }
    }
    return null
  }
  return 'unknown-kind'
}

/** Full request structural validation (CLI and Host). */
export function validateRequest(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) return 'invalid-request'
  if (request.version !== 1) return 'invalid-version'
  if (!isValidRequestId(request.id)) return 'invalid-id'
  if (!['send-text', 'workspace-set', 'init', 'sync'].includes(request.kind)) return 'invalid-kind'
  if (!isValidTarget(request.target)) return 'invalid-target'
  if (!Number.isFinite(request.createdAt) || !Number.isFinite(request.expiresAt)) return 'invalid-time'
  if (request.createdAt < 0 || request.expiresAt < request.createdAt || request.expiresAt - request.createdAt > 7 * 86400000) return 'invalid-time'
  const payloadError = validateRequestPayload(request.kind, request.payload)
  if (payloadError !== null) return payloadError
  return null
}

/** Replace known secrets and URL-shaped strings in text for logs/errors. */
export function redactText(value, knownSecrets = []) {
  let text = String(value ?? '')
  for (const secret of knownSecrets) {
    if (typeof secret === 'string' && secret.length >= 3) text = text.split(secret).join('[redacted]')
  }
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted]')
  text = text.replace(/\b(secret|token|sign|password|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
  return text
}

export function redactValue(value, knownSecrets = [], depth = 0) {
  if (depth > 8) return '[redacted-depth]'
  if (typeof value === 'string') return redactText(value, knownSecrets)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => redactValue(item, knownSecrets, depth + 1))
  const output = {}
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) output[key] = '[redacted]'
    else output[key] = redactValue(item, knownSecrets, depth + 1)
  }
  return output
}

export function safeJson(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return '{}'
  }
}

export function truncate(value, max = 200) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

export function sanitizeLabel(value) {
  return String(value ?? '')
    .replace(/[\/:*?"<>|\n\r\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

export function sanitizeFileName(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'document'
}

/** Recursively create a directory (mode is best-effort on Windows). */
export async function ensureDir(path, mode = 0o700) {
  await mkdir(path, { recursive: true, mode })
}

export async function pathExists(path) {
  try { await stat(path); return true } catch { return false }
}

export async function readJsonFile(path, fallback = undefined) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

/** Atomic write: unique temp file in same directory, then rename. */
export async function atomicWriteFile(path, data, { mode = 0o600 } = {}) {
  await ensureDir(dirname(path), 0o700)
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  let handle
  try {
    handle = await open(temp, 'wx', mode)
    await handle.writeFile(data, 'utf8')
    await handle.sync().catch(() => {})
    await handle.close()
    handle = undefined
    await rename(temp, path)
    if (process.platform !== 'win32') await chmod(path, mode).catch(() => {})
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export async function atomicWriteJson(path, value, options = {}) {
  await atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`, options)
}

/** Exclusive atomic publication: write complete temp file, link to target (EEXIST if taken), then unlink temp. */
export async function publishNewFile(path, data, { mode = 0o600 } = {}) {
  await ensureDir(dirname(path), 0o700)
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  await writeFile(temp, data, { mode, flag: 'wx' })
  try {
    const { link } = await import('node:fs/promises')
    await link(temp, path)
    return true
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    // Filesystems without hard links: fall back to exclusive create of the full content.
    try {
      await writeFile(path, data, { mode, flag: 'wx' })
      return true
    } catch (fallbackError) {
      if (fallbackError?.code === 'EEXIST') return false
      throw fallbackError
    }
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/** Parse Allowlist entries; empty / non-array => []. */
export function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
}

/** True when `cwd` is equal to or inside `prefix` (directory boundary aware). */
export function cwdMatchesPrefix(cwd, prefix) {
  if (typeof cwd !== 'string' || cwd === '' || typeof prefix !== 'string' || prefix === '') return false
  const normalizedPrefix = prefix.replace(/[\\/]+$/, '')
  if (normalizedPrefix === '') return false
  if (cwd === normalizedPrefix) return true
  return cwd.startsWith(`${normalizedPrefix}/`) || cwd.startsWith(`${normalizedPrefix}\\`)
}

/** Longest matching prefix length (0 when none). */
export function longestPrefixMatch(cwd, prefixes) {
  let best = 0
  for (const prefix of prefixes ?? []) {
    if (cwdMatchesPrefix(cwd, prefix)) best = Math.max(best, prefix.replace(/[\\/]+$/, '').length)
  }
  return best
}

export function normalizePath(path) {
  return String(path ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
}

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString()
}

export function tempDirFor(prefix = 'lark-bridge-test-') {
  return join(process.env.TMPDIR || process.env.TEMP || '/tmp', `${prefix}${process.pid}-${randomBytes(4).toString('hex')}`)
}
