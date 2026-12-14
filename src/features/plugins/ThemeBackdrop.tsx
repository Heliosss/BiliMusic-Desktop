import {usePlayerStore} from '../player/playerStore'
import {useState} from 'react'
import {artworkThumbnail} from '../../shared/artworkThumbnail'
import {useDesktopExtensions} from './host'

function Cover({url}: Readonly<{url: string}>) {
  const [loaded, setLoaded] = useState(false)
  const [retry, setRetry] = useState(false)
  const thumbnail = artworkThumbnail(url)
  const src = (!retry && thumbnail) || url
  return <img key={src} src={src} alt="" decoding="async" referrerPolicy="no-referrer" data-ready={loaded || undefined} onLoad={() => setLoaded(true)} onError={() => setRetry(true)} />
}

// Keep the image inside the host. No artwork URLs in theme variables,
// plugin appearance events, local storage, or DOM polling.
export function ThemeBackdrop({cover}: Readonly<{cover?: string}>) {
  const source = useDesktopExtensions(state => state.themeBackdrop)
  if (!source) return null
  const url = source === 'nowPlaying' && cover?.replace(/^(?:http:)?\/\//, 'https://')
  return (
    <div className="theme-backdrop" aria-hidden="true">
      <div className="theme-backdrop-image">{url && <Cover key={url} url={url} />}</div>
    </div>
  )
}

// Pages are portalled outside the app shell. Share only the cover source,
// never sample the previous route or its controls.
export function PageThemeBackdrop() {
  const active = useDesktopExtensions(state => state.themePaint?.includes('canvas'))
  const cover = usePlayerStore(state => (active ? state.current?.coverUrl : undefined))
  return active ? <ThemeBackdrop cover={cover} /> : null
}

// A fixed, host-generated 2-channel map. The middle of the pane is flat.
// At the upper corners the normal turns with the rounded edge. No DOM copy,
// artwork readback or per-frame texture updates.
function lensProfile() {
  const map = document.createElement('canvas')
  map.width = 360
  map.height = 20
  const context = map.getContext('2d')
  if (!context) return undefined
  const image = context.createImageData(map.width, map.height)
  for (let y = 0; y < map.height; y++) {
    for (let x = 0; x < map.width; x++) {
      const dx = Math.max(20, Math.min(x, map.width - 20)) - x
      const dy = 20 - y
      const length = Math.hypot(dx, dy)
      const t = Math.min(1, length / 20)
      const slope = (t * t * (2 * t - 1) * 120) / length
      const i = (y * map.width + x) * 4
      image.data[i] = 128 + dx * slope
      image.data[i + 1] = 128 + dy * slope
      image.data[i + 3] = 255
    }
  }
  context.putImageData(image, 0, 0)
  return map.toDataURL()
}

export function DockGlass() {
  const paint = useDesktopExtensions(state => state.themePaint)
  if (!paint?.includes('chrome-glass')) return null
  return (
    <div className="dock-glass" aria-hidden="true">
      <div className="dock-glass-tint" />
      {paint.includes('chrome-refract') && <EdgeLens />}
    </div>
  )
}

function EdgeLens() {
  const [profile] = useState(lensProfile)
  if (!profile) return null
  return (
    <svg width="0" height="0" focusable="false">
      <defs>
        <filter id="bm-edge-lens" x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
          <feImage href={profile} preserveAspectRatio="none" result="profile" />
          <feDisplacementMap in="SourceGraphic" in2="profile" scale="26" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </defs>
    </svg>
  )
}
