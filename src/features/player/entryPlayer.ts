import type {NativeAudioState} from './contracts'
import type {ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {editEntries, queueToken, replaceOccurrence, trackOccurrence, type EntryQueue, type Occurrence, type QueueOrigin} from '../../domain/playbackQueue'
import type {Track} from '../../domain/track'
import type {ShuffleState} from '../../domain/shuffle'
import {Matches, OrderWindow, rowKey, type State, type Resolved, type ResolveTask} from './queueSchedule'
import {isBuiltInResolution, needsOccurrenceResolution} from './catalogResolution'
import type {QueueSource} from './playerStore'
import type {BuiltListPlayback} from './listPlayback'
export {rowKey, visibleRows, targetEntry} from './queueSchedule'
export type QueueSourceAdapter = {
  read?: (ref: string) => Track
  signal: AbortSignal
  origin: QueueOrigin
  resolutionOwner?: 'builtin' | 'plugin'
  hydrate?: (signal: AbortSignal, explicitSelection?: boolean) => Promise<void>
  details: (ids: string[], signal: AbortSignal) => Promise<ContentEntry[]>
  resolve: (item: ContentEntry, signal: AbortSignal) => Promise<Track | undefined>
  more?: (signal: AbortSignal) => Promise<Occurrence[]>
}
type PlaybackStart = Pick<BuiltListPlayback, 'startAt' | 'resumeCheckpoint'>
type SourceSeed = {removedCounts: Map<string, number>; reversed: boolean}
type HydrationStep = {kind: 'anchor'; queueEntryId: string} | {kind: 'row'; row: Occurrence}
type Install = {title?: string; queueSource?: QueueSource; reversed?: boolean; reset?: boolean; shuffle?: ShuffleState}
type Ports = {
  read: () => State & {status?: string; current?: Track | null}
  commit: (queue: EntryQueue, options: Install) => void
  play: (track: Track, start?: PlaybackStart) => Promise<void>
  waiting: () => void
  stopped: (error?: unknown) => void
  paused?: () => void
  offline: () => boolean
  allowed?: (track: Track) => boolean
  resolve?: ResolveTask
  ahead?: () => boolean
}
type Edit = Parameters<typeof editEntries>[2]
export const rowLabel = (row: Occurrence, index: number) => row.content?.title ?? row.track?.displayTitle ?? row.track?.title ?? '第 ' + (index + 1) + ' 首'
const recoverableCodes = new Set(['permission_denied', 'stale_context', 'offline', 'timeout', 'network_error', 'rate_limited', 'cancelled', 'busy'])
function isRecoverableResolutionError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as {code?: unknown}).code) : undefined
  return code !== undefined && recoverableCodes.has(code)
}
function readDirectTrack(content: ContentEntry | undefined, source: QueueSourceAdapter | undefined): Resolved | undefined {
  if (!content || content.playback?.kind !== 'track' || !source?.read) return undefined
  return {track: source.read(content.playback.track), content}
}
export class EntryPlayer {
  private readonly sources = new Map<string, QueueSourceAdapter>()
  private readonly loading = new Set<string>()
  private action?: AbortController
  private metadata = new AbortController()
  private readonly order = new OrderWindow()
  private readonly matches = new Matches()
  private readonly seeds = new Map<string, SourceSeed>()
  private intent = 0
  private pauseRevision = 0
  private pausedByUser = false
  constructor(private ports: Ports) {}
  get queue() {
    return this.ports.read().occurrences
  }
  get resolving() {
    return !!this.action
  }
  get queueSignal() {
    return this.metadata.signal
  }
  get selectionVersion() {
    return this.intent
  }
  canStart(queueId: string, id: string, selection: number, pause: number) {
    const q = this.queue
    return this.intent === selection && this.pauseRevision === pause && !this.pausedByUser && q?.queueId === queueId && q.current === id
  }
  get pauseCount() {
    return this.pauseRevision
  }
  get pausedIntent() {
    return this.pausedByUser
  }
  notePause() {
    ++this.pauseRevision
    this.pausedByUser = true
  }
  notePlayIntent() {
    this.pausedByUser = false
  }
  stop(keep?: string) {
    ++this.intent
    const planned = keep && this.ports.ahead?.() ? this.order.peek(this.ports.read()) : []
    const retain = keep ? [keep] : []
    if (keep && planned[0]?.id === keep && planned[1]) retain.push(planned[1].id)
    this.matches.retain(retain)
    this.action?.abort()
    this.action = undefined
  }
  pause() {
    this.notePause()
    this.stop()
    this.ports.paused?.()
    const q = this.queue
    if (q) this.commit({...q, entries: q.entries.map(row => (row.status === 'resolving' ? {...row, status: 'pending'} : row))})
    this.ports.stopped()
  }
  filter(allowed: (track: Track) => boolean) {
    const q = this.queue
    if (!q) return
    const entries = q.entries.map(row => (row.track && !row.sourceHidden && Boolean(row.hidden) === allowed(row.track) ? {...row, hidden: !row.hidden} : row))
    if (entries.some((row, i) => row !== q.entries[i])) {
      this.order.reset()
      this.commit({...q, entries, revision: q.revision + 1})
    }
  }
  reset() {
    const wasResolving = this.resolving
    this.stop()
    if (wasResolving) this.ports.stopped()
    this.metadata.abort()
    this.metadata = new AbortController()
    this.sources.clear()
    this.seeds.clear()
    this.loading.clear()
    this.order.reset()
  }
  attach(id: string, source: QueueSourceAdapter) {
    this.sources.set(id, source)
    if (source.hydrate && !this.seeds.has(id)) this.seeds.set(id, {removedCounts: new Map(), reversed: false})
  }
  private commit(queue: EntryQueue, options: Install = {}) {
    for (const id of this.sources.keys()) if (!Object.prototype.hasOwnProperty.call(queue.sources, id)) this.sources.delete(id)
    for (const id of this.seeds.keys()) if (!Object.prototype.hasOwnProperty.call(queue.sources, id)) this.seeds.delete(id)
    this.ports.commit(queue, options)
    if (!options.reset) this.schedule()
  }
  install(queue: EntryQueue, title: string, sourceId: string, source: QueueSourceAdapter) {
    this.admit(queue, {title, sourceId, source})
  }
  admit(queue: EntryQueue, options: {title?: string; queueSource?: QueueSource; sourceId?: string; source?: QueueSourceAdapter; sources?: Record<string, QueueSourceAdapter>} = {}) {
    this.notePlayIntent()
    this.reset()
    if (options.sourceId && options.source) this.attach(options.sourceId, options.source)
    for (const [id, source] of Object.entries(options.sources ?? {})) this.attach(id, source)
    this.commit(queue, {title: options.title, queueSource: options.queueSource, reset: true})
  }
  edit(queue: EntryQueue, token: string, edit: Edit, source?: {id: string; adapter: QueueSourceAdapter}) {
    if (this.queue && queueToken(this.queue) !== token) throw new Error('队列已更新')
    const before = this.queue ?? queue
    const next = editEntries(before, token, edit)
    this.trackSeedEdit(before, edit)
    this.order.reset()
    if (source) this.attach(source.id, source.adapter)
    if (!next.current && queue.current && this.resolving) {
      this.stop()
      this.ports.stopped()
    }
    if (!next.entries.length) this.reset()
    this.commit(next, {reversed: edit.kind === 'reverse'})
    return next
  }
  private trackSeedEdit(before: EntryQueue, edit: Edit) {
    if (edit.kind === 'reverse') {
      for (const seed of this.seeds.values()) seed.reversed = !seed.reversed
      return
    }
    if (edit.kind !== 'remove') return
    for (const id of edit.ids) {
      const row = before.entries.find(item => item.queueEntryId === id)
      const seed = row?.sourceId ? this.seeds.get(row.sourceId) : undefined
      if (!row || !seed) continue
      seed.removedCounts.set(row.sourceEntryId, (seed.removedCounts.get(row.sourceEntryId) ?? 0) + 1)
    }
  }
  append(tracks: Track[], where: 'next' | 'last' | number) {
    const q = this.queue
    if (!q || !tracks.length) return
    return this.edit(q, queueToken(q), {kind: 'insert', rows: tracks.map(t => trackOccurrence(t)), where})
  }
  change(edit: Edit) {
    const q = this.queue
    if (q) this.edit(q, queueToken(q), edit)
  }
  restoreNative(saved: EntryQueue) {
    const q = this.queue
    if (!q || q.queueId !== saved.queueId || this.resolving) return
    const rows = new Map(saved.entries.map(row => [row.queueEntryId, row]))
    const entries = q.entries.map(row => {
      if (row.track || row.hidden || row.manual) return row
      const prior = rows.get(row.queueEntryId)
      if (!prior?.track || prior.sourceId !== row.sourceId || prior.sourceEntryId !== row.sourceEntryId || prior.bindingVersion <= row.bindingVersion) return row
      this.matches.cancel(row.queueEntryId)
      return {...row, track: prior.track, bindingVersion: prior.bindingVersion, status: 'ready' as const}
    })
    if (entries.some((row, i) => row !== q.entries[i])) {
      this.commit({...q, entries, revision: q.revision + 1})
    }
  }
  adoptNative(snapshot: NonNullable<NativeAudioState['track']>) {
    const {queueId, queueEntryId, queueRevision, bindingVersion, bindingStatus, ...track} = snapshot
    const q = this.queue
    if (!q || this.resolving || q.queueId !== queueId || !queueEntryId || bindingStatus !== 'ready' || queueRevision === undefined || queueRevision > q.revision) return
    const row = q.entries.find(item => item.queueEntryId === queueEntryId)
    if (!row || row.hidden || !track.id || (this.ports.allowed && !this.ports.allowed(track))) return
    if (row.track && (row.track.id !== track.id || row.bindingVersion !== bindingVersion)) return
    if (!row.track && row.bindingVersion + 1 !== bindingVersion) return
    if (row.track && q.current === queueEntryId) return row.track
    this.stop()
    this.order.reset()
    const next = row.track ? q : replaceOccurrence(q, queueEntryId, row.bindingVersion, {status: 'ready', track})
    this.commit({...next, current: queueEntryId, requested: q.requested?.filter(id => id !== queueEntryId)})
    return row.track ?? track
  }
  rebind(qid: string, id: string, track: Track, manual = true) {
    const q = this.queue
    const item = q?.entries.find(r => r.queueEntryId === id)
    if (!q || q.queueId !== qid || !item) return
    this.matches.cancel(id)
    if (q.current === id && this.resolving) {
      this.stop()
      this.ports.stopped()
    }
    this.commit(replaceOccurrence(q, id, item.bindingVersion, {track, status: 'ready', manual}))
  }
  private async fetchGroup(queueId: string, sourceId: string, rows: Occurrence[], signal: AbortSignal) {
    const source = this.sources.get(sourceId)
    if (!source || source.signal.aborted || signal.aborted) return
    const items = await source.details(
      rows.map(row => row.sourceEntryId),
      signal
    )
    const q = this.queue
    if (!q || q.queueId !== queueId || signal.aborted || source.signal.aborted) return
    const result = new Map(items.map(item => [item.sourceEntryId, item]))
    const targets = new Set(rows.map(rowKey))
    const entries = q.entries.map(row => {
      if (row.sourceId !== sourceId || !targets.has(row.queueEntryId) || row.content) return row
      const content = result.get(row.sourceEntryId)
      return content ? {...row, content} : row
    })
    this.commit({...q, entries})
  }
  async details(rows: Occurrence[]) {
    const q = this.queue
    if (!q || this.ports.offline()) return
    const groups = new Map<string, Occurrence[]>()
    for (const row of rows) {
      if (row.content || !row.sourceId || this.loading.has(row.queueEntryId)) continue
      const group = groups.get(row.sourceId) ?? []
      group.push(row)
      groups.set(row.sourceId, group)
      this.loading.add(row.queueEntryId)
    }
    const signal = this.metadata.signal
    try {
      for (const [id, group] of groups) await this.fetchGroup(q.queueId, id, group, signal)
    } finally {
      for (const group of groups.values()) for (const row of group) this.loading.delete(row.queueEntryId)
    }
  }
  private async match(q: EntryQueue, row: Occurrence, signal: AbortSignal, prefetch = false): Promise<Resolved | undefined> {
    if (row.track) return {track: row.track, content: row.content}
    const source = this.sources.get(row.sourceId ?? '')
    if (signal.aborted) return undefined
    if (this.ports.offline()) {
      if (prefetch) return undefined
      throw new PluginError('offline', '当前歌曲没有离线资源')
    }
    if (source?.signal.aborted) {
      if (prefetch) return undefined
      throw new PluginError('permission_denied', '内容来源授权已暂停或撤销')
    }
    const cancel = () => {
      if (this.queue?.current === row.queueEntryId && this.resolving) this.pause()
      else this.matches.cancel(row.queueEntryId)
    }
    const watched = new Set<AbortSignal>()
    const watch = (target?: QueueSourceAdapter) => {
      if (!target || watched.has(target.signal)) return
      watched.add(target.signal)
      target.signal.addEventListener('abort', cancel, {once: true})
    }
    watch(source)
    try {
      return await this.matchWithHydration(q, row, source, signal, prefetch, watch)
    } finally {
      for (const target of watched) target.removeEventListener('abort', cancel)
    }
  }
  private async matchWithHydration(q: EntryQueue, row: Occurrence, source: QueueSourceAdapter | undefined, signal: AbortSignal, prefetch: boolean, watch: (target?: QueueSourceAdapter) => void): Promise<Resolved | undefined> {
    if (!source?.hydrate) return this.resolveMatch(q, row, source, signal, prefetch)
    if (prefetch) return undefined
    await source.hydrate(signal)
    const refreshed = this.refreshedMatch(q, row, signal)
    if (!refreshed) return undefined
    if (refreshed.row.track) return {track: refreshed.row.track, content: refreshed.row.content}
    if (refreshed.source?.signal.aborted) throw new PluginError('permission_denied', '内容来源授权已暂停或撤销')
    watch(refreshed.source)
    return this.resolveMatch(refreshed.queue, refreshed.row, refreshed.source, signal, prefetch)
  }
  private refreshedMatch(q: EntryQueue, row: Occurrence, signal: AbortSignal) {
    const queue = this.queue
    const latest = queue?.entries.find(item => item.queueEntryId === row.queueEntryId)
    if (!queue || queue.queueId !== q.queueId || !latest || signal.aborted) return undefined
    return {queue, row: latest, source: this.sources.get(latest.sourceId ?? '')}
  }
  private async resolveMatch(q: EntryQueue, row: Occurrence, source: QueueSourceAdapter | undefined, signal: AbortSignal, prefetch: boolean): Promise<Resolved | undefined> {
    const direct = readDirectTrack(row.content, source)
    if (direct) return direct
    const builtIn = isBuiltInResolution(q, row, source)
    const resolve = this.ports.resolve
    if (resolve && !builtIn && row.content?.playback?.kind !== 'track') return this.resolveNative(resolve, q, row, source, signal, prefetch)
    if (!source) return this.missingSource(q, row, builtIn, prefetch)
    return this.resolveSource(source, row, signal)
  }
  private async resolveNative(resolve: ResolveTask, q: EntryQueue, row: Occurrence, source: QueueSourceAdapter | undefined, signal: AbortSignal, prefetch: boolean): Promise<Resolved | undefined> {
    const answer = await resolve(q, row, signal, prefetch)
    if (answer?.ref && source?.read) return {track: source.read(answer.ref)}
    return answer
  }
  private missingSource(q: EntryQueue, row: Occurrence, builtIn: boolean, prefetch: boolean): undefined {
    if (!builtIn && !this.ports.resolve && !prefetch && row.sourceId && q.sources[row.sourceId]) {
      throw new PluginError('permission_denied', '内容来源授权已暂停或撤销')
    }
    return undefined
  }
  private async resolveSource(source: QueueSourceAdapter, row: Occurrence, signal: AbortSignal): Promise<Resolved | undefined> {
    const content = row.content ?? (await source.details([row.sourceEntryId], signal))[0]
    if (!content || content.sourceEntryId !== row.sourceEntryId) return undefined
    if (signal.aborted || source.signal.aborted) return undefined
    const direct = readDirectTrack(content, source)
    if (direct) return direct
    const track = await source.resolve(content, signal)
    if (signal.aborted || source.signal.aborted) return undefined
    return {track, content}
  }
  peek() {
    const first = this.order.peek(this.ports.read())[0]
    return first && this.queue?.entries.find(row => row.queueEntryId === first.id)
  }
  schedule() {
    if (!this.ports.ahead) return
    const state = this.ports.read()
    const q = state.occurrences
    if (!q || !this.ports.ahead() || this.ports.offline()) {
      if (!this.resolving) this.matches.retain([])
      return
    }
    if (this.resolving) return
    const steps = this.order.peek(state)
    const rows: Occurrence[] = []
    for (const step of steps) {
      const row = q.entries.find(entry => entry.queueEntryId === step.id)
      if (row && needsOccurrenceResolution(row)) rows.push(row)
    }
    this.matches.schedule(
      rows,
      (row, signal) => this.match(q, row, signal, true),
      (row, answer) => {
        const active = this.queue
        if (!active || active.queueId !== q.queueId || active.current === row.queueEntryId || this.ports.offline() || !answer.track) return
        const next = replaceOccurrence(active, row.queueEntryId, row.bindingVersion, {track: answer.track, content: row.content ?? answer.content, status: 'ready'})
        if (next !== active) this.commit(next)
      }
    )
  }
  private async bind(q: EntryQueue, row: Occurrence, signal: AbortSignal) {
    if (row.track) {
      if (this.ports.allowed && !this.ports.allowed(row.track)) throw new Error('此曲目不可用')
      return row.track
    }
    if (this.ports.offline()) throw new Error('当前歌曲没有离线资源')
    const task = this.matches.get(row, cancel => this.match(q, row, cancel))
    const answer = await task.result
    const active = this.queue
    if (signal.aborted || active?.queueId !== q.queueId || active.current !== row.queueEntryId) return
    const track = answer?.track
    if (task.controller.signal.aborted || !track || this.ports.offline() || (this.ports.allowed && !this.ports.allowed(track))) throw new Error('未找到可播放的视频')
    const latestRow = active.entries.find(r => r.queueEntryId === row.queueEntryId)
    if (!latestRow) return
    const next = replaceOccurrence(active, row.queueEntryId, latestRow.bindingVersion, {track, status: 'ready', content: latestRow.content ?? row.content ?? answer.content})
    if (active === next) return
    this.commit(next)
    return track
  }
  // Loading a directory belongs to the queue, not to a single click. Keep the
  // previous audio playing until the selected occurrence can actually resolve.
  async select(id: string, options: Install & {start?: PlaybackStart} = {}, automatic = false) {
    const q = this.queue
    const row = q?.entries.find(r => r.queueEntryId === id && !r.hidden)
    if (!q || !row) return false
    this.notePlayIntent()
    this.stop(id)
    const source = row.sourceId ? this.sources.get(row.sourceId) : undefined
    if (row.track || !source?.hydrate) return this.startSelection(q, row, options, automatic)
    const selection = this.intent
    const pause = this.pauseRevision
    const current = () => this.canStart(q.queueId, id, selection, pause)
    this.commit({...q, current: id})
    try {
      if (this.ports.offline()) throw new PluginError('offline', '当前歌曲没有离线资源')
      await source.hydrate(this.queueSignal, !automatic)
    } catch (error) {
      if (current()) this.failHydration(q.queueId, row.sourceId!, id, error)
      return false
    }
    if (!current() || source.signal.aborted) return false
    const latest = this.queue
    const hydrated = latest?.entries.find(r => r.queueEntryId === id && !r.hidden)
    if (!latest || !hydrated) return false
    return this.startSelection(latest, hydrated, options, automatic)
  }
  private async startSelection(q: EntryQueue, row: Occurrence, {start, ...options}: Install & {start?: PlaybackStart}, automatic: boolean) {
    const id = row.queueEntryId
    const action = (this.action = new AbortController())
    const selected = {
      ...q,
      current: id,
      requested: q.requested?.filter(r => r !== id),
      entries: q.entries.map(r => {
        if (r.track) return r
        if (r === row) return {...r, status: 'resolving' as const}
        return r.status === 'resolving' ? {...r, status: 'pending' as const} : r
      })
    }
    this.ports.waiting()
    this.commit(selected, options)
    try {
      const track = await this.bind(q, row, action.signal)
      if (!track || action.signal.aborted) return false
      this.action = undefined
      await this.ports.play(track, start)
      this.schedule()
      return true
    } catch (error) {
      const active = this.queue
      if (action.signal.aborted || active?.queueId !== q.queueId || active.current !== id) return false
      if (!row.track) {
        const recoverable = isRecoverableResolutionError(error) || this.ports.offline() || Boolean(row.sourceId && this.sources.get(row.sourceId)?.signal.aborted)
        if (recoverable) {
          this.commit({
            ...active,
            entries: active.entries.map(r => (r.queueEntryId === id && r.status === 'resolving' ? {...r, status: 'pending' as const} : r))
          })
        } else {
          const latestRow = active.entries.find(r => r.queueEntryId === id) ?? row
          this.commit(replaceOccurrence(active, id, latestRow.bindingVersion, {status: 'unavailable'}))
        }
      }
      if (!automatic) this.ports.stopped(error)
      return false
    } finally {
      if (this.action === action) this.action = undefined
    }
  }
  private hydratedOccurrence(target: Occurrence, prior: Occurrence, sourceId: string): Occurrence {
    const content = prior.content ?? target.content
    return {
      ...target,
      sourceId,
      queueEntryId: prior.queueEntryId,
      status: prior.status,
      bindingVersion: prior.bindingVersion,
      ...(prior.track ? {track: prior.track} : {}),
      ...(prior.manual ? {manual: true} : {}),
      ...(prior.hidden ? {hidden: true} : {}),
      ...(prior.sourceHidden ? {sourceHidden: true} : {}),
      ...(content === undefined ? {} : {content})
    }
  }
  private survivingSourceRows(active: EntryQueue, sourceId: string) {
    const surviving = new Map<string, Occurrence[]>()
    for (const row of active.entries) {
      if (row.sourceId !== sourceId) continue
      const list = surviving.get(row.sourceEntryId) ?? []
      list.push(row)
      surviving.set(row.sourceEntryId, list)
    }
    return surviving
  }
  private buildHydrationSteps(active: EntryQueue, sourceId: string, nextQueue: EntryQueue, seed: SourceSeed | undefined) {
    const orderedTarget = seed?.reversed ? [...nextQueue.entries].reverse() : [...nextQueue.entries]
    const removedLeft = new Map(seed?.removedCounts ?? [])
    const surviving = this.survivingSourceRows(active, sourceId)
    const enriched = new Map<string, Occurrence>()
    const steps: HydrationStep[] = []
    for (const target of orderedTarget) {
      const prior = surviving.get(target.sourceEntryId)?.shift()
      if (prior) {
        enriched.set(prior.queueEntryId, this.hydratedOccurrence(target, prior, sourceId))
        steps.push({kind: 'anchor', queueEntryId: prior.queueEntryId})
        continue
      }
      const removed = removedLeft.get(target.sourceEntryId) ?? 0
      if (removed > 0) {
        removedLeft.set(target.sourceEntryId, removed - 1)
        continue
      }
      steps.push({kind: 'row', row: {...target, sourceId}})
    }
    return {enriched, steps}
  }
  private appendAfterSource(result: Occurrence[], pending: Occurrence[], sourceId: string) {
    for (let i = result.length - 1; i >= 0; i--) {
      if (result[i].sourceId === sourceId) {
        result.splice(i + 1, 0, ...pending)
        return
      }
    }
    result.splice(0, 0, ...pending)
  }
  private spliceHydratedRows(result: Occurrence[], steps: HydrationStep[], sourceId: string) {
    let pending: Occurrence[] = []
    for (const step of steps) {
      if (step.kind === 'row') {
        pending.push(step.row)
        continue
      }
      if (!pending.length) continue
      const anchorIdx = result.findIndex(row => row.queueEntryId === step.queueEntryId)
      if (anchorIdx >= 0) result.splice(anchorIdx, 0, ...pending)
      pending = []
    }
    if (pending.length) this.appendAfterSource(result, pending, sourceId)
  }
  private hydrateEntries(active: EntryQueue, sourceId: string, nextQueue: EntryQueue, seed: SourceSeed | undefined) {
    const {enriched, steps} = this.buildHydrationSteps(active, sourceId, nextQueue, seed)
    const result = active.entries.map(row => enriched.get(row.queueEntryId) ?? row)
    this.spliceHydratedRows(result, steps, sourceId)
    return result
  }
  hydrate(queueId: string, sourceId: string, nextQueue: EntryQueue, adapter: QueueSourceAdapter, _selectedSourceEntryId?: string): string | undefined {
    const active = this.queue
    if (!active || active.queueId !== queueId || !Object.prototype.hasOwnProperty.call(active.sources, sourceId)) return undefined
    if (!active.entries.some(row => row.sourceId === sourceId)) {
      this.seeds.delete(sourceId)
      return undefined
    }
    const seed = this.seeds.get(sourceId)
    this.seeds.delete(sourceId)
    const entries = this.hydrateEntries(active, sourceId, nextQueue, seed)
    const preservedCurrent = active.current && entries.some(row => row.queueEntryId === active.current) ? active.current : undefined
    const entryIds = new Set(entries.map(row => row.queueEntryId))
    const requested = active.requested?.filter(id => entryIds.has(id))
    this.sources.set(sourceId, adapter)
    this.order.reset()
    this.commit({
      ...active,
      entries,
      sources: {...active.sources, [sourceId]: adapter.origin},
      current: preservedCurrent,
      ...(requested === undefined ? {} : {requested}),
      revision: active.revision + 1
    })
    return preservedCurrent
  }
  failHydration(queueId: string, sourceId: string, targetEntryId: string, error: unknown): void {
    const active = this.queue
    if (!active || active.queueId !== queueId) return
    const entries = active.entries.map(row => (row.status === 'resolving' && row.sourceId === sourceId ? {...row, status: 'pending' as const} : row))
    if (entries.some((row, i) => row !== active.entries[i])) this.commit({...active, entries, revision: active.revision + 1})
    const latest = this.queue
    if (!latest || latest.queueId !== queueId) return
    const targetRow = latest.entries.find(row => row.queueEntryId === targetEntryId)
    const ownsTarget = latest.current === targetEntryId && !this.pausedByUser && !targetRow?.track
    if (!ownsTarget) return
    const {current, status} = this.ports.read()
    if (current && (status === 'playing' || status === 'buffering')) return
    this.stop()
    this.ports.stopped(error)
  }
  reattach(sourceId: string, adapter: QueueSourceAdapter): boolean {
    const q = this.queue
    const origin = q?.sources[sourceId]
    if (!q || !origin || origin.plugin !== adapter.origin.plugin || origin.digest !== adapter.origin.digest) return false
    const prior = this.sources.get(sourceId)
    if (prior && !prior.signal.aborted) return false
    this.sources.set(sourceId, adapter)
    this.schedule()
    return true
  }
  private async extend(q: EntryQueue) {
    const id = q.entries.at(-1)?.sourceId
    const source = id ? this.sources.get(id) : undefined
    if (!source?.more || source.signal.aborted || this.ports.offline()) return
    const extra = await source.more(this.metadata.signal)
    const active = this.queue
    if (!id || !active?.sources[id] || active.queueId !== q.queueId || !extra.length || source.signal.aborted) return
    const rows = extra.map(row => (row.sourceId === id ? row : {...row, sourceId: id}))
    this.change({kind: 'insert', where: 'last', rows, sources: {[id]: source.origin}})
  }
  private async extendTail(q: EntryQueue) {
    if (q.current !== q.entries.at(-1)?.queueEntryId || this.ports.read().repeatMode === 'one') return true
    const intent = this.intent
    try {
      await this.extend(q)
    } catch (error) {
      if (this.intent === intent && this.queue?.queueId === q.queueId) this.ports.stopped(error)
      return false
    }
    return this.intent === intent && this.queue?.queueId === q.queueId && this.queue.current === q.current
  }
  async advance(direction: -1 | 1, ended = false) {
    const q = this.queue
    if (!q) return
    const tail = direction === 1 && q.current === q.entries.at(-1)?.queueEntryId && q.entries.at(-1)?.sourceId
    if (tail && !(await this.extendTail(q))) return
    await this.traverse(q, direction, ended)
  }
  private async traverse(q: EntryQueue, direction: 1 | -1, ended: boolean) {
    const visited = new Set<string>()
    const budget = q.entries.length
    while (visited.size < budget && this.queue?.queueId === q.queueId) {
      const state = this.ports.read()
      const next = this.order.choose(state, direction, ended)
      if (!next || visited.has(next.id)) break
      visited.add(next.id)
      const expected = this.intent + 1
      const pause = this.pauseRevision
      if (await this.select(next.id, {shuffle: next.shuffle}, ended)) return
      if (!ended || expected !== this.intent || pause !== this.pauseRevision) return
      if (state.repeatMode === 'one') break
    }
    if (this.queue?.queueId === q.queueId) this.ports.stopped(visited.size ? new Error('当前队列没有可播放的歌曲') : undefined)
  }
}
