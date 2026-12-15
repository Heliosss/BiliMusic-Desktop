import type {ContentEntry} from '../../../packages/plugin-sdk/sdk.mjs'
import type {Occurrence, QueueOrigin} from '../../domain/playbackQueue'
import type {Track} from '../../domain/track'
import type {QueueSourceAdapter} from './entryPlayer'
import {buildListPlayback, type BuiltListPlayback, type ListPlaybackInput} from './listPlayback'

export type CatalogSnapshotInput = ListPlaybackInput & {
  sourceId?: string
  origin?: QueueOrigin
  adapter?: QueueSourceAdapter
}
export type BuiltInCatalogAdapterOptions = {
  signal?: AbortSignal
  origin?: QueueOrigin
  readTrack?: (ref: string) => Track | undefined
  details?: (ids: string[], signal: AbortSignal) => Promise<ContentEntry[]>
  resolve?: (item: ContentEntry, signal: AbortSignal) => Promise<Track | undefined>
  more?: (signal: AbortSignal) => Promise<Occurrence[]>
}
export type FixedResponseAdapterOptions = {
  signal?: AbortSignal
  origin?: QueueOrigin
  tracksByRef?: Record<string, Track>
  detailsById?: Record<string, ContentEntry>
  resolveById?: Record<string, Track | undefined>
  onResolve?: (sourceEntryId: string) => void
  onDetails?: (ids: string[]) => void
  onReadTrack?: (ref: string) => void
  more?: (signal: AbortSignal) => Promise<Occurrence[]>
}

export function hasExistingTrackReference(row: Occurrence): boolean {
  return Boolean(row.track) || row.content?.playback?.kind === 'track'
}

export function needsOccurrenceResolution(row: Occurrence): boolean {
  return !(row.hidden || row.status === 'unavailable' || Boolean(row.track))
}

export function defaultBuiltInOrigin(sourceId: string): QueueOrigin {
  return {plugin: 'builtin', digest: 'builtin', query: {directory: sourceId}, listRevision: 'v1', orderDigest: sourceId}
}

export function admitCatalogSnapshot(snapshot: CatalogSnapshotInput): BuiltListPlayback | null {
  const entries = snapshot.sourceId === undefined ? snapshot.entries : snapshot.entries.map(entry => (entry.sourceId === undefined ? {...entry, sourceId: snapshot.sourceId} : entry))
  const origins = snapshot.origins ?? (snapshot.sourceId ? {[snapshot.sourceId]: snapshot.origin ?? snapshot.adapter?.origin ?? defaultBuiltInOrigin(snapshot.sourceId)} : undefined)
  return buildListPlayback({...snapshot, entries, origins})
}

export function createBuiltInCatalogAdapter(options: BuiltInCatalogAdapterOptions = {}): QueueSourceAdapter {
  const signal = options.signal ?? new AbortController().signal
  const origin = options.origin ?? defaultBuiltInOrigin('builtin')
  const readTrack = options.readTrack
  const adapter: QueueSourceAdapter = {
    signal,
    origin,
    details: (ids, cancel) => (options.details ? options.details(ids, cancel) : Promise.resolve([])),
    resolve: (item, cancel) => {
      if (item.playback?.kind === 'track' && readTrack) return Promise.resolve(readTrack(item.playback.track))
      return options.resolve ? options.resolve(item, cancel) : Promise.resolve(undefined)
    }
  }
  if (readTrack) {
    adapter.read = ref => {
      const track = readTrack(ref)
      if (!track) throw new Error('曲目引用已失效')
      return track
    }
  }
  if (options.more) adapter.more = options.more
  return adapter
}

export function createFixedResponseAdapter(options: FixedResponseAdapterOptions = {}): QueueSourceAdapter {
  const signal = options.signal ?? new AbortController().signal
  const origin = options.origin ?? defaultBuiltInOrigin('builtin')
  const tracksByRef = options.tracksByRef ?? {}
  const detailsById = options.detailsById ?? {}
  const adapter: QueueSourceAdapter = {
    signal,
    origin,
    read: ref => {
      options.onReadTrack?.(ref)
      const track = tracksByRef[ref]
      if (!track) throw new Error('曲目引用已失效')
      return track
    },
    details: (ids, cancel) => {
      options.onDetails?.(ids)
      if (cancel.aborted) return Promise.resolve([])
      return Promise.resolve(ids.flatMap(id => (detailsById[id] ? [detailsById[id]] : [])))
    },
    resolve: (item, cancel) => {
      if (cancel.aborted) return Promise.resolve(undefined)
      if (item.playback?.kind === 'track') {
        options.onReadTrack?.(item.playback.track)
        return Promise.resolve(tracksByRef[item.playback.track])
      }
      options.onResolve?.(item.sourceEntryId)
      return Promise.resolve(options.resolveById?.[item.sourceEntryId])
    }
  }
  if (options.more) adapter.more = options.more
  return adapter
}
