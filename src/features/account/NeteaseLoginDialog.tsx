import {useEffect, useRef, useState} from 'react'
import {LoaderCircle, LogIn, RefreshCw, ShieldCheck, X} from '../../shared/icons'
import {QRCodeSVG} from 'qrcode.react'
import {isNeteaseLoginCancelled, qrLoginFailureState, type RecommendationSource} from '../../domain/recommendation'
import {isMobile} from '../../services/platform'
import {cancelNeteaseQr, cancelNeteaseWebLogin, generateNeteaseQr, pollNeteaseQr, webLoginNetease, type NeteaseQrGenerate} from '../../services/recommendations'
import {commandErrorMessage} from '../../services/userErrors'
import {CollectionDialog} from '../../shared/CollectionDialog'

type Props = {
  readonly onAuthorized: (source: RecommendationSource) => void
  readonly onClose: () => void
  readonly stacked?: boolean
}

export function NeteaseLoginDialog({onAuthorized, onClose, stacked = false}: Props) {
  return (
    <CollectionDialog trusted title="添加网易云音乐推荐源" mobileSheet stacked={stacked} className="recommendation-dialog" onClose={onClose}>
      <NeteaseLogin onAuthorized={onAuthorized} onCancel={onClose} />
    </CollectionDialog>
  )
}

function NeteaseLogin({onAuthorized, onCancel}: {readonly onAuthorized: (source: RecommendationSource) => void; readonly onCancel: () => void}) {
  const [mode, setMode] = useState<'qr' | 'web'>(isMobile ? 'qr' : 'web')
  const [accepted, setAccepted] = useState(false)
  const [state, setState] = useState<'idle' | 'opening' | 'waiting' | 'error'>('idle')
  const [status, setStatus] = useState('')
  const alive = useRef(true)
  const pending = useRef(false)

  useEffect(() => {
    // StrictMode mounts, unmounts and remounts in development; restore the
    // flag so a successful login after the remount is still delivered.
    alive.current = true
    return () => {
      alive.current = false
      // Closing the dialog must not leave a login window waiting in the
      // background with a live session.
      if (pending.current) void cancelNeteaseWebLogin().catch(() => {})
    }
  }, [])

  const begin = async () => {
    // A double click must not send a second command that would answer
    // `netease_login_in_progress` and clear `pending` for the first attempt.
    if (pending.current || !accepted) return
    setMode('web')
    setState('opening')
    setStatus('正在打开网易云登录页…')
    pending.current = true
    // The command resolves only after login, so switch the copy once the
    // window has had time to appear instead of leaving it on "opening".
    const opened = window.setTimeout(() => {
      if (!alive.current || !pending.current) return
      setState('waiting')
      setStatus('请在网易云登录页完成登录')
    }, 1200)
    try {
      const source = await webLoginNetease(true)
      pending.current = false
      if (!alive.current) return
      onAuthorized(source)
    } catch (cause) {
      pending.current = false
      if (!alive.current) return
      if (isNeteaseLoginCancelled(cause)) {
        setState('idle')
        setStatus('已取消登录')
        return
      }
      setState('error')
      setStatus(commandErrorMessage(cause))
    } finally {
      window.clearTimeout(opened)
    }
  }

  const useQr = () => {
    setStatus('')
    setState('idle')
    setMode('qr')
  }

  if (mode === 'qr') {
    return <NeteaseQrLogin accepted={accepted} onAccept={setAccepted} onUseWeb={() => setMode('web')} onVerify={() => void begin()} onAuthorized={onAuthorized} onCancel={onCancel} />
  }

  if (state === 'idle') {
    return (
      <div className="recommendation-qr">
        <div className="recommendation-qr-intro">
          <span className="eyebrow coral">NETEASE CLOUD MUSIC</span>
          <h4>在应用内登录网易云音乐</h4>
          <p>在网易云官方页面登录，按页面提示完成验证后会自动返回。</p>
        </div>
        <div className="recommendation-terms">
          <p>
            <strong>请先确认风险</strong>
          </p>
          <ul>
            <li>每日推荐使用网易云非官方接口，可能不符合其服务条款。</li>
            <li>第三方登录与高频请求在极端情况下可能导致账号被限制。</li>
            <li>登录状态保存在本机，用于读取每日推荐。</li>
          </ul>
          <label>
            <input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />
            <span>我已了解上述风险，并愿意继续使用自己的网易云账号登录</span>
          </label>
        </div>
        {status && (
          <p className="recommendation-qr-status" role="status">
            {status}
          </p>
        )}
        {isMobile && (
          <button type="button" className="recommendation-switch-login" onClick={useQr}>
            改用扫码登录
          </button>
        )}
        <div className="recommendation-dialog-footer">
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="button" className="recommendation-primary" disabled={!accepted} onClick={() => void begin()}>
            同意并打开登录页
          </button>
        </div>
      </div>
    )
  }

  if (state === 'error') {
    return (
      <div className="recommendation-qr">
        <div className="recommendation-qr-frame" data-state="error">
          <span className="recommendation-qr-placeholder">
            <X size={26} />
          </span>
        </div>
        <p className="recommendation-qr-status" data-state="error" role="alert">
          {status}
        </p>
        {isMobile && (
          <button type="button" className="recommendation-switch-login" onClick={useQr}>
            改用扫码登录
          </button>
        )}
        <div className="recommendation-dialog-footer">
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="button" className="recommendation-primary" onClick={() => void begin()}>
            <RefreshCw size={15} />
            重试
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="recommendation-qr">
      <div className="recommendation-qr-frame" data-state={state === 'opening' ? 'loading' : 'waiting'}>
        <span className="recommendation-qr-placeholder">
          <LoaderCircle size={26} className="spin" />
        </span>
      </div>
      <p className="recommendation-qr-status" data-state={state} role="status">
        {status}
      </p>
      <div className="recommendation-dialog-footer">
        <button type="button" onClick={onCancel}>
          取消登录
        </button>
      </div>
    </div>
  )
}

function NeteaseQrLogin({
  accepted,
  onAccept,
  onUseWeb,
  onVerify,
  onAuthorized,
  onCancel
}: {
  readonly accepted: boolean
  readonly onAccept: (accepted: boolean) => void
  readonly onUseWeb: () => void
  readonly onVerify: () => void
  readonly onAuthorized: (source: RecommendationSource) => void
  readonly onCancel: () => void
}) {
  const [started, setStarted] = useState(false)
  const [qr, setQr] = useState<NeteaseQrGenerate>()
  const [state, setState] = useState<'idle' | 'loading' | 'waiting' | 'scanned' | 'retrying' | 'expired' | 'error' | 'verify'>('idle')
  const [status, setStatus] = useState('')
  const [nonce, setNonce] = useState(0)
  const authorized = useRef(false)
  const authorizedHandler = useRef(onAuthorized)
  authorizedHandler.current = onAuthorized

  useEffect(() => {
    if (!started) return
    let cancelled = false
    let timer = 0
    let attemptId: string | undefined
    setQr(undefined)
    setState('loading')
    setStatus('正在生成二维码…')
    authorized.current = false
    const fail = (cause: unknown, polling = false) => {
      const next = qrLoginFailureState(cause, polling)
      setState(next)
      setStatus(commandErrorMessage(cause))
      return next
    }
    const begin = async () => {
      try {
        const generated = await generateNeteaseQr(true)
        if (cancelled) {
          void cancelNeteaseQr(generated.attemptId)
          return
        }
        attemptId = generated.attemptId
        setQr(generated)
        setState('waiting')
        setStatus('请使用网易云音乐 App 扫码')
        const poll = async () => {
          try {
            const result = await pollNeteaseQr(generated.attemptId, true)
            if (cancelled) return
            if (result.status === 'authorized' && result.source) {
              authorized.current = true
              setState('waiting')
              setStatus('登录成功')
              authorizedHandler.current(result.source)
              return
            }
            if (result.status === 'expired') {
              setState('expired')
              setStatus('二维码已过期，请重新生成')
              return
            }
            setState(result.status === 'scanned' ? 'scanned' : 'waiting')
            setStatus(result.status === 'scanned' ? '已扫码，请在手机上确认' : '等待扫码')
            timer = window.setTimeout(poll, 1800)
          } catch (cause) {
            if (cancelled) return
            // Terminal failures (unknown attempt, account-safety gate) end the
            // attempt; transient ones keep polling and the QR stays valid.
            if (fail(cause, true) === 'retrying') timer = window.setTimeout(poll, 3000)
          }
        }
        timer = window.setTimeout(poll, 1000)
      } catch (cause) {
        if (cancelled) return
        fail(cause)
      }
    }
    void begin()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (attemptId && !authorized.current) void cancelNeteaseQr(attemptId)
    }
  }, [started, nonce])

  if (!started) {
    return (
      <div className="recommendation-qr">
        <div className="recommendation-qr-intro">
          <span className="eyebrow coral">NETEASE CLOUD MUSIC</span>
          <h4>用网易云音乐扫码登录</h4>
          <p>网易云音乐每天 6:00（北京时间）更新「每日推荐」；扫码登录后只读取这份歌单，播放仍然通过 B 站完成，不会播放或下载网易云音频。</p>
        </div>
        <div className="recommendation-terms">
          <p>
            <strong>请先确认风险</strong>
          </p>
          <ul>
            <li>每日推荐使用网易云非官方接口，可能不符合其服务条款。</li>
            <li>第三方登录与高频请求在极端情况下可能导致账号被限制。</li>
            <li>登录凭据（MUSIC_U）仅保存在本机设备数据库，不会上传或同步。</li>
          </ul>
          <label>
            <input type="checkbox" checked={accepted} onChange={event => onAccept(event.target.checked)} />
            <span>我已了解上述风险，并愿意继续使用自己的网易云账号登录</span>
          </label>
        </div>
        <button type="button" className="recommendation-switch-login" onClick={onUseWeb}>
          使用网页登录
        </button>
        <div className="recommendation-dialog-footer">
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="button" className="recommendation-primary" disabled={!accepted} onClick={() => setStarted(true)}>
            同意并生成二维码
          </button>
        </div>
      </div>
    )
  }

  if (state === 'verify') {
    return (
      <div className="recommendation-qr recommendation-verification">
        <div className="recommendation-verification-notice" role="status">
          <ShieldCheck size={21} aria-hidden />
          <strong>请在网易云完成安全验证</strong>
        </div>
        <div className="recommendation-dialog-footer">
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="button" className="recommendation-primary" onClick={onVerify}>
            <LogIn size={15} />
            前往网易云验证
          </button>
        </div>
      </div>
    )
  }

  if (state === 'error') {
    return (
      <div className="recommendation-qr recommendation-verification">
        <div className="recommendation-verification-notice" data-state="error" role="alert">
          <X size={21} aria-hidden />
          <strong>{status}</strong>
        </div>
        <div className="recommendation-dialog-footer">
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="button" onClick={() => setNonce(value => value + 1)}>
            <RefreshCw size={15} />
            重新生成
          </button>
          <button type="button" className="recommendation-primary" onClick={onVerify}>
            <LogIn size={15} />
            使用网页登录
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="recommendation-qr">
      <div className="recommendation-qr-frame" data-state={state}>
        {qr ? (
          <QRCodeSVG value={qr.qrUrl} size={196} level="M" marginSize={2} role="img" aria-label="网易云音乐登录二维码" />
        ) : (
          <span className="recommendation-qr-placeholder">
            <LoaderCircle size={26} className="spin" />
          </span>
        )}
        {state === 'expired' && (
          <div className="recommendation-qr-overlay">
            <button type="button" className="recommendation-primary" onClick={() => setNonce(value => value + 1)}>
              <RefreshCw size={15} />
              刷新二维码
            </button>
          </div>
        )}
      </div>
      <p className="recommendation-qr-status" data-state={state} role="status">
        {status || '正在生成二维码…'}
      </p>
      {state !== 'expired' && <small className="recommendation-qr-tip">在网易云音乐 App 中打开「扫一扫」，扫码后在手机上确认登录。</small>}
      <div className="recommendation-dialog-footer">
        <button type="button" onClick={onCancel}>
          取消
        </button>
        <button type="button" onClick={state === 'expired' ? onVerify : onUseWeb}>
          使用网页登录
        </button>
      </div>
    </div>
  )
}
