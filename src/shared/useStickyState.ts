import {useEffect, type RefObject} from 'react'

const stickyScrollerSelector = '.stage-scroll, .mobile-page-content, .collection-dialog'

function findStickyScroller(element: HTMLElement): HTMLElement | null {
  const candidate = element.closest<HTMLElement>(stickyScrollerSelector)
  if (!candidate) return null
  if (candidate.classList.contains('library-stage-pager')) return null
  return candidate
}

function syncStickyState(element: HTMLElement, scroller: HTMLElement): void {
  const style = getComputedStyle(element)
  if (style.position !== 'sticky') {
    delete element.dataset.stuck
    return
  }
  const stickyTop = Number.parseFloat(style.top) || 0
  const threshold = scroller.getBoundingClientRect().top + Math.max(stickyTop, 0) + 2
  const stuck = scroller.scrollTop > 2 && element.getBoundingClientRect().top <= threshold
  if (stuck) element.dataset.stuck = 'true'
  else delete element.dataset.stuck
}

export function useStickyState(ref: RefObject<HTMLElement | null>, enabled = true): void {
  useEffect(() => {
    const element = ref.current
    if (!enabled || !element) {
      if (element) delete element.dataset.stuck
      return
    }
    const scroller = findStickyScroller(element)
    if (!scroller) {
      delete element.dataset.stuck
      return
    }
    let frame = 0
    const update = () => {
      frame = 0
      syncStickyState(element, scroller)
    }
    const schedule = () => {
      if (frame) return
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(update)
      else update()
    }
    update()
    scroller.addEventListener('scroll', schedule, {passive: true})
    window.addEventListener('resize', schedule, {passive: true})
    return () => {
      scroller.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      delete element.dataset.stuck
    }
  }, [ref, enabled])
}
