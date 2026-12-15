import {useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEventHandler} from 'react'
import type {LyricLine} from '../../domain/lyrics'
import {lyricDisplayText} from '../../domain/lyricDisplay'
import {floatingCenteredSlots, packFloatingCenteredRows, type FloatingCenteredRow, type FloatingCenteredSegment} from '../../domain/lyricTimeline'
import {FloatingLyricMarquee} from './FloatingLyricMarquee'
import {WordLyric} from './WordLyric'

function segmentClass(segment: FloatingCenteredSegment) {
  if (segment.active) return 'current'
  return segment.sung ? 'sung' : 'upcoming'
}

// Batch writes before reading geometry so the browser can lay out all sentences at once.
function measureLines(root: HTMLElement, texts: string[], fontSize: number) {
  const probe = document.createElement('div')
  probe.className = 'floating-lyric-line floating-flow-measure'
  probe.setAttribute('aria-hidden', 'true')
  const labels = texts.map(text => {
    const label = document.createElement('span')
    label.textContent = lyricDisplayText(text)
    probe.appendChild(label)
    return label
  })
  root.appendChild(probe)
  try {
    const computedSize = Number.parseFloat(getComputedStyle(probe).fontSize)
    const gap = (Number.isFinite(computedSize) ? computedSize : fontSize) * 0.5
    return {gap, widths: labels.map(label => label.getBoundingClientRect().width)}
  } finally {
    probe.remove()
  }
}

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
  // IPC recreates the array on every clock update. Only the ordered texts affect
  // geometry. Timing and word highlighting always use the latest frame below.
  const textKey = useMemo(() => JSON.stringify(lines.map(line => line.text)), [lines])
  const [packed, setPacked] = useState<{textKey: string; rows: FloatingCenteredRow[]} | null>(null)
  useLayoutEffect(() => {
    const root = host.current
    if (!root) return
    const texts = JSON.parse(textKey) as string[]
    let metrics: ReturnType<typeof measureLines> | undefined
    let width = -1
    const layout = () => {
      const available = root.clientWidth
      if (available === width) return
      width = available
      if (width <= 0) return
      metrics ??= measureLines(root, texts, fontSize)
      setPacked({textKey, rows: packFloatingCenteredRows(metrics.widths, width, metrics.gap)})
    }
    const refreshFonts = () => {
      width = -1
      metrics = undefined
      layout()
    }
    layout()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layout)
    observer?.observe(root)
    document.fonts?.addEventListener?.('loadingdone', refreshFonts)
    return () => {
      observer?.disconnect()
      document.fonts?.removeEventListener?.('loadingdone', refreshFonts)
    }
  }, [textKey, fontSize])
  const slots = floatingCenteredSlots(lines, timeMs, subtitles, packed?.textKey === textKey ? packed.rows : [])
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
