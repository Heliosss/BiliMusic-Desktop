import {useState} from 'react'
import {ChevronRight, Minus, Plus, SkipForward} from '../../shared/icons'
import type {Track} from '../../domain/track'
import {clearTrackTrim, effectiveTrackBounds, formatTrackTrimSummary, MIN_PLAYABLE_SPAN_SECONDS, saveTrackTrim, useTrackTrim} from '../../services/trackTrim'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {formatDuration} from '../../shared/time'
import {usePlayerStore} from './playerStore'

function parseInput(raw: string) {
  if (!raw.trim()) return 0
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(36000, Math.round(parsed)) : 0
}

export function TrackTrimDialog({track, onClose}: {readonly track: Track; readonly onClose: () => void}) {
  const saved = useTrackTrim(state => state.entries[track.id])
  const currentId = usePlayerStore(state => state.current?.id)
  const playerDuration = usePlayerStore(state => state.durationSeconds)
  const progressSeconds = usePlayerStore(state => state.progressSeconds)
  const isPlayingTrack = currentId === track.id
  const duration = isPlayingTrack && playerDuration > 0 ? playerDuration : track.durationSeconds
  const maxTotal = duration > MIN_PLAYABLE_SPAN_SECONDS ? Math.floor(duration - MIN_PLAYABLE_SPAN_SECONDS) : 36000

  const [intro, setIntro] = useState(() => saved?.introSeconds ?? 0)
  const [outro, setOutro] = useState(() => saved?.outroSeconds ?? 0)

  const maxIntro = Math.max(0, maxTotal - outro)
  const maxOutro = Math.max(0, maxTotal - intro)
  const effective = effectiveTrackBounds({introSeconds: intro, outroSeconds: outro}, duration)
  const currentPos = Math.max(0, Math.round(progressSeconds))
  const canPickIntro = isPlayingTrack && currentPos > 0 && currentPos <= maxIntro
  const outroFromCurrent = duration > 0 ? Math.max(0, Math.round(duration - currentPos)) : 0
  const canPickOutro = isPlayingTrack && duration > 0 && outroFromCurrent > 0 && outroFromCurrent <= maxOutro

  const updateIntro = (next: number) => setIntro(Math.max(0, Math.min(maxIntro, Math.round(next))))
  const updateOutro = (next: number) => setOutro(Math.max(0, Math.min(maxOutro, Math.round(next))))

  const save = () => {
    const cleanIntro = effective.introSeconds
    let cleanOutro = Math.max(0, outro)
    if (duration > 0) {
      cleanOutro = effective.endSeconds !== undefined ? Math.max(0, Math.round(duration - effective.endSeconds)) : 0
    }
    saveTrackTrim(track.id, cleanIntro, cleanOutro)
    if (isPlayingTrack && cleanIntro > 0 && usePlayerStore.getState().progressSeconds < cleanIntro) {
      usePlayerStore.getState().seek(cleanIntro)
    }
    onClose()
  }

  const clear = () => {
    clearTrackTrim(track.id)
    onClose()
  }

  const startPct = duration > 0 ? Math.min(100, (effective.introSeconds / duration) * 100) : 0
  const endSec = effective.endSeconds ?? duration
  const spanPct = duration > 0 ? Math.max(0, Math.min(100 - startPct, ((endSec - effective.introSeconds) / duration) * 100)) : 100

  return (
    <CollectionDialog title="跳过片头片尾" className="sleep-timer-settings track-trim-dialog" onClose={onClose}>
      <p className="track-trim-subtitle">
        <span>{track.displayTitle || track.title}</span>
        {duration > 0 && <small>总长 {formatDuration(duration)}</small>}
      </p>
      {duration > 0 && (
        <div className="track-trim-preview" aria-label="保留播放区间">
          <div className="track-trim-bar" aria-hidden="true">
            <span className="track-trim-active" style={{left: `${startPct}%`, width: `${spanPct}%`}} />
          </div>
          <div className="track-trim-range">
            <span>{formatDuration(effective.introSeconds)}</span>
            <small>{intro > 0 || outro > 0 ? `播放 ${formatDuration(Math.max(0, endSec - effective.introSeconds))}` : '完整播放'}</small>
            <span>{formatDuration(endSec)}</span>
          </div>
        </div>
      )}
      <form
        className="track-trim-form"
        onSubmit={event => {
          event.preventDefault()
          save()
        }}
      >
        <div className="track-trim-row">
          <div className="track-trim-row-head">
            <label htmlFor="track-trim-intro">跳过片头</label>
            {isPlayingTrack && (
              <button type="button" className="track-trim-capture" disabled={!canPickIntro} onClick={() => updateIntro(currentPos)}>
                设为当前 {formatDuration(currentPos)}
              </button>
            )}
          </div>
          <div className="track-trim-row-control">
            <span className="sleep-stepper-box">
              <button type="button" aria-label="片头减少 1 秒" disabled={intro <= 0} onClick={() => updateIntro(intro - 1)}>
                <Minus size={14} />
              </button>
              <input id="track-trim-intro" type="number" inputMode="numeric" min={0} max={maxIntro} value={intro} onChange={event => updateIntro(parseInput(event.target.value))} />
              <button type="button" aria-label="片头增加 1 秒" disabled={intro >= maxIntro} onClick={() => updateIntro(intro + 1)}>
                <Plus size={14} />
              </button>
            </span>
            <span className="track-trim-unit">秒</span>
          </div>
        </div>
        <div className="track-trim-row">
          <div className="track-trim-row-head">
            <label htmlFor="track-trim-outro">跳过片尾</label>
            {isPlayingTrack && duration > 0 && (
              <button type="button" className="track-trim-capture" disabled={!canPickOutro} onClick={() => updateOutro(outroFromCurrent)}>
                从当前结束（剩 {formatDuration(outroFromCurrent)}）
              </button>
            )}
          </div>
          <div className="track-trim-row-control">
            <span className="sleep-stepper-box">
              <button type="button" aria-label="片尾减少 1 秒" disabled={outro <= 0} onClick={() => updateOutro(outro - 1)}>
                <Minus size={14} />
              </button>
              <input id="track-trim-outro" type="number" inputMode="numeric" min={0} max={maxOutro} value={outro} onChange={event => updateOutro(parseInput(event.target.value))} />
              <button type="button" aria-label="片尾增加 1 秒" disabled={outro >= maxOutro} onClick={() => updateOutro(outro + 1)}>
                <Plus size={14} />
              </button>
            </span>
            <span className="track-trim-unit">秒</span>
          </div>
        </div>
        <footer className="track-trim-footer">
          {(saved || intro > 0 || outro > 0) && (
            <button type="button" className="sleep-timer-cancel" onClick={clear}>
              清除设置
            </button>
          )}
          <button type="submit" className="mobile-page-primary">
            保存
          </button>
        </footer>
      </form>
    </CollectionDialog>
  )
}

export function TrackTrimEntry({track, onOpen}: {readonly track: Track; readonly onOpen: () => void}) {
  const saved = useTrackTrim(state => state.entries[track.id])
  return (
    <button type="button" className="sleep-timer-entry" onClick={onOpen}>
      <SkipForward size={18} />
      <span>跳过片头片尾</span>
      <small>{formatTrackTrimSummary(saved)}</small>
      <ChevronRight size={16} />
    </button>
  )
}
