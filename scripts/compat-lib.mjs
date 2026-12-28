#!/usr/bin/env node
/**
 * Pure helpers for the DSH compatibility watcher and recorder.
 * No network or filesystem side effects at import time.
 */
import { readFileSync, writeFileSync } from 'node:fs'

const CHANNEL_RANK = { stable: 3, next: 2, alpha: 1 }
const TRACKED_DIST_TAGS = new Set(['latest', 'next', 'alpha'])

export function parseSemver(input) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(input ?? '').trim())
  if (match === null) throw new Error(`invalid semver: ${String(input)}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function compareIdentifiers(a, b) {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) return Number(a) - Number(b)
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

export function compareSemver(a, b) {
  const left = parseSemver(a)
  const right = parseSemver(b)
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  const leftPre = left.prerelease
  const rightPre = right.prerelease
  if (leftPre.length === 0 && rightPre.length === 0) return 0
  if (leftPre.length === 0) return 1
  if (rightPre.length === 0) return -1
  const length = Math.max(leftPre.length, rightPre.length)
  for (let index = 0; index < length; index++) {
    if (leftPre[index] === undefined) return -1
    if (rightPre[index] === undefined) return 1
    const result = compareIdentifiers(leftPre[index], rightPre[index])
    if (result !== 0) return result < 0 ? -1 : 1
  }
  return 0
}

export function channelFromVersion(version) {
  const { prerelease } = parseSemver(version)
  if (prerelease.some(part => part.toLowerCase() === 'alpha')) return 'alpha'
  if (prerelease.length > 0) return 'next'
  return 'stable'
}

export function classifyChannel(version, options = {}) {
  const npmTags = Array.isArray(options.npmTags) ? options.npmTags : []
  // A prerelease is never "stable" just because npm's latest tag points at it:
  // DSH has shipped rc builds on latest before (0.3.0-rc.4, 0.4.0-rc.1).
  const versionChannel = channelFromVersion(version)
  if (versionChannel !== 'stable') return versionChannel
  if (npmTags.includes('latest')) return 'stable'
  if (npmTags.includes('next')) return 'next'
  if (npmTags.includes('alpha')) return 'alpha'
  if (options.prerelease === true) return 'next'
  return 'stable'
}

function entryVersion(entry) {
  return typeof entry === 'string' ? entry : entry?.dsh
}

function sortByDsh(entries) {
  return entries.slice().sort((left, right) => {
    try { return compareSemver(entryVersion(left), entryVersion(right)) } catch { return 0 }
  })
}

export function readCompatibility(path = 'compatibility.json') {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function writeCompatibility(matrix, path = 'compatibility.json') {
  writeFileSync(path, `${JSON.stringify(matrix, null, 2)}\n`, 'utf8')
}

export function collectCandidates({ releases = [], distTags = {}, matrix }) {
  const trackFrom = matrix?.trackFrom ?? '0.0.0'
  const known = new Set([
    ...(matrix?.verified ?? []),
    ...(matrix?.research ?? []),
    ...(matrix?.knownIncompatible ?? []),
    ...(matrix?.ignored ?? []),
  ].map(entryVersion).filter(Boolean))
  const candidates = new Map()

  const add = (version, channel, meta = {}) => {
    try { parseSemver(version) } catch { return }
    if (compareSemver(version, trackFrom) < 0) return
    if (known.has(version)) return
    let entry = candidates.get(version)
    if (entry === undefined) {
      entry = {
        version,
        channels: new Set(),
        npmTags: new Set(),
        releaseUrl: null,
        publishedAt: null,
        notes: '',
      }
      candidates.set(version, entry)
    }
    entry.channels.add(channel)
    if (meta.npmTag !== undefined) entry.npmTags.add(meta.npmTag)
    if (meta.releaseUrl !== undefined) entry.releaseUrl = meta.releaseUrl
    if (meta.publishedAt !== undefined) entry.publishedAt = meta.publishedAt
    if (meta.notes !== undefined) entry.notes = String(meta.notes).slice(0, 4000)
  }

  for (const release of releases) {
    if (release?.draft === true) continue
    const tag = String(release?.tag_name ?? '')
    if (!tag.startsWith('dsh-v')) continue
    const version = tag.slice('dsh-v'.length)
    const channel = classifyChannel(version, { prerelease: release.prerelease === true })
    add(version, channel, {
      releaseUrl: release.html_url,
      publishedAt: release.published_at ?? release.created_at,
      notes: release.body ?? '',
    })
  }

  for (const [tag, version] of Object.entries(distTags ?? {})) {
    if (!TRACKED_DIST_TAGS.has(tag) || typeof version !== 'string') continue
    add(version, classifyChannel(version, { npmTags: [tag] }), { npmTag: tag })
  }

  return [...candidates.values()]
    .map(entry => {
      const channels = [...entry.channels].sort((a, b) => (CHANNEL_RANK[b] ?? 0) - (CHANNEL_RANK[a] ?? 0))
      const channel = channels[0]
      return {
        version: entry.version,
        channel,
        channels,
        npmTags: [...entry.npmTags].sort(),
        researchOnly: channel === 'alpha',
        releaseUrl: entry.releaseUrl,
        publishedAt: entry.publishedAt,
        notes: entry.notes,
      }
    })
    .sort((a, b) => compareSemver(b.version, a.version))
}

export function issueTitle(candidate) {
  const suffix = candidate.researchOnly ? ', research only' : ''
  return `DSH compatibility: ${candidate.version} (${candidate.channel}${suffix})`
}

export function renderIssueBody(candidate) {
  const lines = [
    `<!-- dsh-compat-issue:${candidate.version} -->`,
    `## DSH ${candidate.version} (${candidate.channel})`,
    '',
    `- 发布：${candidate.releaseUrl ? `[${candidate.releaseUrl}](${candidate.releaseUrl})` : '（npm dist-tag 发现，暂无 GitHub Release 链接）'}`,
    `- 发布时间：${candidate.publishedAt ?? '未知'}`,
    `- npm dist-tag：${candidate.npmTags.length > 0 ? candidate.npmTags.join(', ') : '（仅 GitHub Release）'}`,
    `- 处理级别：${candidate.researchOnly ? 'alpha 只研究，不承诺发版' : '需要兼容性检查'}`,
    '',
    '### 自动检查',
    '- [ ] 兼容性分诊（release notes / compare / upgrade guide / 契约面映射）',
    '- [ ] L1 隔离运行时 smoke（真实 DSH + 隔离 DSH_HOME + mock 飞书）',
    '- [ ] 结论与版本动作（不发版 / patch / minor / 适配分支）',
  ]
  if (candidate.notes) {
    lines.push('', '### Release notes 摘要', '', candidate.notes.slice(0, 3000))
  }
  return `${lines.join('\n')}\n`
}

export function renderReportMarkdown(report) {
  const lines = [
    `## DSH compatibility report: ${report.dshVersion ?? 'unknown'}`,
    '',
    `- 插件版本：${report.pluginVersion ?? 'unknown'}`,
    `- 级别：${report.level ?? 'L1'}`,
    `- 结果：${report.ok ? 'PASS' : 'FAIL'}`,
    `- 耗时：${report.durationMs ?? '?'} ms`,
  ]
  if (report.runUrl) lines.push(`- 运行记录：${report.runUrl}`)
  if (report.error) lines.push(`- 错误：${report.error}`)
  lines.push('', '| 检查 | 结果 | 详情 |', '|---|---|---|')
  for (const check of report.checks ?? []) {
    lines.push(`| ${check.name} | ${check.ok ? 'PASS' : 'FAIL'} | ${String(check.detail ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} |`)
  }
  return `${lines.join('\n')}\n`
}

export function recordVerification(matrix, report, options = {}) {
  if (report?.ok !== true) throw new Error('cannot record a failed compatibility report')
  const channel = options.channel ?? report.channel ?? 'next'
  const date = options.date ?? new Date().toISOString().slice(0, 10)
  const evidence = options.runUrl ?? report.runUrl ?? 'local'
  const next = JSON.parse(JSON.stringify(matrix))
  for (const key of ['verified', 'research', 'knownIncompatible', 'ignored']) {
    if (!Array.isArray(next[key])) next[key] = []
  }
  const dsh = report.dshVersion
  if (typeof dsh !== 'string' || dsh === '') throw new Error('report.dshVersion is required')
  const without = (entries) => entries.filter(entry => entryVersion(entry) !== dsh)

  if (channel === 'alpha') {
    next.research = sortByDsh([
      ...without(next.research),
      {
        dsh,
        plugin: report.pluginVersion ?? 'unknown',
        level: report.level ?? 'L1',
        checkedAt: date,
        evidence,
      },
    ])
    return next
  }

  next.verified = sortByDsh([
    ...without(next.verified),
    {
      dsh,
      plugin: report.pluginVersion ?? 'unknown',
      level: report.level ?? 'L1',
      verifiedAt: date,
      evidence,
    },
  ])
  next.research = without(next.research)
  next.knownIncompatible = without(next.knownIncompatible)
  next.ignored = without(next.ignored)
  return next
}

export function latestVerified(matrix) {
  const entries = sortByDsh(matrix?.verified ?? [])
  if (entries.length === 0) throw new Error('compatibility.json has no verified DSH versions')
  return entryVersion(entries[entries.length - 1])
}
