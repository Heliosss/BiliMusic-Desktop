import {visibleCheckpoint} from '../../domain/contentVisibility'
import type {Track} from '../../domain/track'
import type {ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import {newQueue, type EntryQueue, type Occurrence, type QueueIdGenerator} from '../../domain/playbackQueue'
import {requireRandomUuid} from '../../shared/randomUuid'
import {replaceSeasonEntry} from './seasonQueue'
import type {QueueSource} from './playerStore'

export type PlaybackCheckpoint = {bvid: string; cid: number; positionMs: number}
export type PreparedList = {queue: Track[]; trackId: string; sourceTrackId?: string; startAt?: number}
export type ListPlaybackEntry = {
  sourceEntryId: string
  queueEntryId?: string
  track?: Track
  content?: ContentEntry
  sourceId?: string
  bindingVersion?: number
  status?: Occurrence['status']
  manual?: boolean
  hidden?: boolean
}
export type ListSelectionTarget = {kind: 'occurrence'; queueEntryId: string} | {kind: 'index'; index: number} | {kind: 'sourceEntry'; sourceEntryId: string; occurrenceIndex?: number} | {kind: 'track'; trackId: string; occurrenceIndex?: number} | {kind: 'checkpoint'; checkpoint: PlaybackCheckpoint} | {kind: 'first'}
export type ListPlaybackMode = 'play' | 'replace-queue'
export type ListPlaybackInput = {
  entries: readonly ListPlaybackEntry[]
  selection?: ListSelectionTarget
  mode?: ListPlaybackMode
  source?: QueueSource
  origins?: EntryQueue['sources']
  startAt?: number
  resumeCheckpoint?: boolean
  nextId?: QueueIdGenerator
  allowed?: (entry: ListPlaybackEntry) => boolean
  localParts?: (track: Track) => Track[]
}
export type BuiltListPlayback = {
  queue: EntryQueue
  selectedEntryId?: string
  selectedEntry?: Occurrence
  selectedTrackId?: string
  sourceTrackId?: string
  startAt?: number
  resumeCheckpoint: boolean
  mode: ListPlaybackMode
  source?: QueueSource
  visibleTracks: Track[]
}

type ListEntryOptions = {sourceEntryId?: string; queueEntryId?: string; sourceId?: string; hidden?: boolean; manual?: boolean; bindingVersion?: number; content?: ContentEntry}
type PendingEntryOptions = {queueEntryId?: string; sourceId?: string; hidden?: boolean; manual?: boolean; bindingVersion?: number}
type SelectionResult = {
  selectedEntry?: Occurrence
  selectedTrackId?: string
  sourceTrackId?: string
  startAt?: number
  resumeCheckpoint: boolean
}

export function trackListEntry(track: Track, options: ListEntryOptions = {}): ListPlaybackEntry {
  const {sourceEntryId, ...rest} = options
  return {sourceEntryId: sourceEntryId ?? track.importedEntry?.entryId ?? track.id, ...rest, track}
}

export function pendingListEntry(sourceEntryId: string, content?: ContentEntry, options: PendingEntryOptions = {}): ListPlaybackEntry {
  return {sourceEntryId, ...(content === undefined ? {} : {content}), ...options}
}

function entryHidden(entry: ListPlaybackEntry, allowed: ListPlaybackInput['allowed']) {
  return Boolean(entry.hidden) || Boolean(allowed && !allowed(entry))
}

function defaultStatus(entry: ListPlaybackEntry): Occurrence['status'] {
  if (entry.status) return entry.status
  return entry.track ? 'ready' : 'pending'
}

function buildOccurrence(entry: ListPlaybackEntry, input: ListPlaybackInput, nextId: QueueIdGenerator, visible?: ListPlaybackInput['allowed']): Occurrence {
  const status = defaultStatus(entry)
  if ((status === 'ready') !== Boolean(entry.track)) throw new Error('队列来源与状态不匹配')
  const occurrence: Occurrence = {
    queueEntryId: entry.queueEntryId ?? nextId(),
    sourceEntryId: entry.sourceEntryId,
    bindingVersion: entry.bindingVersion ?? 0,
    status
  }
  if (entry.sourceId !== undefined) occurrence.sourceId = entry.sourceId
  if (entry.content !== undefined) occurrence.content = entry.content
  if (entry.track !== undefined) occurrence.track = entry.track
  if (entry.manual !== undefined) occurrence.manual = entry.manual
  if (entryHidden(entry, input.allowed)) occurrence.sourceHidden = true
  if (occurrence.sourceHidden || (visible && !visible(entry))) occurrence.hidden = true
  return occurrence
}

function rowSelectable(row: Occurrence, localParts?: ListPlaybackInput['localParts']) {
  if (row.hidden) return false
  if (!row.track || !localParts) return true
  return localParts(row.track).length > 0
}

function simpleSelection(row: Occurrence | undefined, input: ListPlaybackInput): SelectionResult | null {
  if (!row || !rowSelectable(row, input.localParts)) return null
  if (input.localParts && row.track) {
    const parts = input.localParts(row.track)
    const target = parts.find(part => part.id === row.track?.id) ?? parts[0]
    const selectedTrackId = target?.id ?? row.track.id
    return {
      selectedEntry: row,
      selectedTrackId,
      ...(selectedTrackId === row.track.id ? {} : {sourceTrackId: row.track.id}),
      startAt: input.startAt,
      resumeCheckpoint: Boolean(input.resumeCheckpoint)
    }
  }
  return {selectedEntry: row, selectedTrackId: row.track?.id, startAt: input.startAt, resumeCheckpoint: Boolean(input.resumeCheckpoint)}
}

function matchesCheckpoint(row: Occurrence, checkpoint: PlaybackCheckpoint, targetId: string) {
  const track = row.track
  if (!track) return false
  if (track.id === targetId) return true
  return Boolean(track.resolveParts) && track.source.bvid === checkpoint.bvid
}

function nextSelectableRow(rows: Occurrence[], index: number, selectable: (row: Occurrence) => boolean) {
  for (let step = 1; step <= rows.length; step += 1) {
    const row = rows[(index + step) % rows.length]
    if (selectable(row)) return row
  }
  return undefined
}

function localPartsCheckpoint(rows: Occurrence[], index: number, row: Occurrence, checkpoint: PlaybackCheckpoint, targetId: string, localParts: (track: Track) => Track[]): SelectionResult | null {
  if (row.track && rowSelectable(row, localParts)) {
    const parts = localParts(row.track)
    const target = parts.find(part => part.id === targetId)
    const selectedTrackId = target ? targetId : parts[0]?.id
    return {
      selectedEntry: row,
      selectedTrackId,
      sourceTrackId: row.track.id,
      startAt: target ? checkpoint.positionMs / 1000 : 0,
      resumeCheckpoint: Boolean(target)
    }
  }
  const next = nextSelectableRow(rows, index, candidate => rowSelectable(candidate, localParts))
  if (!next) return null
  const nextParts = next.track ? localParts(next.track) : []
  return {
    selectedEntry: next,
    selectedTrackId: nextParts[0]?.id ?? next.track?.id,
    sourceTrackId: next.track?.id,
    startAt: 0,
    resumeCheckpoint: false
  }
}

function plainCheckpoint(rows: Occurrence[], index: number, row: Occurrence, checkpoint: PlaybackCheckpoint, targetId: string): SelectionResult | null {
  const track = row.track
  if (track && rowSelectable(row) && track.id === targetId && !track.resolveParts) {
    return {selectedEntry: row, selectedTrackId: track.id, startAt: checkpoint.positionMs / 1000, resumeCheckpoint: true}
  }
  const next = nextSelectableRow(rows, index, candidate => rowSelectable(candidate))
  if (!next) return null
  return {selectedEntry: next, selectedTrackId: next.track?.id, startAt: 0, resumeCheckpoint: false}
}

function checkpointSelection(rows: Occurrence[], checkpoint: PlaybackCheckpoint, input: ListPlaybackInput): SelectionResult | null {
  const targetId = `bilibili:${checkpoint.bvid}:${checkpoint.cid}`
  const index = rows.findIndex(row => matchesCheckpoint(row, checkpoint, targetId))
  if (index < 0) return null
  const row = rows[index]
  if (input.localParts) return localPartsCheckpoint(rows, index, row, checkpoint, targetId, input.localParts)
  return plainCheckpoint(rows, index, row, checkpoint, targetId)
}

function trackSelection(rows: Occurrence[], target: Extract<ListSelectionTarget, {kind: 'track'}>, input: ListPlaybackInput): SelectionResult | null {
  const index = target.occurrenceIndex ?? 0
  const direct = rows.filter(row => row.track?.id === target.trackId)[index]
  if (direct) {
    const selected = simpleSelection(direct, input)
    if (selected) return selected
    const next = nextSelectableRow(rows, rows.indexOf(direct), row => rowSelectable(row, input.localParts))
    const fallback = simpleSelection(next, input)
    return fallback && {...fallback, startAt: 0, resumeCheckpoint: false}
  }
  const localParts = input.localParts
  if (!localParts) return null
  const partMatch = rows.filter(row => row.track && rowSelectable(row, localParts) && localParts(row.track).some(part => part.id === target.trackId))[index]
  if (!partMatch?.track) return null
  return {
    selectedEntry: partMatch,
    selectedTrackId: target.trackId,
    sourceTrackId: partMatch.track.id,
    startAt: input.startAt,
    resumeCheckpoint: Boolean(input.resumeCheckpoint)
  }
}

function resolveSelection(rows: Occurrence[], target: ListSelectionTarget, input: ListPlaybackInput, mode: ListPlaybackMode): SelectionResult | null {
  switch (target.kind) {
    case 'occurrence':
      return simpleSelection(
        rows.find(row => row.queueEntryId === target.queueEntryId),
        input
      )
    case 'index':
      return simpleSelection(rows[target.index], input)
    case 'sourceEntry':
      return simpleSelection(rows.filter(row => row.sourceEntryId === target.sourceEntryId)[target.occurrenceIndex ?? 0], input)
    case 'track':
      return trackSelection(rows, target, input)
    case 'first': {
      const row = rows.find(candidate => rowSelectable(candidate, input.localParts))
      if (row) return simpleSelection(row, input)
      if (mode === 'replace-queue') return {startAt: input.startAt, resumeCheckpoint: Boolean(input.resumeCheckpoint)}
      return null
    }
    case 'checkpoint':
      return checkpointSelection(rows, target.checkpoint, input)
  }
}

export function buildListPlayback(input: ListPlaybackInput, visible?: ListPlaybackInput['allowed']): BuiltListPlayback | null {
  const mode = input.mode ?? 'play'
  const nextId = input.nextId ?? requireRandomUuid
  const occurrences = input.entries.map(entry => buildOccurrence(entry, input, nextId, visible))
  const queue = newQueue(occurrences, undefined, input.origins ?? {}, nextId)
  const selection = resolveSelection(occurrences, input.selection ?? {kind: 'first'}, input, mode)
  if (!selection) return null
  queue.current = mode === 'replace-queue' ? undefined : selection.selectedEntry?.queueEntryId
  const visibleTracks = queue.entries.flatMap(row => (row.track && !row.hidden ? [row.track] : []))
  return {
    queue,
    selectedEntryId: selection.selectedEntry?.queueEntryId,
    selectedEntry: selection.selectedEntry,
    selectedTrackId: selection.selectedTrackId,
    sourceTrackId: selection.sourceTrackId,
    startAt: selection.startAt,
    resumeCheckpoint: selection.resumeCheckpoint,
    mode,
    source: input.source,
    visibleTracks
  }
}

// Only offer a resume action for a playable entry in the current section.
// A text search always plays its own results, even if one matches the checkpoint.
export function collectionPlayAction<T extends PlaybackCheckpoint>(tracks: readonly Track[], checkpoint: T | null | undefined, query: string, canPlay: (track: Track) => boolean) {
  const searching = Boolean(query.trim())
  const resume = !searching && checkpoint && tracks.some(track => track.source.bvid === checkpoint.bvid && (track.source.cid === checkpoint.cid || track.resolveParts) && canPlay(track)) ? checkpoint : undefined
  const defaultLabel = resume ? '继续播放' : '播放全部'
  return {resume, label: searching ? '播放搜索结果' : defaultLabel, disabled: !tracks.some(canPlay)}
}

function availableTracks(entry: Track, allowed: (entry: Track) => boolean, localParts?: (entry: Track) => Track[]) {
  if (!allowed(entry)) return []
  return (localParts?.(entry) ?? [entry]).filter(allowed)
}

function offlineListPlayback(queue: Track[], checkpoint: PlaybackCheckpoint, id: string, current: () => boolean, allowed: (entry: Track) => boolean, localParts: (entry: Track) => Track[]): PreparedList | null {
  const entry = queue.find(track => track.id === id) ?? queue.find(track => track.resolveParts && track.source.bvid === checkpoint.bvid)
  if (!current() || !entry) return null
  const available = (track: Track) => availableTracks(track, allowed, localParts)
  const source = visibleCheckpoint(queue, entry.id, track => available(track).length > 0).track
  if (!source) return null
  const parts = available(source)
  const target = parts.find(part => part.id === id) ?? parts[0]
  return {queue, trackId: target.id, sourceTrackId: source.id, startAt: target.id === id ? checkpoint.positionMs / 1000 : 0}
}

async function resolveListPlayback(queue: Track[], checkpoint: PlaybackCheckpoint, id: string, resolveParts: (entry: Track) => Promise<Track[]>, current: () => boolean, allowed: (entry: Track) => boolean): Promise<PreparedList | null> {
  let nextQueue = queue
  if (!nextQueue.some(track => track.id === id && !track.resolveParts)) {
    const entry = nextQueue.find(track => track.resolveParts && track.source.bvid === checkpoint.bvid)
    if (!entry) return null
    if (!allowed(entry)) {
      const next = visibleCheckpoint(nextQueue, entry.id, allowed).track
      return current() && next ? {queue: nextQueue, trackId: next.id, startAt: 0} : null
    }
    const parts = await resolveParts(entry)
    if (!current()) return null
    nextQueue = replaceSeasonEntry(nextQueue, entry.id, parts)
  }
  if (!current() || !nextQueue.some(track => track.id === id && !track.resolveParts)) return null
  const selected = visibleCheckpoint(nextQueue, id, allowed)
  if (!selected.track) return null
  const startAt = selected.same ? checkpoint.positionMs / 1000 : 0
  return {queue: nextQueue, trackId: selected.track.id, startAt}
}

/** Missing checkpoints must never apply their time to a different song. */
export async function prepareListPlayback(entries: readonly Track[], checkpoint: PlaybackCheckpoint | undefined, resolveParts: (entry: Track) => Promise<Track[]>, current: () => boolean, allowed: (entry: Track) => boolean = () => true, localParts?: (entry: Track) => Track[]): Promise<PreparedList | null> {
  const queue = [...entries]
  if (!checkpoint) {
    const first = queue.find(entry => availableTracks(entry, allowed, localParts).length > 0)
    return current() && first ? {queue, trackId: first.id} : null
  }
  const id = `bilibili:${checkpoint.bvid}:${checkpoint.cid}`
  if (localParts) return offlineListPlayback(queue, checkpoint, id, current, allowed, localParts)
  return resolveListPlayback(queue, checkpoint, id, resolveParts, current, allowed)
}
