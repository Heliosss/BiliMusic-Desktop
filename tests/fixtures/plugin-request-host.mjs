import {loadComponent} from '../helpers/component-bundle.mjs'

// Keep production request validation, session lifetime, and extension_complete.
export async function installTestHost(t, {invoke, listeners, epoch = () => 0, handlers = {}}) {
  const noop = () => {}
  const store = {getState: () => ({}), subscribe: () => noop}
  const host = await loadComponent('src/features/plugins/host.ts', {
    '@tauri-apps/api/core': {invoke},
    '@tauri-apps/api/event': {
      listen: async (name, callback) => {
        listeners.set(name, callback)
        return noop
      }
    },
    '@tauri-apps/plugin-dialog': {},
    '../../services/accountScope': {accountEpoch: epoch},
    '../../services/desktopApi': {inDesktopShell: true},
    '../../services/pluginPrivateStorage': {},
    '../../services/recommendations': {},
    '../../services/platform': {},
    '../../services/pluginRegistry': {usePluginStore: store, pluginCapability: () => ({available: true})},
    '../../services/extensionIconTheme': {createExtensionIconTheme: () => ({refresh: noop}), useExtensionIconTheme: store},
    '../../services/systemNotifications': {},
    '../player/playerStore': {usePlayerStore: store},
    './entryHandlers': {entryHandlers: () => handlers},
    './contentProviders': {createContentRegistry: () => ({clear: noop, reconcile: noop})},
    './music': {},
    './library': {},
    './notifications': {},
    './theme': {},
    './selection': {},
    './appearanceRuntime': {installExtensionAppearance: () => ({stop: noop, refresh: noop})},
    './downloadEvents': {installDownloadEvents: () => ({stop: noop, refresh: noop})},
    './embeddedView': {dismissEmbeddedView: noop, forgetEmbeddedView: noop},
    './workspace': {createApplicationHandlers: () => ({}), suspendScheduledTasks: noop, disposeHostedState: noop, reconcileScheduledTasks: noop}
  })
  globalThis.window = new EventTarget()
  globalThis.document = new EventTarget()
  const stop = host.installExtensionHost()
  const close = () => {
    stop()
    delete globalThis.window
    delete globalThis.document
  }
  t?.after(close)
  return close
}
