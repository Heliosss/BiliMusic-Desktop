import {useEffect} from 'react'
import {isAndroid, isIOS} from '../../services/platform'
import {controlMobileAudio} from './mobileAudio'

export const KEEP_AWAKE_STORAGE_KEY = 'player-keep-awake'
export const KEEP_AWAKE_EVENT = 'bilimusic-player-keep-awake'
export const keepAwakeSupported = isIOS || isAndroid

type KeepAwakePlaybackStatus = 'idle' | 'resolving' | 'buffering' | 'playing' | 'paused' | 'error'

/** Only an actively playing song holds the display awake on the fully opened lyrics/player page. */
export function lyricsKeepAwakeActive(open: boolean, status: KeepAwakePlaybackStatus) {
  return open && status === 'playing'
}

/** Keep the screen awake on the full player/lyrics surface while playing by default; users can opt out in settings. */
export function keepAwakePreference() {
  try {
    return localStorage.getItem(KEEP_AWAKE_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

export function setKeepAwakePreference(enabled: boolean) {
  try {
    localStorage.setItem(KEEP_AWAKE_STORAGE_KEY, String(enabled))
  } catch {
    /* Storage can be unavailable in private or test contexts. */
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(KEEP_AWAKE_EVENT))
}

export function useKeepScreenAwake(active: boolean) {
  useEffect(() => {
    if (!active || !keepAwakeSupported) return
    let requested = false
    let disposed = false
    const send = (enabled: boolean) => {
      requested = enabled
      void controlMobileAudio('keepAwake', enabled ? 1 : 0).catch(() => {
        if (!disposed && requested === enabled) requested = !enabled
      })
    }
    const apply = () => {
      if (disposed) return
      const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
      const next = keepAwakePreference() && visible
      if (next !== requested) send(next)
    }
    const release = () => {
      if (requested) send(false)
    }
    apply()
    window.addEventListener(KEEP_AWAKE_EVENT, apply)
    window.addEventListener('storage', apply)
    window.addEventListener('pagehide', release)
    window.addEventListener('pageshow', apply)
    document.addEventListener('visibilitychange', apply)
    return () => {
      disposed = true
      window.removeEventListener(KEEP_AWAKE_EVENT, apply)
      window.removeEventListener('storage', apply)
      window.removeEventListener('pagehide', release)
      window.removeEventListener('pageshow', apply)
      document.removeEventListener('visibilitychange', apply)
      if (requested) {
        requested = false
        void controlMobileAudio('keepAwake', 0).catch(() => undefined)
      }
    }
  }, [active])
}
