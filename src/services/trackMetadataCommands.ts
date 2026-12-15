// Explicit write commands for manual video replacement, metadata/lyrics
// selection, automatic matching and source-title hydration.
//
// These commands build on the generated `commands` layer and `scopedCommand`
// so the account epoch check happens in one place. Legacy `desktopApi` exports
// only forward here; keeping this module free of imports from `desktopApi` or
// `batchMatching` avoids runtime cycles.
import {isTauri} from '@tauri-apps/api/core'
import type {MetadataPatch} from '../domain/library'
import type {LyricCandidate, LyricLine, StoredLyrics} from '../domain/lyrics'
import type {Track} from '../domain/track'
import type {BatchMatchCommitRequest_Deserialize, BatchMatchPreflight, MatchSnapshot_Serialize} from './bindings.gen'
import {accountEpoch} from './accountScope'
import {commands, scopedCommand} from './desktopCommands'
import {fromStoredTrack, toTrackInput} from './trackSerialization'

const inDesktopShell = isTauri()

export async function replacePlaylistTrackVideo(playlistId: string, previous: string, track: Track, keepExisting?: boolean): Promise<boolean> {
  const saved = await scopedCommand(expectedAccountSession => commands.playlistReplaceVideo(expectedAccountSession, playlistId, previous, toTrackInput(track), keepExisting ?? null))
  if (saved) window.dispatchEvent(new Event('bilimusic-data-changed'))
  return saved
}

export async function updateTrackMetadata(trackId: string, patch: MetadataPatch): Promise<Track> {
  const track = await scopedCommand(expectedAccountSession => commands.libraryUpdateMetadata(expectedAccountSession, trackId, patch))
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  return fromStoredTrack(track)
}

export function getLyricMatchVersion(trackId: string): Promise<string> {
  return scopedCommand(expectedAccountSession => commands.lyricMatchVersion(expectedAccountSession, trackId))
}

export async function saveManualLyricsWithMetadata(trackId: string, candidate: LyricCandidate, lines: LyricLine[], metadata: MetadataPatch, expectedVersion: string): Promise<{stored: StoredLyrics; track: Track}> {
  const lyricsInput = {
    provider: candidate.provider,
    providerLyricId: String(candidate.id),
    rawText: candidate.syncedLyrics || candidate.plainLyrics || '',
    parsedJson: JSON.stringify(lines)
  }
  const [stored, track] = await scopedCommand(expectedAccountSession => commands.lyricsSaveWithMetadata(expectedAccountSession, trackId, expectedVersion, lyricsInput, metadata))
  window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: stored}))
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  return {stored, track: fromStoredTrack(track)}
}

export function prepareAutomaticMatch(trackId: string, options?: {allowMissing?: boolean; overwriteLegacy?: boolean; forceOverwrite?: boolean}): Promise<MatchSnapshot_Serialize> {
  return commands.batchMatchPrepare(trackId, options?.allowMissing ?? null, options?.overwriteLegacy ?? null, options?.forceOverwrite ?? null)
}

export function commitAutomaticMatch(request: BatchMatchCommitRequest_Deserialize): Promise<boolean> {
  return commands.batchMatchCommitV2(request)
}

export function preflightAutomaticMatch(trackIds: string[]): Promise<BatchMatchPreflight> {
  return commands.batchMatchPreflight([...new Set(trackIds)])
}

export async function prepareRecommendationBindings(tracks: Track[]): Promise<Track[]> {
  const bound = tracks.filter(track => track.recommendationBinding)
  if (!inDesktopShell || !bound.length) return tracks
  const results = await scopedCommand(expectedAccountSession =>
    commands.recommendationPrepareTracks(
      expectedAccountSession,
      bound.map(track => ({track: toTrackInput(track), reference: track.recommendationBinding!}))
    )
  )
  const byId = new Map(results.map(result => [result.track.id, result]))
  for (const {lyrics} of results) {
    if (lyrics) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: lyrics}))
  }
  if (results.some(result => result.changed)) window.dispatchEvent(new Event('bilimusic-data-changed'))
  return tracks.map(track => {
    const result = byId.get(track.id)
    if (!result) return track
    const original = {...track}
    delete original.recommendationBinding
    return {...original, ...fromStoredTrack(result.track), partCount: result.track.sourceTitleContext?.partCount ?? original.partCount}
  })
}

export async function hydrateSourceTitleBindings(epoch: number, selection: {trackIds?: string[]; titleIds?: string[]} = {}): Promise<number> {
  if (epoch !== accountEpoch()) return 0
  try {
    const changed = await scopedCommand(expectedAccountSession => commands.syncHydrateSources(expectedAccountSession, selection.trackIds ?? null, selection.titleIds ?? null))
    return epoch === accountEpoch() ? changed : 0
  } catch (error) {
    if (epoch !== accountEpoch() && error instanceof Error && error.message === 'ACCOUNT_SESSION_EXPIRED') return 0
    throw error
  }
}
