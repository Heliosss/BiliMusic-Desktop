import {useEffect, useRef, useState, type CSSProperties, type PointerEvent} from 'react'
import {AudioLines, Pause, Play, SkipBack, SkipForward, Volume2} from '../../shared/icons'
import {usePlayerStore} from './playerStore'
import {useVolumeWheel} from './useVolumeWheel'
import {wheelDelta, type WheelSkin} from './skins/playerSkin'

type Gesture = {id: number; x: number; y: number; radius: number; angle: number; travel: number; volume: number}

function useDial() {
  const drag = useRef<Gesture | undefined>(undefined)
  const suppress = useRef(false)
  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary) return
    suppress.current = false
    const {left, top, width} = event.currentTarget.getBoundingClientRect()
    const radius = width / 2
    const x = left + radius,
      y = top + radius
    const dx = event.clientX - x,
      dy = event.clientY - y
    if (Math.hypot(dx, dy) < radius * 0.44) return
    drag.current = {id: event.pointerId, x, y, radius, angle: Math.atan2(dy, dx), travel: 0, volume: usePlayerStore.getState().volume}
    // Capture on the button itself so a stationary tap still clicks the original key.
    const target = (event.target as Element).closest('button') ?? event.currentTarget
    target.setPointerCapture(event.pointerId)
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || d.id !== event.pointerId) return
    const x = event.clientX - d.x,
      y = event.clientY - d.y
    const angle = Math.atan2(y, x)
    const delta = wheelDelta(d.angle, angle)
    d.angle = angle
    if (Math.hypot(x, y) < d.radius * 0.35) {
      suppress.current = true
      return
    }
    d.travel += Math.abs(delta)
    if (d.travel * d.radius < 8) return
    suppress.current = true
    d.volume = Math.min(1, Math.max(0, d.volume + delta / (2 * Math.PI)))
    const next = Math.round(d.volume * 100) / 100
    const state = usePlayerStore.getState()
    if (next !== state.volume || state.muted) state.setVolume(next)
  }
  function end(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id === event.pointerId) drag.current = undefined
  }
  return {
    onPointerDown: start,
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
    onClickCapture(event: React.MouseEvent) {
      if (suppress.current && event.detail !== 0) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
  }
}

function CenterMark({skin}: Readonly<{skin: WheelSkin}>) {
  if (skin === 'lake') return <i className="skin-boat" />
  if (skin === 'vinyl') return <i className="skin-label" />
  if (skin === 'silver') return null
  return <AudioLines />
}

export function ClickWheel({skin, onMenu, onCenter, showingLyrics}: Readonly<{skin: WheelSkin; onMenu: () => void; onCenter: () => void; showingLyrics: boolean}>) {
  const active = usePlayerStore(s => Boolean(s.current))
  const volume = usePlayerStore(s => (s.muted ? 0 : s.volume))
  const playing = usePlayerStore(s => s.status === 'playing' || s.status === 'buffering' || s.status === 'resolving')
  const progress = usePlayerStore(s => (s.durationSeconds > 0 ? Math.min(1, Math.max(0, s.progressSeconds / s.durationSeconds)) : 0))
  const dial = useDial()
  const scroll = useVolumeWheel()
  const [adjusting, setAdjusting] = useState(false)
  const previousVolume = useRef(volume)
  useEffect(() => {
    if (previousVolume.current === volume) return
    previousVolume.current = volume
    setAdjusting(true)
    const timer = window.setTimeout(() => setAdjusting(false), 1100)
    return () => window.clearTimeout(timer)
  }, [volume])
  return (
    <div className="skin-wheel" ref={scroll} {...dial} role="group" aria-label="播放转盘，旋转调节音量" data-adjusting={adjusting || undefined} style={{touchAction: 'none', '--dial-turn': (adjusting ? volume : progress) + 'turn'} as CSSProperties}>
      {(skin === 'stardust' || skin === 'lake') && (
        <div className="skin-dust" aria-hidden="true">
          {Array.from({length: 36}, (_, i) => (
            <i key={i} style={{transform: 'rotate(' + -i * 2.4 + 'deg) translateY(' + ((i % 5) - 2) * 2 + 'px)', animationDelay: -i * 0.17 + 's'}} />
          ))}
        </div>
      )}
      <button type="button" className="skin-menu" aria-label="播放菜单" onClick={onMenu}>
        {skin === 'lake' ? '菜单' : 'MENU'}
      </button>
      <button type="button" className="skin-prev" aria-label="上一首" disabled={!active} onClick={() => void usePlayerStore.getState().previous()}>
        <SkipBack fill="currentColor" />
      </button>
      <button type="button" className="skin-next" aria-label="下一首" disabled={!active} onClick={() => void usePlayerStore.getState().next()}>
        <SkipForward fill="currentColor" />
      </button>
      <button type="button" className="skin-toggle" aria-label={playing ? '暂停' : '播放'} disabled={!active} data-playback-space-pointer data-playback-toggle onClick={() => void usePlayerStore.getState().toggle()}>
        <Play fill="currentColor" />
        <Pause fill="currentColor" />
      </button>
      <button type="button" className="skin-center" aria-label={showingLyrics ? '显示歌曲' : '显示歌词'} onClick={onCenter}>
        {adjusting ? (
          <>
            <Volume2 />
            {Math.round(volume * 100)}%
          </>
        ) : (
          <CenterMark skin={skin} />
        )}
      </button>
    </div>
  )
}
