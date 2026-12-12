import {MUSIC_LIMITS} from '../../../packages/plugin-sdk/contract.mjs'
import {invoke} from '@tauri-apps/api/core'
import {fromStoredTrack, lyricMatchVersion, toTrackInput, type StoredLyrics, type StoredTrack} from '../../services/desktopApi'
import type {Track} from '../../domain/track'
import {checkCall, failure, list, record, type Call, type Data, type PluginSession} from './context'

import {dataAt, type MusicRecordFields} from './serviceRoutes'

type SourceSong = {provider: string; songId: string; title: string; artists: string[]; album?: string; coverUrl?: string; durationSeconds?: number}
type Evidence = {song: SourceSong; trackId: string; connection: string; expectedVersion: string; expires: number}
type RememberedSong = {song: SourceSong; live: boolean}
const memory = new WeakMap<PluginSession, Map<string, Map<string, RememberedSong>>>()

export function issueTrackRevision(session: PluginSession, kind: 'metadataRevision' | 'lyricsRevision', id: string, version: string) {
  return session.handle(kind, {id, version}, `${id}:${version}`)
}

export function readTrackRevision(session: PluginSession, kind: 'metadataRevision' | 'lyricsRevision', track: Track, ref: unknown) {
  const {id, version} = session.read<{id: string; version: string}>(kind, ref)
  if (id !== track.id) failure('stale_context', '版本与曲目不一致')
  return version
}

function artistNames(value: unknown) {
  const artists: unknown[] = Array.isArray(value) ? value : [value]
  return artists
    .slice(0, MUSIC_LIMITS.artists)
    .map(part => (typeof part === 'string' ? part : dataAt(part, 'name')))
    .filter((name): name is string => typeof name === 'string' && Boolean(name.trim()))
}

export function rememberExternalSongs(session: PluginSession, connection: string, provider: string, data: unknown, fields: MusicRecordFields) {
  const first = (value: unknown, paths: string[]) => paths.map(path => dataAt(value, path)).find(item => item !== undefined && item !== null)
  const rows = first(data, fields.lists)
  if (!Array.isArray(rows)) return
  const historical = fields.historical === true
  const known = memory.get(session) ?? new Map<string, Map<string, RememberedSong>>()
  const byId = known.get(connection) ?? new Map<string, RememberedSong>()
  const items: unknown[] = rows.slice(0, 500)
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const id = first(item, fields.id ?? ['id'])
    if (typeof id !== 'string' && typeof id !== 'number') continue
    const songId = String(id)
    const title = first(item, fields.title)
    if (!/^\d{1,20}$/.test(songId) || typeof title !== 'string' || !title.trim()) continue
    if (historical && byId.get(songId)?.live) continue
    const album = first(item, fields.album)
    const cover = first(item, fields.cover)
    const duration = first(item, fields.durationMs)
    const artists = artistNames(first(item, fields.artists))
    const coverUrl = typeof cover === 'string' ? cover.trim().replace(/^(?:http:)?(?=\/\/[^/]+\/)/i, 'https:') : undefined
    // A live provider result can refresh an existing song; keep the newest rows when pruning.
    byId.delete(songId)
    byId.set(songId, {
      live: !historical,
      song: {
        provider,
        songId,
        title: title.trim().slice(0, 512),
        artists: artists.map((name: string) => name.trim().slice(0, 200)),
        album: typeof album === 'string' ? album.trim().slice(0, 512) || undefined : undefined,
        coverUrl: coverUrl && /^https:\/\//.test(coverUrl) ? coverUrl : undefined,
        durationSeconds: typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration / 1_000 : undefined
      }
    })
  }
  for (const id of byId.keys()) {
    if (byId.size <= 500) break
    byId.delete(id)
  }
  known.set(connection, byId)
  memory.set(session, known)
}

export async function issueEnrichment(session: PluginSession, track: Track, input: Data | undefined, requested: Pick<SourceSong, 'title' | 'artists'>) {
  if (!input || typeof input.provider !== 'string' || typeof input.connection !== 'string' || typeof input.recordId !== 'string') return {}
  session.read('connection', input.connection)
  const song = memory.get(session)?.get(input.connection)?.get(input.recordId)?.song
  if (!song || input.provider !== song.provider || requested.title !== song.title || JSON.stringify(requested.artists) !== JSON.stringify(song.artists)) return {}
  const expectedVersion = await lyricMatchVersion(track.id)
  session.check()
  return {
    enrichmentEvidence: session.handle<Evidence>('enrichment', {song, trackId: track.id, connection: input.connection, expectedVersion, expires: Date.now() + 120_000}),
    revision: issueTrackRevision(session, 'metadataRevision', track.id, expectedVersion)
  }
}

export function resolveEnrichment(session: PluginSession, input: Data) {
  const track = session.read<Track>('track', input.track)
  const evidence = session.read<Evidence>('enrichment', input.evidence)
  session.read('connection', evidence.connection)
  const version = readTrackRevision(session, 'metadataRevision', track, input.revision)
  if (evidence.trackId !== track.id || evidence.expectedVersion !== version) failure('invalid_argument', '补全凭据与曲目版本不一致')
  const fields = list(input.fields, 2)
  if (!fields.length || fields.some(field => field !== 'metadata' && field !== 'lyrics')) failure('invalid_argument', '补全字段无效')
  for (const field of fields) {
    const permission = session.grant(field === 'metadata' ? 'metadata.write' : 'lyrics.write')
    if (permission.scope && Object.keys(record(permission.scope)).length) failure('permission_denied', '补全曲目需要相应的完整字段权限')
  }
  return {
    prepared: {track: toTrackInput(track), song: evidence.song, fields, expectedVersion: version},
    expires: evidence.expires,
    connection: evidence.connection
  }
}

export function prepareEnrichment(session: PluginSession, input: Data) {
  const {expires, prepared} = resolveEnrichment(session, input)
  if (expires < Date.now()) failure('stale_context', '曲目补全凭据已失效')
  return prepared
}

export async function applyEnrichment(session: PluginSession, {expires, connection, prepared}: ReturnType<typeof resolveEnrichment>, call: Call) {
  checkCall(call)
  if (expires < Date.now()) return
  const expectedAccountSession = await invoke<string>('account_session')
  checkCall(call)
  session.read('connection', connection)
  const result = await invoke<{track: StoredTrack; lyrics?: StoredLyrics; changed: boolean}>('extension_enrich_track', {...prepared, expectedAccountSession}).catch((error: unknown) => {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'conflict') throw error
    return null
  })
  checkCall(call)
  session.check()
  if (!result) return
  if (result.lyrics) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: result.lyrics}))
  if (result.changed) window.dispatchEvent(new Event('bilimusic-data-changed'))
  return fromStoredTrack(result.track)
}
