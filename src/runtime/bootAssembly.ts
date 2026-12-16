import type {QueryClient} from '@tanstack/react-query'
import {startAutomaticLyrics} from '../features/lyrics/automaticLyrics'
import {startFloatingLyrics} from '../features/lyrics/floatingLyricsRuntime'
import {startCreatorQueue} from '../features/player/creatorQueue'
import {startListeningStatistics} from '../features/player/listeningStatistics'
import {startPreloadingNextTrack} from '../features/player/preloadNextTrack'
import {installExtensionHost} from '../features/plugins/host'
import {installSafeAreaPlugins} from '../features/plugins/safeAreaRuntime'
import {startCloudSync} from '../features/sync/librarySync'
import {startFeedbackUpdateChecks} from '../services/feedbackUpdates'
import {startMusicLexiconChecks} from '../services/musicLexicon'
import {installPluginMaintenance} from '../services/pluginRegistry'
import {installAccountQueryScope} from '../services/queryKeys'
import {startUpdateChecks} from '../services/updates'
import {installLocalPlayback} from './localPlayback'
import type {BootFault, BootMode} from './recovery'

export type RuntimeModuleId = 'accountQueryScope' | 'localPlayback' | 'updates' | 'musicLexicon' | 'feedbackUpdates' | 'safeAreaPlugins' | 'pluginMaintenance' | 'extensionHost' | 'cloudSync' | 'automaticLyrics' | 'listeningStatistics' | 'preloadNextTrack' | 'creatorQueue' | 'floatingLyrics'

export const BOOT_PROFILES: Readonly<Record<BootMode, readonly RuntimeModuleId[]>> = Object.freeze({
  normal: Object.freeze<RuntimeModuleId[]>(['accountQueryScope', 'localPlayback', 'updates', 'musicLexicon', 'feedbackUpdates', 'safeAreaPlugins', 'pluginMaintenance', 'extensionHost', 'cloudSync', 'automaticLyrics', 'listeningStatistics', 'preloadNextTrack', 'creatorQueue', 'floatingLyrics']),
  'large-screen': Object.freeze<RuntimeModuleId[]>(['accountQueryScope', 'localPlayback', 'updates', 'musicLexicon', 'feedbackUpdates', 'safeAreaPlugins', 'pluginMaintenance', 'extensionHost', 'cloudSync', 'automaticLyrics', 'listeningStatistics', 'preloadNextTrack', 'creatorQueue', 'floatingLyrics']),
  background: Object.freeze<RuntimeModuleId[]>(['accountQueryScope']),
  recovery: Object.freeze<RuntimeModuleId[]>([])
})

const OPTIONAL_MODULES = new Set<RuntimeModuleId>(['updates', 'musicLexicon', 'feedbackUpdates', 'safeAreaPlugins', 'pluginMaintenance', 'extensionHost', 'cloudSync', 'automaticLyrics', 'listeningStatistics', 'preloadNextTrack', 'creatorQueue', 'floatingLyrics'])

export type RuntimeInstallers = Record<RuntimeModuleId, (client: QueryClient) => (() => void) | void>

const defaultInstallers: RuntimeInstallers = {
  accountQueryScope: client => installAccountQueryScope(client),
  localPlayback: client => installLocalPlayback(client),
  updates: () => startUpdateChecks(),
  musicLexicon: () => startMusicLexiconChecks(),
  feedbackUpdates: () => startFeedbackUpdateChecks(),
  safeAreaPlugins: () => installSafeAreaPlugins(),
  pluginMaintenance: () => installPluginMaintenance(),
  extensionHost: () => installExtensionHost(),
  cloudSync: client => startCloudSync(client),
  automaticLyrics: () => startAutomaticLyrics(),
  listeningStatistics: () => startListeningStatistics(),
  preloadNextTrack: () => startPreloadingNextTrack(),
  creatorQueue: () => startCreatorQueue(),
  floatingLyrics: () => startFloatingLyrics()
}

export type RuntimeInstallOptions = {
  installers?: Partial<RuntimeInstallers>
  onFault?: (fault: BootFault) => void
}

export type RuntimeStop = (() => void) & {readonly faults: readonly BootFault[]}

export type InstalledRuntime = {
  mode: BootMode
  modules: readonly RuntimeModuleId[]
  faults: readonly BootFault[]
  stop: RuntimeStop
}

function faultFor(module: RuntimeModuleId, cause: unknown): BootFault {
  return {module, message: cause instanceof Error ? cause.message : String(cause)}
}

export function installRuntimeProfile(mode: BootMode, client: QueryClient, options: RuntimeInstallOptions = {}): InstalledRuntime {
  const modules = BOOT_PROFILES[mode]
  const installers: RuntimeInstallers = {...defaultInstallers, ...options.installers}
  const stoppers: (() => void)[] = []
  const faults: BootFault[] = []

  const recordFault = (fault: BootFault) => {
    faults.push(fault)
    try {
      options.onFault?.(fault)
    } catch {
      // A fault reporter must not interrupt startup or rollback.
    }
  }
  const releaseAll = () => {
    while (stoppers.length) {
      try {
        stoppers.pop()?.()
      } catch {
        // Teardown errors must not block releasing remaining scopes.
      }
    }
  }

  for (const id of modules) {
    try {
      const cleanup = installers[id](client)
      if (typeof cleanup === 'function') stoppers.push(cleanup)
    } catch (cause) {
      recordFault(faultFor(id, cause))
      if (!OPTIONAL_MODULES.has(id)) {
        releaseAll()
        throw cause
      }
    }
  }

  let stopped = false
  const stop = (() => {
    if (stopped) return
    stopped = true
    releaseAll()
  }) as RuntimeStop
  Object.defineProperty(stop, 'faults', {value: faults})
  return {mode, modules, faults, stop}
}

export function installNormalRuntime(client: QueryClient, options?: RuntimeInstallOptions) {
  return installRuntimeProfile('normal', client, options).stop
}

export function installLargeScreenRuntime(client: QueryClient, options?: RuntimeInstallOptions) {
  return installRuntimeProfile('large-screen', client, options).stop
}

export function installBackgroundRuntime(client: QueryClient, options?: RuntimeInstallOptions) {
  return installRuntimeProfile('background', client, options).stop
}
