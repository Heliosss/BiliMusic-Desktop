import {useQueryClient} from '@tanstack/react-query'
import {ArrowDownToLine, ArrowUpFromLine, FolderSync, TriangleAlert} from '../../shared/icons'
import {useEffect, useRef, useState} from 'react'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, exportLocalBackup, importLocalBackup, inDesktopShell, selectLocalBackup} from '../../services/desktopApi'
import type {LocalBackupMode, LocalBackupPreview, LocalBackupSelection} from '../../services/desktopApi'
import {SharedDialog} from '../../shared/SharedDialog'
import {refreshSyncedLibrary} from '../sync/librarySync'
import {SettingsDisclosure} from './SettingsDisclosure'
import './local-data.css'

const labels = {
  playlists: '歌单',
  tracks: '曲目',
  favorites: '喜欢的歌曲',
  collections: '收藏',
  chapters: '章节',
  lyrics: '歌词设置',
  listeningRecords: '听歌记录'
} as const

export function LocalDataSettings({large = false}: {readonly large?: boolean}) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [selection, setSelection] = useState<LocalBackupSelection>()
  const [message, setMessage] = useState<{text: string; error?: boolean}>()
  const operation = useRef(0)
  const pending = useRef(false)
  useEffect(() => {
    const invalidate = () => {
      operation.current++
    }
    const reset = () => {
      invalidate()
      pending.current = false
      setBusy(false)
      setSelection(undefined)
      setMessage(undefined)
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => {
      invalidate()
      window.removeEventListener('bilimusic-account-changing', reset)
    }
  }, [])

  async function run(action: (current: () => boolean) => Promise<void>) {
    if (pending.current) return
    pending.current = true
    const id = ++operation.current
    const epoch = accountEpoch()
    const current = () => operation.current === id && accountEpoch() === epoch
    setMessage(undefined)
    setBusy(true)
    try {
      await action(current)
    } catch (error) {
      if (current()) setMessage({text: commandErrorMessage(error), error: true})
    } finally {
      if (current()) {
        pending.current = false
        setBusy(false)
      }
    }
  }

  function confirm(mode: LocalBackupMode) {
    if (!selection) return
    void run(async current => {
      const result = await importLocalBackup(selection, mode)
      if (!current()) return
      setSelection(undefined)
      setMessage({text: `导入完成。安全快照已保存到 ${result.safetySnapshotPath}`})
      // Includes account queries, extension statistics and both layout editions.
      await Promise.allSettled([client.invalidateQueries(), refreshSyncedLibrary(client)])
    })
  }

  return (
    <SettingsDisclosure icon={<FolderSync />} title="本机资料" description="选择文件夹导出或导入歌单、收藏与设置">
      <div className="local-data-actions">
        <button
          type="button"
          className="collection-flat-button"
          disabled={busy || !inDesktopShell}
          onClick={() =>
            void run(async current => {
              const path = await exportLocalBackup()
              if (path && current()) setMessage({text: `备份已保存到 ${path}`})
            })
          }
        >
          <ArrowUpFromLine aria-hidden="true" /> 选择文件夹导出
        </button>
        <button
          type="button"
          className="collection-flat-button"
          disabled={busy || !inDesktopShell}
          onClick={() =>
            void run(async current => {
              const selected = await selectLocalBackup()
              if (selected && current()) setSelection(selected)
            })
          }
        >
          <ArrowDownToLine aria-hidden="true" /> 选择文件夹导入
        </button>
      </div>
      {message && !selection && <BackupMessage {...message} />}
      {selection && <LocalBackupDialog large={large} preview={selection.preview} busy={busy} error={message?.error ? message.text : undefined} close={() => !pending.current && setSelection(undefined)} confirm={confirm} />}
    </SettingsDisclosure>
  )
}

function BackupMessage({error, text}: {readonly error?: boolean; readonly text: string}) {
  return (
    <p className="local-data-message" role={error ? 'alert' : 'status'} data-error={error || undefined}>
      {text}
    </p>
  )
}

export function LocalBackupDialog({preview, busy, error, large, close, confirm}: {readonly preview: LocalBackupPreview; readonly busy: boolean; readonly error?: string; readonly large: boolean; readonly close: () => void; readonly confirm: (mode: LocalBackupMode) => void}) {
  const [mode, setMode] = useState<LocalBackupMode>('merge')
  const overwrite = mode === 'overwrite'
  const confirmLabel = overwrite ? '确认覆盖' : '确认合并'
  const footer = (
    <>
      <button type="button" className="collection-flat-button" disabled={busy} onClick={close}>
        取消
      </button>
      <button type="button" className={`${large ? 'large-primary' : 'collection-primary'} local-data-confirm`} data-overwrite={overwrite || undefined} disabled={busy} onClick={() => confirm(mode)}>
        {busy ? '正在导入…' : confirmLabel}
      </button>
    </>
  )
  const body = (
    <div className="local-data-preview">
      <p className="local-data-meta">
        <time dateTime={preview.exportedAt}>{new Date(preview.exportedAt).toLocaleString('zh-CN', {hour12: false})}</time>
        <span>BiliMusic {preview.appVersion}</span>
        <span>{preview.accountScope === 'guest' ? '游客资料' : '账号资料'}</span>
      </p>
      <dl className="local-data-counts">
        {Object.entries(labels).map(([key, label]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>{preview.counts[key as keyof typeof labels].toLocaleString('zh-CN')}</dd>
          </div>
        ))}
      </dl>
      {preview.warnings.map(warning => (
        <p className="local-data-message" key={warning}>
          {warning}
        </p>
      ))}
      <fieldset className="local-data-modes" disabled={busy}>
        <legend>导入方式</legend>
        <label>
          <input type="radio" name="local-data-mode" value="merge" checked={!overwrite} onChange={() => setMode('merge')} />
          <strong>合并导入（推荐）</strong>
          <small>保留本机现有资料，增量并入备份内容。</small>
        </label>
        <label>
          <input type="radio" name="local-data-mode" value="overwrite" checked={overwrite} onChange={() => setMode('overwrite')} />
          <strong>覆盖当前本机资料</strong>
          <small>以备份内容替换当前账号或游客资料。</small>
        </label>
      </fieldset>
      {overwrite && (
        <p className="local-data-warning" role="status">
          <TriangleAlert aria-hidden="true" />
          <span>覆盖会移除备份中缺少的本机资料。导入前会自动保存安全快照，已下载音频和登录状态会保留。</span>
        </p>
      )}
      {error && <BackupMessage text={error} error />}
    </div>
  )
  const title = '导入本机资料'
  return (
    <SharedDialog title={title} className="local-data-dialog" onClose={close} canClose={() => !busy} scrollLayout={{label: '备份预览与导入方式', footer, footerClassName: 'local-data-footer'}}>
      {body}
    </SharedDialog>
  )
}
