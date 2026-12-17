import './shared/runtimeCompatibility'
import {retryOnceUnlessBiliPaused} from './services/biliRequestStatus'
import './styles/components/content-visibility.css'
import {FloatingLyricsUnlockWindow} from './features/lyrics/FloatingLyricsUnlockWindow'
import {FloatingLyricsWindow} from './features/lyrics/FloatingLyricsWindow'
import {installAuxiliaryIconTheme} from './services/extensionIconTheme'
import {installTextScale} from './services/textScale'
import {installListDivider} from './services/listDivider'
import {RecoveryShell} from './runtime/RecoveryShell'
import {fetchStartupBootStatus, isRecoveryRequested, resetExtensionThemeStorage, resolveBootMode} from './runtime/recovery'
import {StrictMode, useEffect} from 'react'
import {installStartupDiagnostics} from './services/diagnostics'
import {createRoot} from 'react-dom/client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {isAndroid, isIOS, isOHOS, isMobile} from './services/platform'
import {installOHOSWindowInsets} from './services/immersiveWindow'
import {installOverlayBack} from './shared/overlayStack'
import {installMobileKeyboard} from './shared/mobileKeyboard'
import {installMobileGestures} from './shared/mobileGestures'
import {TrayPlayer} from './features/player/TrayPlayer'
import {ViewportProvider} from './shared/ViewportProvider'
import './styles/global.css'
import './styles/theme.css'
import './styles/safe-area.css'
import './styles/mobile.css'
import './styles/immersive.css'
import './styles/comments.css'
import './features/video/video-description.css'

document.documentElement.dataset.platform = isOHOS ? 'ohos' : isIOS ? 'ios' : isAndroid ? 'android' : 'desktop'
document.documentElement.dataset.layout = isMobile ? 'mobile' : 'desktop'
installMobileGestures()
installListDivider()
installMobileKeyboard()
installOverlayBack()
const windowLayoutReady = isOHOS ? installOHOSWindowInsets() : undefined

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: retryOnceUnlessBiliPaused,
      refetchOnWindowFocus: false
    }
  }
})

const floatingMode = new URLSearchParams(location.search).get('window')
const floating = !isMobile && (floatingMode === 'lyrics' || floatingMode === 'lyrics-unlock')
const tray = !isMobile && floatingMode === 'tray'
if (tray) {
  document.documentElement.dataset.auxWindow = 'tray'
  document.getElementById('app-bootstrap')?.remove()
}
const diagnoseReady = !floating && !tray ? installStartupDiagnostics() : undefined
function DiagnosticBoot() {
  useEffect(() => {
    diagnoseReady?.()
  }, [])
  return null
}
const stopTextScale = installTextScale()
import.meta.hot?.dispose(stopTextScale)
let stopRuntime: (() => void) | undefined
let stopAuxiliaryIcons: (() => void) | undefined
import.meta.hot?.dispose(() => {
  stopAuxiliaryIcons?.()
  stopRuntime?.()
})

async function mount() {
  const auxiliaryWindow = floating || tray
  const status = auxiliaryWindow ? undefined : await fetchStartupBootStatus()
  const mode = resolveBootMode({search: location.search, auxiliaryWindow, status})
  if (mode === 'recovery' && status) {
    if (isRecoveryRequested(location.search)) resetExtensionThemeStorage()
    document.getElementById('app-bootstrap')?.remove()
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <RecoveryShell status={status} />
      </StrictMode>
    )
    return
  }
  stopAuxiliaryIcons = mode === 'background' ? installAuxiliaryIconTheme() : undefined
  const [{PageBackdrop}, {PageThemeBackdrop}, {SubtitleController}, {App}, {installMainWindowRuntime}, {installBackgroundRuntime}] = await Promise.all([
    import('./shared/MobilePage'),
    import('./features/plugins/ThemeBackdrop'),
    import('./features/lyrics/useBiliSubtitles'),
    import('./app/App'),
    import('./app/mainWindowRuntime'),
    import('./runtime/bootAssembly')
  ])
  stopRuntime = mode === 'background' ? installBackgroundRuntime(queryClient) : installMainWindowRuntime(queryClient)
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ViewportProvider>
        <QueryClientProvider client={queryClient}>
          {tray ? (
            <TrayPlayer />
          ) : floating ? (
            floatingMode === 'lyrics-unlock' ? (
              <FloatingLyricsUnlockWindow />
            ) : (
              <FloatingLyricsWindow />
            )
          ) : (
            <>
              <SubtitleController />
              <PageBackdrop.Provider value={<PageThemeBackdrop />}>
                <App />
              </PageBackdrop.Provider>
              <DiagnosticBoot />
            </>
          )}
        </QueryClientProvider>
      </ViewportProvider>
    </StrictMode>
  )
}

if (windowLayoutReady) void windowLayoutReady.then(() => void mount())
else void mount()

import './styles/collections.css'
import './shared/video-result.css'
import './styles/downloads.css'

import './styles/mobile-pages.css'

import './styles/media-features.css'

import './styles/queue.css'
import './styles/playlist-import.css'

import './styles/recommendations.css'
import './styles/mini-player.css'
import './styles/playback-cache.css'
import './styles/search-suggestions.css'
import './styles/editor-polish.css'

import './styles/list-toolbar.css'

import './styles/interaction-motion.css'
import './styles/tablet.css'
import './styles/controls.css'
import './features/chapters/chapters.css'
import './features/comments/chapterEditor.css'

import './features/settings/diagnostics.css'

// Reserve the desktop window controls' space after applying the page layouts.
import './styles/desktop-titlebar.css'
import './styles/extension-theme.css'
import './styles/theme-material.css'
import './styles/material-roles.css'

import './shared/viewport.css'
import './features/player/skins/player-skins.css'
