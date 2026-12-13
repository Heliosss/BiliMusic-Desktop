import {TrustedSurface} from '../../shared/trustedSurface'
import {ChevronDown} from '../../shared/icons'
import {useContext, useEffect, useRef, useState, type ReactNode} from 'react'

export function SettingsDisclosure({
  icon,
  title,
  description,
  children,
  className,
  enlarged,
  summaryFocus,
  onToggle,
  reveal = 0
}: {
  readonly icon: ReactNode
  readonly title: ReactNode
  readonly description: ReactNode
  readonly children: ReactNode
  readonly className?: string
  readonly enlarged?: boolean
  readonly summaryFocus?: string
  readonly reveal?: number
  readonly onToggle?: (open: boolean) => void
}) {
  const trusted = useContext(TrustedSurface)
  const [mounted, setMounted] = useState(false)
  const ref = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (!reveal || !ref.current) return
    setMounted(true)
    ref.current.open = true
    ref.current.scrollIntoView?.({block: 'start', behavior: 'smooth'})
  }, [reveal])
  return (
    <details
      ref={ref}
      className={className ? `settings-card settings-disclosure ${className}` : 'settings-card settings-disclosure'}
      data-host-trusted={trusted ? '' : undefined}
      data-enlarged={enlarged || undefined}
      onToggle={event => {
        const open = event.currentTarget.open
        if (open) setMounted(true)
        onToggle?.(open)
      }}
    >
      <summary data-focus={summaryFocus}>
        <span className="settings-icon">{icon}</span>
        <span className="settings-disclosure-heading">
          <strong>{title}</strong>
          <small>{description}</small>
        </span>
        <ChevronDown className="settings-disclosure-chevron" size={17} aria-hidden="true" />
      </summary>
      {mounted && <div className="settings-disclosure-body">{children}</div>}
    </details>
  )
}
