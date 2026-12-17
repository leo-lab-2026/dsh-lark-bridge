/**
 * lark-cli resolution and execution helpers. lark-cli is an external official
 * CLI; this plugin never bundles or installs a second copy.
 */
import { accessSync, constants, statSync } from 'node:fs'
import { createRequire as nodeCreateRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redactText, truncate } from './util.js'

export class CliPathError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CliPathError'
    this.code = code
  }
}

export function larkCliExecutableName(platform = process.platform) {
  return platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'
}

export function checkCliPath(candidate, platform = process.platform) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return { ok: false, code: 'empty', message: 'path is empty' }
  if (!isAbsolute(candidate)) return { ok: false, code: 'not-absolute', message: 'path must be absolute' }
  try {
    const info = statSync(candidate)
    if (!info.isFile()) return { ok: false, code: 'not-file', message: 'path is not a regular file' }
    if (platform !== 'win32') accessSync(candidate, constants.X_OK)
    return { ok: true }
  } catch (error) {
    return { ok: false, code: error?.code ?? 'not-accessible', message: 'file is missing or not executable' }
  }
}

/**
 * Resolve lark-cli: Config.cliPath > LARK_CLI_PATH > optional @larksuite/cli
 * package > fail-closed (never bare PATH lookup).
 * @returns {{path?: string, source: 'config'|'env'|'package'|'none', attempts: string[], error?: string, code?: string}}
 */
export function resolveCliPath({ config = {}, env = process.env, platform = process.platform, moduleUrl = import.meta.url } = {}) {
  const attempts = []
  const explicit = typeof config.cliPath === 'string' ? config.cliPath.trim() : ''
  if (explicit !== '') {
    const checked = checkCliPath(explicit, platform)
    attempts.push(`config:${explicit}:${checked.ok ? 'ok' : checked.code}`)
    if (!checked.ok) return { source: 'none', attempts, code: 'invalid-config-cliPath', error: `Config.cliPath is not a usable executable (${checked.code})` }
    return { path: explicit, source: 'config', attempts }
  }
  const envPath = typeof env.LARK_CLI_PATH === 'string' ? env.LARK_CLI_PATH.trim() : ''
  if (envPath !== '') {
    const checked = checkCliPath(envPath, platform)
    attempts.push(`env:${envPath}:${checked.ok ? 'ok' : checked.code}`)
    if (!checked.ok) return { source: 'none', attempts, code: 'invalid-env-LARK_CLI_PATH', error: `LARK_CLI_PATH is not a usable executable (${checked.code})` }
    return { path: envPath, source: 'env', attempts }
  }
  try {
    const require = nodeCreateRequire(moduleUrl)
    const manifest = require.resolve('@larksuite/cli/package.json')
    const executable = join(dirname(manifest), 'bin', larkCliExecutableName(platform))
    const checked = checkCliPath(executable, platform)
    attempts.push(`package:${executable}:${checked.ok ? 'ok' : checked.code}`)
    if (checked.ok) return { path: executable, source: 'package', attempts }
  } catch (error) {
    attempts.push(`package:${error?.code ?? 'resolve-failed'}`)
  }
  return {
    source: 'none',
    attempts,
    code: 'cli-unavailable',
    error: 'lark-cli is unavailable: configure Config.cliPath / LARK_CLI_PATH, or install the official Feishu plugin/@larksuite/cli and let its installer download the binary',
  }
}

function combineSignals(signal, timeoutMs) {
  const signals = []
  if (signal !== undefined) signals.push(signal)
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs))
  if (signals.length === 0) return undefined
  if (signals.length === 1) return signals[0]
  return AbortSignal.any(signals)
}

/**
 * Run one finite lark-cli command through ctx.subprocess. Returns structured
 * output; never includes secrets in logs/errors.
 */
export async function runLarkCommand({ subprocess, cliPath, args, cwd = homedir(), timeoutMs = 30000, signal, maxBytes = 1024 * 1024 }) {
  if (subprocess === undefined || subprocess === null || typeof subprocess.spawn !== 'function') {
    return { ok: false, code: 'subprocess-unavailable', stdout: '', stderr: '', exitCode: null }
  }
  if (typeof cliPath !== 'string' || cliPath === '') return { ok: false, code: 'cli-unavailable', stdout: '', stderr: '', exitCode: null }
  const combined = combineSignals(signal, timeoutMs)
  let handle
  try {
    handle = subprocess.spawn({
      argv: [cliPath, ...args.map(String)],
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes },
        stderr: { maxBytes: 64 * 1024 },
      },
      graceMs: 2000,
      signal: combined,
    })
  } catch (error) {
    return { ok: false, code: 'spawn-failed', message: truncate(error?.message ?? String(error), 200), stdout: '', stderr: '', exitCode: null }
  }
  let outcome
  try {
    outcome = await handle.done
  } catch (error) {
    try { handle.terminate() } catch {}
    try { await handle.waitForExit(AbortSignal.timeout(2000)) } catch {}
    return {
      ok: false,
      code: combined?.aborted ? (signal?.aborted ? 'aborted' : 'timeout') : 'spawn-failed',
      message: truncate(error?.message ?? String(error), 200),
      stdout: '',
      stderr: '',
      exitCode: null,
    }
  }
  const stdout = handle.collected?.stdout?.readFrom(0)?.text ?? ''
  const stderr = handle.collected?.stderr?.readFrom(0)?.text ?? ''
  try { handle.terminate() } catch {}
  try { await handle.waitForExit(AbortSignal.timeout(2000)) } catch {}
  const timedOut = combined?.aborted && signal?.aborted !== true
  const ok = outcome.exitCode === 0 && !timedOut
  return {
    ok,
    code: ok ? 'ok' : timedOut ? 'timeout' : `exit-${outcome.exitCode ?? outcome.signal ?? 'unknown'}`,
    exitCode: outcome.exitCode,
    signal: outcome.signal ?? null,
    stdout,
    stderr: redactText(truncate(stderr, 500)),
  }
}

/** Parse JSON from lark-cli stdout; tolerate leading/trailing whitespace only. */
export function parseLarkJson(stdout) {
  try {
    const value = JSON.parse(String(stdout ?? ''))
    return value !== null && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Long-running lark-cli event consumer with readiness tracking and bounded
 * exponential backoff. It never starts when consumeBotEvents=false.
 */
export class EventConsumer {
  constructor(options) {
    this.subprocess = options.subprocess
    this.cliPath = options.cliPath
    this.logger = options.logger
    this.onEvent = options.onEvent
    this.onStatus = options.onStatus
    this.cwd = options.cwd ?? homedir()
    this.restartMinMs = options.restartMinMs ?? 1000
    this.restartMaxMs = options.restartMaxMs ?? 30000
    this.scheduler = options.scheduler ?? {
      timeout(fn, ms) { const t = setTimeout(fn, ms); if (typeof t.unref === 'function') t.unref(); return () => clearTimeout(t) },
    }
    this.state = 'stopped'
    this.handle = undefined
    this.stopped = false
    this.timer = undefined
    this.delay = this.restartMinMs
    this.buffer = ''
  }

  #status(state, detail = '') {
    this.state = state
    try { this.onStatus?.(state, detail) } catch {}
    if (detail !== '') this.logger?.info?.(`[lark-bridge] event consumer ${state}: ${truncate(redactText(detail), 200)}`)
    else this.logger?.info?.(`[lark-bridge] event consumer ${state}`)
  }

  start() {
    if (this.stopped) return
    if (typeof this.subprocess?.spawn !== 'function' || typeof this.cliPath !== 'string' || this.cliPath === '') {
      this.#status('unavailable', 'lark-cli/subprocess unavailable')
      return
    }
    this.#status('starting')
    let handle
    try {
      handle = this.subprocess.spawn({
        argv: [this.cliPath, 'event', 'consume', 'im.message.receive_v1', '--as', 'bot'],
        cwd: this.cwd,
        stdio: {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: { maxBytes: 8192 },
        },
        graceMs: 2000,
      })
    } catch (error) {
      this.#status('failed', error?.message ?? String(error))
      this.#scheduleRestart()
      return
    }
    this.handle = handle
    this.buffer = ''
    // Keep stdin open: event consume exits on EOF.
    try { handle.stdin?.on?.('error', () => {}); handle.stdin?.write?.('') } catch {}
    let ready = false
    handle.stdout?.setEncoding?.('utf8')
    handle.stdout?.on?.('data', chunk => {
      this.buffer += String(chunk)
      let index
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim()
        this.buffer = this.buffer.slice(index + 1)
        if (line === '') continue
        if (/\[event\]\s*ready/i.test(line) || /"ready"\s*:\s*true/i.test(line)) {
          if (!ready) {
            ready = true
            this.delay = this.restartMinMs
            this.#status('ready')
          }
          continue
        }
        try {
          const payload = JSON.parse(line)
          if (!ready) {
            ready = true
            this.delay = this.restartMinMs
            this.#status('ready')
          }
          try { this.onEvent?.(payload) } catch (error) { this.logger?.warn?.(`[lark-bridge] event handler failed: ${truncate(redactText(error?.message ?? error), 200)}`) }
        } catch {
          this.logger?.warn?.(`[lark-bridge] event consumer emitted non-JSON line: ${truncate(redactText(line), 160)}`)
        }
      }
    })
    handle.done?.then(outcome => {
      if (this.handle === handle) this.handle = undefined
      if (this.stopped) return
      const detail = `code=${outcome?.exitCode ?? outcome?.signal ?? 'unknown'}`
      this.#status(ready ? 'exited' : 'failed', detail)
      this.#scheduleRestart()
    }, error => {
      if (this.handle === handle) this.handle = undefined
      if (this.stopped) return
      this.#status('failed', error?.message ?? String(error))
      this.#scheduleRestart()
    })
  }

  #scheduleRestart() {
    if (this.stopped || this.timer !== undefined) return
    const delay = this.delay
    this.delay = Math.min(this.delay * 2, this.restartMaxMs)
    this.timer = this.scheduler.timeout(() => {
      this.timer = undefined
      if (!this.stopped) this.start()
    }, delay)
  }

  async stop() {
    this.stopped = true
    if (typeof this.timer === 'function') {
      try { this.timer() } catch {}
      this.timer = undefined
    }
    const handle = this.handle
    this.handle = undefined
    if (handle !== undefined) {
      try { handle.terminate() } catch {}
      try { await handle.waitForExit(AbortSignal.timeout(3000)) } catch {}
    }
    this.#status('stopped')
  }
}

export function modulePathFromUrl(moduleUrl = import.meta.url) {
  return dirname(fileURLToPath(moduleUrl))
}
