import {useMemo, type ReactNode} from 'react'
import {lyricAt} from '../../domain/lyricTimeline'
import type {LyricLine} from '../../domain/lyrics'
import type {LyricSupplement} from '../../domain/lrc'
import {chapterPlayback} from '../../domain/chapterSongs'
import {chapterIndexAt, type PlaybackChapter} from '../../domain/playbackChapters'
import {knownArtist} from '../../domain/sourceTitle'
import type {ChapterSong} from '../../services/bindings.gen'
import {getPlayerReadonlyState, usePlayerReadonly, type PlayerReadonlyState} from '../player/playerShell'
import {logicalPlaybackIdentity, playbackClock, usePlayerStore} from '../player/playerStore'

export type LyricPlaybackSnapshot = {
  readonly trackId: string
  readonly playbackIdentity: string
  readonly title: string
  readonly artist: string
  readonly status: PlayerReadonlyState['status']
  readonly playing: boolean
  readonly progressSeconds: number
  readonly durationSeconds: number
  readonly rate: number
  readonly clockSeconds: () => number
}

export type LyricPlaybackState = Pick<PlayerReadonlyState, 'current' | 'status' | 'progressSeconds' | 'durationSeconds' | 'rate'>

export function createLyricPlaybackSnapshot(state: LyricPlaybackState, playbackIdentity: string, clockSeconds: () => number): LyricPlaybackSnapshot {
  const current = state.current
  return Object.freeze({
    trackId: current?.id ?? '',
    playbackIdentity,
    title: current?.title ?? '',
    artist: current ? knownArtist(current) : '',
    status: state.status,
    playing: state.status === 'playing',
    progressSeconds: state.progressSeconds,
    durationSeconds: state.durationSeconds,
    rate: state.rate,
    clockSeconds
  })
}

export function getLyricPlaybackSnapshot(): LyricPlaybackSnapshot {
  return createLyricPlaybackSnapshot(getPlayerReadonlyState(), logicalPlaybackIdentity(), playbackClock)
}

export function useLyricPlaybackSnapshot(options?: {readonly trackProgress?: boolean}): LyricPlaybackSnapshot {
  const trackProgress = options?.trackProgress ?? true
  const current = usePlayerReadonly(state => state.current)
  const status = usePlayerReadonly(state => state.status)
  const subscribedProgress = usePlayerReadonly(state => (trackProgress ? state.progressSeconds : 0))
  const durationSeconds = usePlayerReadonly(state => state.durationSeconds)
  const rate = usePlayerReadonly(state => state.rate)
  const playbackIdentity = usePlayerReadonly(() => logicalPlaybackIdentity())
  return useMemo(() => {
    const progressSeconds = trackProgress ? subscribedProgress : getPlayerReadonlyState().progressSeconds
    return createLyricPlaybackSnapshot({current, status, progressSeconds, durationSeconds, rate}, playbackIdentity, playbackClock)
  }, [current, status, trackProgress, subscribedProgress, durationSeconds, rate, playbackIdentity])
}

export type LyricTimelineSource = 'subtitles' | 'chapter' | 'lyrics'

export type ResolvedLyricTimeline = {
  readonly source: LyricTimelineSource
  readonly lines: readonly LyricLine[]
  readonly biasMs: number
  readonly timed: boolean
  readonly holdUntilNext: boolean
  readonly title: string
  readonly artist: string
  readonly activeChapterIndex: number
  readonly playback: LyricPlaybackSnapshot
  readonly timeMsAt: (positionSeconds?: number) => number
  readonly lineIndexAt: (positionSeconds?: number) => number
}

export type LyricTimelineChapterInput = {
  readonly index: number
  readonly title: string
  readonly artist: string
  readonly lines: readonly LyricLine[]
  readonly timed?: boolean
  readonly biasDeltaMs?: number
}

export type LyricTimelineSubtitlesInput = {
  readonly active: boolean
  readonly scope?: string
  readonly expectedScope?: string
  readonly lines?: readonly LyricLine[]
}

export type ResolveLyricTimelineInput = {
  readonly playback: LyricPlaybackSnapshot
  readonly storedLines: readonly LyricLine[]
  readonly storedBiasMs: number
  readonly syncedLyrics: boolean
  readonly chapter?: LyricTimelineChapterInput
  readonly subtitles?: LyricTimelineSubtitlesInput
  readonly holdUntilNext?: boolean
}

export function resolveLyricTimeline(input: ResolveLyricTimelineInput): ResolvedLyricTimeline {
  const {playback, storedLines, storedBiasMs, syncedLyrics, chapter, subtitles} = input
  const subtitlesActive = Boolean(subtitles?.lines !== undefined && (!subtitles.expectedScope || subtitles.scope === subtitles.expectedScope) && subtitles.active !== false)
  let source: LyricTimelineSource
  let lines: readonly LyricLine[]
  let biasMs: number
  let timed: boolean
  if (subtitlesActive) {
    source = 'subtitles'
    lines = subtitles!.lines!
    biasMs = 0
    timed = true
  } else if (chapter) {
    source = 'chapter'
    lines = chapter.lines
    biasMs = chapter.biasDeltaMs ?? 0
    timed = chapter.timed ?? syncedLyrics
  } else {
    source = 'lyrics'
    lines = storedLines
    biasMs = storedBiasMs
    timed = syncedLyrics
  }
  const holdUntilNext = input.holdUntilNext ?? source !== 'subtitles'
  const sampleSeconds = (positionSeconds?: number) => positionSeconds ?? (playback.playing ? playback.clockSeconds() : playback.progressSeconds)
  const timeMsAt = (positionSeconds?: number) => sampleSeconds(positionSeconds) * 1000 - biasMs
  const lineIndexAt = (positionSeconds?: number) => (timed ? lyricAt(lines, timeMsAt(positionSeconds), holdUntilNext) : -1)
  return {
    source,
    lines,
    biasMs,
    timed,
    holdUntilNext,
    title: chapter?.title || playback.title,
    artist: chapter?.artist ?? playback.artist,
    activeChapterIndex: chapter?.index ?? -1,
    playback,
    timeMsAt,
    lineIndexAt
  }
}

export function resolveChapterForSnapshot(snapshot: LyricPlaybackSnapshot, chapters: readonly PlaybackChapter[], songs: readonly ChapterSong[] | undefined, official: boolean) {
  if (!songs || !chapters.length) return undefined
  const index = chapterIndexAt(chapters, snapshot.progressSeconds * 1000)
  if (index < 0) return undefined
  return chapterPlayback(songs, chapters, index, official, snapshot.durationSeconds)
}

export type LyricPresentationActions = {
  readonly seek: (seconds: number) => void
  readonly togglePlay: () => void
  readonly adjustBias?: (deltaMs: number) => void
  readonly selectChapter?: (index: number) => void
  readonly cycleSupplement?: () => void
}

export type LyricPresentationModel = {
  readonly timeline: ResolvedLyricTimeline
  readonly activeIndex: number
  readonly clock: () => number
  readonly liveClock?: () => number
  readonly supplementMode: LyricSupplement
  readonly supplementModes: readonly LyricSupplement[]
  readonly clickable: boolean
  readonly actions: LyricPresentationActions
}

export type LyricPresentationRenderer = (model: LyricPresentationModel) => ReactNode

export function createLyricPresentationActions(overrides: Partial<LyricPresentationActions> = {}): LyricPresentationActions {
  return Object.freeze({
    seek: overrides.seek ?? ((seconds: number) => usePlayerStore.getState().seek(seconds)),
    togglePlay:
      overrides.togglePlay ??
      (() => {
        void usePlayerStore.getState().toggle()
      }),
    ...(overrides.adjustBias ? {adjustBias: overrides.adjustBias} : {}),
    ...(overrides.selectChapter ? {selectChapter: overrides.selectChapter} : {}),
    ...(overrides.cycleSupplement ? {cycleSupplement: overrides.cycleSupplement} : {})
  })
}
