import type {TrackSource} from '../../domain/track'
import type {LyricLine} from '../../domain/lyrics'
import {alignChapterLyricTiming, alignLyricTiming, type ChapterAlignmentWindow, type LyricAlignment} from '../../domain/lyricAlignment'
import {lyricSubtitleLanguages} from '../../domain/subtitleLanguage'
import {getSubtitles, getSubtitleLines} from '../../services/mediaSources'
import {readSubtitlePreference} from '../../services/subtitlePreference'
import {useOfflinePlayback} from '../player/offlinePlayback'

export async function automaticLyricBias(source: TrackSource, lines: readonly LyricLine[], valid: () => boolean, durationSeconds = 0, chapterWindow?: ChapterAlignmentWindow) {
  if (source.provider !== 'bilibili' || !source.bvid || source.cid <= 0) throw new Error('这首歌暂时无法获取视频字幕')
  if (!valid()) return null
  const preference = readSubtitlePreference()
  const choices = await getSubtitles(source.bvid, source.cid, useOfflinePlayback.getState().offline)
  if (!valid()) return null
  const originalLanguages = lyricSubtitleLanguages(lines)
  const translated = lines.flatMap(line => (line.translation && line.translation !== line.text ? [{timeMs: line.timeMs, text: line.translation}] : []))
  const translatedLanguages = lyricSubtitleLanguages(translated)
  const candidates = choices
    .filter(choice => choice.language)
    .map(choice => {
      let rank = 6
      if (choice.language === preference?.language) rank = -2
      else if (originalLanguages.has(choice.languageKey)) rank = 0
      else if (translatedLanguages.has(choice.languageKey)) rank = 2
      else if (choice.languageKey === 'zh') rank = 4
      return {...choice, rank: rank + Number(choice.ai)}
    })
    .sort((a, b) => a.rank - b.rank)
  if (!candidates.length) throw new Error('这段视频暂无可用于对齐的字幕')

  const align = (target: readonly LyricLine[], captions: readonly LyricLine[]) => (chapterWindow ? alignChapterLyricTiming(target, captions, chapterWindow, durationSeconds) : alignLyricTiming(target, captions, durationSeconds))
  let failure: Extract<LyricAlignment, {ok: false}>['reason'] | undefined
  let translatedMatch: Extract<LyricAlignment, {ok: true}> | undefined
  let fetchError: unknown
  for (const [index, choice] of candidates.entries()) {
    if (!valid()) return null
    let captions: LyricLine[]
    try {
      captions = await getSubtitleLines(source.bvid, source.cid, choice.language, useOfflinePlayback.getState().offline)
    } catch (error) {
      if (!valid()) return null
      fetchError ??= error
      continue
    }
    if (!valid()) return null
    const result = align(lines, captions)
    if (result.ok) return result
    if (!failure || failure === 'insufficient') failure = result.reason
    if (!translatedMatch && translatedLanguages.has(choice.languageKey)) {
      const alternate = align(translated, captions)
      if (alternate.ok) translatedMatch = alternate
    }
    // All original-language candidates have now been tried. A translation
    // supplied with the lyrics can provide the same timestamps as the original.
    if (translatedMatch && failure === 'insufficient' && (candidates[index + 1]?.rank ?? 4) >= 4) return translatedMatch
  }
  if (translatedMatch && failure === 'insufficient') return translatedMatch
  if (!failure && fetchError) throw fetchError instanceof Error ? fetchError : new Error(typeof fetchError === 'string' ? fetchError : '获取字幕失败')
  throw new Error(failure === 'inconsistent' ? '各段歌词时间差不同，请手动调整或更换版本' : '未找到与歌词一致的字幕，请手动微调')
}
