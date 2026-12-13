import {useEffect, useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import {accountEpoch} from '../services/accountScope'
import {commandErrorMessage} from '../services/desktopApi'
import {CollectionDialog} from './CollectionDialog'

export function ConfirmRemovalDialog({title, confirmLabel, onClose, onConfirm, children}: {readonly title: string; readonly confirmLabel: string; readonly onClose: () => void; readonly onConfirm: (isCurrent: () => boolean) => void | Promise<void>; readonly children: ReactNode}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const session = useRef(accountEpoch())
  const inFlight = useRef(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    window.addEventListener('bilimusic-account-changing', onClose)
    return () => window.removeEventListener('bilimusic-account-changing', onClose)
  }, [onClose])
  const canClose = () => !inFlight.current
  const confirm = async () => {
    const isCurrent = () => mounted.current && session.current === accountEpoch()
    if (inFlight.current || !isCurrent()) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      await onConfirm(isCurrent)
      if (isCurrent()) onClose()
    } catch (cause) {
      if (isCurrent()) setError(commandErrorMessage(cause))
    } finally {
      inFlight.current = false
      if (isCurrent()) setBusy(false)
    }
  }
  return (
    <CollectionDialog trusted title={title} mobileSheet canClose={canClose} onClose={onClose} className="confirm-removal-dialog">
      <p>{children}</p>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <footer>
        <button type="button" className="ui-btn ui-btn-secondary" data-dialog-autofocus disabled={busy} onClick={onClose}>
          取消
        </button>
        <button type="button" className="ui-btn ui-btn-danger" disabled={busy} onClick={() => void confirm()}>
          {busy ? '正在处理…' : confirmLabel}
        </button>
      </footer>
    </CollectionDialog>
  )
}
