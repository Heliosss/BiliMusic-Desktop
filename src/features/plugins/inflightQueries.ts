import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {deriveCallContext, remainingBudgetMs, type PluginCallContext} from './callContext'

export type InflightRunOptions = {
  key: string
  context: PluginCallContext
  tags?: readonly string[]
  sourceSignal?: AbortSignal
  check?: () => void
  now?: () => number
}

type InflightConsumer = {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  signal?: AbortSignal
  check?: () => void
  deadlineMs: number
  cleanup: () => void
  done: boolean
}

type InflightEntry = {
  key: string
  controller: AbortController
  deadlineMs: number
  tags: Set<string>
  consumers: Set<InflightConsumer>
  settled: boolean
  check?: () => void
  timer?: ReturnType<typeof setTimeout>
  detachSource?: () => void
  now: () => number
}

const MAX_TIMEOUT_DELAY_MS = 2_147_483_647

function clampDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.min(MAX_TIMEOUT_DELAY_MS, Math.floor(ms))
}

export class InflightQueryPool {
  private readonly entries = new Map<string, InflightEntry>()

  get size(): number {
    return this.entries.size
  }

  countByTag(tag: string): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.tags.has(tag)) count++
    }
    return count
  }

  inFlightKeys(): string[] {
    return [...this.entries.keys()]
  }

  async run<T>(options: InflightRunOptions, execute: (signal: AbortSignal, context: PluginCallContext) => Promise<T>): Promise<T> {
    options.check?.()
    if (options.sourceSignal?.aborted) {
      options.check?.()
      throw new PluginError('stale_context', '内容来源已失效')
    }
    if (options.context.signal?.aborted) throw new PluginError('cancelled', '请求已取消')
    const now = options.now ?? Date.now
    if (remainingBudgetMs(options.context, now()) <= 0) throw new PluginError('timeout', '请求已超时')

    const existing = this.entries.get(options.key)
    if (existing) {
      if (existing.deadlineMs <= now()) {
        this.failEntry(existing, new PluginError('timeout', '请求已超时'))
        throw new PluginError('timeout', '请求已超时')
      }
      for (const tag of options.tags ?? []) existing.tags.add(tag)
      const cancelExisting = (consumer: InflightConsumer, error: unknown) => {
        if (consumer.done) return
        consumer.done = true
        consumer.cleanup()
        existing.consumers.delete(consumer)
        consumer.reject(error)
        if (existing.consumers.size === 0 && !existing.settled) {
          this.removeEntry(existing)
          existing.settled = true
          this.disposeEntry(existing)
          existing.controller.abort()
        }
      }
      const {consumer, promise} = this.createConsumer<T>(existing, options.context, options.check, now, cancelExisting)
      existing.consumers.add(consumer)
      return promise
    }

    const entry: InflightEntry = {
      key: options.key,
      controller: new AbortController(),
      deadlineMs: options.context.deadlineMs,
      tags: new Set(options.tags ?? []),
      consumers: new Set(),
      settled: false,
      check: options.check,
      now
    }

    const cancelConsumer = (consumer: InflightConsumer, error: unknown) => {
      if (consumer.done) return
      consumer.done = true
      consumer.cleanup()
      entry.consumers.delete(consumer)
      consumer.reject(error)
      if (entry.consumers.size === 0 && !entry.settled) {
        this.removeEntry(entry)
        entry.settled = true
        this.disposeEntry(entry)
        entry.controller.abort()
      }
    }

    const onSourceAbort = () => {
      if (entry.settled) return
      let error: unknown = new PluginError('stale_context', '内容来源已失效')
      try {
        options.check?.()
      } catch (thrown) {
        error = thrown
      }
      this.failEntry(entry, error)
    }

    entry.timer = setTimeout(
      () => {
        if (entry.settled) return
        this.failEntry(entry, new PluginError('timeout', '请求已超时'))
      },
      clampDelay(entry.deadlineMs - now())
    )
    if (options.sourceSignal) {
      options.sourceSignal.addEventListener('abort', onSourceAbort, {once: true})
      entry.detachSource = () => options.sourceSignal?.removeEventListener('abort', onSourceAbort)
    }

    const {consumer: firstConsumer, promise} = this.createConsumer<T>(entry, options.context, options.check, now, cancelConsumer)
    entry.consumers.add(firstConsumer)
    this.entries.set(entry.key, entry)

    const underlyingContext = deriveCallContext(options.context, {signal: entry.controller.signal, deadlineMs: entry.deadlineMs})
    const executeEntry = async () => {
      try {
        const value = await execute(entry.controller.signal, underlyingContext)
        this.resolveEntry(entry, value)
      } catch (error) {
        this.rejectEntry(entry, error)
      }
    }
    void executeEntry()
    return promise
  }

  private resolveEntry(entry: InflightEntry, value: unknown) {
    if (entry.settled) return
    entry.settled = true
    this.removeEntry(entry)
    this.disposeEntry(entry)
    const currentTime = entry.now()
    const groupExpired = entry.deadlineMs <= currentTime
    const consumers = [...entry.consumers]
    entry.consumers.clear()
    for (const current of consumers) {
      if (current.done) continue
      current.done = true
      current.cleanup()
      this.deliverToConsumer(current, value, currentTime, groupExpired)
    }
  }

  private deliverToConsumer(consumer: InflightConsumer, value: unknown, currentTime: number, groupExpired: boolean) {
    try {
      consumer.check?.()
    } catch (error) {
      consumer.reject(error)
      return
    }
    if (consumer.signal?.aborted) consumer.reject(new PluginError('cancelled', '请求已取消'))
    else if (groupExpired || consumer.deadlineMs <= currentTime) consumer.reject(new PluginError('timeout', '请求已超时'))
    else consumer.resolve(value)
  }

  private rejectEntry(entry: InflightEntry, error: unknown) {
    if (entry.settled) return
    entry.settled = true
    this.removeEntry(entry)
    this.disposeEntry(entry)
    const consumers = [...entry.consumers]
    entry.consumers.clear()
    for (const current of consumers) {
      if (current.done) continue
      current.done = true
      current.cleanup()
      current.reject(error)
    }
  }

  invalidate(predicate?: (key: string, tags: ReadonlySet<string>) => boolean, errorFactory?: () => unknown): void {
    for (const entry of [...this.entries.values()]) {
      if (predicate && !predicate(entry.key, entry.tags)) continue
      if (entry.settled) continue
      this.removeEntry(entry)
      entry.settled = true
      this.disposeEntry(entry)
      entry.controller.abort()
      const error = errorFactory ? errorFactory() : new PluginError('stale_context', '请求上下文已失效')
      const consumers = [...entry.consumers]
      entry.consumers.clear()
      for (const consumer of consumers) {
        if (consumer.done) continue
        consumer.done = true
        consumer.cleanup()
        consumer.reject(error)
      }
    }
  }

  invalidateTag(tag: string, errorFactory?: () => unknown): void {
    this.invalidate((_, tags) => tags.has(tag), errorFactory)
  }

  clear(errorFactory?: () => unknown): void {
    this.invalidate(undefined, errorFactory)
  }

  private failEntry(target: InflightEntry, error: unknown) {
    if (target.settled) return
    this.removeEntry(target)
    target.settled = true
    this.disposeEntry(target)
    target.controller.abort()
    const consumers = [...target.consumers]
    target.consumers.clear()
    for (const consumer of consumers) {
      if (consumer.done) continue
      consumer.done = true
      consumer.cleanup()
      consumer.reject(error)
    }
  }

  private removeEntry(entry: InflightEntry) {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
  }

  private disposeEntry(entry: InflightEntry) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    entry.detachSource?.()
    entry.detachSource = undefined
  }

  private createConsumer<T>(entry: InflightEntry, context: PluginCallContext, check: (() => void) | undefined, now: () => number, cancel: (consumer: InflightConsumer, error: unknown) => void): {consumer: InflightConsumer; promise: Promise<T>} {
    let resolvePromise!: (value: T) => void
    let rejectPromise!: (reason: unknown) => void
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    const consumer: InflightConsumer = {
      resolve: value => resolvePromise(value as T),
      reject: rejectPromise,
      signal: context.signal,
      check,
      deadlineMs: Math.min(entry.deadlineMs, context.deadlineMs),
      cleanup: () => {},
      done: false
    }
    const onAbort = () => {
      let error: unknown = new PluginError('cancelled', '请求已取消')
      try {
        check?.()
      } catch (thrown) {
        error = thrown
      }
      cancel(consumer, error)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    consumer.cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      context.signal?.removeEventListener('abort', onAbort)
    }
    if (context.signal) {
      context.signal.addEventListener('abort', onAbort, {once: true})
    }
    if (context.deadlineMs < entry.deadlineMs) {
      timer = setTimeout(() => cancel(consumer, new PluginError('timeout', '请求已超时')), clampDelay(context.deadlineMs - now()))
    }
    return {consumer, promise}
  }
}
