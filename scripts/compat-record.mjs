#!/usr/bin/env node
/**
 * Record a passing compatibility report in compatibility.json.
 * Alpha results go to "research" and never become "verified".
 */
import { readFileSync } from 'node:fs'
import { readCompatibility, recordVerification, writeCompatibility } from './compat-lib.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const reportPath = option('--report', '')
const matrixPath = option('--matrix', 'compatibility.json')
if (reportPath === '') {
  console.error('usage: node scripts/compat-record.mjs --report <report.json> [--channel <stable|next|alpha>] [--run-url <url>]')
  process.exit(2)
}
const report = JSON.parse(readFileSync(reportPath, 'utf8'))
if (report.ok !== true) {
  console.error(`compat-record: report is not passing (${report.error ?? 'unknown error'})`)
  process.exit(1)
}
const matrix = readCompatibility(matrixPath)
const next = recordVerification(matrix, report, {
  channel: option('--channel', report.channel ?? 'next'),
  runUrl: option('--run-url', report.runUrl ?? 'local'),
  date: option('--date', new Date().toISOString().slice(0, 10)),
})
if (args.includes('--dry-run')) {
  console.log(JSON.stringify(next, null, 2))
} else {
  writeCompatibility(next, matrixPath)
  console.log(`compat-record: recorded DSH ${report.dshVersion} (${option('--channel', report.channel ?? 'next')}) in ${matrixPath}`)
}
