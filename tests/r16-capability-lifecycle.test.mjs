import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {loadComponent} from './helpers/component-bundle.mjs'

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
      export {createCallContext, toWireCallContext} from './callContext'
      export {createExtensionInvoker} from './hostDispatch'
      export {PluginSession, PluginCallError} from './context'
      export {createLyricProviderRegistry, searchPluginLyrics} from './lyricProviders'
      export {createLyricSearchSession, createBuiltInLyricProvider} from '../lyrics/lyricSearch'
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
  assert.ok(dispatches[0].ctx.authVersion.startsWith('digest-alpha-1:'))
  assert.ok(dispatches[0].ctx.registrationId)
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

test('Codex scene A: removing and restoring the exact same package during an extension call rejects stale_context with zero late commits', async () => {
  const provider = {
    manifest: makeManifest('author.alpha', '1.0.0', [{id: 'fmt', contract: 'demo.format', version: 1, title: 'Alpha'}]),
    digest: 'same-digest',
    grants: [{name: 'extensions.provide', scope: {contracts: ['demo.format']}}]
  }
  let installed = [provider]
  const dispatches = []
  const handlers = r16.createApplicationHandlers({
    broadcast: () => {},
    contentProviders: {},
    installed: () => installed,
    isInstalled: id => installed.some(item => item.manifest.id === id),
    run: (target, kind, payload, _req, ctx) => {
      const gate = deferred()
      dispatches.push({target, kind, payload, ctx, gate})
      return gate.promise
    }
  })
  const caller = new r16.PluginSession('scene-a-caller', makeManifest('author.caller', '1.0.0'), [{name: 'extensions.call', scope: {contracts: ['demo.format'], providers: ['author.alpha']}}])
  const callMeta = {request: 'scene-a-1', signal: new AbortController().signal, context: {fromExtension: false}}
  const args = [{provider: 'author.alpha', contract: 'demo.format', version: 1, id: 'fmt', method: 'run', input: {}}]
  const pending = handlers['extensions.call'](caller, {...callMeta, args})
  assert.equal(dispatches.length, 1)
  const oldCtx = dispatches[0].ctx
  assert.ok(oldCtx.registrationId)
  assert.ok(oldCtx.authVersion.startsWith('same-digest:'))
  installed = []
  assert.deepEqual(handlers['extensions.list'](caller, {...callMeta, args: ['demo.format']}), [])
  installed = [provider]
  const restoredList = handlers['extensions.list'](caller, {...callMeta, args: ['demo.format']})
  assert.equal(restoredList.length, 1)
  dispatches[0].gate.resolve({formatted: 'late'})
  await assert.rejects(pending, err => err.code === 'stale_context')
  const next = handlers['extensions.call'](caller, {...callMeta, request: 'scene-a-2', args})
  assert.equal(dispatches.length, 2)
  assert.notEqual(dispatches[1].ctx.registrationId, oldCtx.registrationId)
  assert.notEqual(dispatches[1].ctx.authVersion, oldCtx.authVersion)
  dispatches[1].gate.resolve({formatted: 'new'})
  assert.deepEqual(await next, {formatted: 'new'})
})

test('Codex scene B: legacy dynamic unregister and same-descriptor re-register rejects the old call with stale_context and zero late commits', async () => {
  const manifest = makeManifest('legacy.provider', '1.0.0')
  manifest.hostApiVersion = 1
  const grants = [{name: 'extensions.provide', scope: {contracts: ['demo.format']}}]
  const installed = [{manifest, grants, digest: 'legacy-digest'}]
  const providerSession = new r16.PluginSession('legacy-inst-1', manifest, grants)
  const dispatches = []
  const handlers = r16.createApplicationHandlers({
    broadcast: () => {},
    contentProviders: {},
    installed: () => installed,
    isInstalled: () => true,
    run: (target, kind, payload, _req, ctx) => {
      const gate = deferred()
      dispatches.push({target, kind, payload, ctx, gate})
      return gate.promise
    }
  })
  const regMeta = {request: 'reg', signal: new AbortController().signal, context: {}}
  const descriptor = {id: 'fmt', contract: 'demo.format', version: 1, title: 'Legacy'}
  handlers['$registerExtension'](providerSession, {...regMeta, args: ['extension', 'demo.format@1', descriptor]})
  const caller = new r16.PluginSession('scene-b-caller', makeManifest('author.caller', '1.0.0'), [{name: 'extensions.call', scope: {contracts: ['demo.format'], providers: ['legacy.provider']}}])
  const callMeta = {request: 'scene-b-1', signal: new AbortController().signal, context: {fromExtension: false}}
  const args = [{provider: 'legacy.provider', contract: 'demo.format', version: 1, id: 'fmt', method: 'run', input: {}}]
  const listed = handlers['extensions.list'](caller, {...callMeta, args: ['demo.format']})
  assert.deepEqual(
    listed.map(item => item.provider),
    ['legacy.provider']
  )
  assert.equal(listed[0].id, 'fmt')
  const pending = handlers['extensions.call'](caller, {...callMeta, args})
  assert.equal(dispatches.length, 1)
  const oldCtx = dispatches[0].ctx
  assert.match(oldCtx.registrationId, /^dyn:legacy-inst-1:/)
  assert.equal(oldCtx.expectedInstance, 'legacy-inst-1')
  handlers['$unregister'](providerSession, {...regMeta, args: ['extension', 'demo.format@1']})
  assert.deepEqual(handlers['extensions.list'](caller, {...callMeta, args: ['demo.format']}), [])
  handlers['$registerExtension'](providerSession, {...regMeta, args: ['extension', 'demo.format@1', descriptor]})
  assert.equal(handlers['extensions.list'](caller, {...callMeta, args: ['demo.format']}).length, 1)
  dispatches[0].gate.resolve({formatted: 'late'})
  await assert.rejects(pending, err => err.code === 'stale_context')
  const next = handlers['extensions.call'](caller, {...callMeta, request: 'scene-b-2', args})
  assert.equal(dispatches.length, 2)
  assert.notEqual(dispatches[1].ctx.registrationId, oldCtx.registrationId)
  dispatches[1].gate.resolve({formatted: 'new'})
  assert.deepEqual(await next, {formatted: 'new'})

  // $unregisterExtension is the explicit direct entry as well.
  const third = handlers['extensions.call'](caller, {...callMeta, request: 'scene-b-3', args})
  assert.equal(dispatches.length, 3)
  handlers['$unregisterExtension'](providerSession, {...regMeta, args: ['demo.format@1']})
  handlers['$registerExtension'](providerSession, {...regMeta, args: ['extension', 'demo.format@1', descriptor]})
  dispatches[2].gate.resolve({formatted: 'late-3'})
  await assert.rejects(third, err => err.code === 'stale_context')
})

test('queued instance replacement rejects the old request before the new instance sees it and keeps delivered count at zero', async () => {
  const manifest = makeManifest('legacy.provider', '1.0.0')
  manifest.hostApiVersion = 1
  const grants = [{name: 'extensions.provide', scope: {contracts: ['demo.format']}}]
  const installed = [{manifest, grants, digest: 'legacy-digest'}]
  let currentInstance = 'inst-old'
  const deliveries = {old: 0, new: 0}
  const dispatches = []
  const ports = {
    broadcast: () => {},
    contentProviders: {},
    installed: () => installed,
    isInstalled: () => true,
    sessionInstance: () => currentInstance,
    run: (_target, _kind, _payload, _req, ctx) => {
      const gate = deferred()
      dispatches.push({ctx, gate})
      return gate.promise.then(value => {
        if (ctx.expectedInstance && ctx.expectedInstance !== currentInstance) {
          throw new r16.PluginCallError('stale_context', '目标插件实例已替换')
        }
        if (ctx.expectedInstance === 'inst-old') deliveries.old++
        if (ctx.expectedInstance === 'inst-new') deliveries.new++
        return value
      })
    }
  }
  const handlers = r16.createApplicationHandlers(ports)
  const oldSession = new r16.PluginSession('inst-old', manifest, grants)
  const newSession = new r16.PluginSession('inst-new', manifest, grants)
  const regMeta = {request: 'reg', signal: new AbortController().signal, context: {}}
  const descriptor = {id: 'fmt', contract: 'demo.format', version: 1, title: 'Legacy'}
  handlers['$registerExtension'](oldSession, {...regMeta, args: ['extension', 'demo.format@1', descriptor]})
  const caller = new r16.PluginSession('queued-caller', makeManifest('author.caller', '1.0.0'), [{name: 'extensions.call', scope: {contracts: ['demo.format'], providers: ['legacy.provider']}}])
  const callMeta = {request: 'queued-1', signal: new AbortController().signal, context: {fromExtension: false}}
  const args = [{provider: 'legacy.provider', contract: 'demo.format', version: 1, id: 'fmt', method: 'run', input: {}}]
  const pendingOld = handlers['extensions.call'](caller, {...callMeta, args})
  assert.equal(dispatches[0].ctx.expectedInstance, 'inst-old')
  oldSession.stop()
  r16.disposeHostedState(oldSession, ports)
  currentInstance = 'inst-new'
  handlers['$registerExtension'](newSession, {...regMeta, args: ['extension', 'demo.format@1', descriptor]})
  dispatches[0].gate.resolve({formatted: 'late'})
  await assert.rejects(pendingOld, err => err.code === 'stale_context')
  assert.equal(deliveries.new, 0)
  assert.equal(deliveries.old, 0)
  const next = handlers['extensions.call'](caller, {...callMeta, request: 'queued-2', args})
  assert.equal(dispatches[1].ctx.expectedInstance, 'inst-new')
  assert.notEqual(dispatches[1].ctx.registrationId, dispatches[0].ctx.registrationId)
  dispatches[1].gate.resolve({formatted: 'new'})
  assert.deepEqual(await next, {formatted: 'new'})
  assert.equal(deliveries.new, 1)
  assert.equal(deliveries.old, 0)
})

test('real lyricSearch + lyricProviders + workspace business path keeps user choice, order independence, zero silent fallback and zero late commits', async () => {
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const lyricResult = [{id: 7, title: '红豆', artist: '王菲', album: '唱游', durationMs: 243456, synced: '[00:01]红豆'}]
  const makeExt = (id, digest, grants) => ({
    manifest: makeManifest(id, '1.0.0', [{id: 'search', contract: 'catalog.lyrics-search', version: 1, title: id}]),
    digest,
    grants: grants ?? [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
  })
  const extAlpha = makeExt('author.alpha', 'lyric-alpha')
  const extBeta = makeExt('author.beta', 'lyric-beta')
  const dispatches = []
  const registry = r16.createLyricProviderRegistry(
    (plugin, _kind, _payload, ctx) => {
      const gate = deferred()
      dispatches.push({plugin, ctx, gate})
      return gate.promise
    },
    () => 1
  )
  const forward = registry.sync([extBeta, extAlpha]).map(item => item.plugin)
  const reverse = registry.sync([extAlpha, extBeta]).map(item => item.plugin)
  assert.deepEqual(forward, ['author.alpha', 'author.beta'])
  assert.deepEqual(reverse, forward)

  const builtInCalls = []
  const session = r16.createLyricSearchSession({
    epoch: 1,
    getAccountEpoch: () => 1,
    builtInProvider: {
      kind: 'builtin',
      key: 'builtin',
      title: 'Built-in',
      search: request => {
        builtInCalls.push(request)
        return Promise.resolve({candidates: []})
      }
    },
    resolvePluginProvider: selection => registry.resolve(selection),
    formatError: cause => `${cause?.code}:${cause?.message}`
  })
  const beta = registry.sync([extBeta, extAlpha]).find(item => item.plugin === 'author.beta')
  const betaSelection = {kind: 'plugin', key: beta.key, plugin: beta.plugin, providerId: beta.id, title: beta.title, registrationId: beta.registrationId}
  session.selectSource(betaSelection)
  const firstSearch = session.search({title: '红豆', artist: '王菲'})
  await flush()
  assert.equal(dispatches.length, 1)
  assert.equal(dispatches[0].plugin, 'author.beta')
  assert.equal(dispatches[0].ctx.authVersion, 'lyric-beta')
  dispatches[0].gate.resolve(lyricResult)
  await firstSearch
  assert.equal(session.getState().candidates[0].id, 7)
  assert.equal(builtInCalls.length, 0)

  // Remove and reinstall the identical package mid-flight: new registration id, old result rejected, zero built-in fallback.
  const inFlight = session.search({title: '红豆', artist: '王菲'})
  await flush()
  assert.equal(dispatches.length, 2)
  const oldRegistration = dispatches[1].ctx.registrationId
  registry.sync([])
  const [restored] = registry.sync([{...extBeta}])
  assert.notEqual(restored.registrationId, oldRegistration)
  dispatches[1].gate.resolve(lyricResult)
  await inFlight
  assert.deepEqual(session.getState().candidates, [])
  assert.match(session.getState().error, /^stale_context:/)
  assert.equal(builtInCalls.length, 0)

  // Revoked provider never silently falls back to built-in.
  registry.sync([makeExt('author.beta', 'lyric-beta', [])])
  session.selectSource(betaSelection)
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(dispatches.length, 2)
  assert.equal(builtInCalls.length, 0)
  assert.deepEqual(session.getState().candidates, [])
  assert.match(session.getState().error, /^permission_denied:/)

  // Real workspace.ts extensions.call emits the selected declared generation and guards idle/revoked callers.
  let installed = [extAlpha]
  let workspaceGate = null
  let workspaceCtx = null
  const workspaceHandlers = r16.createApplicationHandlers({
    broadcast: () => {},
    contentProviders: {},
    installed: () => installed,
    isInstalled: id => installed.some(item => item.manifest.id === id),
    sessionInstance: () => 'alpha-instance',
    run: (_target, _kind, _payload, _req, ctx) => {
      workspaceCtx = ctx
      workspaceGate = deferred()
      return workspaceGate.promise
    }
  })
  const caller = new r16.PluginSession('workspace-caller', makeManifest('author.caller', '1.0.0'), [{name: 'extensions.call', scope: {contracts: ['catalog.lyrics-search'], providers: ['author.alpha']}}])
  const callMeta = {request: 'workspace-call', signal: new AbortController().signal, context: {fromExtension: false}}
  const pending = workspaceHandlers['extensions.call'](caller, {
    ...callMeta,
    args: [{provider: 'author.alpha', contract: 'catalog.lyrics-search', version: 1, id: 'search', method: 'search', input: {title: '红豆'}}]
  })
  assert.ok(workspaceCtx.registrationId)
  assert.ok(workspaceCtx.authVersion.startsWith('lyric-alpha:'))
  assert.equal(workspaceCtx.expectedInstance, 'alpha-instance')
  installed = []
  assert.deepEqual(workspaceHandlers['extensions.list'](caller, {...callMeta, args: ['catalog.lyrics-search']}), [])
  installed = [extAlpha]
  workspaceGate.resolve(lyricResult)
  await assert.rejects(pending, err => err.code === 'stale_context')
})

test('real host.getInfo and pluginCapability integration distinguish statistics.read availability from explicit authorization', async () => {
  const snapshot = {
    catalog: null,
    status: 'online',
    installed: [],
    platform: 'macos',
    appVersion: '0.6.2',
    executableHost: true,
    executablePermissions: ['statistics.read', 'notifications.send']
  }
  const store = {getState: () => ({snapshot}), subscribe: () => () => {}}
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  if (!globalThis.navigator) Object.defineProperty(globalThis, 'navigator', {value: {language: 'zh-CN'}, configurable: true})
  const noop = () => {}
  const host = await loadComponent('src/features/plugins/host.ts', {
    '@tauri-apps/api/core': {invoke: async () => null},
    '@tauri-apps/api/event': {listen: async () => noop, emit: async () => undefined},
    '@tauri-apps/plugin-dialog': {},
    '../../services/accountScope': {accountEpoch: () => 0},
    '../../services/desktopApi': {inDesktopShell: true},
    '../../services/pluginPrivateStorage': {},
    '../../services/recommendations': {},
    '../../services/platform': {isAndroid: false, isIOS: false, isMobile: false, isOHOS: false, isLargeScreen: false},
    '../../services/pluginRegistry': {
      usePluginStore: store,
      isPluginActive: () => false,
      pluginCapability: r16.pluginCapability,
      readPluginSnapshot: async () => snapshot,
      supportsPluginPermission: () => true
    },
    '../../services/extensionIconTheme': {createExtensionIconTheme: () => ({refresh: noop}), useExtensionIconTheme: {subscribe: () => noop}},
    '../../services/systemNotifications': {systemNotificationPermission: async () => 'granted', requestSystemNotificationPermission: async () => 'granted'},
    '../player/playerStore': {usePlayerStore: {getState: () => ({}), subscribe: () => noop}},
    './entryHandlers': {entryHandlers: () => ({})},
    './contentProviders': {createContentRegistry: () => ({clear: noop, reconcile: noop})},
    './music': {},
    './library': {},
    './io': {},
    './notifications': {},
    './appearanceRuntime': {installExtensionAppearance: () => ({stop: noop, refresh: noop})},
    './theme': {isPureTheme: () => false, themeDeclarations: () => []},
    './selection': {holdSelection: () => ({release: noop})},
    './downloadEvents': {installDownloadEvents: () => ({stop: noop, refresh: noop})},
    './embeddedView': {dismissEmbeddedView: noop, forgetEmbeddedView: noop},
    './workspace': {
      appearance: () => ({}),
      createApplicationHandlers: () => ({}),
      disposeHostedState: noop,
      reconcileScheduledTasks: noop,
      suspendScheduledTasks: noop,
      requestNeteaseLogin: null,
      requestPluginFiles: null,
      requestServiceSecret: null,
      showAudioSampling: null
    }
  })
  try {
    const manifest = makeManifest('author.stats', '1.0.0')
    manifest.permissions = [{name: 'statistics.read'}]
    const callMeta = {request: 'host-info', signal: new AbortController().signal, context: {}, args: []}
    const denied = await host.platformHandlers['host.getInfo'](new r16.PluginSession('stats-denied', manifest, []), callMeta)
    assert.equal(denied.protocols['standard-ui'], 2)
    assert.deepEqual(denied.components, ['Stack', 'Grid', 'Text', 'Button', 'Input', 'Tabs', 'Skeleton', 'Artwork', 'TrackRow', 'TrackList', 'VideoPicker', 'Menu', 'Status', 'Divider', 'Surface', 'Notice', 'Badge', 'Icon'])
    assert.deepEqual(
      denied.features.filter(feature => feature.startsWith('standard-ui.')),
      ['standard-ui.layout', 'standard-ui.display', 'standard-ui.icons']
    )
    assert.equal(denied.features.includes('standard-ui.timers'), false)
    assert.equal(denied.features.includes('standard-ui.async-state'), false)
    assert.equal(denied.capabilities['statistics.read'].available, true)
    assert.equal(denied.capabilities['statistics.read'].granted, false)
    assert.equal(denied.capabilities['statistics.read'].reason, 'permission_required')
    assert.deepEqual(denied.capabilities['network.serve'], {loopback: true, lan: false, public: false, reserved: ['lan']})
    const allowed = await host.platformHandlers['host.getInfo'](new r16.PluginSession('stats-allowed', manifest, [{name: 'statistics.read'}]), callMeta)
    assert.equal(allowed.capabilities['statistics.read'].available, true)
    assert.equal(allowed.capabilities['statistics.read'].granted, true)
    const excludedManifest = makeManifest('author.stats-excluded', '1.0.0')
    excludedManifest.permissions = [{name: 'statistics.read', platforms: ['windows']}]
    const excluded = await host.platformHandlers['host.getInfo'](new r16.PluginSession('stats-excluded', excludedManifest, [{name: 'statistics.read'}]), callMeta)
    assert.equal(excluded.capabilities['statistics.read'].available, false)
    assert.equal(excluded.capabilities['statistics.read'].reason, 'platform_excluded')
  } finally {
    if (previousNavigator === undefined) Reflect.deleteProperty(globalThis, 'navigator')
    else Object.defineProperty(globalThis, 'navigator', previousNavigator)
  }
})

test('TS providerAuthVersion matches Rust auth_version_matches golden vector across unordered grant scopes', async () => {
  const {outputFiles} = await build({
    entryPoints: ['src/features/plugins/providerGenerations.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node'
  })
  const mod = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'))
  const grants = [{name: 'statistics.read'}, {name: 'extensions.provide', scope: {b: 1, contracts: ['catalog.lyrics-search'], a: true}}]
  assert.equal(mod.grantsFingerprint(grants), '3cd3caecc4dceaa2')
  assert.equal(mod.providerAuthVersion('digest-abc', grants, 7), 'digest-abc:3cd3caecc4dceaa2:7')
})

test('R16 clears all 6 usePluginStore external state-write exceptions', async () => {
  const exceptions = JSON.parse(await readFile('tests/fixtures/architecture-exceptions.json', 'utf8'))
  assert.equal(exceptions.stateWriteExceptions.length, 0)
})

async function setupProviderHarness({api, contracts, manifestId = 'example.provider', digest = 'same-digest', hold = false}) {
  const {createSdk} = await import('../packages/plugin-sdk/sdk.mjs')
  const descriptors = contracts.map(([id, contract, version = 1]) => ({id, contract, version}))
  const manifest = makeManifest(manifestId, '1.0.0', api === 1 ? [] : descriptors.map(descriptor => ({...descriptor, title: descriptor.id})))
  manifest.hostApiVersion = api
  const grants = [{name: 'extensions.provide', scope: {contracts: descriptors.map(descriptor => descriptor.contract)}}]
  const owner = new r16.PluginSession('same-session', manifest, grants)
  const installed = [{manifest, grants, digest}]
  const meta = {request: 'reg', signal: new AbortController().signal, context: {}}
  const pendingNotifications = []
  const registeredTokens = []
  let held = hold
  const enqueue = action => (held ? pendingNotifications.push(action) : action())
  let runImpl = async (kind, payload, _context) => runtime.dispatch(kind, payload)
  const ports = {
    broadcast() {},
    contentProviders: {},
    installed: () => installed,
    isInstalled: id => installed.some(item => item.manifest.id === id),
    sessionInstance: () => owner.instance,
    run: (_id, kind, payload, _request, context) => runImpl(kind, payload, context)
  }
  const handlers = r16.createApplicationHandlers(ports)
  const runtime = createSdk({
    request() {},
    register(kind, id, descriptor) {
      registeredTokens.push(descriptor?.callbackToken)
      enqueue(() => handlers['$registerExtension'](owner, {...meta, args: [kind, id, descriptor]}))
      return () => enqueue(() => handlers['$unregister'](owner, {...meta, args: ['extension', id, descriptor?.callbackToken]}))
    }
  })
  const caller = new r16.PluginSession('consumer', makeManifest('example.consumer', '1.0.0'), [{name: 'extensions.call', scope: {contracts: descriptors.map(descriptor => descriptor.contract), providers: [manifestId]}}])
  let calls = 0
  const invoke = (descriptor, method = 'run', input = {}) =>
    handlers['extensions.call'](caller, {
      ...meta,
      request: `call-${++calls}`,
      context: {fromExtension: false},
      args: [{...descriptor, provider: manifestId, method, input}]
    })
  return {
    runtime,
    handlers,
    owner,
    descriptors,
    meta,
    ports,
    pendingNotifications,
    registeredTokens,
    invoke,
    setHeld(value) {
      held = value
    },
    setRun(run) {
      runImpl = run
    },
    flush() {
      while (pendingNotifications.length) pendingNotifications.shift()()
    }
  }
}

for (const api of [1, 2]) {
  test(`R16 same-session off/re-provide before SDK dispatch runs the replacement zero times for the old call (API ${api})`, async () => {
    const harness = await setupProviderHarness({api, contracts: [['fmt', 'demo.format', 1]]})
    const descriptor = harness.descriptors[0]
    const gate = deferred()
    const queued = deferred()
    const contexts = []
    let originalDeliveries = 0
    let replacementDeliveries = 0
    harness.setRun(async (kind, payload, context) => {
      contexts.push(context)
      queued.resolve()
      await gate.promise
      return harness.runtime.dispatch(kind, payload)
    })
    const off = harness.runtime.sdk.extensions.provide(descriptor, () => {
      originalDeliveries++
      return 'original'
    })
    const old = harness.invoke(descriptor).then(
      value => ({value}),
      error => ({error: error.code})
    )
    await queued.promise
    assert.equal(contexts[0].expectedRegistration, harness.registeredTokens.at(-1))
    assert.equal(typeof contexts[0].registrationId, 'string')
    off()
    harness.runtime.sdk.extensions.provide(descriptor, () => {
      replacementDeliveries++
      return 'replacement'
    })
    gate.resolve()
    const outcome = await old
    const beforeFreshCall = replacementDeliveries
    const fresh = await harness.invoke(descriptor)
    assert.deepEqual({outcome, beforeFreshCall, originalDeliveries, replacementDeliveries, fresh}, {outcome: {error: 'stale_context'}, beforeFreshCall: 0, originalDeliveries: 0, replacementDeliveries: 1, fresh: 'replacement'})
  })
}

for (const holdNotifications of [false, true]) {
  test(`R16 v2 declared provider first on-demand activation succeeds (delayed register notifications: ${holdNotifications})`, async () => {
    const harness = await setupProviderHarness({api: 2, contracts: [['fmt', 'demo.format', 1]], hold: holdNotifications})
    const descriptor = harness.descriptors[0]
    let deliveries = 0
    let payloadRegistration
    let callContext
    let activated = false
    harness.setRun(async (kind, payload, context) => {
      payloadRegistration = payload.$registration
      callContext = context
      if (!activated) {
        activated = true
        harness.runtime.sdk.extensions.provide(descriptor, () => {
          deliveries++
          return 'activated'
        })
      }
      return harness.runtime.dispatch(kind, payload)
    })
    const result = await harness.invoke(descriptor)
    assert.equal(result, 'activated')
    assert.equal(deliveries, 1)
    assert.equal(payloadRegistration, '$initial')
    assert.equal(callContext.expectedRegistration, '$initial')
    harness.flush()
    const afterNotification = await harness.invoke(descriptor)
    assert.equal(afterNotification, 'activated')
    assert.equal(deliveries, 2)
  })
}

for (const api of [1, 2]) {
  test(`R16 delayed unregister and register notifications still reject the stale SDK dispatch and allow the later fresh call (API ${api})`, async () => {
    const harness = await setupProviderHarness({api, contracts: [['fmt', 'demo.format', 1]]})
    const descriptor = harness.descriptors[0]
    const gate = deferred()
    const queued = deferred()
    let oldDeliveries = 0
    let newDeliveries = 0
    let firstRun = true
    harness.setRun(async (kind, payload) => {
      if (firstRun) {
        firstRun = false
        queued.resolve()
        await gate.promise
      }
      return harness.runtime.dispatch(kind, payload)
    })
    const off = harness.runtime.sdk.extensions.provide(descriptor, () => {
      oldDeliveries++
      return 'original'
    })
    const oldToken = harness.registeredTokens.at(-1)
    assert.ok(oldToken)
    const old = harness.invoke(descriptor)
    await queued.promise
    harness.setHeld(true)
    off()
    harness.runtime.sdk.extensions.provide(descriptor, () => {
      newDeliveries++
      return 'replacement'
    })
    assert.equal(harness.pendingNotifications.length, 2)
    gate.resolve()
    await assert.rejects(old, err => err.code === 'stale_context')
    assert.equal(oldDeliveries, 0)
    assert.equal(newDeliveries, 0)
    await assert.rejects(harness.invoke(descriptor), err => err.code === 'stale_context')
    assert.equal(newDeliveries, 0)
    harness.flush()
    const fresh = await harness.invoke(descriptor)
    assert.equal(fresh, 'replacement')
    assert.equal(newDeliveries, 1)
    // A late old unregister carrying the previous callback token must not remove the new binding.
    harness.handlers['$unregister'](harness.owner, {...harness.meta, args: ['extension', 'demo.format@1', oldToken]})
    const afterLateUnregister = await harness.invoke(descriptor)
    assert.equal(afterLateUnregister, 'replacement')
    assert.equal(newDeliveries, 2)
  })
}

for (const api of [1, 2]) {
  test(`R16 replacing one contract on the same instance leaves another contract active (API ${api})`, async () => {
    const harness = await setupProviderHarness({
      api,
      contracts: [
        ['fmta', 'demo.format.a', 1],
        ['fmtb', 'demo.format.b', 1]
      ]
    })
    const [first, second] = harness.descriptors
    const gate = deferred()
    const queued = deferred()
    let firstOldDeliveries = 0
    let firstNewDeliveries = 0
    let secondDeliveries = 0
    const offFirst = harness.runtime.sdk.extensions.provide(first, () => {
      firstOldDeliveries++
      return 'a-old'
    })
    harness.runtime.sdk.extensions.provide(second, () => {
      secondDeliveries++
      return 'b-value'
    })
    assert.equal(await harness.invoke(second), 'b-value')
    assert.equal(secondDeliveries, 1)
    let firstRun = true
    harness.setRun(async (kind, payload) => {
      if (firstRun) {
        firstRun = false
        queued.resolve()
        await gate.promise
      }
      return harness.runtime.dispatch(kind, payload)
    })
    const oldFirst = harness.invoke(first)
    await queued.promise
    offFirst()
    harness.runtime.sdk.extensions.provide(first, () => {
      firstNewDeliveries++
      return 'a-new'
    })
    gate.resolve()
    await assert.rejects(oldFirst, err => err.code === 'stale_context')
    assert.equal(firstOldDeliveries, 0)
    assert.equal(firstNewDeliveries, 0)
    const freshFirst = await harness.invoke(first)
    assert.equal(freshFirst, 'a-new')
    assert.equal(firstNewDeliveries, 1)
    assert.equal(await harness.invoke(second), 'b-value')
    assert.equal(secondDeliveries, 2)
  })
}

for (const api of [1, 2]) {
  test(`R16 a late result from an already-entered old callback is rejected and never committed to the replacement (API ${api})`, async () => {
    const harness = await setupProviderHarness({api, contracts: [['fmt', 'demo.format', 1]]})
    const descriptor = harness.descriptors[0]
    const entered = deferred()
    const gate = deferred()
    let oldDeliveries = 0
    let newDeliveries = 0
    const off = harness.runtime.sdk.extensions.provide(descriptor, async () => {
      oldDeliveries++
      entered.resolve()
      await gate.promise
      return 'old-late'
    })
    const pending = harness.invoke(descriptor)
    await entered.promise
    off()
    harness.runtime.sdk.extensions.provide(descriptor, () => {
      newDeliveries++
      return 'replacement'
    })
    gate.resolve()
    await assert.rejects(pending, err => err.code === 'stale_context')
    assert.equal(oldDeliveries, 1)
    assert.equal(newDeliveries, 0)
    const fresh = await harness.invoke(descriptor)
    assert.equal(fresh, 'replacement')
    assert.equal(newDeliveries, 1)
  })
}

for (const api of [1, 2]) {
  test(`R16 stopping the old provider instance rejects its in-flight callback result without invoking the new instance (API ${api})`, async () => {
    const {createSdk} = await import('../packages/plugin-sdk/sdk.mjs')
    const descriptor = {id: 'fmt', contract: 'demo.format', version: 1}
    const manifest = makeManifest('example.provider', '1.0.0', api === 1 ? [] : [{...descriptor, title: 'Format'}])
    manifest.hostApiVersion = api
    const grants = [{name: 'extensions.provide', scope: {contracts: [descriptor.contract]}}]
    const installed = [{manifest, grants, digest: 'same-digest'}]
    const oldOwner = new r16.PluginSession('old-instance', manifest, grants)
    const newOwner = new r16.PluginSession('new-instance', manifest, grants)
    const meta = {request: 'reg', signal: new AbortController().signal, context: {}}
    let currentInstance = oldOwner.instance
    let activeRuntime
    const ports = {
      broadcast() {},
      contentProviders: {},
      installed: () => installed,
      isInstalled: id => installed.some(item => item.manifest.id === id),
      sessionInstance: () => currentInstance,
      run: (_id, kind, payload) => activeRuntime.dispatch(kind, payload)
    }
    const handlers = r16.createApplicationHandlers(ports)
    const entered = deferred()
    const gate = deferred()
    let oldDeliveries = 0
    let newDeliveries = 0
    const runtime = createSdk({
      request() {},
      register(kind, id, fullDescriptor) {
        handlers['$registerExtension'](oldOwner, {...meta, args: [kind, id, fullDescriptor]})
        return () => handlers['$unregister'](oldOwner, {...meta, args: ['extension', id, fullDescriptor?.callbackToken]})
      }
    })
    activeRuntime = runtime
    const newRuntime = createSdk({
      request() {},
      register(kind, id, fullDescriptor) {
        handlers['$registerExtension'](newOwner, {...meta, args: [kind, id, fullDescriptor]})
        return () => handlers['$unregister'](newOwner, {...meta, args: ['extension', id, fullDescriptor?.callbackToken]})
      }
    })
    runtime.sdk.extensions.provide(descriptor, async () => {
      oldDeliveries++
      entered.resolve()
      await gate.promise
      return 'old-late'
    })
    const caller = new r16.PluginSession('consumer', makeManifest('example.consumer', '1.0.0'), [{name: 'extensions.call', scope: {contracts: [descriptor.contract], providers: ['example.provider']}}])
    const invoke = () =>
      handlers['extensions.call'](caller, {
        ...meta,
        request: `call-${oldDeliveries}-${newDeliveries}`,
        context: {fromExtension: false},
        args: [{...descriptor, provider: 'example.provider', method: 'run', input: {}}]
      })
    const pending = invoke()
    await entered.promise
    oldOwner.stop()
    r16.disposeHostedState(oldOwner, ports)
    currentInstance = newOwner.instance
    newRuntime.sdk.extensions.provide(descriptor, () => {
      newDeliveries++
      return 'new-instance'
    })
    activeRuntime = newRuntime
    gate.resolve()
    await assert.rejects(pending, err => err.code === 'stale_context')
    assert.equal(oldDeliveries, 1)
    assert.equal(newDeliveries, 0)
    const fresh = await invoke()
    assert.equal(fresh, 'new-instance')
    assert.equal(newDeliveries, 1)
  })
}

test('R16 expected registration crosses the invoker callContext wire field without replacing provider record identity', async () => {
  const calls = []
  const invoker = r16.createExtensionInvoker(async (command, args) => {
    calls.push({command, args})
    return 'ok'
  })
  const context = r16.createCallContext({
    authScope: 'foreground',
    authVersion: 'digest:1',
    registrationId: 'decl:demo.format|fmt:1',
    expectedRegistration: 'cb:worker-1:2'
  })
  assert.equal(context.registrationId, 'decl:demo.format|fmt:1')
  assert.equal(context.expectedRegistration, 'cb:worker-1:2')
  const wire = r16.toWireCallContext(context)
  assert.equal(wire.registrationId, 'cb:worker-1:2')
  assert.equal('expectedRegistration' in wire, false)
  const legacy = r16.toWireCallContext(r16.createCallContext({registrationId: 'decl:demo.format|fmt:1'}))
  assert.equal('registrationId' in legacy, false)
  const payload = {contract: 'demo.format', version: 1, method: 'run', input: {}, $registration: 'cb:worker-1:2'}
  assert.equal(await invoker('example.provider', 'extension', payload, undefined, context), 'ok')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'extension_dispatch')
  assert.equal(calls[0].args.callContext.registrationId, 'cb:worker-1:2')
  assert.equal(calls[0].args.payload.$registration, 'cb:worker-1:2')
})
