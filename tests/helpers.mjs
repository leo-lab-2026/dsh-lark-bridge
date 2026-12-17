import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function makeTempDir(prefix = 'lark-bridge-test-') {
  return mkdtemp(join(tmpdir(), prefix))
}

export async function cleanupDir(dir) {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

export class FakeScheduler {
  constructor() {
    this.now = 0
    this.nextId = 1
    this.tasks = new Map()
  }

  timeout(fn, ms) {
    const id = this.nextId++
    this.tasks.set(id, { fn, at: this.now + Math.max(0, ms), interval: undefined })
    return () => this.tasks.delete(id)
  }

  interval(fn, ms) {
    const id = this.nextId++
    this.tasks.set(id, { fn, at: this.now + Math.max(1, ms), interval: Math.max(1, ms) })
    return () => this.tasks.delete(id)
  }

  async advance(ms) {
    const target = this.now + ms
    let guard = 0
    while (guard++ < 100000) {
      let nextId
      let nextTask
      for (const [id, task] of this.tasks) {
        if (task.at <= target && (nextTask === undefined || task.at < nextTask.at)) { nextId = id; nextTask = task }
      }
      if (nextTask === undefined) break
      this.now = nextTask.at
      if (nextTask.interval !== undefined) nextTask.at = this.now + nextTask.interval
      else this.tasks.delete(nextId)
      await nextTask.fn()
      // allow microtasks
      await Promise.resolve()
    }
    this.now = target
  }
}

export function createFakeCtx() {
  const listeners = new Map()
  const disposers = []
  const services = new Map()
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    root: { fiber: { state: 2 } },
    fiber: { state: 2, entry: { id: 'lark-bridge', options: {} } },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    emit(event, ...args) { return (listeners.get(event) ?? []).map(fn => fn(...args)) },
    effect(fn, _label) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return cleanup
    },
    inject(_deps, fn) {
      const scope = new Proxy({}, {
        get(_target, prop) {
          if (prop === 'effect') return ctx.effect
          if (prop === 'on') return ctx.on
          if (prop in ctx) return ctx[prop]
          return ctx.get(prop)
        },
      })
      fn(scope)
    },
    get(name) { return services.get(name) },
    async disposeAll() { for (const d of disposers.splice(0).reverse()) await d() },
    listeners,
    services,
  }
  return ctx
}

export async function flushMicrotasks(times = 6) {
  for (let i = 0; i < times; i++) await Promise.resolve()
}
