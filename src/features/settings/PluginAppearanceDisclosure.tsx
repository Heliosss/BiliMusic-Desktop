import {TrustedSurface} from '../../shared/trustedSurface'
import type {ReactNode} from 'react'
import {Check} from '../../shared/icons'
import {SettingsDisclosure} from './SettingsDisclosure'
import './extensions-settings.css'

type Option = {value: string; label: string; disabled?: boolean; preview?: ReactNode}

export function PluginAppearanceDisclosure({
  large,
  icon,
  title,
  focus,
  value,
  options,
  busy,
  error,
  onChange
}: Readonly<{
  large: boolean
  icon: ReactNode
  title: string
  focus: string
  value: string
  options: readonly Option[]
  busy: boolean
  error?: string
  onChange: (value: string) => void
}>) {
  const label = options.find(option => option.value === value)?.label ?? '默认'

  return (
    <TrustedSurface.Provider value={true}>
      <SettingsDisclosure className={large ? 'large-setting-row plugin-appearance-setting' : 'plugin-appearance-setting'} summaryFocus={focus} icon={icon} title={title} description={<span title={label}>{label}</span>}>
        <div className="plugin-appearance-options" role="group" aria-label={title}>
          {options.map(option => (
            <button key={option.value} className="ui-btn ui-btn-secondary" type="button" data-focus={large ? `${focus}:${option.value || 'default'}` : undefined} aria-pressed={value === option.value} disabled={busy || option.disabled} onClick={() => onChange(option.value)}>
              <span className="plugin-appearance-choice-label">{option.label}</span>
              {option.preview}
              <span className="plugin-appearance-check" aria-hidden="true">
                {value === option.value && <Check size={18} />}
              </span>
            </button>
          ))}
        </div>
        {error && (
          <p className="plugin-theme-error" role="alert">
            {error}
          </p>
        )}
      </SettingsDisclosure>
    </TrustedSurface.Provider>
  )
}
