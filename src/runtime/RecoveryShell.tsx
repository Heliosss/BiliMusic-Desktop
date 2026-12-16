import {useState} from 'react'
import {copyText} from '../shared/copyText'
import {buildRecoverySummary, enablePluginSafeMode, resetExtensionThemeStorage, type BootFault, type StartupBootStatus} from './recovery'
import './recovery.css'

export function RecoveryShell({status, faults = [], onRetry}: {readonly status: StartupBootStatus; readonly faults?: readonly BootFault[]; readonly onRetry?: () => void}) {
  const [safeMode, setSafeMode] = useState(status.safeMode)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  const handleSafeMode = async () => {
    if (busy) return
    setBusy(true)
    setNotice('')
    try {
      const applied = await enablePluginSafeMode()
      setSafeMode(true)
      setNotice(applied ? '已开启插件安全模式，重启后不会自动加载外部插件。' : '当前非客户端宿主环境，已记录安全模式建议。')
    } catch (cause) {
      setNotice(`开启插件安全模式失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleResetTheme = () => {
    resetExtensionThemeStorage()
    setNotice('已清除扩展主题缓存并恢复默认主题，未修改任何曲库与同步数据。')
  }

  const handleCopySummary = async () => {
    try {
      await copyText(buildRecoverySummary({...status, safeMode}, faults))
      setNotice('恢复摘要已复制到剪贴板，可离线保存用于排查。')
    } catch {
      setNotice('复制失败，请手动记录页面上的数据库路径与错误码。')
    }
  }

  const handleRetry = () => {
    if (onRetry) {
      onRetry()
      return
    }
    if (typeof window !== 'undefined') {
      const next = new URL(window.location.href)
      next.searchParams.delete('recovery')
      if (next.searchParams.get('mode') === 'recovery') next.searchParams.delete('mode')
      window.location.replace(next.toString())
    }
  }

  return (
    <main className="recovery-shell" aria-label="启动恢复模式">
      <section className="recovery-card">
        <header className="recovery-header">
          <span className="recovery-badge">恢复模式</span>
          <h1>BiliMusic 启动恢复</h1>
          <p>{status.databaseOk ? '当前处于最小恢复入口，未加载外部主题、插件与可选后台服务。' : '本机数据库未能正常打开，已进入最小恢复入口。原有数据库文件已原样保留，绝不会自动清理。'}</p>
        </header>
        <dl className="recovery-facts">
          <div>
            <dt>数据库状态</dt>
            <dd>{status.databaseOk ? '正常' : `打开失败（${status.code ?? 'database_open_failed'}）`}</dd>
          </div>
          <div>
            <dt>插件安全模式</dt>
            <dd>{safeMode ? '已开启（不启动外部插件）' : '未开启'}</dd>
          </div>
          {status.preservedDatabasePath && (
            <div>
              <dt>已保留数据文件</dt>
              <dd>
                <code>{status.preservedDatabasePath}</code>
              </dd>
            </div>
          )}
          {status.detail && (
            <div>
              <dt>错误摘要</dt>
              <dd>{status.detail}</dd>
            </div>
          )}
        </dl>
        {faults.length > 0 && (
          <ul className="recovery-faults" aria-label="启动隔离异常">
            {faults.map(fault => (
              <li key={fault.module}>
                <strong>{fault.module}</strong>：{fault.message}
              </li>
            ))}
          </ul>
        )}
        <div className="recovery-actions">
          <button type="button" className="ui-btn ui-btn-primary" disabled={busy || safeMode} onClick={() => void handleSafeMode()}>
            {safeMode ? '已开启插件安全模式' : '开启插件安全模式'}
          </button>
          <button type="button" className="ui-btn" disabled={busy} onClick={handleResetTheme}>
            重置扩展主题
          </button>
          <button type="button" className="ui-btn" disabled={busy} onClick={() => void handleCopySummary()}>
            复制恢复摘要
          </button>
          <button type="button" className="ui-btn" disabled={busy} onClick={handleRetry}>
            重新尝试启动
          </button>
        </div>
        {notice && (
          <p className="recovery-notice" role="status">
            {notice}
          </p>
        )}
      </section>
    </main>
  )
}
