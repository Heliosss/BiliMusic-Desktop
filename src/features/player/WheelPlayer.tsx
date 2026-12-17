import {useEffect, useRef, useState, type RefObject} from 'react'
import {useWheelLyrics} from './useWheelLyrics'
import {Artwork} from '../../shared/Artwork'
import {ChevronDown, Heart, ListMusic, MoreHorizontal} from '../../shared/icons'
import {useVerticalDismiss} from '../../shared/useVerticalDismiss'
import {usePlayingChapter} from '../chapters/playingChapter'
import {WordLyric} from '../lyrics/WordLyric'
import {ClickWheel} from './ClickWheel'
import {PlayerProgress} from './PlayerProgress'
import {usePlayerStore} from './playerStore'
import {playerSkins, type WheelSkin} from './skins/playerSkin'

function Lines({skin, mini}: Readonly<{skin: WheelSkin; mini: boolean}>) {
  const {lines, index, time} = useWheelLyrics(true)
  const current = usePlayerStore(s => s.current)
  const pair = skin === 'lake'
  const start = Math.max(0, index - 1)
  const excerpt = lines.slice(start, start + (pair ? 2 : 3))
  const vertical = pair && !mini && excerpt.every(line => line.text.length <= 12)
  if (!lines.length)
    return (
      <div className="skin-lines">
        <strong>{current?.title || 'BiliMusic'}</strong>
        <span>暂无歌词</span>
      </div>
    )
  return (
    <div className="skin-lines" data-vertical={vertical || undefined} data-long={excerpt.some(line => line.text.length > 28) || undefined}>
      {excerpt.map((line, i) => (
        <span key={start + i} data-current={start + i === index || undefined}>
          <WordLyric line={line} timeMs={time} active={start + i === index} />
        </span>
      ))}
    </div>
  )
}

function Meters() {
  return (
    <div className="skin-meters" aria-hidden="true">
      {[0, 1].map(i => (
        <div key={i}>
          <i />
          VU
        </div>
      ))}
    </div>
  )
}

function Spectrum() {
  return (
    <div className="skin-spectrum" aria-hidden="true">
      {Array.from({length: 48}, (_, i) => (
        <i key={i} style={{height: 24 + ((i * 31) % 75) + '%', animationDelay: -i * 0.117 + 's'}} />
      ))}
    </div>
  )
}

function Boat() {
  const percent = usePlayerStore(s => (s.durationSeconds > 0 ? Math.min(1, Math.max(0, s.progressSeconds / s.durationSeconds)) : 0))
  return <i className="skin-boat skin-sailing" aria-hidden="true" style={{left: 5 + percent * 68 + '%'}} />
}

type Controls = {
  readonly skin: WheelSkin
  readonly onQueue: () => void
  readonly onFavorite: () => void
  readonly pending: boolean
}

function Song({skin, onFavorite, pending}: Controls) {
  const current = usePlayerStore(s => s.current)
  const chapter = usePlayingChapter()
  return (
    <div className="skin-song">
      {skin !== 'lake' && <Artwork src={current?.coverUrl} className="skin-art" />}
      <div className="skin-title">
        <strong>{chapter?.title || current?.title || 'BiliMusic'}</strong>
        <span>{chapter?.artist || current?.artist || (current ? '歌手未知' : '选择歌曲，开始聆听')}</span>
        {skin === 'silver' && current?.album && <small>{current.album}</small>}
      </div>
      <button type="button" aria-label={current?.liked ? '取消喜欢' : '喜欢'} aria-pressed={Boolean(current?.liked)} disabled={!current || pending} onClick={onFavorite}>
        <Heart size={20} fill={current?.liked ? 'currentColor' : 'none'} />
      </button>
    </div>
  )
}

type PhoneProps = {
  readonly onClose: () => void
  readonly onRelease: (offset: number, dismissed: boolean) => void
  readonly onStandard: () => void
}

export function WheelPlayer(props: Controls & {readonly phone?: PhoneProps; readonly surface?: RefObject<HTMLDivElement | null>}) {
  const {skin, phone, onQueue} = props
  const closePhone = phone?.onClose
  const current = usePlayerStore(s => s.current)
  const playing = usePlayerStore(s => s.status === 'playing')
  const [lyrics, setLyrics] = useState(!phone)
  const [menu, setMenu] = useState(false)
  const root = useRef<HTMLElement>(null)
  const close = useVerticalDismiss(props.surface ?? root, Boolean(phone), () => phone?.onClose(), {settle: phone?.onRelease})
  const toggleLyrics = () => {
    setLyrics(!lyrics)
    setMenu(false)
  }
  useEffect(() => {
    if (!menu || !closePhone) return
    const back = (event: Event) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      setMenu(false)
    }
    window.addEventListener('bilimusic-back', back, true)
    return () => window.removeEventListener('bilimusic-back', back, true)
  }, [menu, closePhone])

  return (
    <section className={phone ? 'skin-player skin-phone' : 'skin-player skin-expanded'} ref={root} data-skin={skin} data-playing={playing || undefined} aria-label={playerSkins[skin]}>
      {phone && (
        <header>
          <button type="button" aria-label="收起播放器" {...close}>
            <ChevronDown />
          </button>
          <strong>BiliMusic</strong>
          <button type="button" aria-label="更多播放操作" aria-expanded={menu} onClick={() => setMenu(!menu)}>
            <MoreHorizontal />
          </button>
        </header>
      )}
      <div className="skin-display" data-lines={lyrics || undefined}>
        {skin === 'lake' && !menu && <Boat key={current?.id} />}
        {lyrics && (skin === 'stardust' || skin === 'eclipse') && <Artwork className="skin-blur" src={current?.coverUrl} />}
        {menu && phone ? (
          <div className="skin-list">
            <button type="button" onClick={toggleLyrics}>
              {lyrics ? '正在播放' : '歌词'}
            </button>
            <button
              type="button"
              onClick={() => {
                setMenu(false)
                onQueue()
              }}
            >
              <ListMusic size={16} />
              播放队列
            </button>
            <button type="button" onClick={phone.onStandard}>
              打开完整播放页
            </button>
          </div>
        ) : (
          <>
            {skin === 'silver' && <div className="skin-lcd">{lyrics ? '歌词' : '正在播放'}</div>}
            {!lyrics && skin === 'vinyl' && <Meters />}
            {lyrics ? <Lines skin={skin} mini={!phone} /> : <Song {...props} />}
            {(skin === 'clear' || skin === 'eclipse' || skin === 'stardust') && <Spectrum />}
            <PlayerProgress />
          </>
        )}
      </div>
      <div className="skin-deck">
        <ClickWheel skin={skin} showingLyrics={lyrics} onMenu={phone ? () => setMenu(!menu) : onQueue} onCenter={toggleLyrics} />
      </div>
    </section>
  )
}
