#!/usr/bin/env node
/**
 * Single source of truth for packed-file assertions (pure-JS, no build).
 * Usage: node scripts/check-pack.mjs <dsh-lark-bridge-version.tgz>
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

const tarball = process.argv[2]
if (tarball === undefined || tarball === '') {
  console.error('usage: node scripts/check-pack.mjs <tarball.tgz>')
  process.exit(2)
}
const list = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
if (list.status !== 0) {
  console.error('check-pack: failed to list tarball with tar:', list.stderr || list.error?.message)
  process.exit(1)
}
const entries = list.stdout.split(/\r?\n/).filter(Boolean)
const files = entries.filter(entry => !entry.endsWith('/'))
const fileSet = new Set(files)

const REQUIRED = [
  'package/package.json',
  'package/index.js',
  'package/client.js',
  'package/config.js',
  'package/util.js',
  'package/lark.js',
  'package/bridge.js',
  'package/outbox.js',
  'package/migration.js',
  'package/panel.js',
  'package/notify/engine.js',
  'package/notify/delivery.js',
  'package/notify/render.js',
  'package/notify/templates.js',
  'package/cordis.patch.yml',
  'package/locale/en.json',
  'package/locale/zh.json',
  'package/icon.svg',
  'package/bin/dsh-feishu.mjs',
  'package/skills/dsh-lark-bridge/SKILL.md',
  'package/README.md',
  'package/CHANGELOG.md',
  'package/INSTALL-WITH-AI.md',
  'package/USER-MANUAL.md',
  'package/LICENSE',
]
const FORBIDDEN_PREFIXES = [
  'package/docs/', 'package/tests/', 'package/scripts/', 'package/src/', 'package/legacy-v0.5/',
  'package/node_modules/', 'package/.github/', 'package/.git/', 'package/lib/',
]
const FORBIDDEN_EXACT = ['package/install.sh', 'package/tsconfig.json', 'package/vitest.config.ts', 'package/pnpm-lock.yaml', 'package/package-lock.json']

const problems = []
for (const file of REQUIRED) if (!fileSet.has(file)) problems.push(`missing required file: ${file}`)
for (const file of files) {
  if (FORBIDDEN_PREFIXES.some(prefix => file.startsWith(prefix))) problems.push(`forbidden path in tarball: ${file}`)
  if (FORBIDDEN_EXACT.includes(file)) problems.push(`forbidden file in tarball: ${file}`)
  if (file.includes('\\') || file.includes('..')) problems.push(`unsafe tar path: ${file}`)
}

function extractText(name) {
  const result = spawnSync('tar', ['-xOzf', tarball, name], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  if (result.status !== 0) {
    problems.push(`cannot read ${name} from tarball`)
    return ''
  }
  return result.stdout
}
const pkgText = extractText('package/package.json')
let pkg
try { pkg = JSON.parse(pkgText) } catch { problems.push('package/package.json is not valid JSON') }
if (pkg !== undefined) {
  if (pkg.name !== 'dsh-lark-bridge') problems.push('unexpected package name')
  if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(pkg.version)) problems.push('invalid package version')
  if (pkg.private === true) problems.push('package must not be private')
  if (pkg.type !== 'module') problems.push('package must be ESM')
  if (pkg.engines?.dsh !== '^0.3.0-rc.3 || ^0.4.0-rc.1') problems.push(`unexpected engines.dsh: ${JSON.stringify(pkg.engines?.dsh)}`)
  if (pkg.engines?.node !== '^24.22.3 || >=26.13.1') problems.push(`unexpected engines.node: ${JSON.stringify(pkg.engines?.node)}`)
  if (typeof pkg.dependencies?.['@deepseek-ai/schemastery'] !== 'string') problems.push('missing @deepseek-ai/schemastery dependency')
  if (pkg.peerDependencies !== undefined && Object.keys(pkg.peerDependencies).length > 0) problems.push('peerDependencies must not be required by the target manifest')
  if (!pkg.dsh?.bundle?.patch) problems.push('missing dsh.bundle.patch')
  if (pkg.dsh?.client?.platform !== 'web') problems.push('missing dsh.client web platform')
  if (pkg.main !== './index.js' || pkg.exports?.['.'] !== './index.js' || pkg.exports?.['./client'] !== './client.js') problems.push('unexpected entrypoint exports')
  if (pkg.bin?.['dsh-feishu'] !== './bin/dsh-feishu.mjs') problems.push('unexpected bin mapping')
  const scripts = pkg.scripts ?? {}
  const allowedScripts = new Set(['test'])
  for (const script of Object.keys(scripts)) {
    if (!allowedScripts.has(script)) problems.push(`forbidden package script in tarball: ${script}`)
  }
  if (scripts.test !== 'node --test') problems.push('scripts.test must be node --test')
  if (pkg.scripts?.prepack || pkg.scripts?.prepare || pkg.scripts?.prepublishOnly || pkg.scripts?.postinstall) problems.push('lifecycle scripts are forbidden')
  const requiredFiles = ['index.js', 'client.js', 'config.js', 'util.js', 'lark.js', 'bridge.js', 'outbox.js', 'migration.js', 'panel.js', 'notify', 'bin', 'skills', 'README.md', 'CHANGELOG.md', 'INSTALL-WITH-AI.md', 'USER-MANUAL.md']
  for (const item of requiredFiles) {
    const present = Array.isArray(pkg.files) && pkg.files.some(entry => entry === item || entry === `${item}/`)
    if (!present) problems.push(`package.json files missing: ${item}`)
  }
  if (Array.isArray(pkg.files) && pkg.files.some(item => String(item).startsWith('docs'))) problems.push('docs must not be in files')
  if (pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-api-remotes')) problems.push('dsh.client.inject must not rely on api-remotes for custom RPC')
}

const sensitivePatterns = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  /C:\\Users\\/i,
  /\/home\/[A-Za-z0-9._-]+\//,
  /\/Users\/[A-Za-z0-9._-]+\//,
  /webhookSecret\s*[:=]\s*["'][^"']+/i,
]
for (const file of files) {
  if (!/\.(js|mjs|json|md|yml|yaml|txt|svg)$/.test(file)) continue
  // Skip large code files only if needed; all shipped files are small.
  if (file.endsWith('icon.svg')) continue
  const text = extractText(file)
  if (text === '') continue
  for (const pattern of sensitivePatterns) {
    if (pattern.test(text)) problems.push(`possible sensitive literal in ${file}: ${pattern}`)
  }
}

if (problems.length > 0) {
  console.error(`check-pack FAILED for ${basename(tarball)}:`)
  for (const problem of problems) console.error(` - ${problem}`)
  process.exit(1)
}
const digest = createHash('sha256').update(readFileSync(tarball)).digest('hex')
console.log(`check-pack OK: ${basename(tarball)} (${files.length} files, ${entries.length} entries, sha256=${digest.slice(0, 16)}…)`)
