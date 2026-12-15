import type {MouseEvent} from 'react'
import {isMobile} from '../services/platform'

// Native click counts honor the system double-click interval. Keyboard and
// assistive activations have detail 0. Only mouse clicks on row text need two.
export function playbackClick(play: () => void, directTarget?: string) {
  return (event: MouseEvent<HTMLElement>) => {
    if (isMobile || event.detail === 0 || document.documentElement.dataset.layout === 'large') return play()
    const direct = directTarget && (event.target as Element).closest(directTarget)
    if (event.detail === (direct ? 1 : 2)) play()
  }
}
