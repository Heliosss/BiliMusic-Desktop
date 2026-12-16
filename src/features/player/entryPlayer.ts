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
  details: (ids: string[], signal: AbortSignal) => Promise<ContentEntry[]>
  resolve: (item: ContentEntry, signal: AbortSignal) => Promise<Track | undefined>
  more?: (signal: AbortSignal) => Promise<Occurrence[]>
}
type PlaybackStart = Pick<BuiltListPlayback, 'startAt' | 'resumeCheckpoint'>
type Install = {title?: string; queueSource?: QueueSource; reversed?: boolean; reset?: boolean; shuffle?: ShuffleState}
type Ports = {
  read: () => State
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
  private intent = 0
  private pauseRevision = 0
  constructor(private ports: Ports) {}
  get queue() {
    return this.ports.read().occurrences
  }
  get resolving() {
    return !!this.action
  }
  get pauseCount() {
    return this.pauseRevision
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
    ++this.pauseRevision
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
    this.loading.clear()
    this.order.reset()
  }
  attach(id: string, source: QueueSourceAdapter) {
    this.sources.set(id, source)
  }
  private commit(queue: EntryQueue, options: Install = {}) {
    for (const id of this.sources.keys()) if (!Object.prototype.hasOwnProperty.call(queue.sources, id)) this.sources.delete(id)
    this.ports.commit(queue, options)
    if (!options.reset) this.schedule()
  }
  install(queue: EntryQueue, title: string, sourceId: string, source: QueueSourceAdapter) {
    this.admit(queue, {title, sourceId, source})
  }
  admit(queue: EntryQueue, options: {title?: string; queueSource?: QueueSource; sourceId?: string; source?: QueueSourceAdapter; sources?: Record<string, QueueSourceAdapter>} = {}) {
    this.reset()
    if (options.sourceId && options.source) this.attach(options.sourceId, options.source)
    for (const [id, source] of Object.entries(options.sources ?? {})) this.attach(id, source)
    this.commit(queue, {title: options.title, queueSource: options.queueSource, reset: true})
  }
  edit(queue: EntryQueue, token: string, edit: Edit, source?: {id: string; adapter: QueueSourceAdapter}) {
    if (this.queue && queueToken(this.queue) !== token) throw new Error('队列已更新')
    const next = editEntries(this.queue ?? queue, token, edit)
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
    if (signal.aborted) return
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
    source?.signal.addEventListener('abort', cancel, {once: true})
    try {
      const direct = readDirectTrack(row.content, source)
      if (direct) return direct
      const builtIn = isBuiltInResolution(q, row, source)
      if (this.ports.resolve && !builtIn && row.content?.playback?.kind !== 'track') {
        const answer = await this.ports.resolve(q, row, signal, prefetch)
        if (answer?.ref && source?.read) return {track: source.read(answer.ref)}
        return answer
      }
      if (!source) {
        if (!builtIn && !this.ports.resolve && !prefetch && row.sourceId && q.sources[row.sourceId]) {
          throw new PluginError('permission_denied', '内容来源授权已暂停或撤销')
        }
        return
      }
      const content = row.content ?? (await source.details([row.sourceEntryId], signal))[0]
      if (!content || content.sourceEntryId !== row.sourceEntryId || signal.aborted || source.signal.aborted) return
      const directContent = readDirectTrack(content, source)
      if (directContent) return directContent
      const track = await source.resolve(content, signal)
      if (!signal.aborted && !source.signal.aborted) return {track, content}
    } finally {
      source?.signal.removeEventListener('abort', cancel)
    }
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
    const next = replaceOccurrence(active, row.queueEntryId, row.bindingVersion, {track, status: 'ready', content: row.content ?? answer.content})
    if (active === next) return
    this.commit(next)
    return track
  }
  async select(id: string, {start, ...options}: Install & {start?: PlaybackStart} = {}, automatic = false) {
    const q = this.queue
    const row = q?.entries.find(r => r.queueEntryId === id && !r.hidden)
    if (!q || !row) return false
    this.stop(id)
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
          this.commit(replaceOccurrence(active, id, row.bindingVersion, {status: 'unavailable'}))
        }
      }
      if (!automatic) this.ports.stopped(error)
      return false
    } finally {
      if (this.action === action) this.action = undefined
    }
  }
  private mergeHydratedRows(active: EntryQueue, sourceId: string, nextEntries: readonly Occurrence[]) {
    const remaining = new Map<string, Occurrence[]>()
    for (const row of active.entries) {
      if (row.sourceId !== sourceId) continue
      const list = remaining.get(row.sourceEntryId) ?? []
      list.push(row)
      remaining.set(row.sourceEntryId, list)
    }
    return nextEntries.map(row => {
      const prior = remaining.get(row.sourceEntryId)?.shift()
      let merged: Occurrence = {...row, sourceId}
      if (!prior) return merged
      merged = {...merged, queueEntryId: prior.queueEntryId}
      if (prior.track) merged = {...merged, track: prior.track, status: 'ready', bindingVersion: prior.bindingVersion}
      if (prior.manual) merged = {...merged, manual: true}
      if (prior.hidden) merged = {...merged, hidden: true}
      if (prior.sourceHidden) merged = {...merged, sourceHidden: true}
      if (merged.content === undefined && prior.content) merged = {...merged, content: prior.content}
      return merged
    })
  }
  private resolveHydratedCurrent(activeCurrent: Occurrence | undefined, sourceId: string, hydratedSourceRows: Occurrence[], entries: Occurrence[], selectedSourceEntryId?: string) {
    if (activeCurrent && activeCurrent.sourceId !== sourceId) return activeCurrent.queueEntryId
    const hydratedCurrent = activeCurrent && hydratedSourceRows.find(row => row.queueEntryId === activeCurrent.queueEntryId)
    if (hydratedCurrent) return hydratedCurrent.queueEntryId
    const selected = selectedSourceEntryId ? hydratedSourceRows.find(row => row.sourceEntryId === selectedSourceEntryId) : undefined
    if (selected) {
      if (activeCurrent && activeCurrent.sourceEntryId === selectedSourceEntryId) selected.queueEntryId = activeCurrent.queueEntryId
      return selected.queueEntryId
    }
    if (activeCurrent && entries.some(row => row.queueEntryId === activeCurrent.queueEntryId)) return activeCurrent.queueEntryId
    return undefined
  }
  hydrate(queueId: string, sourceId: string, nextQueue: EntryQueue, adapter: QueueSourceAdapter, selectedSourceEntryId?: string): string | undefined {
    const active = this.queue
    if (!active || active.queueId !== queueId || !Object.prototype.hasOwnProperty.call(active.sources, sourceId)) return undefined
    const firstIdx = active.entries.findIndex(row => row.sourceId === sourceId)
    if (firstIdx < 0) return undefined
    const activeCurrent = active.current ? active.entries.find(row => row.queueEntryId === active.current) : undefined
    const hydratedSourceRows = this.mergeHydratedRows(active, sourceId, nextQueue.entries)
    const before = active.entries.slice(0, firstIdx)
    const rest = active.entries.slice(firstIdx).filter(row => row.sourceId !== sourceId)
    const entries = [...before, ...hydratedSourceRows, ...rest]
    const preservedCurrent = this.resolveHydratedCurrent(activeCurrent, sourceId, hydratedSourceRows, entries, selectedSourceEntryId)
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
  reportFailure(queueId: string, error: unknown): void {
    if (this.queue?.queueId === queueId) this.ports.stopped(error)
  }
  failHydration(queueId: string, error: unknown): void {
    if (this.queue?.queueId !== queueId) return
    this.stop()
    const active = this.queue
    if (!active || active.queueId !== queueId) return
    const entries = active.entries.map(row => (row.status === 'resolving' ? {...row, status: 'pending' as const} : row))
    if (entries.some((row, i) => row !== active.entries[i])) this.commit({...active, entries, revision: active.revision + 1})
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
      if (await this.select(next.id, {shuffle: next.shuffle}, ended)) return
      if (!ended || expected !== this.intent) return
      if (state.repeatMode === 'one') break
    }
    if (this.queue?.queueId === q.queueId) this.ports.stopped(visited.size ? new Error('当前队列没有可播放的歌曲') : undefined)
  }
}
