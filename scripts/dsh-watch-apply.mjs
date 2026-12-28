#!/usr/bin/env node
/**
 * Apply dsh-watch candidates: open one compatibility issue per new DSH version
 * and dispatch the compat workflow. Safe to rerun: existing issue titles are
 * skipped. Use --dry-run to inspect without touching GitHub.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { issueTitle, renderIssueBody } from './compat-lib.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const dryRun = args.includes('--dry-run')
const candidatesPath = option('--candidates', '')
const parsedCandidates = candidatesPath !== ''
  ? JSON.parse(readFileSync(candidatesPath, 'utf8'))
  : JSON.parse(process.env.CANDIDATES || '[]')
const candidates = Array.isArray(parsedCandidates) ? parsedCandidates : parsedCandidates == null ? [] : [parsedCandidates]
const repo = option('--repo', process.env.GITHUB_REPOSITORY || '')
const ref = option('--ref', process.env.GITHUB_REF_NAME || 'main')
const workflow = option('--workflow', 'compat.yml')
const gh = process.env.GH_CLI_PATH || 'gh'

const LABELS = {
  'dsh-compat': { color: '1D76DB', description: 'DSH upstream compatibility tracking' },
  'channel:stable': { color: '0E8A16', description: 'DSH stable/latest channel' },
  'channel:next': { color: 'FBCA04', description: 'DSH rc/next channel' },
  'channel:alpha': { color: 'D93F0B', description: 'DSH alpha channel (research only)' },
  research: { color: '5319E7', description: 'Research only; no release commitment' },
  'compat:passed': { color: '0E8A16', description: 'Compatibility smoke passed' },
  'compat:failed': { color: 'B60205', description: 'Compatibility smoke failed' },
  'needs-adaptation': { color: 'B60205', description: 'Needs code or manifest adaptation' },
}

function ghArgs(commandArgs) {
  return repo === '' ? commandArgs : [...commandArgs, '--repo', repo]
}

function runGh(commandArgs, options = {}) {
  try {
    return execFileSync(gh, ghArgs(commandArgs), {
      encoding: 'utf8',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim()
  } catch (error) {
    if (options.allowFailure === true) return ''
    const stderr = String(error?.stderr ?? '').trim()
    throw new Error(`gh ${commandArgs.join(' ')} failed${stderr === '' ? '' : `: ${stderr}`}`)
  }
}

function listIssues() {
  const raw = runGh(['issue', 'list', '--state', 'all', '--limit', '1000', '--json', 'number,title,state'])
  return JSON.parse(raw || '[]')
}

function ensureLabels(labels) {
  const existing = new Set(JSON.parse(runGh(['label', 'list', '--limit', '200', '--json', 'name']) || '[]').map(label => label.name))
  for (const name of labels) {
    if (existing.has(name)) continue
    const spec = LABELS[name]
    if (spec === undefined) continue
    runGh(['label', 'create', name, '--color', spec.color, '--description', spec.description], { allowFailure: true })
  }
}

if (candidates.length === 0) {
  console.log('dsh-watch-apply: no new DSH versions')
  process.exit(0)
}

if (dryRun) {
  for (const candidate of candidates) {
    console.log(`[dry-run] issue: ${issueTitle(candidate)}`)
    console.log(`[dry-run] dispatch: ${workflow} dsh_version=${candidate.version} channel=${candidate.channel}`)
  }
  process.exit(0)
}

ensureLabels(Object.keys(LABELS))
const issues = listIssues()
for (const candidate of candidates) {
  const title = issueTitle(candidate)
  const existing = issues.find(issue => issue.title === title)
  if (existing !== undefined) {
    console.log(`dsh-watch-apply: issue already exists for ${candidate.version}: #${existing.number}`)
    continue
  }
  const labels = ['dsh-compat', `channel:${candidate.channel}`]
  if (candidate.researchOnly === true) labels.push('research')
  ensureLabels(labels)
  const created = runGh([
    'issue', 'create',
    '--title', title,
    '--body', renderIssueBody(candidate),
    ...labels.flatMap(label => ['--label', label]),
  ])
  const number = /(\d+)\s*$/.exec(created)?.[1]
  if (number === undefined) throw new Error(`could not parse issue number from: ${created}`)
  runGh([
    'workflow', 'run', workflow,
    '--ref', ref,
    '-f', `dsh_version=${candidate.version}`,
    '-f', `channel=${candidate.channel}`,
    '-f', `issue_number=${number}`,
  ])
  console.log(`dsh-watch-apply: opened #${number} for ${candidate.version} and dispatched ${workflow}`)
}
