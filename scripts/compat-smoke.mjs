#!/usr/bin/env node
/**
 * L1 compatibility smoke: install the plugin tarball into a fresh DSH web
 * profile, boot the real DSH Host, and verify the plugin actually ran.
 *
 * This script never touches the user's DSH_HOME. It uses a temporary home,
 * mock/no Feishu credentials, and redacts the DSH web token from logs.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { redactText } from '../util.js'
import { renderReportMarkdown } from './compat-lib.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const has = name => args.includes(name)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const dshBin = resolve(option('--dsh-bin', ''))
const tarball = resolve(option('--plugin-tarball', ''))
if (option('--dsh-bin', '') === '' || option('--plugin-tarball', '') === '') {
  console.error('usage: node scripts/compat-smoke.mjs --dsh-bin <dsh/lib/bin.js> --plugin-tarball <tgz> [--dsh-version <v>] [--channel <channel>] [--report <json>] [--markdown <md>] [--keep]')
  process.exit(2)
}
const profile = option('--profile', 'compat')
const reportPath = option('--report', '')
const markdownPath = option('--markdown', '')
const keep = has('--keep')
const timeoutMs = Number(option('--timeout-ms', '120000'))
const installTimeoutMs = Number(option('--install-timeout-ms', '300000'))
const startedAt = new Date().toISOString()
const startMs = Date.now()
const checks = []
let root
let child
let webLogs = { stdout: '', stderr: '' }

function check(name, ok, detail = '') {
  checks.push({ name, ok: ok === true, detail: redactText(detail) })
  if (ok !== true) throw new Error(`${name}: ${detail}`)
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function tail(text, limit = 4000) {
  const value = redactText(text)
  return value.length <= limit ? value : value.slice(-limit)
}

function runNode(commandArgs, options = {}) {
  return spawnSync(process.execPath, commandArgs, {
    cwd: options.cwd ?? process.cwd(),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...(options.env ?? {}) },
    encoding: 'utf8',
    timeout: options.timeout ?? timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  })
}

function runDsh(commandArgs, options = {}) {
  return runNode([dshBin, ...commandArgs], options)
}

function assertRun(result, label) {
  if (result.error) throw new Error(`${label}: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`${label} exited ${result.status}: ${tail(`${result.stderr ?? ''}\n${result.stdout ?? ''}`)}`)
  }
  return result
}

async function waitForUrl(timeout) {
  return await new Promise((resolvePromise, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error(`DSH web did not print a URL within ${timeout} ms`)), timeout)
    const inspect = () => {
      const match = /dsh web:\s*(https?:\/\/\S+)/.exec(webLogs.stdout)
      if (match) finish(resolvePromise, match[1])
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', chunk => { webLogs.stdout += chunk; inspect() })
    child.stderr?.on('data', chunk => { webLogs.stderr += chunk })
    child.once('error', error => finish(reject, error))
    child.once('exit', (code, signal) => {
      finish(reject, new Error(`DSH web exited before printing a URL (code=${code}, signal=${signal}): ${tail(webLogs.stderr)}`))
    })
  })
}

async function fetchPage(url) {
  const first = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
  if (first.status < 300 || first.status >= 400) {
    return { status: first.status, body: await first.text() }
  }
  const location = new URL(first.headers.get('location') ?? '/', url).toString()
  const setCookies = typeof first.headers.getSetCookie === 'function'
    ? first.headers.getSetCookie()
    : [first.headers.get('set-cookie')].filter(Boolean)
  const cookie = setCookies.map(value => value.split(';')[0]).join('; ')
  const second = await fetch(location, {
    headers: cookie === '' ? {} : { cookie },
    signal: AbortSignal.timeout(10_000),
  })
  return { status: second.status, body: await second.text() }
}

async function fetchWithRetry(url, timeout) {
  const deadline = Date.now() + timeout
  let lastError
  while (Date.now() < deadline) {
    try {
      const page = await fetchPage(url)
      if (page.status === 200) return page
      lastError = new Error(`HTTP ${page.status}`)
    } catch (error) {
      lastError = error
    }
    await sleep(500)
  }
  throw new Error(`DSH web UI did not respond: ${lastError?.message ?? 'timeout'}`)
}

async function waitForFile(path, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await sleep(250)
  }
  return false
}

async function stopChild() {
  if (child === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } else {
    try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
  }
  await Promise.race([once(child, 'exit'), sleep(3000)])
  if (child.exitCode === null) {
    try { child.kill('SIGKILL') } catch {}
  }
}

let report
let dshVersion = option('--dsh-version', 'unknown')
let pluginVersion = option('--plugin-version', 'unknown')
try {
  const dshPackage = readJson(join(dirname(dshBin), '..', 'package.json'))
  if (dshPackage.name !== '@deepseek-ai/dsh') throw new Error(`unexpected DSH package at ${dshBin}: ${dshPackage.name}`)
  dshVersion = option('--dsh-version', dshPackage.version)
  pluginVersion = option('--plugin-version', readJson(resolve('package.json')).version)
  const channel = option('--channel', 'next')
  const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : undefined

  root = await mkdtemp(join(tmpdir(), 'dsh-lark-compat-'))
  const dshHome = join(root, 'home')
  const env = {
    DSH_HOME: dshHome,
    DSH_PROFILE: profile,
    DSH_INSTALL_DIR: dirname(dirname(dshBin)),
  }

  const init = assertRun(runDsh(['--profile', profile, '--from-default-profile', 'web', '--dump-config'], { env }), 'initialize web profile')
  check('profile-init', init.status === 0, 'fresh web profile initialized')

  const install = assertRun(runDsh(['plugin', '--profile', profile, 'add', tarball], { env, timeout: installTimeoutMs }), 'install plugin tarball')
  check('plugin-install', install.status === 0, 'plugin tarball installed into isolated profile')

  const composed = assertRun(runDsh(['--profile', profile, '--dump-config'], { env }), 'dump composed config')
  const hasRow = /id:\s*lark-bridge\b/.test(composed.stdout) && /name:\s*dsh-lark-bridge\b/.test(composed.stdout)
  check('plugin-row', hasRow, 'lark-bridge row present in composed config')

  child = spawn(process.execPath, [dshBin, '--profile', profile, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
  const url = await waitForUrl(timeoutMs)
  check('host-boot', true, 'DSH web printed a local URL')

  const page = await fetchWithRetry(url, 30_000)
  check('web-ui', page.status === 200 && page.body.length > 500, `HTTP ${page.status}, ${page.body.length} bytes`)

  const configPath = join(dshHome, 'lark-bridge', 'config.json')
  const configReady = await waitForFile(configPath, 15_000)
  check('plugin-data-dir', configReady, 'lark-bridge/config.json created by the running plugin')
  const pluginConfig = readJson(configPath)
  check('plugin-config', pluginConfig.version === 1, 'fresh plugin config is valid')

  const cliPath = join(dshHome, 'profiles', profile, 'node_modules', 'dsh-lark-bridge', 'bin', 'dsh-feishu.mjs')
  const cli = assertRun(runNode([cliPath, 'status', '--json'], { env }), 'dsh-feishu status --json')
  const status = JSON.parse(cli.stdout)
  check('cli-status', typeof status.dataDir === 'string' && status.dataDir.endsWith('lark-bridge'), 'dsh-feishu status --json returned bridge dataDir')

  report = {
    ok: true,
    level: 'L1',
    channel,
    dshVersion,
    pluginVersion,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startMs,
    ...(runUrl === undefined ? {} : { runUrl }),
    checks,
  }
} catch (error) {
  report = {
    ok: false,
    level: 'L1',
    channel: option('--channel', 'next'),
    dshVersion,
    pluginVersion,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startMs,
    error: redactText(error?.message ?? String(error)),
    checks,
    logs: { stdout: tail(webLogs.stdout), stderr: tail(webLogs.stderr) },
  }
} finally {
  await stopChild()
  if (root !== undefined && !keep) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  }
}

if (reportPath !== '') await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
if (markdownPath !== '') await writeFile(markdownPath, renderReportMarkdown(report), 'utf8')
console.log(JSON.stringify(report, null, 2))
if (report.ok !== true) process.exit(1)
