import {type PluginSession, type Call, requireAction, failure, integer, record, string, list} from './context'
import {prepareSource} from './sourceQueue'
import type {createContentRegistry, ContentSource} from './contentProviders'
import {orderDigest, type ContentDirectory, type DirectoryQuery, type FixedOrder, type Snapshot} from './content'
import {usePlayerStore, entryPlayer, playbackIntent} from '../player/playerStore'
import {playbackIndex} from '../player/queueJournal'
import {rowLabel, visibleRows, type QueueSourceAdapter} from '../player/entryPlayer'
import {newQueue, queueToken, type EntryQueue, type Occurrence, type QueueOrigin} from '../../domain/playbackQueue'
import {requireRandomUuid} from '../../shared/randomUuid'
import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import type {ContentEntry, ResolveCandidate} from '../../../packages/plugin-sdk/sdk.mjs'
import {musicHandlers, queueRevision, trackInfo, materialize, materializeWithGrants, type Handler} from './music'

type Registry = ReturnType<typeof createContentRegistry>
type SessionResolver = (plugin: string) => PluginSession | undefined
type RecoveryRecord = {
  sourceId: string
  queueId: string
  plugin: string
  digest: string
  accountSession: string
  query: DirectoryQuery
  listRevision: string
  orderDigest: string
  continuous: boolean
  hydrated: boolean
  selectedSourceEntryId?: string
  session: PluginSession
  choices: Map<string, ResolveCandidate>
  loaded: Map<string, ContentEntry>
  admittedIds: string[]
  inflight?: Promise<QueueSourceAdapter | undefined>
  adapter?: QueueSourceAdapter
}
type PendingEdit = {queueId: string; predictedRevision: number; latestToken: string; tail: Promise<void>; count: number}
function position(session: PluginSession, q: EntryQueue) {
  const token = queueToken(q)
  return {queueId: q.queueId, revision: session.handle('queueRevision', token, token), ...(q.current && {current: q.current})}
}
function model() {
  const state = usePlayerStore.getState()
  const q = playbackIndex.read(state)
  if (state.occurrences) return q
  return {...q, current: q.entries.find(r => r.track?.id === state.current?.id)?.queueEntryId}
}
function entry(session: PluginSession, row: Occurrence, i: number) {
  const t = row.track
  const item = row.content
  const artists = item?.artists ?? (t?.artist ? [t.artist] : undefined)
  const album = item?.album ?? t?.album
  const durationMs = item?.durationMs ?? (t ? Math.round(t.durationSeconds * 1000) : undefined)
  const display = {
    queueEntryId: row.queueEntryId,
    sourceEntryId: row.sourceEntryId,
    title: rowLabel(row, i),
    ...(artists && {artists}),
    ...(album && {album}),
    ...(durationMs !== undefined && {durationMs}),
    bindingVersion: row.bindingVersion,
    status: row.status
  }
  return t ? {...display, track: trackInfo(session, t).ref} : display
}
async function prepare(registry: Registry, session: PluginSession, snapshot: string | Snapshot, key: string | undefined, signal: AbortSignal) {
  const owner = registry.forPlugin(session.manifest.id)
  const directory = typeof snapshot === 'string' ? owner.open({directory: snapshot}) : owner.directories.get(snapshot.query)
  if (!directory) failure('stale_context', '列表已更新')
  const shown = typeof snapshot === 'string' ? await directory.ensure() : snapshot
  session.check()
  const selected = key ?? shown.ids[0]
  if (!selected || (!shown.order && !shown.items.has(selected)) || shown !== directory.current) failure('stale_context', '列表已更新')
  const result = await prepareSource(owner, directory, shown, selected, signal, (input, cancel) => materialize(session, input, cancel))
  result.adapter.read = ref => session.read('track', ref)
  session.check()
  if (signal.aborted || owner.signal.aborted) failure('cancelled', '操作已取消')
  const choices = new Map<string, ResolveCandidate>()
  const loaded = new Map<string, ContentEntry>()
  for (const row of result.queue.entries) {
    let choice = owner.bindings.get(shown, row.sourceEntryId)
    if (!choice && row.manual && row.content?.playback && (row.content.playback.kind === 'source' || row.content.playback.kind === 'track')) {
      choice = row.content.playback
    }
    if (choice) choices.set(row.sourceEntryId, choice)
    if (row.content) loaded.set(row.sourceEntryId, row.content)
  }
  return {...result, query: directory.query, accountSession: owner.accountSession, choices, loaded}
}
function canPrepareSynchronously(directory: ContentDirectory, snapshot: string | Snapshot, selected: string) {
  const shown = typeof snapshot === 'string' ? directory.current : snapshot
  return shown !== undefined && shown === directory.current && (shown.continuous || (!shown.next && (!shown.order || shown.order.ids.length === shown.total))) && shown.items.has(selected)
}
function admitQueue(queue: EntryQueue, title: string, sourceId: string, adapter: QueueSourceAdapter) {
  const store = usePlayerStore.getState() as {admitEntryQueue?: (input: unknown) => boolean}
  if (typeof store.admitEntryQueue === 'function') {
    return store.admitEntryQueue({queue, title, sourceId, adapter, selectNow: false})
  }
  entryPlayer.install(queue, title, sourceId, adapter)
  return true
}
function placement(raw: unknown) {
  return raw === 'next' || raw === 'last' ? raw : integer(raw)
}
function checkRevision(session: PluginSession, input: Record<string, unknown>) {
  if (session.read('queueRevision', input.revision) !== queueRevision()) failure('conflict', '队列已更新')
}
function checkContent(session: PluginSession, entries: Occurrence[]) {
  if (entries.some(({content}) => content?.playback && content.playback.kind !== 'track')) {
    session.allow('catalog.search', 'providers', 'bilibili')
    session.allow('catalog.search', 'kinds', 'video')
  }
}
function checkContentGrants(grants: ContentSource['grants'], entries: Occurrence[]) {
  if (!entries.some(({content}) => content?.playback && content.playback.kind !== 'track')) return
  for (const [field, value] of [
    ['providers', 'bilibili'],
    ['kinds', 'video']
  ] as const) {
    const grant = grants.find(item => item.name === 'catalog.search')
    if (!grant) failure('permission_denied', '此插件尚未获得所需权限')
    const scope = grant.scope ? record(grant.scope) : undefined
    const limit = scope?.[field]
    if (limit && !list(limit).includes(value)) failure('permission_denied', '此操作超出已授权范围')
  }
}
function wrapAdapter(sourceId: string, adapter: QueueSourceAdapter, record: RecoveryRecord): QueueSourceAdapter {
  const more = adapter.more
  if (!more) return adapter
  adapter.more = async cancel => {
    const rows = (await more(cancel)).map(row => (row.sourceId === sourceId ? row : {...row, sourceId}))
    record.orderDigest = adapter.origin.orderDigest
    for (const row of rows) {
      record.admittedIds.push(row.sourceEntryId)
      if (row.content) record.loaded.set(row.sourceEntryId, row.content)
    }
    return rows
  }
  return adapter
}
function applyHydratedRecord(record: RecoveryRecord, result: {queue: EntryQueue; adapter: QueueSourceAdapter; choices: Map<string, ResolveCandidate>; loaded: Map<string, ContentEntry>}) {
  const origin = result.adapter.origin
  record.hydrated = true
  record.listRevision = origin.listRevision
  record.orderDigest = origin.orderDigest
  record.continuous = Boolean(origin.continuous)
  record.admittedIds = result.queue.entries.map(row => row.sourceEntryId)
  record.loaded.clear()
  for (const [key, value] of result.loaded) record.loaded.set(key, value)
  record.choices.clear()
  for (const [key, value] of result.choices) record.choices.set(key, value)
}
async function prepareWithSource(source: ContentSource, session: PluginSession | undefined, query: DirectoryQuery, selected: string | undefined, signal: AbortSignal, sessionFor?: SessionResolver) {
  const directory = source.open(query)
  const shown = await directory.ensure({signal})
  if (signal.aborted) failure('cancelled', '操作已取消')
  if (source.signal.aborted) failure('stale_context', '内容来源已失效')
  const target = selected ?? shown.ids[0]
  if (!target || (!shown.order && !shown.items.has(target)) || shown !== directory.current) failure('stale_context', '列表已更新')
  const liveSession = () => {
    if (session && !session.signal.aborted) return session
    const live = sessionFor?.(source.plugin)
    if (live && !live.signal.aborted) return live
    if (session) return session
    throw new PluginError('cancelled', '插件已停止')
  }
  const result = await prepareSource(source, directory, shown, target, signal, (input, cancel) => materializeWithGrants(source.grants, source.signal, input, cancel, ref => liveSession().read('track', ref)))
  result.adapter.read = ref => liveSession().read('track', ref)
  if (signal.aborted) failure('cancelled', '操作已取消')
  if (source.signal.aborted) failure('stale_context', '内容来源已失效')
  checkContentGrants(source.grants, result.queue.entries)
  const choices = new Map<string, ResolveCandidate>()
  const loaded = new Map<string, ContentEntry>()
  for (const row of result.queue.entries) {
    let choice = source.bindings.get(shown, row.sourceEntryId)
    if (!choice && row.manual && row.content?.playback && (row.content.playback.kind === 'source' || row.content.playback.kind === 'track')) {
      choice = row.content.playback
    }
    if (choice) choices.set(row.sourceEntryId, choice)
    if (row.content) loaded.set(row.sourceEntryId, row.content)
  }
  return {...result, query: directory.query, accountSession: source.accountSession, choices, loaded}
}
function pendingHydrationAdapter(record: RecoveryRecord, source: ContentSource, sessionFor?: SessionResolver): QueueSourceAdapter {
  const origin: QueueOrigin = {
    plugin: record.plugin,
    digest: record.digest,
    query: record.query,
    listRevision: record.listRevision,
    orderDigest: record.orderDigest,
    continuous: record.continuous
  }
  async function ensureHydrated(cancel: AbortSignal): Promise<QueueSourceAdapter> {
    if (cancel.aborted) throw new PluginError('cancelled', '操作已取消')
    if (source.signal.aborted) throw new PluginError('permission_denied', '内容来源授权已暂停或撤销')
    if (record.hydrated && record.adapter) return record.adapter
    if (record.inflight) throw new PluginError('busy', '列表正在加载')
    if (record.accountSession !== source.accountSession) throw new PluginError('stale_context', '列表已更新')
    const task = (async () => {
      const result = await prepareWithSource(source, record.session, record.query, record.selectedSourceEntryId, cancel, sessionFor)
      if (cancel.aborted) throw new PluginError('cancelled', '操作已取消')
      if (source.signal.aborted) throw new PluginError('permission_denied', '内容来源授权已暂停或撤销')
      applyHydratedRecord(record, result)
      const wrapped = wrapAdapter(record.sourceId, result.adapter, record)
      record.adapter = wrapped
      entryPlayer.hydrate(record.queueId, record.sourceId, result.queue, wrapped, record.selectedSourceEntryId)
      return wrapped
    })()
    record.inflight = task
    try {
      return await task
    } finally {
      if (record.inflight === task) record.inflight = undefined
    }
  }
  return {
    signal: source.signal,
    origin,
    resolutionOwner: 'plugin',
    hydrate: async cancel => {
      await ensureHydrated(cancel)
    },
    details: async (ids, cancel) => {
      const hydrated = await ensureHydrated(cancel)
      return hydrated.details(ids, cancel)
    },
    resolve: async (entry, cancel) => {
      const hydrated = await ensureHydrated(cancel)
      return hydrated.resolve(entry, cancel)
    }
  }
}

function freshAdapter(record: RecoveryRecord, source: ContentSource, sessionFor?: SessionResolver): QueueSourceAdapter {
  let directory: ContentDirectory | undefined
  const openDirectory = () => (directory ??= source.open(record.query))
  const loaded = record.loaded
  const choices = record.choices
  let snapshot: Snapshot | undefined
  let order: FixedOrder | undefined
  function stale(): never {
    throw new PluginError('stale_context', '列表已更新')
  }
  const check = (cancel: AbortSignal) => {
    if (cancel.aborted) throw new PluginError('cancelled', '操作已取消')
    if (source.signal.aborted) throw new PluginError('permission_denied', '内容来源授权已暂停或撤销')
  }
  const validate = (value: Snapshot) => {
    if (openDirectory().query.directory !== record.query.directory || value.revision !== record.listRevision || Boolean(value.continuous) !== Boolean(record.continuous)) stale()
    return value
  }
  const latestPage = (expected: Snapshot) => {
    const latest = openDirectory().current
    if (!latest || latest.pageSeries !== expected.pageSeries) stale()
    return latest
  }
  const session = () => {
    if (!record.session.signal.aborted) return record.session
    const live = sessionFor?.(record.plugin)
    if (!live || live.signal.aborted) throw new PluginError('cancelled', '插件已停止')
    record.session = live
    return live
  }
  async function ensureSnapshot(cancel: AbortSignal) {
    if (snapshot) return snapshot
    const value = await openDirectory().ensure({signal: cancel})
    check(cancel)
    snapshot = validate(value)
    return snapshot
  }
  async function ensureOrder(cancel: AbortSignal) {
    const current = await ensureSnapshot(cancel)
    if (order) {
      latestPage(order.snapshot)
      return order
    }
    const fixed = await openDirectory().freeze(current, current.ids[0] ?? '', {signal: cancel})
    check(cancel)
    latestPage(fixed.snapshot)
    if (record.orderDigest && fixed.digest !== record.orderDigest) stale()
    order = fixed
    return order
  }
  const rememberPage = (page: Snapshot) => {
    for (const key of page.ids) {
      const choice = source.bindings.get(page, key)
      if (choice) choices.set(key, choice)
      const item = page.items.get(key)
      if (item && !loaded.has(key)) loaded.set(key, item)
    }
  }
  const advance = async (previous: Snapshot, cancel: AbortSignal) => {
    if (!previous.next) stale()
    const latest = latestPage(previous)
    const next = latest === previous ? await openDirectory().more(previous, {signal: cancel}) : latest
    check(cancel)
    validate(next)
    if (next.pageSeries !== previous.pageSeries || next.revision !== previous.revision || !next.continuous || previous.ids.some((key, index) => next.ids[index] !== key)) stale()
    return next
  }
  async function extendContinuous(cancel: AbortSignal, needed: (value: Snapshot) => boolean) {
    let current = await ensureSnapshot(cancel)
    while (needed(current)) {
      const previous = current
      const next = await advance(previous, cancel)
      const added = next.ids.slice(previous.ids.length)
      if (added.some(key => !next.items.has(key))) stale()
      for (const key of added) {
        const choice = source.bindings.get(next, key)
        if (choice) choices.set(key, choice)
        loaded.set(key, next.items.get(key)!)
      }
      current = next
      snapshot = next
    }
    return current
  }
  async function directoryEntry(id: string, cancel: AbortSignal) {
    const current = await ensureSnapshot(cancel)
    if (current.continuous) {
      const value = await extendContinuous(cancel, item => !item.items.has(id))
      const entry = value.items.get(id)
      if (!entry) stale()
      return {snapshot: value, entry}
    }
    const fixed = await ensureOrder(cancel)
    const fromSnapshot = fixed.snapshot.items.get(id)
    if (fromSnapshot) return {snapshot: fixed.snapshot, entry: fromSnapshot}
    if (!fixed.ids.includes(id)) stale()
    const [entry] = await openDirectory().entries(fixed, [id], {signal: cancel})
    check(cancel)
    latestPage(fixed.snapshot)
    loaded.set(id, entry)
    return {snapshot: fixed.snapshot, entry}
  }
  const adapter: QueueSourceAdapter = {
    signal: source.signal,
    origin: {
      plugin: record.plugin,
      digest: record.digest,
      query: record.query,
      listRevision: record.listRevision,
      orderDigest: record.orderDigest,
      continuous: record.continuous
    },
    resolutionOwner: 'plugin',
    read: ref => session().read('track', ref),
    async details(ids, cancel) {
      check(cancel)
      const missing = ids.filter(id => !loaded.has(id))
      if (!missing.length) return ids.map(id => loaded.get(id) ?? stale())
      const current = await ensureSnapshot(cancel)
      if (current.continuous) {
        const value = await extendContinuous(cancel, item => missing.some(id => !item.items.has(id)))
        check(cancel)
        return ids.map(id => loaded.get(id) ?? value.items.get(id) ?? stale())
      }
      const fixed = await ensureOrder(cancel)
      const allowed = new Set(fixed.ids)
      if (missing.some(id => !allowed.has(id))) stale()
      const fetched = await openDirectory().entries(fixed, missing, {signal: cancel})
      check(cancel)
      latestPage(fixed.snapshot)
      for (const item of fetched) loaded.set(item.sourceEntryId, item)
      return ids.map(id => loaded.get(id) ?? stale())
    },
    async resolve(entry, cancel) {
      if (cancel.aborted) return undefined
      check(cancel)
      const key = entry.sourceEntryId
      const target = choices.get(key) ?? entry.playback
      if (!target) return undefined
      if (target.kind !== 'resolve') {
        const current = await ensureSnapshot(cancel)
        if (cancel.aborted) return undefined
        check(cancel)
        const track = await materializeWithGrants(source.grants, source.signal, target, cancel, ref => session().read('track', ref))
        if (cancel.aborted) return undefined
        check(cancel)
        latestPage(current)
        return track
      }
      const {snapshot: current, entry: fresh} = await directoryEntry(key, cancel)
      if (cancel.aborted) return undefined
      check(cancel)
      const result = await openDirectory().resolve(current, target.resolver, fresh, 'play', {signal: cancel})
      if (cancel.aborted) return undefined
      check(cancel)
      latestPage(current)
      if (result.kind === 'unavailable') return undefined
      const choice = result.kind === 'candidates' ? result.items[0] : result
      if (!choice) return undefined
      const track = await materializeWithGrants(source.grants, source.signal, choice, cancel, ref => session().read('track', ref))
      if (cancel.aborted) return undefined
      check(cancel)
      latestPage(current)
      return track
    }
  }
  const assertAdmittedPrefix = (ids: readonly string[], limit: number) => {
    for (let i = 0; i < limit; i++) if (record.admittedIds[i] !== ids[i]) stale()
  }
  async function fastForwardToWatermark(cancel: AbortSignal) {
    let current = await ensureSnapshot(cancel)
    while (current.ids.length < record.admittedIds.length) {
      assertAdmittedPrefix(current.ids, current.ids.length)
      if (!current.next) stale()
      rememberPage(current)
      current = await advance(current, cancel)
      check(cancel)
      snapshot = current
    }
    assertAdmittedPrefix(current.ids, record.admittedIds.length)
    rememberPage(current)
    return current
  }
  async function nextContinuousPage(current: Snapshot, cancel: AbortSignal) {
    if (current.ids.length > record.admittedIds.length) return current
    if (!current.next) return undefined
    const latest = latestPage(current)
    const next = latest === current ? await openDirectory().more(current, {signal: cancel}) : latest
    check(cancel)
    validate(next)
    if (next.pageSeries !== current.pageSeries || next.revision !== current.revision || !next.continuous || current.ids.some((key, index) => next.ids[index] !== key)) stale()
    return next
  }
  if (record.continuous) {
    adapter.more = async cancel => {
      check(cancel)
      const admitted = record.admittedIds.length
      const current = await fastForwardToWatermark(cancel)
      const next = await nextContinuousPage(current, cancel)
      if (!next) return []
      const added = next.ids.slice(record.admittedIds.length)
      if (added.some(key => !next.items.has(key))) stale()
      if (record.admittedIds.length !== admitted) return []
      const digest = await orderDigest(next.ids)
      check(cancel)
      latestPage(next)
      if (record.admittedIds.length !== admitted) return []
      snapshot = next
      record.admittedIds.push(...added)
      record.orderDigest = digest
      adapter.origin = {...adapter.origin, orderDigest: digest}
      rememberPage(next)
      return added.map(key => {
        const choice = choices.get(key)
        const content = choice && loaded.has(key) ? {...loaded.get(key)!, playback: choice} : loaded.get(key)
        return {
          sourceEntryId: key,
          sourceId: record.sourceId,
          queueEntryId: requireRandomUuid(),
          bindingVersion: 0,
          status: 'pending' as const,
          content,
          manual: choice ? true : undefined
        }
      })
    }
  }
  return adapter
}

export function entryHandlers(registry: Registry, sessionFor?: SessionResolver): Record<string, Handler> {
  let operation = 0
  let activeDeferred: {key: string; queueId: string; action: number} | undefined
  const recovery = new Map<string, RecoveryRecord>()
  const failedRevisions = new Map<string, string>()
  let pendingEdits: PendingEdit | undefined
  function recordFailedRevision(queueId: string, token: string) {
    for (const [key, id] of failedRevisions) if (id !== queueId) failedRevisions.delete(key)
    while (failedRevisions.size >= 64) {
      const oldest = failedRevisions.keys().next().value
      if (oldest === undefined) break
      failedRevisions.delete(oldest)
    }
    failedRevisions.set(token, queueId)
  }
  function read(session: PluginSession, call: Call) {
    session.grant('player.read')
    const q = model()
    failedRevisions.delete(queueToken(q))
    const rows = visibleRows(q)
    const cursor = call.args[0] ? session.read<{revision: string; offset: number}>('entryCursor', call.args[0]) : undefined
    if (cursor && cursor.revision !== queueToken(q)) failure('conflict', '队列已更新')
    const start = cursor?.offset ?? 0
    const end = start + 50
    const next = end < rows.length ? session.handle('entryCursor', {revision: queueToken(q), offset: end}, queueToken(q) + '/' + end) : undefined
    const items = rows.slice(start, end).map((row, i) => entry(session, row, start + i))
    return {...position(session, q), items, ...(next && {next})}
  }
  function pruneRecovery() {
    const sources = entryPlayer.queue?.sources
    for (const id of recovery.keys()) {
      if (!sources || !Object.prototype.hasOwnProperty.call(sources, id)) recovery.delete(id)
    }
  }
  function buildRecord(
    sourceId: string,
    session: PluginSession,
    query: DirectoryQuery,
    result: {queue: EntryQueue; adapter: QueueSourceAdapter; choices?: Map<string, ResolveCandidate>; loaded?: Map<string, ContentEntry>; accountSession: string},
    options: {queueId: string; hydrated: boolean; selectedSourceEntryId?: string}
  ): RecoveryRecord {
    const origin = result.adapter.origin
    const choices = result.choices ?? new Map<string, ResolveCandidate>()
    const loaded = result.loaded ?? new Map<string, ContentEntry>()
    if (!result.choices || !result.loaded) {
      for (const row of result.queue.entries) {
        if (row.content) loaded.set(row.sourceEntryId, row.content)
        if (row.manual && row.content?.playback && (row.content.playback.kind === 'source' || row.content.playback.kind === 'track')) choices.set(row.sourceEntryId, row.content.playback)
      }
    }
    return {
      sourceId,
      queueId: options.queueId,
      plugin: origin.plugin,
      digest: origin.digest,
      accountSession: result.accountSession,
      query,
      listRevision: origin.listRevision,
      orderDigest: origin.orderDigest,
      continuous: Boolean(origin.continuous),
      hydrated: options.hydrated,
      ...(options.selectedSourceEntryId !== undefined ? {selectedSourceEntryId: options.selectedSourceEntryId} : {}),
      session,
      choices,
      loaded,
      admittedIds: result.queue.entries.map(row => row.sourceEntryId)
    }
  }
  function storeRecovery(record: RecoveryRecord) {
    pruneRecovery()
    if (!entryPlayer.queue?.sources[record.sourceId]) return
    recovery.set(record.sourceId, record)
  }
  function activePending(q: EntryQueue) {
    if (pendingEdits && pendingEdits.queueId === q.queueId && pendingEdits.count > 0) return pendingEdits
    if (pendingEdits && pendingEdits.queueId !== q.queueId) pendingEdits = undefined
    return undefined
  }
  function checkEditRevision(session: PluginSession, input: Record<string, unknown>, q: EntryQueue) {
    const supplied = session.read<string>('queueRevision', input.revision)
    if (failedRevisions.has(supplied)) failure('conflict', '队列已更新')
    const pending = activePending(q)
    const expected = pending ? pending.latestToken : queueToken(q)
    if (supplied !== expected) failure('conflict', '队列已更新')
    return {pending, expected}
  }
  function scheduleDeferredAddList(session: PluginSession, call: Call, q: EntryQueue, pending: PendingEdit | undefined, owner: ContentSource, snapKey: string, where: 'next' | 'last' | number) {
    const expectedBaseRev = pending ? pending.predictedRevision : q.revision
    const expectedBaseToken = `${q.queueId}/${expectedBaseRev}`
    const nextRevision = expectedBaseRev + 1
    const nextToken = `${q.queueId}/${nextRevision}`
    const state: PendingEdit = pending ?? {
      queueId: q.queueId,
      predictedRevision: nextRevision,
      latestToken: nextToken,
      tail: Promise.resolve(),
      count: 0
    }
    state.predictedRevision = nextRevision
    state.latestToken = nextToken
    state.count = (pending?.count ?? 0) + 1
    pendingEdits = state
    failedRevisions.delete(nextToken)
    const targetQueueId = q.queueId
    let scheduled = false
    const releaseUnscheduled = () => {
      if (scheduled) return
      scheduled = true
      state.count--
      recordFailedRevision(targetQueueId, nextToken)
      if (state.count === 0 && pendingEdits === state) pendingEdits = undefined
    }
    call.signal.addEventListener('abort', releaseUnscheduled, {once: true})
    call.afterComplete!(() => {
      call.signal.removeEventListener('abort', releaseUnscheduled)
      if (scheduled) return
      scheduled = true
      state.tail = state.tail.then(async () => {
        try {
          if (session.signal.aborted || owner.signal.aborted) throw new PluginError('cancelled', '操作已取消')
          const current = model()
          if (current.queueId !== targetQueueId || queueToken(current) !== expectedBaseToken) throw new PluginError('conflict', '队列已更新')
          const result = await prepare(registry, session, snapKey, undefined, session.signal)
          if (session.signal.aborted || owner.signal.aborted) throw new PluginError('cancelled', '操作已取消')
          checkContent(session, result.queue.entries)
          const latest = model()
          if (latest.queueId !== targetQueueId || queueToken(latest) !== expectedBaseToken) throw new PluginError('conflict', '队列已更新')
          const record = buildRecord(result.id, session, result.query, result, {queueId: latest.queueId, hydrated: true})
          const wrapped = wrapAdapter(result.id, result.adapter, record)
          record.adapter = wrapped
          entryPlayer.edit(latest, expectedBaseToken, {kind: 'insert', rows: result.queue.entries, sources: result.queue.sources, where}, {id: result.id, adapter: wrapped})
          storeRecovery(record)
        } catch {
          recordFailedRevision(targetQueueId, nextToken)
        } finally {
          state.count--
          if (state.count === 0 && pendingEdits === state) pendingEdits = undefined
        }
        return undefined
      })
    })
    return session.handle('queueRevision', nextToken, nextToken)
  }
  function applyEntryMoveOrRemove(change: Record<string, unknown>, pending: PendingEdit | undefined) {
    if (pending) failure('conflict', '队列正在更新，请稍后重试')
    const latest = model()
    const shown = new Set(visibleRows(latest).map(row => row.queueEntryId))
    const ids = change.kind === 'moveEntry' ? [string(change.queueEntryId)] : list(change.entryIds, 2000).map(key => string(key))
    if (!ids.length || ids.some(id => !shown.has(id)) || new Set(ids).size !== ids.length) failure('invalid_argument', '队列项已失效')
    entryPlayer.edit(latest, queueToken(latest), change.kind === 'moveEntry' ? {kind: 'move', id: ids[0], where: placement(change.where)} : {kind: 'remove', ids})
  }
  async function edit(session: PluginSession, call: Call) {
    requireAction(call)
    const input = record(call.args[0])
    const change = record(input.edit)
    session.allow('player.queue.write', 'actions', change.kind)
    const q = model()
    const {pending} = checkEditRevision(session, input, q)
    if (change.kind === 'addList') {
      const snapKey = string(change.snapshot)
      const owner = registry.forPlugin(session.manifest.id)
      const directory = owner.open({directory: snapKey})
      const where = placement(change.where)
      if (call.afterComplete && (pending || !canPrepareSynchronously(directory, snapKey, directory.current?.ids[0] ?? ''))) {
        return scheduleDeferredAddList(session, call, q, pending, owner, snapKey, where)
      }
      const result = await prepare(registry, session, snapKey, undefined, call.signal)
      requireAction(call)
      checkRevision(session, input)
      checkContent(session, result.queue.entries)
      const latest = model()
      const record = buildRecord(result.id, session, result.query, result, {queueId: latest.queueId, hydrated: true})
      const wrapped = wrapAdapter(result.id, result.adapter, record)
      record.adapter = wrapped
      entryPlayer.edit(latest, queueToken(latest), {kind: 'insert', rows: result.queue.entries, sources: result.queue.sources, where}, {id: result.id, adapter: wrapped})
      storeRecovery(record)
    } else if (change.kind === 'moveEntry' || change.kind === 'removeEntries') {
      applyEntryMoveOrRemove(change, pending)
    } else {
      if (pending) failure('conflict', '队列正在更新，请稍后重试')
      return musicHandlers['player.editQueue'](session, call)
    }
    return position(session, model()).revision
  }
  registry.actions.onSourceReady = source => {
    pruneRecovery()
    const sources = entryPlayer.queue?.sources
    if (!sources) return
    for (const [sourceId, record] of [...recovery]) {
      if (!Object.prototype.hasOwnProperty.call(sources, sourceId)) {
        recovery.delete(sourceId)
        continue
      }
      if (record.accountSession !== source.accountSession) {
        recovery.delete(sourceId)
        continue
      }
      if (record.plugin !== source.plugin || record.digest !== source.digest) continue
      try {
        entryPlayer.reattach(sourceId, record.hydrated ? freshAdapter(record, source, sessionFor) : pendingHydrationAdapter(record, source, sessionFor))
      } catch {
        // A source that cannot reopen this record leaves the queue recoverable later.
      }
    }
  }
  async function start(session: PluginSession, snapshot: string | Snapshot, id: string, title: string, signal: AbortSignal, afterComplete?: (task: () => void) => void) {
    session.allow('player.control', 'actions', 'play')
    pruneRecovery()
    let owner: ContentSource | undefined
    let directory: ContentDirectory | undefined
    let dedupeKey = ''
    if (afterComplete) {
      const current = registry.forPlugin(session.manifest.id)
      if (current.plugin === session.manifest.id) {
        owner = current
        directory = typeof snapshot === 'string' ? owner.open({directory: snapshot}) : owner.directories.get(snapshot.query)
        if (!directory) failure('stale_context', '列表已更新')
        dedupeKey = JSON.stringify([session.instance, directory.key, id])
        if (activeDeferred && activeDeferred.key === dedupeKey && entryPlayer.queue?.queueId === activeDeferred.queueId) {
          return position(session, model())
        }
      }
    }
    const action = ++operation
    if (activeDeferred && activeDeferred.action !== action) activeDeferred = undefined
    if (afterComplete && owner && directory) {
      if (canPrepareSynchronously(directory, snapshot, id)) {
        const intent = playbackIntent()
        const result = await prepare(registry, session, snapshot, id, signal)
        if (intent !== playbackIntent() || operation !== action || signal.aborted) failure('cancelled', '队列已更新')
        checkContent(session, result.queue.entries)
        const record = buildRecord(result.id, session, result.query, result, {queueId: result.queue.queueId, hydrated: true, selectedSourceEntryId: id})
        const adapter = wrapAdapter(result.id, result.adapter, record)
        record.adapter = adapter
        if (!admitQueue(result.queue, title, result.id, adapter)) failure('cancelled', '当前无法开始播放')
        storeRecovery(record)
        const initialPause = entryPlayer.pauseCount
        afterComplete(() => {
          if (operation !== action || session.signal.aborted || owner.signal.aborted) return
          if (entryPlayer.pausedIntent || entryPlayer.pauseCount !== initialPause) return
          if (entryPlayer.queue?.queueId !== result.queue.queueId || entryPlayer.queue.current !== result.queue.current) return
          void entryPlayer.select(result.queue.current!)
        })
        return position(session, model())
      }
      const shown = directory.current
      const shownEntry = shown?.items.get(id)
      if (shown && !shown.order && !shown.next && !shown.items.has(id)) failure('stale_context', '列表已更新')
      if (shownEntry?.playback && shownEntry.playback.kind !== 'track') {
        session.allow('catalog.search', 'providers', 'bilibili')
        session.allow('catalog.search', 'kinds', 'video')
      }
      const sourceId = requireRandomUuid()
      const ids: string[] = shown ? [...shown.ids] : []
      if (!ids.includes(id)) ids.push(id)
      const rows: Occurrence[] = ids.map(sourceEntryId => {
        const choice = shown ? owner.bindings.get(shown, sourceEntryId) : undefined
        const entry = shown?.items.get(sourceEntryId)
        const content = choice && entry ? {...entry, playback: choice} : entry
        return {
          sourceEntryId,
          sourceId,
          queueEntryId: requireRandomUuid(),
          bindingVersion: 0,
          status: 'pending' as const,
          content,
          manual: choice ? true : undefined
        }
      })
      const selectedRow = rows.find(row => row.sourceEntryId === id)!
      const origin: QueueOrigin = {
        plugin: owner.plugin,
        digest: owner.digest,
        query: directory.query,
        listRevision: shown?.revision ?? '',
        orderDigest: '',
        continuous: shown?.continuous ?? false
      }
      const seededQueue = newQueue(rows, selectedRow.queueEntryId, {[sourceId]: origin})
      const record: RecoveryRecord = {
        sourceId,
        queueId: seededQueue.queueId,
        plugin: owner.plugin,
        digest: owner.digest,
        accountSession: owner.accountSession,
        query: directory.query,
        listRevision: origin.listRevision,
        orderDigest: origin.orderDigest,
        continuous: Boolean(origin.continuous),
        hydrated: false,
        selectedSourceEntryId: id,
        session,
        choices: new Map(),
        loaded: new Map(),
        admittedIds: []
      }
      const pendingAdapter = pendingHydrationAdapter(record, owner, sessionFor)
      if (!admitQueue(seededQueue, title, sourceId, pendingAdapter)) failure('cancelled', '当前无法开始播放')
      storeRecovery(record)
      const initialPause = entryPlayer.pauseCount
      const seededEntryId = selectedRow.queueEntryId
      activeDeferred = {key: dedupeKey, queueId: seededQueue.queueId, action}
      afterComplete(() => {
        void (async () => {
          let task: Promise<QueueSourceAdapter | undefined> | undefined
          try {
            if (operation !== action || entryPlayer.queue?.queueId !== seededQueue.queueId) return
            if (session.signal.aborted) throw new PluginError('cancelled', '插件已停止')
            if (owner.signal.aborted) throw new PluginError('stale_context', '内容来源已失效')
            task = (async () => {
              const result = await prepareWithSource(owner, session, record.query, id, session.signal, sessionFor)
              if (operation !== action || entryPlayer.queue?.queueId !== seededQueue.queueId) return undefined
              if (session.signal.aborted) throw new PluginError('cancelled', '插件已停止')
              if (owner.signal.aborted) throw new PluginError('stale_context', '内容来源已失效')
              applyHydratedRecord(record, result)
              const wrapped = wrapAdapter(sourceId, result.adapter, record)
              record.adapter = wrapped
              const currentId = entryPlayer.hydrate(seededQueue.queueId, sourceId, result.queue, wrapped, id)
              if (currentId && !entryPlayer.pausedIntent && entryPlayer.pauseCount === initialPause && currentId === seededEntryId && entryPlayer.queue?.queueId === seededQueue.queueId && entryPlayer.queue.current === seededEntryId) {
                void entryPlayer.select(currentId)
              }
              return wrapped
            })()
            record.inflight = task
            await task
          } catch (error) {
            if (operation === action && entryPlayer.queue?.queueId === seededQueue.queueId) {
              entryPlayer.failHydration(seededQueue.queueId, sourceId, seededEntryId, error)
            }
          } finally {
            if (task && record.inflight === task) record.inflight = undefined
            if (activeDeferred?.action === action) activeDeferred = undefined
          }
        })()
      })
      return position(session, model())
    }
    const intent = playbackIntent()
    const result = await prepare(registry, session, snapshot, id, signal)
    if (intent !== playbackIntent() || operation !== action || signal.aborted) failure('cancelled', '队列已更新')
    session.allow('player.control', 'actions', 'play')
    checkContent(session, result.queue.entries)
    const record = buildRecord(result.id, session, result.query, result, {queueId: result.queue.queueId, hydrated: true, selectedSourceEntryId: id})
    const adapter = wrapAdapter(result.id, result.adapter, record)
    record.adapter = adapter
    if (!admitQueue(result.queue, title, result.id, adapter)) failure('cancelled', '当前无法开始播放')
    storeRecovery(record)
    queueMicrotask(() => {
      if (entryPlayer.queue?.queueId === result.queue.queueId && entryPlayer.queue.current === result.queue.current) void entryPlayer.select(result.queue.current!)
    })
    return position(session, model())
  }
  registry.actions.play = async (session, snapshot, id, title) => {
    await start(session, snapshot, id, title, session.signal)
  }
  registry.actions.select = (session, snapshot, id, track) => {
    const q = entryPlayer.queue
    const owner = registry.forPlugin(session.manifest.id)
    const directory = owner.directories.get(snapshot.query)
    if (!q || !directory || snapshot !== directory.current) return
    const candidates = q.entries.filter(row => {
      const source = row.sourceId && q.sources[row.sourceId]
      return source && row.sourceEntryId === id && source.plugin === owner.plugin && source.digest === owner.digest && source.listRevision === snapshot.revision && source.query.directory === directory.query.directory
    })
    const row = candidates.find(r => r.queueEntryId === q.current) ?? candidates[0]
    if (row) entryPlayer.rebind(q.queueId, row.queueEntryId, track)
  }
  return {
    'player.playList': (session, call) => {
      requireAction(call)
      const input = record(call.args[0])
      return start(session, string(input.snapshot), string(input.sourceEntryId), session.manifest.contributes?.providers?.find(item => item.contract === 'bilimusic.content.browse')?.title ?? session.manifest.id, call.signal, call.afterComplete)
    },
    'player.getQueueEntries': read,
    'player.editQueue': (session, call) => edit(session, call)
  }
}
