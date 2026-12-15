import {useLayoutEffect, useRef, useState, type CSSProperties, type PointerEventHandler} from 'react'
import type {LyricLine} from '../../domain/lyrics'
import {lyricDisplayText} from '../../domain/lyricDisplay'
import {floatingCenteredSlots, type FloatingCenteredSegment, type FloatingCenteredSlot} from '../../domain/lyricTimeline'
import {FloatingLyricMarquee} from './FloatingLyricMarquee'
import {WordLyric} from './WordLyric'

function segmentClass(segment: FloatingCenteredSegment) {
  if (segment.active) return 'current'
  return segment.sung ? 'sung' : 'upcoming'
}

type Metrics = {lines: readonly LyricLine[]; fontSize: number; width: number; gap: number; widths: number[]}

export function FloatingCenteredLines({
  lines,
  timeMs,
  subtitles = false,
  clock,
  fontSize,
  identityPrefix,
  className,
  style,
  onPointerDown,
  emptyTitle,
  emptyArtist
}: {
  readonly lines: LyricLine[]
  readonly timeMs: number
  readonly subtitles?: boolean
  readonly clock?: () => number
  readonly fontSize: number
  readonly identityPrefix: string
  readonly className: string
  readonly style?: CSSProperties
  readonly onPointerDown?: PointerEventHandler<HTMLDivElement>
  readonly emptyTitle?: string
  readonly emptyArtist?: string
}) {
  const host = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState<Metrics | null>(null)
  useLayoutEffect(() => {
    const root = host.current
    if (!root) return
    let alive = true
    const measure = () => {
      if (!alive) return
      const width = root.clientWidth
      if (width <= 0) return
      const probe = document.createElement('div')
      probe.className = 'floating-lyric-line floating-flow-measure'
      probe.setAttribute('aria-hidden', 'true')
      root.appendChild(probe)
      const computedSize = Number.parseFloat(getComputedStyle(probe).fontSize)
      const gap = (Number.isFinite(computedSize) ? computedSize : fontSize) * 0.5
      const widths = lines.map(line => {
        probe.textContent = lyricDisplayText(line.text)
        return probe.getBoundingClientRect().width
      })
      probe.remove()
      setMetrics(previous =>
        previous && previous.lines === lines && previous.fontSize === fontSize && previous.width === width && Math.abs(previous.gap - gap) < 0.05 && previous.widths.length === widths.length && previous.widths.every((value, index) => Math.abs(value - widths[index]) < 0.05)
          ? previous
          : {lines, fontSize, width, gap, widths}
      )
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(root)
    const fonts = typeof document === 'undefined' ? undefined : document.fonts
    void fonts?.ready?.then(() => measure()).catch(() => undefined)
    return () => {
      alive = false
      observer?.disconnect()
    }
  }, [lines, fontSize])
  const valid = metrics && metrics.lines === lines && metrics.fontSize === fontSize
  const slots: [FloatingCenteredSlot, FloatingCenteredSlot] = valid
    ? floatingCenteredSlots(lines, timeMs, subtitles, metrics.widths, metrics.width, metrics.gap)
    : [
        {segments: [], scrolling: false},
        {segments: [], scrolling: false}
      ]
  const placeholder = (slot: number) => {
    if (lines.length) return '\u00a0'
    if (slot === 0) return emptyTitle || '开始播放，让歌词陪着你'
    return emptyArtist || '\u00a0'
  }
  return (
    <div ref={host} className={className} style={style} onPointerDown={onPointerDown} data-floating-layout="flow">
      {slots.map((slot, slotIndex) => {
        const active = slot.segments.some(segment => segment.active || segment.sung)
        if (!slot.segments.length) {
          return (
            <div key={`empty-${slotIndex}`} data-slot={slotIndex} className="floating-lyric-line upcoming">
              <FloatingLyricMarquee identity={`${identityPrefix}:empty:${slotIndex}`} active={false} timeMs={timeMs}>
                <span>{placeholder(slotIndex)}</span>
              </FloatingLyricMarquee>
            </div>
          )
        }
        if (slot.scrolling && slot.segments.length === 1) {
          const segment = slot.segments[0]
          return (
            <div key={`scroll-${slotIndex}-${segment.index}`} data-slot={slotIndex} className={`floating-lyric-line ${segment.active || segment.sung ? 'current' : 'upcoming'}`}>
              <FloatingLyricMarquee identity={`${identityPrefix}:flow:${segment.index}:${segment.line.timeMs}:${segment.line.text}`} line={segment.line} active={segment.active} timeMs={timeMs} clock={clock} nextTimeMs={lines[segment.index + 1]?.timeMs}>
                <WordLyric line={segment.line} timeMs={timeMs} active={segment.active} clock={segment.active ? clock : undefined} />
              </FloatingLyricMarquee>
            </div>
          )
        }
        return (
          <div key={`flow-${slotIndex}-${slot.segments[0].index}`} data-slot={slotIndex} data-flow-row className={`floating-lyric-line ${active ? 'current' : 'upcoming'}`}>
            {slot.segments.map(segment => (
              <span key={segment.index} className={`floating-flow-segment ${segmentClass(segment)}`}>
                <WordLyric line={segment.line} timeMs={timeMs} active={segment.active} clock={segment.active ? clock : undefined} />
              </span>
            ))}
          </div>
        )
      })}
    </div>
  )
}
