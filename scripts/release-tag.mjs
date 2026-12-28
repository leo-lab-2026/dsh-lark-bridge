#!/usr/bin/env node
/**
 * Decide whether the current main commit is a merged release PR that should
 * be tagged. The existing publish workflow owns npm/GitHub Release publishing.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { compareSemver } from './compat-lib.mjs'

const args = process.argv.slice(2)
const githubOutput = args.includes('--github-output')
const current = JSON.parse(readFileSync('package.json', 'utf8')).version
let previous = null
try {
  previous = JSON.parse(execFileSync('git', ['show', 'HEAD^:package.json'], { encoding: 'utf8' })).version
} catch {}
const subject = execFileSync('git', ['log', '-1', '--pretty=%s'], { encoding: 'utf8' }).trim()
const tag = `v${current}`
const tagExists = execFileSync('git', ['tag', '--list', tag], { encoding: 'utf8' }).trim() !== ''
let versionIncreased = false
try { versionIncreased = previous !== null && compareSemver(current, previous) > 0 } catch {}
const releaseCommit = /^(chore\(release\)|release):/i.test(subject)
const shouldTag = versionIncreased && releaseCommit && !tagExists
const result = { current, previous, subject, tag, tagExists, versionIncreased, releaseCommit, shouldTag }
if (githubOutput) {
  const target = process.env.GITHUB_OUTPUT
  if (!target) throw new Error('--github-output requires GITHUB_OUTPUT')
  appendFileSync(target, [
    `version=${current}`,
    `tag=${tag}`,
    `should_tag=${shouldTag}`,
    '',
  ].join('\n'), 'utf8')
}
console.log(JSON.stringify(result, null, 2))
