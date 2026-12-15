import {useEffect, useState} from 'react'
import {listen} from '@tauri-apps/api/event'
import {PanelBottomClose} from '../../shared/icons'
import {Select} from '../../shared/Select'
import {commands, type WindowCloseBehavior} from '../../services/bindings.gen'
import {inDesktopShell, commandErrorMessage} from '../../services/desktopApi'
import {isMobile} from '../../services/platform'

const options = [
  {value: 'ask', label: '每次询问'},
  {value: 'tray', label: '最小化到托盘'},
  {value: 'exit', label: '退出应用'}
] as const

export function WindowCloseSettings() {
  const [behavior, setBehavior] = useState<WindowCloseBehavior>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const available = inDesktopShell && !isMobile && /Windows/i.test(navigator.userAgent)
  useEffect(() => {
    if (!available) return
    let current = true
    let changed = false
    const subscription = listen<WindowCloseBehavior>('window-close-changed', ({payload}) => {
      changed = true
      if (current) setBehavior(payload)
    }).catch(e => {
      if (current) setError(commandErrorMessage(e))
    })
    const loadBehavior = async () => {
      try {
        const value = await commands.windowCloseBehavior(null)
        if (current && !changed) setBehavior(value)
      } catch (e) {
        if (current) setError(commandErrorMessage(e))
      }
    }
    void loadBehavior()
    return () => {
      current = false
      void subscription.then(unlisten => unlisten?.())
    }
  }, [available])
  if (!available) return null
  const save = async (value: string) => {
    const choice = options.find(option => option.value === value)
    if (!choice || busy) return
    setBusy(true)
    setError('')
    try {
      setBehavior(await commands.windowCloseBehavior(choice.value))
    } catch (e) {
      setError(commandErrorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="settings-card">
        <div className="settings-icon">
          <PanelBottomClose />
        </div>
        <div>
          <strong>关闭窗口时</strong>
          <small>最小化到托盘后继续播放</small>
        </div>
        <Select label="关闭窗口时" options={options} value={behavior ?? ''} disabled={busy || !behavior} onChange={value => void save(value)} />
      </div>
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
    </>
  )
}
