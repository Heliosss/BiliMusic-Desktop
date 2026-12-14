import {invoke, isTauri} from '@tauri-apps/api/core'
import {create} from 'zustand'
import type {Track} from '../domain/track'
import {accountEpoch} from './accountScope'

const readListeningScope = () => (isTauri() ? invoke<string>('listening_scope').catch(() => undefined) : Promise.resolve(undefined))

const STORAGE_KEY = 'bilimusic-playlist-progress-v1'
const DEFAULT_SCOPE = 'local'
const MAX_ENTRIES_PER_SCOPE = 200

export type PlaylistProgressEntry = {
  trackId: string
  bvid?: string
  updatedAt: number
}

type StoredScopes = Record<string, Record<string, PlaylistProgressEntry>>

function isEntry(value: unknown): value is PlaylistProgressEntry {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.trackId === 'string' && record.trackId.length > 0 && typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
}

function parseScopeEntries(map: unknown): Record<string, PlaylistProgressEntry> {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {}
  const entries: Record<string, PlaylistProgressEntry> = {}
  for (const [playlistKey, entry] of Object.entries(map as Record<string, unknown>)) {
    if (!playlistKey || !isEntry(entry)) continue
    const bvid = typeof entry.bvid === 'string' && entry.bvid ? {bvid: entry.bvid} : {}
    entries[playlistKey] = {trackId: entry.trackId, ...bvid, updatedAt: entry.updatedAt}
  }
  return entries
}

function readStoredScopes(): StoredScopes {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: StoredScopes = {}
    for (const [scope, map] of Object.entries(parsed as Record<string, unknown>)) {
      const entries = parseScopeEntries(map)
      if (Object.keys(entries).length) result[scope] = entries
    }
    return result
  } catch {
    return {}
  }
}

function trimEntries(entries: Record<string, PlaylistProgressEntry>) {
  if (Object.keys(entries).length <= MAX_ENTRIES_PER_SCOPE) return entries
  const kept = Object.entries(entries)
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_ENTRIES_PER_SCOPE)
  return Object.fromEntries(kept)
}

function writeScopeEntries(scope: string, entries: Record<string, PlaylistProgressEntry>) {
  if (typeof localStorage === 'undefined') return
  try {
    const all = readStoredScopes()
    const trimmed = trimEntries(entries)
    if (Object.keys(trimmed).length) all[scope] = trimmed
    else delete all[scope]
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all))
  } catch {
    /* Ignore storage quota errors so playback stays unaffected. */
  }
}

function loadScopeEntries(scope: string): Record<string, PlaylistProgressEntry> {
  return readStoredScopes()[scope] ?? {}
}

type PlaylistProgressStore = {
  scope: string
  ready: boolean
  entries: Record<string, PlaylistProgressEntry>
}

export const usePlaylistProgress = create<PlaylistProgressStore>(() => ({
  scope: DEFAULT_SCOPE,
  ready: !isTauri(),
  entries: isTauri() ? {} : loadScopeEntries(DEFAULT_SCOPE)
}))

let pendingActions: Array<{epoch: number; apply: (scope: string) => void}> = []

function applyRecord(scope: string, playlistKey: string, trackId: string, bvid?: string) {
  if (!playlistKey || !trackId) return
  const current = usePlaylistProgress.getState()
  if (current.scope !== scope) return
  const existing = current.entries[playlistKey]
  if (existing && existing.trackId === trackId && (existing.bvid ?? undefined) === (bvid || undefined)) return
  const nextEntry: PlaylistProgressEntry = {trackId, ...(bvid ? {bvid} : {}), updatedAt: Date.now()}
  const nextEntries = trimEntries({...current.entries, [playlistKey]: nextEntry})
  usePlaylistProgress.setState({entries: nextEntries})
  writeScopeEntries(scope, nextEntries)
}

function applyClear(scope: string, playlistKey: string) {
  if (!playlistKey) return
  const current = usePlaylistProgress.getState()
  if (current.scope !== scope || !current.entries[playlistKey]) return
  const nextEntries = {...current.entries}
  delete nextEntries[playlistKey]
  usePlaylistProgress.setState({entries: nextEntries})
  writeScopeEntries(scope, nextEntries)
}

export function setPlaylistProgressScope(scope: string) {
  const normalized = scope || DEFAULT_SCOPE
  usePlaylistProgress.setState({scope: normalized, ready: true, entries: loadScopeEntries(normalized)})
}

export async function refreshPlaylistProgressScope() {
  const epoch = accountEpoch()
  const resolved = (await readListeningScope()) || DEFAULT_SCOPE
  if (epoch !== accountEpoch()) return
  setPlaylistProgressScope(resolved)
  const queued = pendingActions
  pendingActions = []
  for (const item of queued) {
    if (item.epoch === epoch) item.apply(resolved)
  }
}

export function recordPlaylistProgress(playlistKey: string | undefined, trackId: string | undefined, bvid?: string) {
  if (!playlistKey || !trackId) return
  const state = usePlaylistProgress.getState()
  if (!state.ready) {
    const epoch = accountEpoch()
    pendingActions.push({epoch, apply: scope => applyRecord(scope, playlistKey, trackId, bvid)})
    return
  }
  applyRecord(state.scope, playlistKey, trackId, bvid)
}

export function clearPlaylistProgress(playlistKey: string | undefined) {
  if (!playlistKey) return
  const state = usePlaylistProgress.getState()
  if (!state.ready) {
    const epoch = accountEpoch()
    pendingActions.push({epoch, apply: scope => applyClear(scope, playlistKey)})
    return
  }
  applyClear(state.scope, playlistKey)
}

export function resolvePlaylistResume(tracks: readonly Track[], progress: PlaylistProgressEntry | undefined, canPlay: (track: Track) => boolean = () => true, matchByBvid = false): Track | undefined {
  if (!progress || !tracks.length) return undefined
  const firstPlayable = tracks.find(canPlay)
  if (!firstPlayable) return undefined
  let matched = tracks.find(track => track.id === progress.trackId && canPlay(track))
  if (!matched && matchByBvid && progress.bvid) {
    matched = tracks.find(track => track.source.provider === 'bilibili' && track.source.bvid === progress.bvid && canPlay(track))
  }
  if (!matched || matched.id === firstPlayable.id) return undefined
  return matched
}

export function resetPlaylistProgressForAccount() {
  pendingActions = []
  usePlaylistProgress.setState({ready: !isTauri(), entries: isTauri() ? {} : loadScopeEntries(DEFAULT_SCOPE)})
}

if (typeof window !== 'undefined') {
  if (isTauri()) void refreshPlaylistProgressScope()
  window.addEventListener('bilimusic-account-changing', () => {
    resetPlaylistProgressForAccount()
  })
  window.addEventListener('bilimusic-account-changed', () => {
    void refreshPlaylistProgressScope()
  })
  window.addEventListener('bilimusic-sync-configured', () => {
    void refreshPlaylistProgressScope()
  })
}
