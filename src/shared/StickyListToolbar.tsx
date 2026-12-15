import {useRef, type AriaRole, type ReactNode} from 'react'
import {useStickyState} from './useStickyState'

export function StickyListToolbar({sticky = true, className, role, 'aria-label': ariaLabel, children}: {readonly sticky?: boolean; readonly className?: string; readonly role?: AriaRole; readonly 'aria-label'?: string; readonly children: ReactNode}) {
  const ref = useRef<HTMLDivElement>(null)
  useStickyState(ref, sticky)
  const classes = sticky ? (className ? `${className} playlist-sticky-toolbar` : 'playlist-sticky-toolbar') : className
  return (
    <div ref={ref} className={classes} role={role} aria-label={ariaLabel}>
      {children}
    </div>
  )
}
