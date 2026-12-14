import assert from 'node:assert/strict'
import test from 'node:test'
import {createSdk} from '../packages/plugin-sdk/sdk.mjs'
import {loadComponent} from './helpers/component-bundle.mjs'

const grant = {name: 'mcp.serve'}
const manifest = {id: 'test.tools', version: '1.0.0', permissions: [grant]}
const descriptor = {name: 'test.tools.search', description: '搜索曲库', inputSchema: {type: 'object'}, risk: 'read', confirm: 'never'}
const noop = () => {}

// Drive the real host through the same request and completion events as a
// plugin worker, so the SDK request and the host validation run together.
async function fixture(t) {
  const listeners = new Map()
  const replies = new Map()
  const operations = []
  let serial = 0
  const store = {getState: () => ({}), subscribe: () => noop}
  async function invoke(name, args) {
    switch (name) {
      case 'extension_active':
        return []
      case 'extension_stop_all':
        return
      case 'extension_complete': {
        const reply = replies.get(args.request)
        replies.delete(args.request)
        if (args.error) reply.reject(args.error)
        else reply.resolve(args.result)
        return
      }
      case 'plugin_tool': {
        operations.push(args.operation)
        return args.operation.kind === 'register' ? {name: args.operation.descriptor.name} : null
      }
      default:
        throw new Error(name)
    }
  }
  const host = await loadComponent('src/features/plugins/host.ts', {
    '@tauri-apps/api/core': {invoke},
    '@tauri-apps/api/event': {
      listen: async (name, callback) => {
        listeners.set(name, callback)
        return noop
      }
    },
    '@tauri-apps/plugin-dialog': {},
    '../../services/accountScope': {accountEpoch: () => 0},
    '../../services/desktopApi': {inDesktopShell: true},
    '../../services/pluginPrivateStorage': {},
    '../../services/recommendations': {},
    '../../services/platform': {},
    '../../services/pluginRegistry': {usePluginStore: store, pluginCapability: () => ({available: true})},
    '../../services/extensionIconTheme': {createExtensionIconTheme: () => ({refresh: noop}), useExtensionIconTheme: store},
    '../../services/systemNotifications': {},
    '../player/playerStore': {usePlayerStore: store},
    './entryHandlers': {entryHandlers: () => ({})},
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
  t.after(() => {
    stop()
    delete globalThis.window
    delete globalThis.document
  })
  function call(method, args) {
    const request = String(++serial)
    const reply = Promise.withResolvers()
    replies.set(request, reply)
    listeners.get('bilimusic-extension-request')({payload: {request, instance: 'one', method, args, manifest, grants: [grant], context: {}}})
    return reply.promise
  }
  return {call, operations}
}

test('the tool request the SDK emits reaches the host and registers', async t => {
  const {call, operations} = await fixture(t)
  const {sdk, dispose} = createSdk({request: (method, args) => call(method, args)})
  t.after(dispose)

  assert.deepEqual(await sdk.mcp.registerTool(descriptor, () => null), {name: 'test.tools.search'})
  assert.deepEqual(operations, [{kind: 'register', descriptor}])
  await sdk.mcp.unregisterTool('test.tools.search')
  assert.deepEqual(operations.at(-1), {kind: 'unregister', name: 'test.tools.search'})
})

test('the host still rejects a descriptor that does not match the request shape', async t => {
  const {call} = await fixture(t)
  await assert.rejects(call('mcp.registerTool', [{...descriptor, name: 'Test.Tools'}]), {code: 'invalid_argument'})
})

test('the plugin-facing call still requires the handler', async t => {
  const {call} = await fixture(t)
  const {sdk} = createSdk({request: (method, args) => call(method, args)})
  assert.throws(() => sdk.mcp.registerTool(descriptor), {code: 'invalid_argument'})
})
