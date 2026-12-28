#!/usr/bin/env node
/** Print the newest DSH version in compatibility.json's verified matrix. */
import { appendFileSync } from 'node:fs'
import { latestVerified, readCompatibility } from './compat-lib.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const version = latestVerified(readCompatibility(option('--matrix', 'compatibility.json')))
if (args.includes('--github-output')) {
  const target = process.env.GITHUB_OUTPUT
  if (!target) throw new Error('--github-output requires GITHUB_OUTPUT')
  appendFileSync(target, `version=${version}\n`, 'utf8')
}
console.log(version)
