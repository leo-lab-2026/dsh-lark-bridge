import test from 'node:test'
import assert from 'node:assert/strict'
import { NotificationEngine } from '../notify/engine.js'
import { resolveConfigDefaults } from '../config.js'
import { FakeScheduler } from './helpers.mjs'

function setup({ config = {}, scheduler = new FakeScheduler(), workspace = { title: 'demo', path: '/repo/demo' } } = {}) {
  const cfg = JSON.parse(JSON.stringify(resolveConfigDefaults()))
  for (const [key, value] of Object.entries(config)) {
    if (key === 'categories') {
      for (const [id, node] of Object.entries(value)) cfg.categories[id] = { ...cfg.categories[id], ...node }
    } else cfg[key] = value
  }
  const sent = []
  const engine = new NotificationEngine({
    getConfig: () => cfg,
    dispatch: message => { sent.push(message); return true },
    scheduler,
    now: () => scheduler.now,
    resolveWorkspace: () => workspace,
    getWebUrl: () => 'http://127.0.0.1:3080',
    getSessionTitle: () => ({ title: 'Fix bug' }),
  })
  return { cfg, sent, engine, scheduler, workspace }
}

function session(id = 'sess-1', { origin, cwd = '/repo/demo' } = {}) {
  return { id, header: { id, cwd, ...(origin !== undefined ? { origin } : {}) } }
}

const approval = id => ({ type: 'approval/asked', data: { id, toolName: 'bash', reason: 'run tests' } })
const approvalDecided = id => ({ type: 'approval/decided', data: { id, outcome: 'allowed-once' } })
const questionCall = (callId, questions) => ({ type: 'tool/call', data: { name: 'ask_user_question', callId, arguments: JSON.stringify({ questions }) } })
const toolResult = callId => ({ type: 'tool/result', data: { message: { content: [{ type: 'tool-result', toolCallId: callId }] } } })
const turnEnd = (turn, reason) => ({ type: 'turn/end', data: { turn, reason } })

test('permission: fires after grace, suppresses fast decisions and respects debounce', async () => {
  const { engine, sent, scheduler } = setup()
  const s = session()
  engine.onSessionEvent(s, approval('a1'))
  await scheduler.advance(499)
  assert.equal(sent.length, 0)
  await scheduler.advance(1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].category, 'permission')
  assert.match(sent[0].text, /工具: bash/)
  assert.match(sent[0].text, /原因: run tests/)
  assert.match(sent[0].text, /会话码: #[0-9a-f]{6}/)
  engine.onSessionEvent(s, approval('a2'))
  engine.onSessionEvent(s, approvalDecided('a2'))
  await scheduler.advance(0)
  assert.equal(sent.length, 1)
  // ask a3 while still inside the 3s debounce window from a1 (last sent at t=500)
  engine.onSessionEvent(s, approval('a3'))
  await scheduler.advance(500)
  assert.equal(sent.length, 1, 'debounce must drop a within-3s repeat')
  await scheduler.advance(2500)
  engine.onSessionEvent(s, approval('a4'))
  await scheduler.advance(500)
  assert.equal(sent.length, 2)
})

test('question: single, multiple, options formatting, fast settle and bad args', async () => {
  const { engine, sent, scheduler } = setup()
  const s = session()
  engine.onSessionEvent(s, questionCall('q1', [{ id: 'x', header: '方案', question: '选哪个？', options: [{ label: 'A', description: 'first' }, { label: 'B' }] }]))
  await scheduler.advance(500)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /方案/)
  assert.match(sent[0].text, /选哪个？/)
  assert.match(sent[0].text, /A — first/)
  assert.match(sent[0].text, /B/)
  assert.match(sent[0].text, /Options:/)
  engine.onSessionEvent(s, toolResult('q1'))
  await scheduler.advance(3000)
  engine.onSessionEvent(s, questionCall('q2', [{ id: 'a', question: 'Q1' }, { id: 'b', question: 'Q2' }]))
  await scheduler.advance(500)
  assert.equal(sent.length, 2)
  assert.match(sent[1].text, /1\. 问题/)
  assert.match(sent[1].text, /Q1/)
  assert.match(sent[1].text, /2\. 问题/)
  assert.match(sent[1].text, /Q2/)
  engine.onSessionEvent(s, questionCall('q3', [{ id: 'a', question: 'fast' }]))
  engine.onSessionEvent(s, toolResult('q3'))
  await scheduler.advance(5000)
  assert.equal(sent.length, 2, 'settled question must not notify')
  engine.onSessionEvent(s, { type: 'tool/call', data: { name: 'ask_user_question', callId: 'bad', arguments: 'not-json' } })
  await scheduler.advance(5000)
  assert.equal(sent.length, 2)
})

test('error: immediate, throttled per session/category, template variables', async () => {
  const { engine, sent, scheduler } = setup()
  const s = session()
  engine.onSessionEvent(s, turnEnd(1, { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'too many' } }))
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /RATE_LIMIT \(HTTP 429\)/)
  assert.match(sent[0].text, /too many/)
  engine.onSessionEvent(s, turnEnd(2, { kind: 'error', error: { code: 'OTHER', message: 'x' } }))
  assert.equal(sent.length, 1, '5min throttle')
  await scheduler.advance(300000)
  engine.onSessionEvent(s, turnEnd(3, { kind: 'error', error: { code: 'OTHER', message: 'x' } }))
  assert.equal(sent.length, 2)
})

test('complete: idle grace filters re-runs, forked suppresses, final answer scope', async () => {
  const { cfg, engine, sent, scheduler } = setup()
  const s = session()
  engine.onSessionEvent(s, turnEnd(1, { kind: 'completed' }))
  engine.onAgentStatus({ session: s }, 'idle')
  await scheduler.advance(4000)
  engine.onAgentStatus({ session: s }, 'running')
  await scheduler.advance(10000)
  assert.equal(sent.length, 0, 're-running within idle grace filters notification')
  engine.onAgentStatus({ session: s }, 'idle')
  await scheduler.advance(5000)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /轮次: 1/)
  // default includeFinalAnswer=false: assistant text must not appear
  engine.onSessionEvent(s, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'SECRET FINAL ANSWER' }] } } })
  engine.onSessionEvent(s, turnEnd(2, { kind: 'completed' }))
  engine.onAgentStatus({ session: s }, 'idle')
  await scheduler.advance(5000)
  assert.equal(sent.length, 1, 'complete throttle 30min')
  await scheduler.advance(1800000)
  engine.onAgentStatus({ session: s }, 'idle')
  await scheduler.advance(5000)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].text.includes('SECRET FINAL ANSWER'), false)
  // forked never notifies
  await scheduler.advance(1800000)
  engine.onSessionEvent(s, turnEnd(3, { kind: 'forked' }))
  engine.onAgentStatus({ session: s }, 'idle')
  await scheduler.advance(5000)
  assert.equal(sent.length, 2)
  // explicit includeFinalAnswer=true appends truncated final answer
  cfg.includeFinalAnswer = true
  cfg.finalAnswerMaxChars = 10
  engine.onSessionEvent(s, turnEnd(4, { kind: 'completed' }))
  engine.onAgentStatus({ session: s }, 'idle')
  await scheduler.advance(5000)
  assert.equal(sent.length, 3)
  assert.match(sent[2].text, /最终回复:\nSECRET FI…/)
})

test('stop family: blocked reason, max-tokens, aborted causes, interrupted, forks and subagents', async () => {
  const { cfg, engine, sent, scheduler } = setup()
  const s = session('sess-stop')
  engine.onSessionEvent(s, { type: 'tool/call', data: { name: 'update_goal', arguments: JSON.stringify({ action: 'blocked', blocked_reason: '等待用户确认' }) } })
  engine.onSessionEvent(s, turnEnd(1, { kind: 'blocked' }))
  engine.onAgentStatus({ session: s }, 'idle')
  await scheduler.advance(5000)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].category, 'stop:blocked')
  assert.match(sent[0].text, /等待用户确认/)
  const next = async (turn, reason, advance = 300000) => {
    await scheduler.advance(advance)
    engine.onSessionEvent(s, turnEnd(turn, reason))
    engine.onAgentStatus({ session: s }, 'idle')
    await scheduler.advance(5000)
  }
  await next(2, { kind: 'max-tokens' })
  assert.equal(sent.at(-1).category, 'stop:max-tokens')
  await next(3, { kind: 'aborted', reason: { kind: 'user' } })
  assert.notEqual(sent.at(-1).category === 'stop:aborted' && sent.at(-1).text.includes('轮次: 3'), true, 'user abort is suppressed')
  const before = sent.length
  await next(4, { kind: 'aborted', reason: { kind: 'parent' } })
  assert.equal(sent.length, before, 'parent abort is suppressed')
  await next(5, { kind: 'aborted', reason: { kind: 'hook', reason: 'policy' } })
  assert.equal(sent.at(-1).category, 'stop:aborted')
  assert.match(sent.at(-1).text, /hook \(policy\)/)
  await next(6, { kind: 'interrupted' })
  assert.equal(sent.at(-1).category, 'stop:interrupted')
  // subagent: idle family never notifies even with includeSubagents=true; permission can notify.
  cfg.categories.permission.throttleMs = 0
  cfg.includeSubagents = true
  const sub = session('sub-1', { origin: 'subagent' })
  engine.onSessionEvent(sub, turnEnd(1, { kind: 'completed' }))
  engine.onAgentStatus({ session: sub }, 'idle')
  await scheduler.advance(5000)
  assert.equal(sent.some(m => m.sessionId === 'sub-1' && m.category === 'complete'), false)
  engine.onSessionEvent(sub, approval('sub-a1'))
  await scheduler.advance(500)
  assert.equal(sent.some(m => m.sessionId === 'sub-1' && m.category === 'permission'), true)
  // default includeSubagents=false suppresses even permission
  cfg.includeSubagents = false
  cfg.categories.permission.debounceMs = 0
  engine.onSessionEvent(sub, approval('sub-a2'))
  await scheduler.advance(500)
  assert.equal(sent.some(m => m.sessionId === 'sub-1' && m.category === 'permission' && m.text.includes('工具: bash') && m.idempotencyKey === 'permission:sub-1:sub-a2'), false)
})

test('retry: threshold and interval throttle, normal vs always labels', async () => {
  const { engine, sent, scheduler } = setup()
  const s = session()
  const retryEvent = (retry, mode = 'normal') => ({ type: 'llm/retry', data: { retry, mode, maxRetries: 5, delayMs: 2500, provider: 'p', turn: 1, step: 1, failure: { code: 'E', status: 503, message: 'busy' } } })
  engine.onSessionEvent(s, retryEvent(1))
  assert.equal(sent.length, 0)
  engine.onSessionEvent(s, retryEvent(2))
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /重试: 2\/5/)
  assert.match(sent[0].text, /退避: 3s/)
  engine.onSessionEvent(s, retryEvent(3))
  assert.equal(sent.length, 1, 'interval throttle')
  await scheduler.advance(300000)
  engine.onSessionEvent(s, retryEvent(3, 'always'))
  assert.equal(sent.length, 2)
  assert.match(sent[1].text, /重试: 3\n/)
  assert.equal(sent[1].text.includes('/5'), false)
  assert.equal(sent[1].text.includes('maxRetries'), false)
})

test('stall: running with no events, repeat window, resets and skips', async () => {
  const { engine, sent, scheduler } = setup()
  const s = session('stall-1')
  engine.onSessionEvent(s, turnEnd(1, { kind: 'completed' }))
  engine.onAgentStatus({ session: s }, 'running')
  // Reset activity time to current; events before running set activity at 0.
  scheduler.now = 599999
  engine.onSessionEvent(s, { type: 'user/message', data: { content: [{ type: 'text', text: 'x' }] } })
  engine.tick()
  assert.equal(sent.length, 0)
  scheduler.now = 599999 + 600000
  engine.tick()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].category, 'stall')
  assert.match(sent[0].text, /停滞: 10 分钟/)
  scheduler.now += 3599999
  engine.tick()
  assert.equal(sent.length, 1, 'repeat window not elapsed')
  scheduler.now += 1
  engine.tick()
  assert.equal(sent.length, 2)
  engine.onAgentStatus({ session: s }, 'idle')
  scheduler.now += 1000000
  engine.tick()
  assert.equal(sent.length, 2, 'idle agent does not stall-notify')
})

test('goodbye: only whole-tree unload decision helper emits when requested, disabled respected, empty workspace line dropped', async () => {
  const { engine, sent, cfg } = setup({ workspace: { title: '', path: '' } })
  const s = session('g1', { cwd: '' })
  engine.onSessionEvent(s, approval('a1'))
  engine.tick()
  assert.equal(sent.length, 0)
  // Direct sendGoodbye is gated by index's whole-tree check; here test its dispatch and disabled switch.
  engine.sendGoodbye()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].category, 'goodbye')
  assert.equal(sent[0].broadcast, true)
  assert.match(sent[0].text, /DSH 已正常退出/)
  cfg.categories.goodbye.enabled = false
  engine.sendGoodbye()
  assert.equal(sent.length, 1)
})

test('template rendering: overrides, unknown vars, workspace line dropping, sessionCode no duplicate', async () => {
  const { cfg, engine, sent, scheduler } = setup({ config: { categories: { permission: { template: '工作区: {workspace}\n{unknown} {tool} #{sessionCode}', graceMs: 0 } } } })
  const s = session()
  engine.onSessionEvent(s, approval('a9'))
  await scheduler.advance(0)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /工作区: demo/)
  assert.match(sent[0].text, /bash #[0-9a-f]{6}/)
  assert.equal((sent[0].text.match(/#[0-9a-f]{6}/g) ?? []).length, 1)
  // workspace empty line is dropped
  const { engine: engine2, sent: sent2, scheduler: sched2 } = setup({ workspace: { title: '', path: '' }, config: { categories: { permission: { graceMs: 0 } } } })
  engine2.onSessionEvent(session('empty-ws', { cwd: '' }), approval('a10'))
  await sched2.advance(0)
  assert.equal(sent2.length, 1)
  assert.equal(/^工作区:/m.test(sent2[0].text), false)
})
