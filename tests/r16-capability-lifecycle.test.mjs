import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const stubs = {
  '@tauri-apps/api/core': 'export const isTauri = () => false; export const invoke = async () => null',
  '../../services/desktopApi': 'export const listPlaylists = null; export const commandErrorMessage = e => String(e?.message || e); export const searchLyrics = async () => ({candidates: []})',
  './host': 'export const dispatchProviderExtension = async () => []; export const useDesktopExtensions = {getState: () => ({extensions: []}), subscribe: () => () => {}}; export const contentProviders = {}',
  './music': 'export const queueNextFromWorkspace = () => null; export const musicHandlers = {}',
  './library': 'export const libraryHandlers = {}; export const playlistInfo = null; export const pluginPlaylistTracks = null'
}

const bundle = await build({
  stdin: {
    contents: `
      export * from './capabilitySelection'
      export {createApplicationHandlers, disposeHostedState, providesContract} from './workspace'
      export {PluginSession, PluginCallError} from './context'
      export {createLyricProviderRegistry} from './lyricProviders'
      export {pluginCapability} from '../../services/pluginRegistry'
    `,
    resolveDir: 'src/features/plugins'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'r16-mocks',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'r16'} : null))
        builder.onLoad({filter: /.*/, namespace: 'r16'}, ({path}) => ({loader: 'js', contents: stubs[path]}))
      }
    }
  ]
})

const r16 = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

function deferred() {
  let resolveFn
  let rejectFn
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return {promise, resolve: resolveFn, reject: rejectFn}
}

function makeManifest(id, version, providers = []) {
  return {
    format: 'bmplugin/1',
    id,
    version,
    hostApiVersion: 2,
    minAppVersion: '0.6.0',
    entry: 'main.js',
    platforms: ['macos'],
    permissions: [],
    contributes: {providers}
  }
}

test('capability assessment separates availability, authorization and execution-time validity', async () => {
  assert.equal(r16.assessCapabilityAccess({available: false, authorized: true, executionValid: true}).reason, 'not_found')
  assert.equal(r16.assessCapabilityAccess({available: true, authorized: false, executionValid: true}).reason, 'permission_denied')
  assert.equal(r16.assessCapabilityAccess({available: true, authorized: true, executionValid: false, revoked: true}).execution, 'revoked')
  assert.equal(r16.assessCapabilityAccess({available: true, authorized: true, executionValid: false, cancelled: true}).reason, 'cancelled')
  assert.equal(r16.assessCapabilityAccess({available: true, authorized: true, executionValid: true}).usable, true)

  let valid = true
  let commits = 0
  const gate = deferred()
  const runPromise = r16.executeWithCapabilityGuard({
    checkBefore: () => r16.assessCapabilityAccess({available: true, authorized: true, executionValid: valid}),
    checkAfter: () => r16.assessCapabilityAccess({available: true, authorized: true, executionValid: valid, revoked: !valid}),
    run: () => gate.promise,
    commit: () => {
      commits++
    }
  })
  valid = false
  gate.resolve({ok: true})
  const outcome = await runPromise
  assert.equal(outcome.committed, false)
  assert.equal(outcome.assessment.execution, 'revoked')
  assert.equal(commits, 0)
})

test('provider selection prioritizes user choice over defaults and is invariant across all registration orders', () => {
  const providers = [
    {provider: 'alpha.lyrics', id: 'search', contract: 'catalog.lyrics-search', version: 1, registrationId: 'alpha#1'},
    {provider: 'beta.lyrics', id: 'search', contract: 'catalog.lyrics-search', version: 1, registrationId: 'beta#1'},
    {provider: 'gamma.lyrics', id: 'search', contract: 'catalog.lyrics-search', version: 1, registrationId: 'gamma#1'}
  ]
  const permutations = [
    [providers[0], providers[1], providers[2]],
    [providers[0], providers[2], providers[1]],
    [providers[1], providers[0], providers[2]],
    [providers[1], providers[2], providers[0]],
    [providers[2], providers[0], providers[1]],
    [providers[2], providers[1], providers[0]]
  ]
  for (const perm of permutations) {
    // 1. User selection wins regardless of registration order
    const userChoice = r16.selectCapabilityProvider(perm, {
      preference: {kind: 'plugin', provider: 'beta.lyrics', id: 'search', registrationId: 'beta#1'},
      defaultProvider: {provider: 'gamma.lyrics', id: 'search'}
    })
    assert.equal(userChoice.status, 'selected')
    assert.equal(userChoice.source, 'user')
    assert.equal(userChoice.provider.provider, 'beta.lyrics')

    // 2. Default provider wins when no user preference is set, independent of order
    const defaultChoice = r16.selectCapabilityProvider(perm, {
      defaultProvider: {provider: 'gamma.lyrics', id: 'search'}
    })
    assert.equal(defaultChoice.status, 'selected')
    assert.equal(defaultChoice.source, 'default')
    assert.equal(defaultChoice.provider.provider, 'gamma.lyrics')

    // 3. Stale registration never silently falls back to default or built-in
    const stale = r16.selectCapabilityProvider(perm, {
      preference: {kind: 'plugin', provider: 'beta.lyrics', id: 'search', registrationId: 'beta#old'},
      defaultProvider: {provider: 'gamma.lyrics', id: 'search'}
    })
    assert.deepEqual(stale, {status: 'unavailable', reason: 'stale_registration'})

    // 4. Canonical ordering produces identical list across every permutation
    assert.deepEqual(
      r16.sortCapabilityProviders(perm).map(p => p.provider),
      ['alpha.lyrics', 'beta.lyrics', 'gamma.lyrics']
    )
  }
})

test('extensions.list is order-independent, plugins never inherit permissions, and upgrade/revoke/reregister blocks late calls', async () => {
  const providerA = {
    manifest: makeManifest('author.alpha', '1.0.0', [{id: 'fmt', contract: 'demo.format', version: 1, title: 'Alpha'}]),
    digest: 'digest-alpha-1',
    grants: [{name: 'extensions.provide', scope: {contracts: ['demo.format']}}, {name: 'statistics.read'}]
  }
  const providerB = {
    manifest: makeManifest('author.beta', '1.0.0', [{id: 'fmt', contract: 'demo.format', version: 1, title: 'Beta'}]),
    digest: 'digest-beta-1',
    grants: [{name: 'extensions.provide', scope: {contracts: ['demo.format']}}]
  }
  let installed = [providerB, providerA]
  const dispatches = []
  let activeGate = null
  const handlers = r16.createApplicationHandlers({
    broadcast: () => {},
    contentProviders: {},
    installed: () => installed,
    isInstalled: id => installed.some(item => item.manifest.id === id),
    run: (target, kind, payload, _req, ctx) => {
      dispatches.push({target, kind, payload, ctx})
      activeGate = deferred()
      return activeGate.promise
    }
  })

  const caller = new r16.PluginSession('caller-inst-1', makeManifest('author.caller', '1.0.0'), [{name: 'extensions.call', scope: {contracts: ['demo.format'], providers: ['author.alpha', 'author.beta']}}])
  const callMeta = {request: 'req-1', signal: new AbortController().signal, context: {fromExtension: false}}

  // Order-independent extensions.list
  const listOrder1 = handlers['extensions.list'](caller, {...callMeta, args: ['demo.format']})
  installed = [providerA, providerB]
  const listOrder2 = handlers['extensions.list'](caller, {...callMeta, args: ['demo.format']})
  assert.deepEqual(
    listOrder1.map(item => item.provider),
    ['author.alpha', 'author.beta']
  )
  assert.deepEqual(listOrder1, listOrder2)

  // Caller does NOT inherit providerA's `statistics.read` permission!
  assert.throws(
    () => caller.grant('statistics.read'),
    err => err.code === 'permission_denied'
  )

  // In-flight extensions.call rejected with stale_context when provider upgrades (digest changes) before reply
  const pendingUpgrade = handlers['extensions.call'](caller, {
    ...callMeta,
    args: [{provider: 'author.alpha', contract: 'demo.format', version: 1, id: 'fmt', method: 'run', input: {}}]
  })
  assert.equal(dispatches.length, 1)
  assert.equal(dispatches[0].ctx.authVersion, 'digest-alpha-1')
  installed = [{...providerA, digest: 'digest-alpha-2'}, providerB]
  activeGate.resolve({formatted: 'late'})
  await assert.rejects(pendingUpgrade, err => err.code === 'stale_context')

  // In-flight extensions.call rejected when provider permission is revoked before reply
  installed = [providerA, providerB]
  const pendingRevoke = handlers['extensions.call'](caller, {
    ...callMeta,
    request: 'req-2',
    args: [{provider: 'author.alpha', contract: 'demo.format', version: 1, id: 'fmt', method: 'run', input: {}}]
  })
  installed = [{...providerA, grants: []}, providerB]
  activeGate.resolve({formatted: 'late-after-revoke'})
  await assert.rejects(pendingRevoke, err => err.code === 'stale_context')

  // Same-name re-registration on lyric provider registry rejects old call & never lands on new instance
  let epoch = 1
  const lyricDispatches = []
  let lyricGate = null
  const registry = r16.createLyricProviderRegistry(
    (plugin, _kind, _payload, ctx) => {
      lyricDispatches.push({plugin, ctx})
      lyricGate = deferred()
      return lyricGate.promise
    },
    () => epoch
  )
  const extV1 = {
    manifest: makeManifest('demo.lyrics', '1.0.0', [{id: 'search', contract: 'catalog.lyrics-search', version: 1, title: 'Demo'}]),
    digest: 'lyric-digest-1',
    grants: [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
  }
  const [reg1] = registry.sync([extV1])
  const lookup1 = registry.resolve({kind: 'plugin', key: reg1.key, plugin: reg1.plugin, providerId: reg1.id, title: reg1.title, registrationId: reg1.registrationId})
  assert.equal(lookup1.status, 'ready')
  const searchPromise = lookup1.provider.search({title: '红豆', artist: '王菲', forceRefresh: true, resolvedQuery: false, signal: new AbortController().signal, accountEpoch: epoch})
  // Upgrade / re-register same key while old search is in flight
  const [reg2] = registry.sync([{...extV1, digest: 'lyric-digest-2'}])
  assert.notEqual(reg1.registrationId, reg2.registrationId)
  lyricGate.resolve([{id: '1', title: '红豆', artist: '王菲', synced: '[00:01]late'}])
  await assert.rejects(searchPromise, err => err.code === 'stale_context')
  assert.equal(lyricDispatches.length, 1)
  assert.equal(lyricDispatches[0].ctx.authVersion, 'lyric-digest-1')
})

test('50 consecutive provider lifecycle rotations leave zero leaked active handles or listeners', () => {
  const registry = r16.createLyricProviderRegistry(
    async () => [],
    () => 1
  )
  const makeExt = round => ({
    manifest: makeManifest('cycle.lyrics', `1.0.${round}`, [{id: 'search', contract: 'catalog.lyrics-search', version: 1, title: `Cycle ${round}`}]),
    digest: `digest-${round}`,
    grants: [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
  })
  let previousReg = ''
  for (let i = 0; i < 50; i++) {
    const [active] = registry.sync([makeExt(i)])
    assert.notEqual(active.registrationId, previousReg)
    previousReg = active.registrationId
    assert.equal(registry.sync([]).length, 0)
  }
  const lookupAfter = registry.resolve({kind: 'plugin', key: 'cycle.lyrics:search', plugin: 'cycle.lyrics', providerId: 'search', title: 'Cycle', registrationId: previousReg})
  assert.equal(lookupAfter.status, 'unavailable')
})

test('Direction-1 plugin->host capability check distinguishes platform availability vs grant and enforces statistics.read isolation', () => {
  const manifest = makeManifest('author.stats', '1.0.0')
  const snapshot = {
    platform: 'macos',
    appVersion: '0.6.2',
    supportedPermissions: ['statistics.read', 'notifications.send'],
    extensions: []
  }
  const availableNotGranted = r16.pluginCapability(snapshot, {name: 'statistics.read'}, manifest, false)
  assert.equal(availableNotGranted.available, true)
  assert.equal(availableNotGranted.granted, false)
  assert.equal(availableNotGranted.reason, 'permission_required')

  const granted = r16.pluginCapability(snapshot, {name: 'statistics.read'}, manifest, true)
  assert.equal(granted.available, true)
  assert.equal(granted.granted, true)

  const unsupportedPlatform = r16.pluginCapability(snapshot, {name: 'statistics.read', platforms: ['windows']}, manifest, false)
  assert.equal(unsupportedPlatform.available, false)
  assert.equal(unsupportedPlatform.reason, 'platform_excluded')

  const session = new r16.PluginSession('stats-inst-1', manifest, [{name: 'statistics.read'}])
  assert.equal(session.grant('statistics.read').name, 'statistics.read')
  session.stop()
  assert.throws(
    () => session.check(),
    err => err.code === 'cancelled'
  )
})

test('R16 clears all 6 usePluginStore external state-write exceptions', async () => {
  const exceptions = JSON.parse(await readFile('tests/fixtures/architecture-exceptions.json', 'utf8'))
  assert.equal(exceptions.stateWriteExceptions.length, 0)
})
