import type {QueryClient} from '@tanstack/react-query'
import {installSafeAreaPlugins} from '../features/plugins/safeAreaRuntime'
import {installNormalRuntime, type RuntimeInstallOptions} from '../runtime/bootAssembly'

export function installMainWindowRuntime(client: QueryClient, options?: RuntimeInstallOptions) {
  // Keep the normal window's safe-area startup wiring anchored here while the
  // shared profile runner owns module order, fault isolation and teardown.
  const safeAreaPlugins = () => installSafeAreaPlugins()
  return installNormalRuntime(client, {
    ...options,
    installers: {
      safeAreaPlugins,
      ...options?.installers
    }
  })
}
