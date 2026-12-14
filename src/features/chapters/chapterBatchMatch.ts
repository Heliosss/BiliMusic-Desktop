import {chooseAutomaticLyrics} from '../../domain/automaticLyrics'
import {applyChapterLyrics, boundSong, chapterLength, replaceChapterSong, songDraft} from '../../domain/chapterSongs'
import type {SongSnapshot} from '../../services/bindings.gen'
import {searchLyrics} from '../../services/desktopApi'
import type {Track} from '../../domain/track'
import type {PlaybackChapters} from './usePlaybackChapters'

export type ChapterBatchProgress = {done: number; total: number; matched: number}

function formatBatchNotice(aborted: boolean, matched: number, total: number) {
  if (aborted) return `已取消，完成匹配 ${matched}/${total} 首`
  if (matched > 0) return `已自动匹配 ${matched}/${total} 首`
  return '未找到可自动匹配的章节歌词'
}

async function matchOneChapter(current: Track, model: PlaybackChapters, index: number, official: boolean, parentTitle: string, signal: AbortSignal) {
  const chapter = model.items[index]
  const draft = songDraft(chapter, official, undefined, parentTitle)
  const title = draft.title.trim()
  if (!title) return
  const artist = draft.artist.trim()
  const durationSeconds = chapterLength(model.items, index, model.duration)
  const track = {...current, title, artist, durationSeconds, source: {...current.source, uploaderName: undefined}}
  const result = await searchLyrics(title, artist || undefined, false, undefined, {
    durationSeconds,
    signal,
    resolvedQuery: Boolean(artist)
  })
  if (signal.aborted || !model.isCurrent()) return
  const best = chooseAutomaticLyrics(track, result.candidates, {title, artist})
  return best ? applyChapterLyrics(draft, best, true) : undefined
}

async function matchAndSaveChapter(current: Track, model: PlaybackChapters, snapshot: SongSnapshot, index: number, official: boolean, parentTitle: string, signal: AbortSignal) {
  const nextDraft = await matchOneChapter(current, model, index, official, parentTitle, signal)
  if (!nextDraft || signal.aborted || !model.isCurrent()) return {snapshot, matched: false}
  const updated = await model.songLibrary.save(snapshot, replaceChapterSong(snapshot.songs, undefined, nextDraft, false), model.isCurrent)
  return {snapshot: updated ?? snapshot, matched: true}
}

export async function runChapterBatchMatch(current: Track, model: PlaybackChapters, initialSnapshot: SongSnapshot, signal: AbortSignal, onProgress: (progress: ChapterBatchProgress) => void): Promise<string> {
  const official = model.origin === 'official'
  const targets = model.items.map((_, index) => index).filter(index => !boundSong(initialSnapshot.songs, model.items, index, official))
  if (!targets.length) return '所有章节均已匹配'

  const parentTitle = current.videoTitle || current.title
  let snapshot = initialSnapshot
  let matched = 0
  let done = 0
  const active = () => !signal.aborted && model.isCurrent()
  onProgress({done: 0, total: targets.length, matched: 0})

  for (const index of targets) {
    if (!active()) break
    try {
      const outcome = await matchAndSaveChapter(current, model, snapshot, index, official, parentTitle, signal)
      snapshot = outcome.snapshot
      if (outcome.matched) matched++
    } catch {
      if (!active()) break
    }
    done++
    if (active()) onProgress({done, total: targets.length, matched})
  }
  return formatBatchNotice(signal.aborted, matched, targets.length)
}
