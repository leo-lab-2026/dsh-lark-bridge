#!/usr/bin/env node
/**
 * Detect DSH releases that are not yet in compatibility.json.
 *
 * Sources:
 *   - GitHub Releases of deepseek-ai/deepseek-harness (tags dsh-v*)
 *   - npm dist-tags latest / next / alpha of @deepseek-ai/dsh
 *
 * The watcher is intentionally cloud-side: it does not depend on the user's
 * DSH being open, and it does not touch any local profile.
 */
import { appendFileSync, writeFileSync } from 'node:fs'
import { collectCandidates, readCompatibility } from './compat-lib.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const matrixPath = option('--matrix', 'compatibility.json')
const outputPath = option('--output', '')
const repo = option('--repo', 'deepseek-ai/deepseek-harness')
const npmPackage = option('--npm-package', '@deepseek-ai/dsh')
const githubOutput = args.includes('--github-output')
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''

async function fetchJson(url, headers = {}) {
  const response = await fetch(url, {
    headers: {
      'user-agent': 'dsh-lark-bridge-compat-watch',
      accept: 'application/json',
      ...headers,
    },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`)
  return response.json()
}

const [releasesResult, distTagsResult] = await Promise.allSettled([
  fetchJson(`https://api.github.com/repos/${repo}/releases?per_page=100`, token === '' ? {} : { authorization: `Bearer ${token}` }),
  fetchJson(`https://registry.npmjs.org/-/package/${encodeURIComponent(npmPackage)}/dist-tags`),
])

const errors = []
let releases = []
let distTags = {}
if (releasesResult.status === 'fulfilled') releases = releasesResult.value
else errors.push(`GitHub Releases: ${releasesResult.reason?.message ?? releasesResult.reason}`)
if (distTagsResult.status === 'fulfilled') distTags = distTagsResult.value
else errors.push(`npm dist-tags: ${distTagsResult.reason?.message ?? distTagsResult.reason}`)
if (releasesResult.status === 'rejected' && distTagsResult.status === 'rejected') {
  console.error(`dsh-watch: both upstream sources failed:\n- ${errors.join('\n- ')}`)
  process.exit(1)
}

const matrix = readCompatibility(matrixPath)
const candidates = collectCandidates({ releases, distTags, matrix })
const result = {
  generatedAt: new Date().toISOString(),
  sources: {
    releases: releasesResult.status === 'fulfilled' ? releases.length : null,
    distTags: distTagsResult.status === 'fulfilled' ? distTags : null,
  },
  errors,
  candidates,
}

if (outputPath !== '') writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
if (githubOutput) {
  const target = process.env.GITHUB_OUTPUT
  if (!target) throw new Error('--github-output requires GITHUB_OUTPUT')
  appendFileSync(target, `candidates=${JSON.stringify(candidates)}\n`, 'utf8')
}
console.log(JSON.stringify(result, null, 2))
