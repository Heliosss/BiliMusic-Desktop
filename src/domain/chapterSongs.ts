import type {ChapterSong} from '../services/bindings.gen'
import type {PlaybackChapter} from './playbackChapters'
import type {LyricCandidate} from './lyrics'
import {firstSongQuery} from './songIdentity'
import {hasTimedLyrics} from './lrc'

export function chapterLength(items: readonly PlaybackChapter[], index: number, duration: number) {
  const item = items[index]
  return Math.max(0, Math.min(duration * 1000, item.endMs ?? Infinity, items[index + 1]?.startMs ?? Infinity) - item.startMs) / 1000
}

// Only accept a moved marker when both the old and new directories identify it uniquely.
export function boundSong(songs: readonly ChapterSong[], items: readonly PlaybackChapter[], index: number, official: boolean) {
  const chapter = items[index]
  if (!chapter) return
  const matches = songs.filter(s => s.official === official && s.chapterTitle === chapter.title)
  return matches.find(s => s.startMs === chapter.startMs) ?? (matches.length === 1 && items.filter(i => i.title === chapter.title).length === 1 ? matches[0] : undefined)
}

export function songDraft(chapter: PlaybackChapter, official: boolean, saved?: ChapterSong): ChapterSong {
  if (saved) return {...saved, startMs: chapter.startMs}
  const parsed = firstSongQuery({title: chapter.title})
  return {official, startMs: chapter.startMs, chapterTitle: chapter.title, title: parsed?.title || chapter.title, artist: parsed?.artist || '', lyrics: '', translation: '', romanization: '', biasMs: 0}
}

export function applyChapterLyrics(draft: ChapterSong, candidate: LyricCandidate, metadata: boolean): ChapterSong {
  const lyrics = hasTimedLyrics(candidate.syncedLyrics) ? candidate.syncedLyrics : candidate.plainLyrics
  if (!lyrics?.trim()) throw new Error('这个版本没有可显示的歌词')
  return {...draft, ...(metadata ? {title: candidate.trackName, artist: candidate.artistName} : {}), lyrics, translation: candidate.translatedLyrics || '', romanization: candidate.romanizedLyrics || '', biasMs: 0}
}

export function replaceChapterSong(songs: readonly ChapterSong[], previous: ChapterSong | undefined, draft: ChapterSong, remove: boolean) {
  const kept = songs.filter(s => s !== previous && !(s.official === draft.official && s.startMs === draft.startMs))
  if (!remove) kept.push({...draft, title: draft.title.trim(), artist: draft.artist.trim()})
  return kept
}
