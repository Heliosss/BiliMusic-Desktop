import {createPortal} from 'react-dom'
import {useEffect, useRef, useState} from 'react'
import {chooseAutomaticLyrics} from '../../domain/automaticLyrics'
import {applyChapterLyrics, boundSong, chapterLength, chapterRawLyricLines, replaceChapterSong, songDraft} from '../../domain/chapterSongs'
import type {ChapterSong, SongSnapshot} from '../../services/bindings.gen'
import type {TrackSource} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, searchLyrics} from '../../services/desktopApi'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {LoaderCircle, WandSparkles} from '../../shared/icons'
import {formatDuration} from '../../shared/time'
import {automaticLyricBias} from '../lyrics/autoAlignment'
import {roundedLyricBias} from '../lyrics/biasWriter'
import {TrackLyricsDialog} from '../lyrics/TrackLyricsDialog'
import {usePlayerStore} from '../player/playerStore'
import {chapterAlignmentKey, markChapterAlignmentAttempted} from './useChapterAutoAlignment'
import type {useChapterSongs} from './useChapterSongs'
import type {PlaybackChapters} from './usePlaybackChapters'

function formatAlignedNotice(biasMs: number): string {
  const seconds = (biasMs / 1000).toFixed(1)
  return `已自动对齐（${biasMs > 0 ? '+' : ''}${seconds}s）`
}

async function alignChapterDraft(source: TrackSource, draft: ChapterSong, startMs: number, durationSeconds: number, videoDuration: number, valid: () => boolean): Promise<number | null> {
  const rawLines = chapterRawLyricLines(draft)
  if (!rawLines.length) throw new Error('当前歌词没有时间轴，无法自动对齐')
  const result = await automaticLyricBias(source, rawLines, valid, videoDuration, {startMs, endMs: startMs + durationSeconds * 1000})
  if (!result?.ok || !valid()) return null
  return Math.max(-600_000, Math.min(600_000, roundedLyricBias(result.biasMs)))
}

export function ChapterSongEditor({index, model, base, save, onEditWholeVideo, onClose}: {readonly index: number; readonly model: PlaybackChapters; readonly base: SongSnapshot; readonly save: ReturnType<typeof useChapterSongs>['save']; readonly onEditWholeVideo?: () => void; readonly onClose: () => void}) {
  const current = usePlayerStore(state => state.current)
  const chapter = model.items[index],
    official = model.origin === 'official'
  const existing = boundSong(base.songs, model.items, index, official)
  const parentTitle = current?.videoTitle || current?.title
  const [draft, setDraft] = useState(() => songDraft(chapter, official, existing, parentTitle))
  const [biasInput, setBiasInput] = useState(() => String(draft.biasMs))
  const [picker, setPicker] = useState(false)
  const [busy, setBusy] = useState(false)
  const [matching, setMatching] = useState(false)
  const [aligning, setAligning] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  if (!current || !model.isCurrent()) return null
  const durationSeconds = chapterLength(model.items, index, model.duration)
  const track = {...current, title: draft.title.trim(), artist: draft.artist.trim(), durationSeconds, source: {...current.source, uploaderName: undefined}}
  const canAutoAlign = Boolean(current.source.provider === 'bilibili' && current.source.bvid && current.source.cid > 0 && chapterRawLyricLines(draft).length)
  const updateBias = (value: number) => {
    setDraft(prev => ({...prev, biasMs: value}))
    setBiasInput(String(value))
  }
  const match = async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const valid = () => !controller.signal.aborted && model.isCurrent()
    setMatching(true)
    setNotice('')
    setError('')
    try {
      const result = await searchLyrics(track.title, track.artist || undefined, false, undefined, {durationSeconds, signal: controller.signal, resolvedQuery: Boolean(track.artist)})
      if (!valid()) return
      const best = chooseAutomaticLyrics(track, result.candidates, {title: track.title, artist: track.artist})
      if (!best) throw new Error('未找到合适版本，可手动选择或导入歌词')
      const next = applyChapterLyrics(draft, best, true)
      setDraft(next)
      setBiasInput(String(next.biasMs))
    } catch (cause) {
      if (valid()) setError(commandErrorMessage(cause))
    } finally {
      if (valid()) setMatching(false)
    }
  }
  const align = async () => {
    if (busy || matching || aligning || !canAutoAlign) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const valid = () => !controller.signal.aborted && model.isCurrent()
    setAligning(true)
    setNotice('')
    setError('')
    try {
      const aligned = await alignChapterDraft(current.source, draft, chapter.startMs, durationSeconds, model.duration, valid)
      if (aligned === null || !valid()) return
      updateBias(aligned)
      setNotice(formatAlignedNotice(aligned))
    } catch (cause) {
      if (valid()) setError(commandErrorMessage(cause))
    } finally {
      if (valid()) setAligning(false)
    }
  }
  const submit = async (remove: boolean) => {
    if (busy || matching || aligning || !model.isCurrent()) return
    setBusy(true)
    setError('')
    try {
      if (!remove && current.source.bvid && draft.lyrics && draft.biasMs !== existing?.biasMs) {
        markChapterAlignmentAttempted(chapterAlignmentKey(accountEpoch(), current.source.bvid, current.source.cid, official, draft))
      }
      await save(base, replaceChapterSong(base.songs, existing, draft, remove), model.isCurrent)
      if (model.isCurrent()) onClose()
    } catch (cause) {
      if (model.isCurrent()) setError(commandErrorMessage(cause))
    } finally {
      if (model.isCurrent()) setBusy(false)
    }
  }
  if (picker)
    return createPortal(
      <TrackLyricsDialog
        track={track}
        stored={null}
        onClose={() => setPicker(false)}
        onPick={(candidate, metadata) => {
          if (!model.isCurrent()) return
          const next = applyChapterLyrics(draft, candidate, metadata)
          setDraft(next)
          setBiasInput(String(next.biasMs))
          setNotice('')
        }}
      />,
      document.body
    )
  const disabled = busy || matching || aligning
  const footer = (
    <div className="chapter-song-actions">
      {existing && (
        <button type="button" className="ui-btn ui-btn-danger" disabled={disabled} onClick={() => (confirm ? void submit(true) : setConfirm(true))}>
          {confirm ? '确认移除' : '移除'}
        </button>
      )}
      <button type="button" className="ui-btn" disabled={busy} onClick={onClose}>
        取消
      </button>
      <button type="button" className="ui-btn ui-btn-primary" disabled={disabled || !track.title} onClick={() => void submit(false)}>
        保存
      </button>
    </div>
  )
  return (
    <CollectionDialog className="chapter-song-dialog" title="章节歌曲" stacked canClose={() => !busy} onClose={onClose} scrollLayout={{label: '编辑章节歌曲', footer}}>
      <div className="chapter-song-form">
        <div className="chapter-song-context">
          <small>
            当前章节 · {formatDuration(chapter.startMs / 1000)} · {chapter.title}
          </small>
          {onEditWholeVideo && (
            <button type="button" className="ui-btn ui-btn-ghost chapter-song-whole" disabled={disabled} onClick={onEditWholeVideo}>
              改为整段视频歌词
            </button>
          )}
        </div>
        <label>
          歌名
          <input type="text" value={draft.title} maxLength={256} disabled={disabled} onChange={e => setDraft({...draft, title: e.target.value})} />
        </label>
        <label>
          歌手
          <input type="text" value={draft.artist} maxLength={512} disabled={disabled} onChange={e => setDraft({...draft, artist: e.target.value})} />
        </label>
        <div className="chapter-song-actions">
          <button className="ui-btn ui-btn-secondary" type="button" disabled={disabled || !track.title} onClick={() => void match()}>
            {matching ? '匹配中…' : '自动匹配'}
          </button>
          <button
            className="ui-btn"
            type="button"
            disabled={disabled}
            onClick={() => {
              setError('')
              setPicker(true)
            }}
          >
            选择或导入歌词
          </button>
        </div>
        {draft.lyrics && (
          <>
            <div className="chapter-song-preview">
              <span>{draft.lyrics.split(/\r?\n/).filter(Boolean).slice(0, 3).join('\n')}</span>
              <button
                className="ui-btn ui-btn-ghost"
                type="button"
                disabled={disabled}
                onClick={() => {
                  setDraft({...draft, lyrics: '', translation: '', romanization: '', biasMs: 0})
                  setBiasInput('0')
                  setNotice('')
                }}
              >
                清除歌词
              </button>
            </div>
            <label>
              歌词偏移（毫秒）
              <div className="chapter-song-bias-row">
                <input
                  type="number"
                  step="100"
                  min="-600000"
                  max="600000"
                  value={biasInput}
                  disabled={disabled}
                  onChange={e => {
                    const text = e.target.value
                    setBiasInput(text)
                    setNotice('')
                    const parsed = Number(text)
                    if (Number.isFinite(parsed)) setDraft(prev => ({...prev, biasMs: Math.max(-600_000, Math.min(600_000, Math.round(parsed)))}))
                  }}
                />
                {canAutoAlign && (
                  <button className="ui-btn ui-btn-secondary chapter-song-align" type="button" disabled={disabled} aria-busy={aligning} onClick={() => void align()}>
                    {aligning ? <LoaderCircle size={15} className="spin" /> : <WandSparkles size={15} />}
                    <span>{aligning ? '对齐中…' : '自动对齐'}</span>
                  </button>
                )}
              </div>
            </label>
          </>
        )}
        {notice && !error && <small role="status">{notice}</small>}
        {error && (
          <div role="alert" className="inline-error">
            {error}
          </div>
        )}
      </div>
    </CollectionDialog>
  )
}
