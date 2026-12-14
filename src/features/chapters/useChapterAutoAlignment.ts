import {useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react'
import type {ChapterSong, SongSnapshot} from '../../services/bindings.gen'
import type {PlaybackChapter} from '../../domain/playbackChapters'
import type {Track} from '../../domain/track'
import {boundSong, chapterLength, chapterRawLyricLines, replaceChapterSong} from '../../domain/chapterSongs'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage} from '../../services/desktopApi'
import {isPlaybackOffline} from '../player/offlinePlayback'
import {logicalPlaybackIdentity, usePlayerStore} from '../player/playerStore'
import {automaticLyricBias} from '../lyrics/autoAlignment'
import {roundedLyricBias} from '../lyrics/biasWriter'
import {editingBias, watchEditors} from '../lyrics/useAutoLyricAlignment'

export type ChapterAutoAlignmentOptions = {
  track: Track | null
  snapshot: SongSnapshot | undefined
  items: readonly PlaybackChapter[]
  activeIndex: number
  official: boolean
  duration: number
  enabled: boolean
  manualEnabled: boolean
  biasOpen: boolean
  isCurrent: () => boolean
  save: (base: SongSnapshot, songs: ChapterSong[], valid: () => boolean) => Promise<SongSnapshot | undefined>
  beforeAlign?: () => void
  onAligned?: (biasMs: number) => void
}

const sessionAttempts = new Set<string>()
const idle = {busy: false, message: '', failed: false}

function lyricsFingerprint(text: string): string {
  return `${text.length}:${text.slice(0, 24)}:${text.slice(-24)}`
}

export function chapterAlignmentKey(epoch: number, bvid: string, cid: number, official: boolean, song: Pick<ChapterSong, 'startMs' | 'chapterTitle' | 'lyrics'>): string {
  return `${epoch}:${bvid}:${cid}:${Number(official)}:${song.startMs}:${song.chapterTitle}:${lyricsFingerprint(song.lyrics)}`
}

export function markChapterAlignmentAttempted(key: string): void {
  if (key) sessionAttempts.add(key)
}

function claimSilentAttempt(attempted: Set<string>, track: Track, song: ChapterSong, official: boolean, hasTimed: boolean, epoch: number): boolean {
  if (song.biasMs !== 0 || !hasTimed) return false
  if (track.source.provider !== 'bilibili' || !track.source.bvid || track.source.cid <= 0) return false
  const key = chapterAlignmentKey(epoch, track.source.bvid, track.source.cid, official, song)
  if (attempted.has(key)) return false
  attempted.add(key)
  return true
}

function resolveTarget(options: ChapterAutoAlignmentOptions) {
  const {track, snapshot, items, activeIndex, official} = options
  if (!track || !snapshot || activeIndex < 0) return null
  const chapter = items[activeIndex]
  if (!chapter) return null
  const song = boundSong(snapshot.songs, items, activeIndex, official)
  if (!song) return null
  const lines = chapterRawLyricLines(song)
  if (!lines.length) return null
  return {track, snapshot, chapter, song, lines, activeIndex, official}
}

async function computeAndSaveChapterBias(latest: {current: ChapterAutoAlignmentOptions}, target: NonNullable<ReturnType<typeof resolveTarget>>, silent: boolean, valid: () => boolean): Promise<number | null> {
  const {track, chapter, song, lines, activeIndex, official} = target
  const durationSeconds = latest.current.duration > 0 ? latest.current.duration : track.durationSeconds
  const endMs = chapter.startMs + chapterLength(latest.current.items, activeIndex, durationSeconds) * 1000
  const result = await automaticLyricBias(track.source, lines, valid, durationSeconds, {startMs: chapter.startMs, endMs})
  if (!result?.ok || !valid()) return null
  const freshSnapshot = latest.current.snapshot
  if (!freshSnapshot) return null
  const freshSong = boundSong(freshSnapshot.songs, latest.current.items, activeIndex, official)
  if (!freshSong || freshSong.lyrics !== song.lyrics) return null
  if (silent && freshSong.biasMs !== 0) return null
  const nextBias = Math.max(-600_000, Math.min(600_000, roundedLyricBias(result.biasMs)))
  if (silent && nextBias === 0) return 0
  await latest.current.save(freshSnapshot, replaceChapterSong(freshSnapshot.songs, freshSong, {...freshSong, biasMs: nextBias}, false), valid)
  return nextBias
}

export function useChapterAutoAlignment(options: ChapterAutoAlignmentOptions) {
  const latest = useRef(options)
  useLayoutEffect(() => {
    latest.current = options
  })
  const attempted = useRef(sessionAttempts)
  const running = useRef<{silent: boolean} | null>(null)
  const manualFeedback = useRef(false)
  const [state, setState] = useState(idle)
  const editing = useSyncExternalStore(watchEditors, editingBias, editingBias)
  const epoch = accountEpoch()
  const playback = usePlayerStore(logicalPlaybackIdentity)
  const trackId = options.track?.id
  const activeSong = options.snapshot && options.activeIndex >= 0 ? boundSong(options.snapshot.songs, options.items, options.activeIndex, options.official) : undefined
  const activeKey = activeSong && options.track?.source.bvid ? chapterAlignmentKey(epoch, options.track.source.bvid, options.track.source.cid, options.official, activeSong) : ''
  const activeBias = activeSong?.biasMs ?? 0

  const cancelSilent = useCallback(() => {
    if (running.current?.silent) running.current = null
  }, [])

  useEffect(
    () => () => {
      running.current = null
    },
    []
  )

  useEffect(() => {
    if (running.current?.silent === false) running.current = null
    if (manualFeedback.current) {
      manualFeedback.current = false
      setState(idle)
    }
  }, [options.manualEnabled, trackId, activeKey, epoch, playback])

  const align = useCallback(async (silent: boolean) => {
    const current = latest.current
    const enabled = () => (silent ? latest.current.enabled && !latest.current.biasOpen && !editingBias() && !isPlaybackOffline() : latest.current.manualEnabled)
    if (!enabled() || running.current) return
    const target = resolveTarget(current)
    if (!target || usePlayerStore.getState().current?.id !== target.track.id || !current.isCurrent()) return

    const runEpoch = accountEpoch()
    const runPlayback = logicalPlaybackIdentity()
    if (silent && !claimSilentAttempt(attempted.current, target.track, target.song, target.official, true, runEpoch)) return

    const operation = {silent}
    running.current = operation
    const valid = () => running.current === operation && runEpoch === accountEpoch() && runPlayback === logicalPlaybackIdentity() && enabled() && latest.current.isCurrent() && latest.current.activeIndex === target.activeIndex && latest.current.official === target.official
    const finish = () => {
      if (running.current !== operation) return
      running.current = null
      if (!silent) setState(value => (value.busy ? {...value, busy: false} : value))
    }

    if (!silent) {
      current.beforeAlign?.()
      manualFeedback.current = true
      setState({...idle, busy: true})
    }
    try {
      const savedBias = await computeAndSaveChapterBias(latest, target, silent, valid)
      if (savedBias === null || !valid()) return
      markChapterAlignmentAttempted(chapterAlignmentKey(runEpoch, target.track.source.bvid, target.track.source.cid, target.official, target.song))
      latest.current.onAligned?.(savedBias)
      if (!silent) setState({...idle, message: '章节歌词已自动对齐'})
    } catch (error) {
      if (!valid()) return
      if (!silent) setState({busy: false, message: commandErrorMessage(error), failed: true})
    } finally {
      finish()
    }
  }, [])

  useEffect(() => {
    if (!options.enabled || options.biasOpen || editing || !activeKey || activeBias !== 0) return
    let cancelled = false
    void Promise.resolve().then(() => (cancelled ? undefined : align(true)))
    return () => {
      cancelled = true
      cancelSilent()
    }
  }, [options.enabled, options.biasOpen, editing, activeKey, activeBias, trackId, epoch, playback, align, cancelSilent])

  return {
    ...state,
    run: () => {
      cancelSilent()
      return align(false)
    }
  }
}
