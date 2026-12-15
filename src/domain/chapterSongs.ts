import type {ChapterSong} from '../services/bindings.gen'
import type {PlaybackChapter} from './playbackChapters'
import type {LyricCandidate, LyricLine} from './lyrics'
import {assessSongRecognition} from './songIdentity'
import {hasTimedLyrics, parseLrc, attachSupplementalLyrics} from './lrc'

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

/** Extract an unambiguous single artist from the parent BV title as fallback only. */
export function parentVideoArtist(parentTitle?: string): string {
  const clean = parentTitle?.trim()
  if (!clean) return ''
  const assessed = assessSongRecognition({title: clean})
  if (assessed.detectedArtists?.length === 1) return assessed.detectedArtists[0]
  if (!assessed.compilation && assessed.queries[0]?.artist) return assessed.queries[0].artist
  return ''
}

function cleanChapterTitle(title: string) {
  const normalized = title.normalize('NFKC').trim()
  const withoutPart = /^[Pp] ?\d+[.、．)）]/.test(normalized) ? normalized.replace(/^[Pp] ?/, '') : normalized
  const withoutIndex = withoutPart.replace(/^\d+[.、．)）]\s*/, '')
  return withoutIndex.replace(/^0\d\s+/, '').trim()
}

export function songDraft(chapter: PlaybackChapter, official: boolean, saved?: ChapterSong, parentTitle?: string): ChapterSong {
  if (saved) return {...saved, startMs: chapter.startMs}
  const cleaned = cleanChapterTitle(chapter.title) || chapter.title
  const assessed = assessSongRecognition({title: cleaned})
  const parsed = assessed.queries[0]
  const parsedArtist = parsed?.artist || ''
  // Keep the artist when the chapter title itself mentions one (direct text or alias);
  // otherwise prefer an unambiguous single artist from the parent BV title over a generic hot-song guess.
  const chapterNamedArtist = Boolean(parsedArtist) && (Boolean(assessed.detectedArtists?.length) || cleaned.toLowerCase().includes(parsedArtist.toLowerCase()))
  const artist = chapterNamedArtist ? parsedArtist : parentVideoArtist(parentTitle) || parsedArtist
  return {official, startMs: chapter.startMs, chapterTitle: chapter.title, title: parsed?.title || cleaned, artist, lyrics: '', translation: '', romanization: '', biasMs: 0}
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

export function chapterRawLyricLines(song: Pick<ChapterSong, 'lyrics' | 'translation' | 'romanization'>): LyricLine[] {
  const timed = parseLrc(song.lyrics)
  return timed.length ? attachSupplementalLyrics(timed, song.translation, song.romanization) : []
}

// Keep the player and all seek operations on the original video clock.
export function chapterPlayback(songs: readonly ChapterSong[], items: readonly PlaybackChapter[], index: number, official: boolean, duration: number, biasOverrideMs?: number) {
  const song = boundSong(songs, items, index, official)
  if (!song) return
  const start = items[index].startMs
  const end = start + chapterLength(items, index, duration) * 1000
  const biasMs = biasOverrideMs ?? song.biasMs
  const offset = start + biasMs
  const timed = parseLrc(song.lyrics)
  const clamp = (ms: number) => Math.max(start, Math.min(end, ms + offset))
  const lines: LyricLine[] = timed.length
    ? attachSupplementalLyrics(timed, song.translation, song.romanization)
        .filter(line => line.timeMs + offset < end)
        .map(line => ({...line, timeMs: clamp(line.timeMs), endTimeMs: line.endTimeMs === undefined ? undefined : clamp(line.endTimeMs), words: line.words?.map(word => ({...word, startTimeMs: clamp(word.startTimeMs), endTimeMs: clamp(word.endTimeMs)}))}))
    : song.lyrics
        .split(/\r?\n/)
        .filter(Boolean)
        .map((text, i) => ({text, timeMs: start + i * 4000}))
  return {index, title: song.title, artist: song.artist, biasMs, timed: timed.length > 0, lines}
}
