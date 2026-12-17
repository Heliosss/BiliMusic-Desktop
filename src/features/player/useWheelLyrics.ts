import {lyricAt} from '../../domain/lyricTimeline'
import {usePlayingChapter} from '../chapters/playingChapter'
import {useBiliSubtitles, useStoredPlaybackLyrics} from '../lyrics/useBiliSubtitles'
import {usePlayerStore} from './playerStore'

export function useWheelLyrics(visible: boolean) {
  const id = usePlayerStore(state => state.current?.id)
  const position = usePlayerStore(state => (visible ? state.progressSeconds : 0))
  const subtitles = useBiliSubtitles()
  const {saved, lyrics} = useStoredPlaybackLyrics(visible ? id : undefined)
  const captions = subtitles.active ? subtitles.lines : undefined
  const chapter = usePlayingChapter()
  const lines = captions ?? chapter?.lines ?? lyrics
  const time = position * 1000 - (captions || chapter ? 0 : (saved.data?.biasMs ?? 0))
  return {lines, time, index: visible ? lyricAt(lines, time) : -1, chapter}
}
