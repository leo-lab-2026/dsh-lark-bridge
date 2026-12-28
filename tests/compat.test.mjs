import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyChannel,
  collectCandidates,
  compareSemver,
  issueTitle,
  latestVerified,
  recordVerification,
  renderReportMarkdown,
} from '../scripts/compat-lib.mjs'

const baseMatrix = {
  trackFrom: '0.3.0-rc.3',
  verified: [
    { dsh: '0.3.0-rc.3', plugin: '0.6.2', level: 'L2' },
    { dsh: '0.3.0-rc.4', plugin: '0.6.2', level: 'L2' },
  ],
  research: [],
  knownIncompatible: [],
  ignored: [],
}

test('semver ordering handles rc, alpha and final releases', () => {
  assert.equal(compareSemver('0.3.0-rc.3', '0.3.0-rc.4'), -1)
  assert.equal(compareSemver('0.3.0-rc.5', '0.3.0'), -1)
  assert.equal(compareSemver('0.4.0-alpha.1', '0.3.0'), 1)
  assert.equal(compareSemver('0.4.0-alpha.1', '0.4.0'), -1)
  assert.equal(compareSemver('0.3.0-rc.10', '0.3.0-rc.9'), 1)
})

test('channel classification keeps prereleases out of stable even when npm latest points at them', () => {
  assert.equal(classifyChannel('0.3.0-rc.5', { npmTags: ['next'] }), 'next')
  assert.equal(classifyChannel('0.3.0-rc.4', { npmTags: ['latest'] }), 'next')
  assert.equal(classifyChannel('0.4.0-rc.1', { npmTags: ['latest', 'next'] }), 'next')
  assert.equal(classifyChannel('0.4.0-alpha.1', { npmTags: ['alpha'] }), 'alpha')
  assert.equal(classifyChannel('0.3.0-rc.5', { prerelease: true }), 'next')
  assert.equal(classifyChannel('0.3.0'), 'stable')
  assert.equal(classifyChannel('0.4.0', { npmTags: ['latest'] }), 'stable')
  assert.equal(classifyChannel('0.4.0', { npmTags: ['next'] }), 'next')
})

test('collectCandidates dedupes sources, filters verified/old versions, and marks alpha research-only', () => {
  const candidates = collectCandidates({
    matrix: baseMatrix,
    releases: [
      { tag_name: 'dsh-v0.3.0-rc.2', prerelease: true, html_url: 'https://example.invalid/rc2', body: 'old' },
      { tag_name: 'dsh-v0.3.0-rc.4', prerelease: true, html_url: 'https://example.invalid/rc4', body: 'verified' },
      { tag_name: 'dsh-v0.3.0-rc.5', prerelease: true, html_url: 'https://example.invalid/rc5', body: 'rc5 notes' },
      { tag_name: 'dsh-v0.4.0-alpha.1', prerelease: true, html_url: 'https://example.invalid/alpha1', body: 'alpha notes' },
    ],
    distTags: { latest: '0.3.0-rc.4', next: '0.3.0-rc.5', alpha: '0.4.0-alpha.1' },
  })
  assert.deepEqual(candidates.map(candidate => candidate.version), ['0.4.0-alpha.1', '0.3.0-rc.5'])
  const rc5 = candidates.find(candidate => candidate.version === '0.3.0-rc.5')
  assert.equal(rc5.channel, 'next')
  assert.equal(rc5.researchOnly, false)
  assert.deepEqual(rc5.npmTags, ['next'])
  assert.equal(rc5.releaseUrl, 'https://example.invalid/rc5')
  const alpha = candidates.find(candidate => candidate.version === '0.4.0-alpha.1')
  assert.equal(alpha.channel, 'alpha')
  assert.equal(alpha.researchOnly, true)
  assert.equal(issueTitle(alpha), 'DSH compatibility: 0.4.0-alpha.1 (alpha, research only)')
})

test('recordVerification adds a verified entry and leaves alpha in research only', () => {
  const report = { ok: true, dshVersion: '0.3.0-rc.5', pluginVersion: '0.6.5', level: 'L1' }
  const verified = recordVerification(baseMatrix, report, { channel: 'next', date: '2026-12-25', runUrl: 'https://example.invalid/run' })
  assert.deepEqual(verified.verified.map(entry => entry.dsh), ['0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5'])
  assert.equal(verified.verified.at(-1).level, 'L1')
  assert.equal(latestVerified(verified), '0.3.0-rc.5')

  const alphaReport = { ok: true, dshVersion: '0.4.0-alpha.1', pluginVersion: '0.6.5', level: 'L1' }
  const research = recordVerification(baseMatrix, alphaReport, { channel: 'alpha', date: '2026-12-25' })
  assert.deepEqual(research.verified.map(entry => entry.dsh), ['0.3.0-rc.3', '0.3.0-rc.4'])
  assert.deepEqual(research.research.map(entry => entry.dsh), ['0.4.0-alpha.1'])
  assert.equal(latestVerified(research), '0.3.0-rc.4')
})

test('failed reports cannot be recorded', () => {
  assert.throws(() => recordVerification(baseMatrix, { ok: false, dshVersion: '0.3.0-rc.5' }), /failed compatibility report/)
})

test('report markdown includes checks and result', () => {
  const markdown = renderReportMarkdown({
    ok: true,
    dshVersion: '0.3.0-rc.5',
    pluginVersion: '0.6.5',
    level: 'L1',
    durationMs: 123,
    checks: [{ name: 'host-boot', ok: true, detail: 'ok' }],
  })
  assert.match(markdown, /PASS/)
  assert.match(markdown, /host-boot/)
  assert.match(markdown, /0\.3\.0-rc\.5/)
})
