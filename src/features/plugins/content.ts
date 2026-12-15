import {PluginError, PROTOCOL_LIMITS, validateProtocolPayload} from '../../../packages/plugin-sdk/contract.mjs'
import type {BrowseRequest, BrowseResult, ContentEntry, ResolveCandidate, ResolveRequest, ResolveResult} from '../../../packages/plugin-sdk/sdk.mjs'
import {canonicalKey, createCallContext, deriveCallContext, isCallContextExpired, linkAbortSignals, remainingBudgetMs, type PluginCallContext, type PluginCallOwner, type PluginCallScope} from './callContext'
import {InflightQueryPool} from './inflightQueries'

export type DirectoryQuery = Pick<BrowseRequest, 'directory' | 'sort' | 'filters' | 'limit'>
export type RequestOptions = {signal?: AbortSignal; context?: PluginCallContext; timeoutMs?: number}
export type DirectorySource = {
  readonly key: string
  readonly signal?: AbortSignal
  readonly accountSession?: string
  readonly authScope?: PluginCallScope
  readonly authVersion?: string
  readonly owner?: PluginCallOwner
  check: () => void
  browse: (query: BrowseRequest, signal: AbortSignal, context?: PluginCallContext) => Promise<unknown>
  metadata?: (kind: 'artwork' | 'lyrics' | 'details', input: {directory: string; listRevision: string; sourceEntryId: string; resource?: string}, signal: AbortSignal, context?: PluginCallContext) => Promise<unknown>
  resolve?: (id: string, query: ResolveRequest, signal: AbortSignal, context?: PluginCallContext) => Promise<unknown>
}
export type ContentDirectoryOptions = {pool?: InflightQueryPool; now?: () => number}
export type SnapshotAuth = {
  readonly accountSession: string
  readonly authScope: PluginCallScope
  readonly authVersion: string
}
export type Snapshot = {
  readonly owner: string
  readonly query: string
  readonly auth: SnapshotAuth
  readonly revision: string
  readonly ids: readonly string[]
  readonly items: ReadonlyMap<string, ContentEntry>
  readonly next?: string
  readonly total?: number
  readonly continuous: boolean
  readonly reread: boolean
  readonly order?: NonNullable<BrowseResult['order']>
}
export type FixedOrder = {snapshot: Snapshot; ids: readonly string[]; digest: string; index: number}

let nextDirectoryInstanceId = 0
const loadedEntriesBySnapshot = new WeakMap<Snapshot, WeakSet<ContentEntry>>()

function invalid(reason: string): never {
  throw new PluginError('invalid_argument', reason)
}
function stale(): never {
  throw new PluginError('stale_context', '目录已更新')
}
function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw new PluginError('cancelled', '目录读取已取消')
}
function normalizeOptions(input?: AbortSignal | RequestOptions): RequestOptions {
  if (!input) return {}
  if (typeof (input as AbortSignal).aborted === 'boolean' && typeof (input as AbortSignal).addEventListener === 'function') return {signal: input as AbortSignal}
  return input as RequestOptions
}
function queryFor(input: DirectoryQuery): DirectoryQuery {
  const {directory, sort, filters, limit} = input
  const ordered = filters?.map(({key, value}) => ({key, value})).sort((a, b) => a.key.localeCompare(b.key) || a.value.localeCompare(b.value))
  return validateProtocolPayload('BrowseRequest', {directory, ...(sort !== undefined && {sort}), ...(ordered && {filters: ordered}), limit: limit ?? PROTOCOL_LIMITS.pageEntries})
}
export async function orderDigest(ids: readonly string[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(ids))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
}
function checkedPage(request: BrowseRequest, raw: unknown) {
  const page = validateProtocolPayload('BrowseResult', raw)
  if (page.directory !== request.directory || (request.listRevision !== undefined && request.listRevision !== page.listRevision)) stale()
  if (page.items.length > (request.limit ?? PROTOCOL_LIMITS.pageEntries)) invalid('来源返回了超出请求范围的条目')
  if (page.continuous && (page.order || page.total !== undefined)) invalid('连续目录不能声明固定顺序')
  return page
}
function checkContinuity(previous: Snapshot | undefined, page: BrowseResult, total: number | undefined, continuous: boolean) {
  if (!previous) return
  if (previous.reread !== page.reread || previous.continuous !== continuous || (previous.total !== undefined && previous.total !== total)) stale()
}
function appendPage(owner: string, query: string, auth: SnapshotAuth, page: BrowseResult, previous?: Snapshot): Snapshot {
  const continuous = page.continuous ?? previous?.continuous ?? false
  const total = page.total ?? previous?.total
  checkContinuity(previous, page, total, continuous)
  const items = new Map(previous?.items)
  for (const entry of page.items) {
    const duplicate = items.get(entry.sourceEntryId)
    if (duplicate && duplicate.title !== entry.title) stale()
    if (!duplicate) items.set(entry.sourceEntryId, entry)
  }
  if (previous && page.next && items.size === previous.items.size) invalid('目录分页没有新增条目')
  if (total !== undefined && (items.size > total || (!page.next && items.size !== total && !page.order))) invalid('目录条目数与声明不符')
  const order = previous?.order ?? page.order
  if (order && (!page.reread || total === undefined || continuous || order.offset !== 0)) invalid('顺序清单需要可重读的固定目录')
  const frozenAuth = previous?.auth ?? Object.freeze({...auth})
  return Object.freeze({owner, query, auth: frozenAuth, revision: page.listRevision, items, ids: Object.freeze([...items.keys()]), next: page.next, total, reread: page.reread, continuous, order})
}
function checkChunk(part: BrowseResult, offset: number, first: Snapshot) {
  const chunk = part.order
  if (!chunk || !part.reread || chunk.offset !== offset || chunk.digest !== first.order?.digest || part.total !== first.total || !chunk.ids.length) stale()
  return chunk.ids
}

// A directory object belongs to one authorization and one canonical query.
// Readers keep the last committed snapshot until an entire reply has passed.
export class ContentDirectory {
  private state?: Snapshot
  private readonly listeners = new Set<() => void>()
  private cursors = new Set<string>()
  private closed = false
  private refreshEpoch = 0
  private nextSnapshotId = 0
  private readonly snapshotIds = new WeakMap<Snapshot, number>()
  private activeRefresh?: {epoch: number; controller: AbortController; promise: Promise<Snapshot>}
  private recoveryRefresh?: {epoch: number; promise: Promise<Snapshot>}
  private readonly pool: InflightQueryPool
  private readonly now: () => number
  private readonly lifecycle = new AbortController()
  private readonly directoryTag: string
  private readonly pageTag: string
  private readonly detachSource?: () => void
  private readonly boundAuthScope: PluginCallScope
  private boundAccountSession?: string
  private boundAuthVersion?: string
  readonly query: DirectoryQuery
  readonly key: string
  subscribe = (callback: () => void) => {
    this.listeners.add(callback)
    return () => {
      this.listeners.delete(callback)
    }
  }
  constructor(
    private readonly source: DirectorySource,
    input: DirectoryQuery,
    options?: ContentDirectoryOptions
  ) {
    this.query = queryFor(input)
    this.key = JSON.stringify([source.key, this.query])
    this.pool = options?.pool ?? new InflightQueryPool()
    this.now = options?.now ?? Date.now
    this.boundAuthScope = source.authScope ?? 'foreground'
    this.boundAccountSession = source.accountSession
    this.boundAuthVersion = source.authVersion
    this.directoryTag = `dir:${this.key}:${++nextDirectoryInstanceId}`
    this.pageTag = `${this.directoryTag}:page`
    if (source.signal) {
      const onAbort = () => {
        this.activeRefresh?.controller.abort()
        let error: unknown = new PluginError('stale_context', '内容来源已失效')
        try {
          this.source.check()
        } catch (thrown) {
          error = thrown
        }
        this.pool.invalidateTag(this.directoryTag, () => error)
      }
      source.signal.addEventListener('abort', onAbort, {once: true})
      this.detachSource = () => source.signal?.removeEventListener('abort', onAbort)
      if (source.signal.aborted) onAbort()
    }
  }
  get current() {
    this.assertOpen()
    return this.state
  }
  get inFlightCount() {
    return this.pool.countByTag(this.directoryTag) + (this.activeRefresh ? 1 : 0)
  }
  private assertOpen() {
    this.source.check()
    if (this.closed) stale()
  }
  private epochTag(epoch: number) {
    return `${this.directoryTag}:epoch:${epoch}`
  }
  private snapshotAuth(context: PluginCallContext): SnapshotAuth {
    return Object.freeze({
      accountSession: context.accountSession ?? this.boundAccountSession ?? this.source.accountSession ?? '',
      authScope: context.authScope,
      authVersion: context.authVersion ?? this.boundAuthVersion ?? this.source.authVersion ?? ''
    })
  }
  private scopePartition(context: PluginCallContext) {
    const auth = this.snapshotAuth(context)
    return [this.source.key, auth.accountSession, auth.authScope, auth.authVersion]
  }
  private assertScopeBinding(context: PluginCallContext, lock: boolean) {
    if (context.authScope !== this.boundAuthScope) {
      throw new PluginError('permission_denied', '目录授权范围不匹配')
    }
    const requestedSession = context.accountSession ?? this.source.accountSession ?? ''
    if (this.boundAccountSession !== undefined && requestedSession !== this.boundAccountSession) {
      throw new PluginError('stale_context', '目录账号会话已变更')
    }
    const requestedVersion = context.authVersion ?? this.source.authVersion ?? ''
    if (this.boundAuthVersion !== undefined && requestedVersion !== this.boundAuthVersion) {
      throw new PluginError('stale_context', '目录授权版本已变更')
    }
    if (lock) {
      this.boundAccountSession ??= requestedSession
      this.boundAuthVersion ??= requestedVersion
    }
  }
  private resolveCallContext(options: RequestOptions): {context: PluginCallContext; dispose: () => void} {
    const now = this.now()
    if (options.context) {
      const linked = linkAbortSignals(options.context.signal, options.signal)
      if (options.timeoutMs === undefined && linked.signal === options.context.signal) return {context: options.context, dispose: linked.dispose}
      return {
        context: deriveCallContext(options.context, {
          ...(options.timeoutMs !== undefined && {deadlineMs: now + Math.max(0, Math.floor(options.timeoutMs))}),
          signal: linked.signal,
          now
        }),
        dispose: linked.dispose
      }
    }
    return {
      context: createCallContext({
        accountSession: this.boundAccountSession ?? this.source.accountSession,
        authScope: this.boundAuthScope,
        authVersion: this.boundAuthVersion ?? this.source.authVersion,
        owner: this.source.owner,
        budgetMs: options.timeoutMs,
        signal: options.signal,
        now
      }),
      dispose: () => {}
    }
  }
  private validateCall(options: RequestOptions, context: PluginCallContext) {
    this.assertScopeBinding(context, false)
    checkSignal(options.signal)
    checkSignal(context.signal)
    if (isCallContextExpired(context, this.now())) throw new PluginError('timeout', '请求已超时')
    this.assertScopeBinding(context, true)
  }
  close() {
    this.closed = true
    this.refreshEpoch++
    this.activeRefresh?.controller.abort()
    this.activeRefresh = undefined
    this.detachSource?.()
    this.lifecycle.abort()
    this.pool.invalidateTag(this.pageTag, () => new PluginError('stale_context', '目录已关闭'))
    this.state = undefined
    this.cursors.clear()
    this.listeners.clear()
    this.recoveryRefresh = undefined
  }
  async ensure(options: RequestOptions = {}): Promise<Snapshot> {
    this.assertOpen()
    const opts = normalizeOptions(options)
    const {context, dispose} = this.resolveCallContext(opts)
    try {
      this.validateCall(opts, context)
      if (this.state) return this.state
      return await this.pool.run(
        {
          key: canonicalKey(['ensure', this.directoryTag, this.scopePartition(context), this.query, this.refreshEpoch]),
          context,
          tags: [this.directoryTag, this.pageTag, this.epochTag(this.refreshEpoch)],
          sourceSignal: this.source.signal,
          check: () => this.assertOpen(),
          now: this.now
        },
        async (sharedSignal, sharedContext) => {
          const myEpoch = this.refreshEpoch
          const page = await this.fetchPage(undefined, sharedSignal, sharedContext)
          this.assertOpen()
          if (isCallContextExpired(sharedContext, this.now())) throw new PluginError('timeout', '请求已超时')
          if (this.refreshEpoch !== myEpoch || sharedSignal.aborted) stale()
          if (this.state) return this.state
          const cursors = new Set<string>()
          if (page.next && cursors.has(page.next)) invalid('目录游标重复')
          if (page.next) cursors.add(page.next)
          const next = appendPage(this.source.key, this.key, this.snapshotAuth(sharedContext), page)
          this.cursors = cursors
          this.state = next
          this.snapshotIds.set(next, ++this.nextSnapshotId)
          for (const notify of this.listeners) notify()
          return next
        }
      )
    } finally {
      dispose()
    }
  }
  private async request(input: BrowseRequest, signal: AbortSignal, context: PluginCallContext, checkDirectory = true) {
    checkSignal(signal)
    if (checkDirectory) this.assertOpen()
    else this.source.check()
    const data = await this.source.browse(validateProtocolPayload('BrowseRequest', input), signal, context)
    if (checkDirectory) this.assertOpen()
    else this.source.check()
    checkSignal(signal)
    if (isCallContextExpired(context, this.now())) throw new PluginError('timeout', '请求已超时')
    return checkedPage(input, data)
  }
  private async readIds(snapshot: Snapshot, entries: string[], signal: AbortSignal | undefined, context: PluginCallContext) {
    const request = {...this.query, listRevision: snapshot.revision, entries, limit: entries.length}
    const linked = linkAbortSignals(signal ?? context.signal, this.lifecycle.signal)
    const poolContext = deriveCallContext(context, {signal: linked.signal})
    try {
      const items = await this.pool.run(
        {
          key: canonicalKey(['entries', this.scopePartition(poolContext), this.query, snapshot.revision, entries]),
          context: poolContext,
          tags: [this.directoryTag],
          sourceSignal: this.source.signal,
          check: () => this.assertOpen(),
          now: this.now
        },
        async (sharedSignal, sharedContext) => {
          const page = await this.request(request, sharedSignal, sharedContext, false)
          if (!page.reread || (page.total !== undefined && page.total !== snapshot.total) || page.items.length !== entries.length || page.items.some(item => !entries.includes(item.sourceEntryId))) stale()
          const lookup = new Map(page.items.map(item => [item.sourceEntryId, item]))
          return entries.map(id => lookup.get(id) ?? stale())
        }
      )
      const loaded = loadedEntriesBySnapshot.get(snapshot) ?? new WeakSet<ContentEntry>()
      loadedEntriesBySnapshot.set(snapshot, loaded)
      for (const item of items) loaded.add(item)
      return items
    } finally {
      linked.dispose()
    }
  }
  private async fetchPage(previous: Snapshot | undefined, signal: AbortSignal, context: PluginCallContext): Promise<BrowseResult> {
    if (!previous) return this.request(this.query, signal, context)
    const input = {...this.query, listRevision: previous.revision}
    if (previous.next) return this.request({...input, cursor: previous.next}, signal, context)
    const offset = previous.ids.length
    const part = await this.request({...input, orderOffset: offset}, signal, context)
    const ids = checkChunk(part, offset, previous).slice(0, this.query.limit ?? PROTOCOL_LIMITS.pageEntries)
    if (ids.some(id => previous.items.has(id)) || new Set(ids).size !== ids.length) stale()
    const items: ContentEntry[] = []
    for (let i = 0; i < ids.length; i += 32) items.push(...(await this.readIds(previous, ids.slice(i, i + 32), signal, context)))
    return {...part, order: previous.order, items}
  }
  async refresh(options: RequestOptions = {}): Promise<Snapshot> {
    this.assertOpen()
    const opts = normalizeOptions(options)
    const {context, dispose} = this.resolveCallContext(opts)
    try {
      this.validateCall(opts, context)
    } catch (error) {
      dispose()
      throw error
    }
    const myEpoch = ++this.refreshEpoch
    this.activeRefresh?.controller.abort()
    this.pool.invalidateTag(this.pageTag, () => new PluginError('stale_context', '目录已更新'))
    const task = new AbortController()
    let timedOut = false
    const timer = setTimeout(
      () => {
        timedOut = true
        task.abort()
      },
      Math.min(2_147_483_647, Math.max(0, remainingBudgetMs(context, this.now())))
    )
    const onConsumerAbort = () => task.abort()
    const onSourceAbort = () => task.abort()
    context.signal?.addEventListener('abort', onConsumerAbort, {once: true})
    this.source.signal?.addEventListener('abort', onSourceAbort, {once: true})
    let cleaned = false
    let rejectAbort!: (reason: unknown) => void
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject
    })
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearTimeout(timer)
      context.signal?.removeEventListener('abort', onConsumerAbort)
      this.source.signal?.removeEventListener('abort', onSourceAbort)
      task.signal.removeEventListener('abort', onTaskAbort)
      dispose()
      if (this.activeRefresh?.controller === task) this.activeRefresh = undefined
    }
    const abortedError = () => {
      if (timedOut) return new PluginError('timeout', '目录读取已超时')
      try {
        this.source.check()
      } catch (error) {
        return error
      }
      if (this.closed) return new PluginError('stale_context', '目录已更新')
      if (this.refreshEpoch !== myEpoch) return new PluginError('cancelled', '目录读取已取消')
      if (this.source.signal?.aborted) return new PluginError('stale_context', '内容来源已失效')
      return new PluginError('cancelled', '目录读取已取消')
    }
    const onTaskAbort = () => {
      cleanup()
      rejectAbort(abortedError())
    }
    task.signal.addEventListener('abort', onTaskAbort, {once: true})
    const refreshContext = deriveCallContext(context, {signal: task.signal, deadlineMs: context.deadlineMs, now: this.now()})
    const work = (async () => {
      try {
        const page = await this.fetchPage(undefined, task.signal, refreshContext)
        this.assertOpen()
        if (this.closed) stale()
        if (this.refreshEpoch !== myEpoch || task.signal.aborted) throw abortedError()
        if (isCallContextExpired(refreshContext, this.now())) throw new PluginError('timeout', '目录读取已超时')
        const cursors = new Set<string>()
        if (page.next && cursors.has(page.next)) invalid('目录游标重复')
        if (page.next) cursors.add(page.next)
        const next = appendPage(this.source.key, this.key, this.snapshotAuth(refreshContext), page)
        this.cursors = cursors
        this.state = next
        this.snapshotIds.set(next, ++this.nextSnapshotId)
        for (const notify of this.listeners) notify()
        return next
      } catch (error) {
        if (timedOut) throw new PluginError('timeout', '目录读取已超时')
        if (this.refreshEpoch !== myEpoch || task.signal.aborted) {
          const code = (error as {code?: string})?.code
          if (code === 'permission_denied' || code === 'stale_context') throw error
          throw abortedError()
        }
        throw error
      } finally {
        cleanup()
      }
    })()
    if (task.signal.aborted && !cleaned) onTaskAbort()
    const promise = Promise.race([work, abortPromise])
    void work.catch(() => undefined)
    if (!task.signal.aborted) this.activeRefresh = {epoch: myEpoch, controller: task, promise}
    return promise
  }
  private recover(epoch: number, options: RequestOptions): Promise<Snapshot> {
    if (this.recoveryRefresh?.epoch === epoch) return this.recoveryRefresh.promise
    const promise = Promise.resolve().then(() => this.refresh(options))
    this.recoveryRefresh = {epoch, promise}
    return promise
  }
  private async recoverAfterStale(expected: Snapshot, expectedEpoch: number, opts: RequestOptions, context: PluginCallContext) {
    if (this.closed || this.state !== expected || opts.signal?.aborted || context.signal?.aborted) return
    const pending = this.recoveryRefresh?.epoch === expectedEpoch ? this.recoveryRefresh.promise : undefined
    if (pending) {
      await pending.catch(() => undefined)
      return
    }
    if (this.refreshEpoch === expectedEpoch && !this.activeRefresh) {
      await this.recover(expectedEpoch, opts).catch(() => undefined)
    }
  }
  async more(expected: Snapshot, options: RequestOptions = {}): Promise<Snapshot> {
    this.assertOpen()
    const opts = normalizeOptions(options)
    const {context, dispose} = this.resolveCallContext(opts)
    try {
      this.validateCall(opts, context)
      this.requireSnapshot(expected, context)
      if (expected !== this.state) stale()
      if (!expected.next && !(expected.order && expected.total !== undefined && expected.items.size < expected.total)) return expected
      const expectedEpoch = this.refreshEpoch
      const expectedSnapshotId = this.snapshotIds.get(expected)
      if (!expectedSnapshotId) stale()
      const token = expected.next ? {cursor: expected.next} : {orderOffset: expected.ids.length}
      try {
        return await this.pool.run(
          {
            key: canonicalKey(['more', this.directoryTag, this.scopePartition(context), this.query, expectedSnapshotId, expected.revision, token]),
            context,
            tags: [this.directoryTag, this.pageTag, this.epochTag(expectedEpoch)],
            sourceSignal: this.source.signal,
            check: () => this.assertOpen(),
            now: this.now
          },
          async (sharedSignal, sharedContext) => {
            const page = await this.fetchPage(expected, sharedSignal, sharedContext)
            this.assertOpen()
            if (isCallContextExpired(sharedContext, this.now())) throw new PluginError('timeout', '请求已超时')
            if (this.refreshEpoch !== expectedEpoch || this.state !== expected || sharedSignal.aborted) stale()
            if (page.next && this.cursors.has(page.next)) invalid('目录游标重复')
            const cursors = new Set(this.cursors)
            if (page.next) cursors.add(page.next)
            const next = appendPage(this.source.key, this.key, this.snapshotAuth(sharedContext), page, expected)
            this.cursors = cursors
            this.state = next
            this.snapshotIds.set(next, ++this.nextSnapshotId)
            for (const notify of this.listeners) notify()
            return next
          }
        )
      } catch (error) {
        if ((error as {code?: string})?.code === 'stale_context') {
          await this.recoverAfterStale(expected, expectedEpoch, opts, context)
        }
        throw error
      }
    } finally {
      dispose()
    }
  }
  private requireSnapshot(snapshot: Snapshot, context: PluginCallContext) {
    this.assertOpen()
    if (snapshot.owner !== this.source.key || snapshot.query !== this.key || !snapshot.auth) stale()
    const expected = this.snapshotAuth(context)
    if (snapshot.auth.authScope !== this.boundAuthScope || snapshot.auth.authScope !== expected.authScope) {
      throw new PluginError('permission_denied', '快照授权范围不匹配')
    }
    if (snapshot.auth.accountSession !== expected.accountSession || snapshot.auth.authVersion !== expected.authVersion) {
      stale()
    }
  }
  private async readOrderChunk(snapshot: Snapshot, offset: number, signal: AbortSignal | undefined, context: PluginCallContext) {
    const linked = linkAbortSignals(signal ?? context.signal, this.lifecycle.signal)
    const poolContext = deriveCallContext(context, {signal: linked.signal})
    try {
      return await this.pool.run(
        {
          key: canonicalKey(['orderChunk', this.scopePartition(poolContext), this.query, snapshot.revision, offset]),
          context: poolContext,
          tags: [this.directoryTag],
          sourceSignal: this.source.signal,
          check: () => this.assertOpen(),
          now: this.now
        },
        async (sharedSignal, sharedContext) => {
          const part = await this.request({...this.query, listRevision: snapshot.revision, orderOffset: offset}, sharedSignal, sharedContext, false)
          return checkChunk(part, offset, snapshot)
        }
      )
    } finally {
      linked.dispose()
    }
  }
  private async ordered(snapshot: Snapshot, signal: AbortSignal | undefined, context: PluginCallContext) {
    const total = snapshot.total
    if (total === undefined || !snapshot.order) invalid('缺少顺序清单')
    const ids = [...snapshot.order.ids]
    if (!ids.length && total) invalid('空的顺序分块')
    while (ids.length < total) {
      ids.push(...(await this.readOrderChunk(snapshot, ids.length, signal, context)))
    }
    if (ids.length !== total || new Set(ids).size !== total || snapshot.ids.some((id, i) => id !== ids[i])) invalid('目录顺序与已显示内容不一致')
    return ids
  }
  async freeze(snapshot: Snapshot, selected: string, signalOrOptions?: AbortSignal | RequestOptions): Promise<FixedOrder> {
    this.assertOpen()
    const opts = normalizeOptions(signalOrOptions)
    const {context, dispose} = this.resolveCallContext(opts)
    try {
      this.validateCall(opts, context)
      this.requireSnapshot(snapshot, context)
      if (snapshot.continuous) invalid('连续目录使用追加播放')
      if (!snapshot.order && !snapshot.items.has(selected)) stale()
      let current = snapshot
      if (!snapshot.order) {
        while (current.next) current = await this.more(current, {context})
      }
      const ids = snapshot.order ? await this.ordered(snapshot, context.signal, context) : [...current.ids]
      const digest = await orderDigest(ids)
      checkSignal(context.signal)
      this.assertOpen()
      if (isCallContextExpired(context, this.now())) throw new PluginError('timeout', '请求已超时')
      if (current !== this.state || (snapshot.order && digest !== snapshot.order.digest)) stale()
      const index = ids.indexOf(selected)
      if (index < 0) stale()
      return {snapshot: current, ids: Object.freeze(ids), digest, index}
    } finally {
      dispose()
    }
  }
  async range(order: FixedOrder, start: number, count: number, signalOrOptions?: AbortSignal | RequestOptions) {
    this.assertOpen()
    const opts = normalizeOptions(signalOrOptions)
    const {context, dispose} = this.resolveCallContext(opts)
    try {
      const {snapshot} = order
      this.validateCall(opts, context)
      this.requireSnapshot(snapshot, context)
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 0) invalid('读取位置无效')
      const ids = order.ids.slice(start, start + count)
      return await this.entries(order, ids, {context})
    } finally {
      dispose()
    }
  }
  async entries(order: FixedOrder, ids: readonly string[], signalOrOptions?: AbortSignal | RequestOptions) {
    this.assertOpen()
    const opts = normalizeOptions(signalOrOptions)
    const {context, dispose} = this.resolveCallContext(opts)
    try {
      const {snapshot} = order
      this.validateCall(opts, context)
      this.requireSnapshot(snapshot, context)
      const data = new Map<string, ContentEntry>()
      const missing = ids.filter(id => !snapshot.items.has(id))
      for (let offset = 0; offset < missing.length; offset += 32) {
        const chunk = missing.slice(offset, offset + 32)
        for (const item of await this.readIds(snapshot, chunk, context.signal, context)) data.set(item.sourceEntryId, item)
      }
      return ids.map(id => snapshot.items.get(id) ?? data.get(id) ?? stale())
    } finally {
      dispose()
    }
  }
  private checkEntry(snapshot: Snapshot, entry: ContentEntry, context: PluginCallContext) {
    this.requireSnapshot(snapshot, context)
    if (snapshot.items.get(entry.sourceEntryId) !== entry && !loadedEntriesBySnapshot.get(snapshot)?.has(entry)) stale()
  }
  async metadata(snapshot: Snapshot, entry: ContentEntry, kind: 'artwork' | 'lyrics' | 'details', signalOrOptions?: AbortSignal | RequestOptions) {
    this.assertOpen()
    const opts = normalizeOptions(signalOrOptions)
    const {context, dispose} = this.resolveCallContext(opts)
    const linked = linkAbortSignals(context.signal, this.lifecycle.signal)
    const poolContext = linked.signal === context.signal ? context : deriveCallContext(context, {signal: linked.signal})
    try {
      this.validateCall(opts, context)
      this.checkEntry(snapshot, entry, context)
      const metadata = this.source.metadata
      if (!metadata) return
      const input = {directory: this.query.directory, listRevision: snapshot.revision, sourceEntryId: entry.sourceEntryId, ...(kind === 'artwork' && entry.artwork && {resource: entry.artwork})}
      return await this.pool.run(
        {
          key: canonicalKey(['metadata', this.scopePartition(poolContext), this.query, snapshot.revision, kind, entry.sourceEntryId, input.resource ?? null]),
          context: poolContext,
          tags: [this.directoryTag],
          sourceSignal: this.source.signal,
          check: () => this.assertOpen(),
          now: this.now
        },
        async (sharedSignal, sharedContext) => {
          const result = await metadata(kind, input, sharedSignal, sharedContext)
          this.source.check()
          checkSignal(sharedSignal)
          if (isCallContextExpired(sharedContext, this.now())) throw new PluginError('timeout', '请求已超时')
          if (kind === 'artwork' && result !== null && (typeof result !== 'string' || result.length > 64)) invalid('封面需要返回当前来源的图片引用')
          return result
        }
      )
    } finally {
      linked.dispose()
      dispose()
    }
  }
  async resolve(snapshot: Snapshot, id: string, entry: ContentEntry, purpose: ResolveRequest['purpose'], signalOrOptions?: AbortSignal | RequestOptions): Promise<ResolveResult> {
    this.assertOpen()
    const opts = normalizeOptions(signalOrOptions)
    const {context, dispose} = this.resolveCallContext(opts)
    const linked = linkAbortSignals(context.signal, this.lifecycle.signal)
    const poolContext = linked.signal === context.signal ? context : deriveCallContext(context, {signal: linked.signal})
    try {
      this.validateCall(opts, context)
      this.checkEntry(snapshot, entry, context)
      const resolve = this.source.resolve
      if (!resolve) throw new PluginError('unsupported', '来源未声明解析能力')
      const input = validateProtocolPayload('ResolveRequest', {directory: this.query.directory, listRevision: snapshot.revision, sourceEntryId: entry.sourceEntryId, purpose})
      return await this.pool.run(
        {
          key: canonicalKey(['resolve', this.scopePartition(poolContext), this.query, snapshot.revision, id, entry.sourceEntryId, purpose]),
          context: poolContext,
          tags: [this.directoryTag],
          sourceSignal: this.source.signal,
          check: () => this.assertOpen(),
          now: this.now
        },
        async (sharedSignal, sharedContext) => {
          const result = await resolve(id, input, sharedSignal, sharedContext)
          this.source.check()
          checkSignal(sharedSignal)
          if (isCallContextExpired(sharedContext, this.now())) throw new PluginError('timeout', '请求已超时')
          return validateProtocolPayload('ResolveResult', result)
        }
      )
    } finally {
      linked.dispose()
      dispose()
    }
  }
}

// Bind manual choices to occurrence IDs, not to a title or shared track.
export class ContentBindings {
  private readonly choices = new Map<string, ResolveCandidate>()
  private key(snapshot: Snapshot, id: string) {
    return canonicalKey([snapshot.owner, snapshot.query, snapshot.auth?.accountSession ?? '', snapshot.auth?.authScope ?? '', snapshot.auth?.authVersion ?? '', snapshot.revision, id])
  }
  set(snapshot: Snapshot, id: string, value: ResolveCandidate) {
    this.choices.set(this.key(snapshot, id), validateProtocolPayload('ResolveCandidate', value))
  }
  get(snapshot: Snapshot, id: string) {
    return this.choices.get(this.key(snapshot, id))
  }
  clear() {
    this.choices.clear()
  }
}
