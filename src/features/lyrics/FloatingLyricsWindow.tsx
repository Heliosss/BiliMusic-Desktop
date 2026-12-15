import {useCallback, useEffect, useRef, useState, type CSSProperties} from 'react'
import {invoke} from '@tauri-apps/api/core'
import {listen, emitTo} from '@tauri-apps/api/event'
import {getCurrentWindow} from '@tauri-apps/api/window'
import {LockKeyhole, LockKeyholeOpen, Move, Languages, Palette, Pause, Play, SkipBack, SkipForward, X, Minus, Plus} from '../../shared/icons'
import type {FloatingFrame} from '../../services/floatingLyrics'
import {floatingLanguages, readFloatingPreferences, useFloatingPreferences, type FloatingPreferences} from '../../services/floatingLyricsPreferences'
import {FloatingLyricsColors} from './FloatingLyricsColors'
import {createLyricClock} from './lyricClock'
import {lyricAt, effectiveFloatingLanguage, floatingDisplaySlots, hasLyricTranslation} from '../../domain/lyricTimeline'
import {WordLyric} from './WordLyric'
import {FloatingLyricMarquee} from './FloatingLyricMarquee'
import {FloatingCenteredLines} from './FloatingCenteredLines'

export function FloatingLyricsWindow() {
  const [frame, setFrame] = useState<FloatingFrame | null>(null),
    [, setLineTick] = useState(0)
  const current = useRef<FloatingFrame | null>(null),
    clock = useRef(createLyricClock())
  const {fontSize, locked, activeColor, inactiveColor, alignment, language, update} = useFloatingPreferences()
  const lyricClock = useCallback(() => clock.current.position(performance.now()) * 1000 - (current.current?.biasMs || 0), [])
  useEffect(() => {
    document.documentElement.dataset.window = 'lyrics'
    document.getElementById('app-bootstrap')?.remove()
    let alive = true,
      seen = false,
      tick = 0,
      index = -2
    const receive = (value: FloatingFrame) => {
      if (!alive || value?.id == null) {
        return
      }
      clock.current.update(value, performance.now())
      current.current = value
      setFrame(value)
      document.documentElement.dataset.theme = value.theme
      if (value.fontSize !== undefined && value.locked !== undefined)
        useFloatingPreferences.setState(
          readFloatingPreferences(
            JSON.stringify({
              ...useFloatingPreferences.getState(),
              fontSize: value.fontSize,
              locked: value.locked,
              activeColor: value.activeColor ?? useFloatingPreferences.getState().activeColor,
              inactiveColor: value.inactiveColor ?? useFloatingPreferences.getState().inactiveColor,
              alignment: value.alignment ?? useFloatingPreferences.getState().alignment,
              language: value.language ?? useFloatingPreferences.getState().language
            })
          )
        )
    }
    const listener = listen<FloatingFrame>('floating-lyrics-frame', event => {
      seen = true
      receive(event.payload)
    })
    void listener
      .then(() => invoke<FloatingFrame>('floating_lyrics_snapshot'))
      .then(value => {
        if (!seen) receive(value)
      })
      .catch(() => undefined)
    const animate = () => {
      const next = lyricAt(current.current?.lines || [], lyricClock(), !current.current?.subtitles)
      if (next !== index) {
        index = next
        setLineTick(value => value + 1)
      }
      tick = requestAnimationFrame(animate)
    }
    tick = requestAnimationFrame(animate)
    return () => {
      alive = false
      cancelAnimationFrame(tick)
      void listener.then(stop => stop())
    }
  }, [lyricClock])
  return (
    <FloatingLyricsSurface
      externalUnlock
      frame={frame}
      timeMs={lyricClock()}
      clock={lyricClock}
      fontSize={fontSize}
      locked={locked}
      activeColor={activeColor}
      inactiveColor={inactiveColor}
      alignment={alignment}
      language={language}
      update={value => {
        update(value)
        const {fontSize, locked, activeColor, inactiveColor, alignment, language} = useFloatingPreferences.getState()
        void emitTo('main', 'floating-lyrics-preferences', {fontSize, locked, activeColor, inactiveColor, alignment, language})
      }}
      control={action => void invoke('floating_lyrics_control', {action})}
      onDrag={() => void getCurrentWindow().startDragging()}
      onClose={() => void invoke('floating_lyrics_enable', {enabled: false})}
    />
  )
}
export function FloatingLyricsSurface({
  frame,
  timeMs,
  clock,
  fontSize,
  locked,
  activeColor = '#b4f3e9',
  inactiveColor = '#91a6b5',
  alignment = 'edges',
  language = 'original',
  externalUnlock = false,
  update,
  control,
  onDrag,
  onClose
}: {
  readonly frame: FloatingFrame | null
  readonly timeMs: number
  readonly clock?: () => number
  readonly fontSize: number
  readonly locked: boolean
  readonly activeColor?: string
  readonly inactiveColor?: string
  readonly alignment?: FloatingPreferences['alignment']
  readonly language?: FloatingPreferences['language']
  readonly externalUnlock?: boolean
  readonly update: (value: Partial<FloatingPreferences>) => void
  readonly control: (action: string) => void
  readonly onDrag: () => void
  readonly onClose: () => void
}) {
  const [colorsOpen, setColorsOpen] = useState(false)
  const lines = frame?.lines || [],
    displayLanguage = effectiveFloatingLanguage(lines, language),
    slots = floatingDisplaySlots(lines, timeMs, Boolean(frame?.subtitles), displayLanguage)
  const hasTranslation = hasLyricTranslation(lines)
  const mode = floatingLanguages.findIndex(item => item.id === language)
  return (
    <section className="floating-lyrics-window" data-locked={locked} data-colors-open={colorsOpen && !locked} aria-label="双行悬浮歌词" style={{'--floating-font-size': `${fontSize}px`, '--floating-active': activeColor, '--floating-inactive': inactiveColor} as CSSProperties}>
      <header className="floating-controls">
        <span
          className="floating-drag"
          onPointerDown={event => {
            if (!locked && event.button === 0) onDrag()
          }}
        >
          <Move size={14} />
          <span>{frame?.title || 'BiliMusic'}</span>
        </span>
        <button
          aria-label="锁定悬浮歌词"
          title="锁定位置，悬停可解锁"
          onClick={() => {
            setColorsOpen(false)
            update({locked: true})
          }}
        >
          <LockKeyhole size={15} />
        </button>
        <button aria-label="关闭悬浮歌词" onClick={onClose}>
          <X size={17} />
        </button>
      </header>
      {locked && !externalUnlock && (
        <button className="floating-unlock" aria-label="解锁悬浮歌词" onClick={() => update({locked: false})}>
          <LockKeyholeOpen size={15} />
          <span>解锁</span>
        </button>
      )}
      {alignment === 'center' && displayLanguage === 'original' ? (
        <FloatingCenteredLines
          lines={lines}
          timeMs={timeMs}
          subtitles={Boolean(frame?.subtitles)}
          clock={clock}
          fontSize={fontSize}
          identityPrefix={`${frame?.id ?? 'none'}`}
          className="floating-lyric-lines"
          emptyTitle={frame?.title || '开始播放，让歌词陪着你'}
          emptyArtist={frame?.artist || '\u00a0'}
          onPointerDown={event => {
            if (!locked && event.button === 0) onDrag()
          }}
        />
      ) : (
        <div
          className="floating-lyric-lines"
          onPointerDown={event => {
            if (!locked && event.button === 0) onDrag()
          }}
        >
          {slots.map(({line, index, active}, slot) => (
            <div key={slot} data-slot={slot} className={`floating-lyric-line ${active ? 'current' : 'upcoming'}`}>
              <FloatingLyricMarquee identity={`${frame?.id}:${index}:${line?.timeMs}:${line?.text}`} line={line} active={active} timeMs={timeMs} clock={clock} centerSlot={alignment === 'center' ? slot : undefined} nextTimeMs={lines[index + 1]?.timeMs}>
                {line ? <WordLyric line={line} timeMs={timeMs} active={active} clock={active ? clock : undefined} /> : <span>{lines.length ? '\u00a0' : slot === 0 ? frame?.title || '开始播放，让歌词陪着你' : frame?.artist || '\u00a0'}</span>}
              </FloatingLyricMarquee>
            </div>
          ))}
        </div>
      )}
      <footer className="floating-controls">
        <button aria-label="上一首" onClick={() => control('previous')}>
          <SkipBack size={15} />
        </button>
        <button aria-label={frame?.playing ? '暂停' : '播放'} onClick={() => control('toggle')}>
          {frame?.playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <button aria-label="下一首" onClick={() => control('next')}>
          <SkipForward size={15} />
        </button>
        <span className="floating-tool-divider" />
        <button aria-label="歌词颜色" aria-expanded={colorsOpen} onClick={() => setColorsOpen(!colorsOpen)}>
          <Palette size={16} />
        </button>
        {hasTranslation && (
          <button type="button" className="floating-lyric-language" title={`悬浮歌词 · ${floatingLanguages[mode].label}`} aria-label={`悬浮歌词显示${floatingLanguages[mode].label}，点击切换`} onClick={() => update({language: floatingLanguages[(mode + 1) % floatingLanguages.length].id})}>
            <Languages size={16} />
            <span>{floatingLanguages[mode].label}</span>
          </button>
        )}
        <span className="floating-font-controls">
          <button aria-label="减小歌词字号" disabled={fontSize <= 18} onClick={() => update({fontSize: fontSize - 2})}>
            <Minus size={14} />
          </button>
          <output aria-label="歌词字号">{fontSize}</output>
          <button aria-label="增大歌词字号" disabled={fontSize >= 48} onClick={() => update({fontSize: fontSize + 2})}>
            <Plus size={14} />
          </button>
        </span>
      </footer>
      {colorsOpen && !locked && (
        <div className="floating-colors-popover" role="group" aria-label="桌面歌词颜色">
          <header>
            <span>歌词颜色</span>
            <button aria-label="关闭颜色设置" onClick={() => setColorsOpen(false)}>
              <X size={14} />
            </button>
          </header>
          <FloatingLyricsColors activeColor={activeColor} inactiveColor={inactiveColor} update={update} />
        </div>
      )}
    </section>
  )
}
