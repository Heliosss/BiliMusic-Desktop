import {useEffect, useState} from 'react'
import {Sun} from '../../shared/icons'
import {KEEP_AWAKE_EVENT, keepAwakePreference, keepAwakeSupported, setKeepAwakePreference} from '../player/keepAwake'

export function KeepAwakeSettings() {
  const [enabled, setEnabled] = useState(keepAwakePreference)
  useEffect(() => {
    const sync = () => setEnabled(keepAwakePreference())
    window.addEventListener(KEEP_AWAKE_EVENT, sync)
    return () => window.removeEventListener(KEEP_AWAKE_EVENT, sync)
  }, [])
  if (!keepAwakeSupported) return null
  return (
    <section className="settings-card loudness-setting keep-awake-setting">
      <div className="settings-icon">
        <Sun />
      </div>
      <div>
        <strong id="player-keep-awake-label">播放页面保持亮屏</strong>
        <small>在歌词或播放页面播放歌曲时保持亮屏；暂停播放、离开页面或切到后台后恢复自动熄屏</small>
      </div>
      <button className="auto-resume-switch" type="button" role="switch" aria-labelledby="player-keep-awake-label" aria-checked={enabled} onClick={() => setKeepAwakePreference(!enabled)}>
        <span aria-hidden="true" />
      </button>
    </section>
  )
}
