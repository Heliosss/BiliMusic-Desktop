import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {createElement, StrictMode} from 'react'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const {QueryClient, QueryClientProvider} = createRequire(import.meta.url)('@tanstack/react-query')

globalThis.r11Core = {
  searchLyrics: async () => ({candidates: []}),
  dispatch: async () => []
}

const coreBuild = await build({
  stdin: {
    contents: `
      export * from './src/features/lyrics/lyricSearch'
      export * from './src/features/plugins/lyricProviders'
      export {createExtensionInvoker} from './src/features/plugins/hostDispatch'
      export {PluginError} from './packages/plugin-sdk/contract.mjs'
      export {rankLyricCandidates} from './src/services/musicMatchRanking'
      export {__setHostExtensions} from './src/features/plugins/host'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  plugins: [
    {
      name: 'r11-core-mocks',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => {
          if (!args.path.startsWith('.') && !args.path.startsWith('/')) return undefined
          const resolved = resolve(args.resolveDir, args.path)
            .replaceAll('\\', '/')
            .replace(/\.(?:ts|tsx|mjs|js)$/, '')
          const mock = (name, target) => (resolved.endsWith(`/src/features/plugins/${target}`) || resolved.endsWith(`/src/services/${target}`) ? name : undefined)
          const name = mock('host', 'host') ?? mock('workspace', 'workspace') ?? mock('desktopApi', 'desktopApi') ?? mock('userErrors', 'userErrors')
          return name ? {path: name, namespace: 'r11mock'} : undefined
        })
        builder.onLoad({filter: /.*/, namespace: 'r11mock'}, ({path}) => {
          if (path === 'host') {
            return {
              loader: 'js',
              contents: `
                const state = {extensions: []}
                const listeners = new Set()
                export const useDesktopExtensions = {
                  getState: () => state,
                  subscribe: listener => {
                    listeners.add(listener)
                    return () => listeners.delete(listener)
                  }
                }
                export const dispatchProviderExtension = (...args) => globalThis.r11Core.dispatch(...args)
                export const __setHostExtensions = extensions => {
                  state.extensions = extensions
                  for (const listener of [...listeners]) listener(state)
                }
              `
            }
          }
          if (path === 'workspace') {
            return {
              loader: 'js',
              contents: `
                export const providesContract = (grants, contract) =>
                  grants.some(grant => grant.name === 'extensions.provide' && (!grant.scope || (Array.isArray(grant.scope.contracts) && grant.scope.contracts.includes(contract))))
              `
            }
          }
          if (path === 'desktopApi') {
            return {loader: 'js', contents: `export const searchLyrics = (...args) => globalThis.r11Core.searchLyrics(...args)`}
          }
          return {loader: 'js', contents: `export const commandErrorMessage = cause => (cause && cause.message) || String(cause)`}
        })
      }
    }
  ]
})
const coreModule = {exports: {}}
new Function('require', 'module', 'exports', coreBuild.outputFiles[0].text)(createRequire(import.meta.url), coreModule, coreModule.exports)
const core = coreModule.exports

globalThis.r11DesktopIpc = async () => null
const desktopBuild = await build({
  stdin: {
    contents: `
      export {searchLyrics} from './src/services/desktopApi'
      export {lookupSongs} from './src/services/songLookup'
      export {setRecognitionMode} from './src/services/songRecognition'
      export * from './src/features/lyrics/lyricSearch'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  plugins: [
    {
      name: 'r11-desktop-mocks',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'r11tauri'}))
        builder.onLoad({filter: /.*/, namespace: 'r11tauri'}, () => ({
          loader: 'js',
          contents: `export const isTauri = () => true
            export const invoke = (command, args) => globalThis.r11DesktopIpc(command, args)
            export class Channel {}`
        }))
        builder.onResolve({filter: /musicLexiconSeed\.json$/}, () => ({path: 'seed', namespace: 'r11seed'}))
        builder.onLoad({filter: /.*/, namespace: 'r11seed'}, () => ({
          loader: 'json',
          contents: JSON.stringify({schemaVersion: 1, artists: [], aliases: {}, hotSongs: {}})
        }))
      }
    }
  ]
})
const desktopModule = {exports: {}}
new Function('require', 'module', 'exports', desktopBuild.outputFiles[0].text)(createRequire(import.meta.url), desktopModule, desktopModule.exports)
const desktop = desktopModule.exports
desktop.setRecognitionMode('fast')

const {createBuiltInLyricProvider, createLyricProviderRegistry, createLyricSearchSession, createExtensionInvoker, durationMsToSeconds, mapPluginLyricCandidates, normalizeLyricSearchInput, rankLyricCandidates, secondsToDurationMs, searchBuiltInLyrics} = core

function deferred() {
  const gate = {}
  gate.promise = new Promise((resolve, reject) => {
    gate.resolve = resolve
    gate.reject = reject
  })
  return {promise: gate.promise, resolve: gate.resolve, reject: gate.reject}
}

const flush = () => new Promise(resolve => setImmediate(resolve))

function makeExtension(options = {}) {
  const id = options.id ?? 'demo.music'
  const digest = options.digest ?? 'digest-a'
  const contracts = options.contracts ?? ['catalog.lyrics-search']
  const grants = options.revoked ? [] : [{name: 'extensions.provide', scope: {contracts}}]
  const providers = options.noProviders === true ? [] : [{id: options.providerId ?? 'lyrics', title: options.title ?? 'Demo Lyrics', contract: 'catalog.lyrics-search', version: 1}]
  return {
    digest,
    grants,
    manifest: {
      id,
      version: options.version ?? '1.0.0',
      hostApiVersion: 2,
      contributes: {providers}
    }
  }
}

function selectionFor(provider) {
  return {
    kind: 'plugin',
    key: provider.key,
    plugin: provider.plugin,
    providerId: provider.id,
    title: provider.title,
    registrationId: provider.registrationId
  }
}

function makeHarness() {
  const calls = []
  const pending = new Map()
  let epoch = 1
  const invoke = async (command, args) => {
    calls.push({command, args})
    if (command === 'extension_dispatch') {
      const gate = deferred()
      pending.set(args.callContext.requestId, gate)
      return gate.promise
    }
    return undefined
  }
  const invoker = createExtensionInvoker(invoke)
  const registry = createLyricProviderRegistry(
    (plugin, kind, payload, context) => invoker(plugin, kind, payload, undefined, context),
    () => epoch
  )
  return {
    calls,
    pending,
    registry,
    setEpoch(value) {
      epoch = value
    },
    dispatches: () => calls.filter(call => call.command === 'extension_dispatch'),
    cancels: () => calls.filter(call => call.command === 'extension_cancel')
  }
}

function makeSession(registry, options = {}) {
  const builtInCalls = []
  let epoch = options.epoch ?? 1
  const builtInProvider = {
    kind: 'builtin',
    key: 'builtin',
    title: 'Built-in',
    search: request => {
      builtInCalls.push(request)
      if (options.builtInSearch) return options.builtInSearch(request)
      return Promise.resolve({candidates: [builtInCandidate]})
    }
  }
  const session = createLyricSearchSession({
    epoch,
    getAccountEpoch: () => epoch,
    builtInProvider,
    resolvePluginProvider: selection => registry.resolve(selection),
    formatError: cause => `${cause?.code ?? 'error'}:${cause?.message ?? String(cause)}`
  })
  return {
    session,
    builtInCalls,
    builtInProvider,
    setEpoch(value) {
      epoch = value
    }
  }
}

const builtInCandidate = {
  provider: 'netease',
  id: 11,
  trackName: '红豆',
  artistName: '王菲',
  albumName: '唱游',
  duration: 243,
  instrumental: false,
  syncedLyrics: '[00:01]红豆'
}

const pluginResultItem = {
  id: 7,
  title: '红豆',
  artist: '王菲',
  album: '唱游',
  durationMs: 243456,
  synced: '[00:01]红豆',
  plain: '红豆',
  translation: '[00:01]Red bean',
  romanization: '[00:01]Hong dou'
}

test('normalization, unit conversion and built-in provider preserve desktop search results', async () => {
  assert.equal(secondsToDurationMs(undefined), undefined)
  assert.equal(secondsToDurationMs(0), undefined)
  assert.equal(secondsToDurationMs(-1), undefined)
  assert.equal(secondsToDurationMs(Number.NaN), undefined)
  assert.equal(secondsToDurationMs(Number.POSITIVE_INFINITY), undefined)
  assert.equal(secondsToDurationMs(243.456), 243456)
  assert.equal(durationMsToSeconds(undefined), 0)
  assert.equal(durationMsToSeconds(0), 0)
  assert.equal(durationMsToSeconds(-100), 0)
  assert.equal(durationMsToSeconds(Number.NaN), 0)
  assert.equal(durationMsToSeconds(243456), 243.456)

  const normalized = normalizeLyricSearchInput({title: '  红豆  ', artist: '  王菲 ', durationSeconds: 243.456, forceRefresh: 1, resolvedQuery: 0, source: {uploaderName: '上传者'}})
  assert.deepEqual(normalized, {
    title: '红豆',
    artist: '王菲',
    durationSeconds: 243.456,
    durationMs: 243456,
    forceRefresh: true,
    source: {uploaderName: '上传者'},
    resolvedQuery: false
  })
  const empty = normalizeLyricSearchInput({title: ' x ', durationSeconds: 0})
  assert.equal(empty.artist, '')
  assert.equal(empty.durationSeconds, undefined)
  assert.equal(empty.durationMs, undefined)
  assert.equal(empty.forceRefresh, false)
  assert.equal(empty.resolvedQuery, false)

  const calls = []
  const result = {
    candidates: [builtInCandidate],
    warning: 'QQ 暂不可用',
    verifiedQuery: {title: '红豆', artist: '王菲'}
  }
  const searchFn = async (...args) => {
    calls.push(args)
    return result
  }
  const provider = createBuiltInLyricProvider(searchFn)
  assert.equal(provider.kind, 'builtin')
  assert.equal(typeof provider.key, 'string')
  const controller = new AbortController()
  const request = {
    ...normalizeLyricSearchInput({title: ' 红豆 ', artist: '', durationSeconds: 243.456, forceRefresh: true, source: {uploaderName: 'up'}, resolvedQuery: true}),
    signal: controller.signal,
    accountEpoch: 5
  }
  const searched = await provider.search(request)
  assert.equal(searched, result)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(0, 4), ['红豆', undefined, true, {uploaderName: 'up'}])
  assert.equal(calls[0][4].durationSeconds, 243.456)
  assert.equal(calls[0][4].signal, controller.signal)
  assert.equal(calls[0][4].resolvedQuery, true)

  const direct = await searchBuiltInLyrics({title: '  晴天 ', artist: ' 周杰伦 ', forceRefresh: true, durationSeconds: 270}, searchFn)
  assert.equal(direct, result)
  assert.deepEqual(calls[1].slice(0, 3), ['晴天', '周杰伦', true])

  const abortedBefore = new AbortController()
  abortedBefore.abort()
  await assert.rejects(provider.search({...request, signal: abortedBefore.signal}), error => error.name === 'AbortError' && error.message === '已停止搜索')
  assert.equal(calls.length, 2)

  const late = deferred()
  const aborting = new AbortController()
  const pendingSearch = createBuiltInLyricProvider(() => late.promise).search({...request, signal: aborting.signal})
  aborting.abort()
  late.resolve(result)
  await assert.rejects(pendingSearch, error => error.name === 'AbortError')
})

test('plugin candidate mapping uses durationMsToSeconds and matches rankLyricCandidates', () => {
  const mapped = mapPluginLyricCandidates([pluginResultItem], 'Demo Lyrics')
  assert.deepEqual(mapped, [
    {
      provider: 'local',
      sourceLabel: 'Demo Lyrics',
      id: 7,
      trackName: '红豆',
      artistName: '王菲',
      albumName: '唱游',
      duration: 243.456,
      instrumental: false,
      syncedLyrics: '[00:01]红豆',
      plainLyrics: '红豆',
      translatedLyrics: '[00:01]Red bean',
      romanizedLyrics: '[00:01]Hong dou'
    }
  ])
  assert.equal(mapPluginLyricCandidates([{id: 1, title: 'x', artist: 'y', plain: 'p'}], 's')[0].duration, 0)
  const items = [
    {...mapped[0], id: 1, trackName: '红豆 (Live)', artistName: '王菲', duration: 280},
    {...mapped[0], id: 2, trackName: '红豆', artistName: '王菲', duration: 243.456},
    {...mapped[0], id: 3, trackName: '红豆', artistName: '其他歌手', duration: 243}
  ]
  const ranked = rankLyricCandidates(items, '红豆', '王菲', 243.456)
  assert.deepEqual(
    ranked.map(item => item.id),
    [2, 3, 1]
  )
  assert.equal(rankLyricCandidates(items, '红豆', '王菲', 243.456).length, 3)
})

test('ten consecutive searches with scrambled late results only commit the latest request', async () => {
  const builtInRequests = []
  const pluginRequests = []
  const builtIn = {
    kind: 'builtin',
    key: 'builtin',
    title: 'Built-in',
    search: request => {
      const gate = deferred()
      builtInRequests.push({request, ...gate})
      return gate.promise
    }
  }
  const plugin = {
    kind: 'plugin',
    key: 'demo.music:lyrics',
    title: 'Demo Lyrics',
    plugin: 'demo.music',
    providerId: 'lyrics',
    registrationId: 'demo.music:lyrics#1',
    search: request => {
      const gate = deferred()
      pluginRequests.push({request, ...gate})
      return gate.promise
    }
  }
  const pluginSelection = {
    kind: 'plugin',
    key: plugin.key,
    plugin: plugin.plugin,
    providerId: plugin.providerId,
    title: plugin.title,
    registrationId: plugin.registrationId
  }
  const session = createLyricSearchSession({
    epoch: 3,
    getAccountEpoch: () => 3,
    builtInProvider: builtIn,
    resolvePluginProvider: selection => (selection.registrationId === plugin.registrationId ? {status: 'ready', provider: plugin} : {status: 'unavailable', error: new Error('missing')})
  })
  const pending = []
  for (let index = 1; index <= 10; index++) {
    session.selectSource(index % 2 === 0 ? pluginSelection : {kind: 'builtin'})
    pending.push(session.search({title: `  Song ${index} `, artist: ' Artist ', durationSeconds: 200 + index, forceRefresh: true}))
  }
  assert.equal(builtInRequests.length, 5)
  assert.equal(pluginRequests.length, 5)
  for (const item of builtInRequests) assert.equal(item.request.signal.aborted, true)
  for (const item of pluginRequests.slice(0, 4)) assert.equal(item.request.signal.aborted, true)
  assert.equal(pluginRequests[4].request.signal.aborted, false)
  assert.equal(pluginRequests[4].request.title, 'Song 10')
  assert.equal(pluginRequests[4].request.artist, 'Artist')
  assert.equal(pluginRequests[4].request.durationMs, 210000)
  assert.equal(pluginRequests[4].request.forceRefresh, true)
  assert.equal(pluginRequests[4].request.accountEpoch, 3)
  assert.equal(session.getState().loading, true)
  assert.equal(session.getState().searched, true)

  builtInRequests[0].resolve({candidates: [{...builtInCandidate, id: 1}], warning: 'late one'})
  builtInRequests[2].reject(new Error('late failure'))
  pluginRequests[0].resolve({candidates: [{...builtInCandidate, id: 2}]})
  await flush()
  assert.equal(session.getState().loading, true)
  assert.deepEqual(session.getState().candidates, [])
  assert.equal(session.getState().warning, '')
  assert.equal(session.getState().error, '')

  const finalCandidate = {...builtInCandidate, id: 10}
  pluginRequests[4].resolve({candidates: [finalCandidate], warning: 'final warning'})
  await pending[9]
  const settled = session.getState()
  assert.deepEqual(settled.candidates, [finalCandidate])
  assert.equal(settled.warning, 'final warning')
  assert.equal(settled.error, '')
  assert.equal(settled.loading, false)
  assert.equal(settled.selection.registrationId, plugin.registrationId)

  builtInRequests[1].reject(new Error('late two'))
  builtInRequests[3].resolve({candidates: [{...builtInCandidate, id: 7}]})
  builtInRequests[4].reject(new Error('late five'))
  pluginRequests[1].resolve({candidates: [{...builtInCandidate, id: 4}]})
  pluginRequests[2].reject(new Error('late six'))
  pluginRequests[3].resolve({candidates: [{...builtInCandidate, id: 8}]})
  await flush()
  assert.equal(session.getState(), settled)
  await Promise.all(pending)
})

test('latest rejection clears state while older successes stay ignored', async () => {
  const requests = []
  const builtIn = {
    kind: 'builtin',
    key: 'builtin',
    title: 'Built-in',
    search: request => {
      const gate = deferred()
      requests.push({request, ...gate})
      return gate.promise
    }
  }
  const session = createLyricSearchSession({
    epoch: 1,
    getAccountEpoch: () => 1,
    builtInProvider: builtIn,
    resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')}),
    formatError: cause => cause.message
  })
  const first = session.search({title: 'one', artist: ''})
  const second = session.search({title: 'two', artist: ''})
  requests[0].resolve({candidates: [builtInCandidate]})
  requests[1].reject(new Error('latest failed'))
  await Promise.all([first, second])
  assert.deepEqual(session.getState().candidates, [])
  assert.equal(session.getState().error, 'latest failed')
  assert.equal(session.getState().warning, '')
  assert.equal(session.getState().loading, false)
})

test('registry dispatches R09 callContext, maps ranked results and cancels with matching requestId', async () => {
  const harness = makeHarness()
  const [provider] = harness.registry.sync([makeExtension()])
  const selection = selectionFor(provider)
  const lookup = harness.registry.resolve(selection)
  assert.equal(lookup.status, 'ready')
  assert.equal(lookup.provider.kind, 'plugin')
  assert.equal(lookup.provider.registrationId, provider.registrationId)
  const {session, builtInCalls} = makeSession(harness.registry)
  session.selectSource(selection)
  const search = session.search({title: ' 红豆 ', artist: ' 王菲 ', durationSeconds: 243.456, forceRefresh: true})
  await flush()
  const dispatchCall = harness.dispatches()[0]
  assert.ok(dispatchCall)
  assert.equal(dispatchCall.args.pluginId, 'demo.music')
  assert.equal(dispatchCall.args.kind, 'extension')
  assert.deepEqual(dispatchCall.args.payload, {
    id: 'lyrics',
    contract: 'catalog.lyrics-search',
    version: 1,
    method: 'search',
    input: {title: '红豆', artist: '王菲', durationMs: 243456}
  })
  const context = dispatchCall.args.callContext
  assert.equal(typeof context.requestId, 'string')
  assert.equal(context.scope, 'foreground')
  assert.equal(context.authVersion, 'digest-a')
  assert.ok(context.remainingMs > 0 && context.remainingMs <= 8000)
  assert.equal('accountSession' in context, false)
  harness.pending.get(context.requestId).resolve([pluginResultItem])
  await search
  assert.equal(builtInCalls.length, 0)
  const state = session.getState()
  assert.equal(state.error, '')
  assert.equal(state.loading, false)
  assert.equal(state.candidates.length, 1)
  assert.equal(state.candidates[0].duration, 243.456)
  assert.equal(state.candidates[0].sourceLabel, 'Demo Lyrics')

  const second = session.search({title: '红豆', artist: '王菲'})
  await flush()
  const secondId = harness.dispatches()[1].args.callContext.requestId
  session.selectSource({kind: 'builtin'})
  assert.deepEqual(
    harness.cancels().map(call => call.args),
    [{requestId: secondId}]
  )
  await second

  session.selectSource(selection)
  const third = session.search({title: '红豆', artist: '王菲'})
  await flush()
  const thirdId = harness.dispatches()[2].args.callContext.requestId
  session.cancel()
  assert.deepEqual(harness.cancels().at(-1).args, {requestId: thirdId})
  assert.equal(session.getState().loading, false)
  await third

  session.selectSource(selection)
  const fourth = session.search({title: 'red', artist: 'wang'})
  await flush()
  const fourthId = harness.dispatches()[3].args.callContext.requestId
  const fifth = session.search({title: 'red two', artist: 'wang'})
  await flush()
  const fifthId = harness.dispatches()[4].args.callContext.requestId
  assert.notEqual(fourthId, fifthId)
  assert.ok(harness.cancels().some(call => call.args.requestId === fourthId))
  harness.pending.get(fifthId).resolve([pluginResultItem])
  await Promise.all([fourth, fifth])
  assert.equal(session.getState().candidates[0].id, 7)
})

test('selected plugin disappearing before search and mid-flight never falls back to built-in', async () => {
  const harness = makeHarness()
  const [provider] = harness.registry.sync([makeExtension()])
  const selection = selectionFor(provider)
  const {session, builtInCalls} = makeSession(harness.registry)
  session.selectSource(selection)
  harness.registry.sync([])
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(builtInCalls.length, 0)
  assert.equal(harness.calls.length, 0)
  assert.deepEqual(session.getState().selection, selection)
  assert.deepEqual(session.getState().candidates, [])
  assert.equal(session.getState().loading, false)
  assert.equal(session.getState().searched, true)
  assert.match(session.getState().error, /^not_found:/)
  assert.equal(session.getState().warning, '')

  const [reinstalled] = harness.registry.sync([makeExtension()])
  const secondSelection = selectionFor(reinstalled)
  session.selectSource(secondSelection)
  const pending = session.search({title: '红豆', artist: '王菲', durationSeconds: 240})
  await flush()
  const requestId = harness.dispatches()[0].args.callContext.requestId
  harness.registry.sync([])
  assert.deepEqual(
    harness.cancels().map(call => call.args),
    [{requestId}]
  )
  harness.pending.get(requestId).resolve([pluginResultItem])
  await pending
  assert.deepEqual(session.getState().selection, secondSelection)
  assert.deepEqual(session.getState().candidates, [])
  assert.equal(session.getState().loading, false)
  assert.match(session.getState().error, /^not_found:/)
  assert.equal(builtInCalls.length, 0)
})

test('revoked or removed provider declaration surfaces permission_denied before and mid-flight', async () => {
  const harness = makeHarness()
  const [provider] = harness.registry.sync([makeExtension()])
  const selection = selectionFor(provider)
  const {session, builtInCalls} = makeSession(harness.registry)
  session.selectSource(selection)
  harness.registry.sync([makeExtension({revoked: true})])
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(builtInCalls.length, 0)
  assert.equal(harness.dispatches().length, 0)
  assert.match(session.getState().error, /^permission_denied:/)
  assert.deepEqual(session.getState().selection, selection)

  harness.registry.sync([makeExtension({noProviders: true})])
  assert.equal(harness.registry.resolve(selection).status, 'unavailable')
  assert.equal(harness.registry.resolve(selection).error.code, 'permission_denied')

  const [active] = harness.registry.sync([makeExtension()])
  const activeSelection = selectionFor(active)
  session.selectSource(activeSelection)
  const pending = session.search({title: '红豆', artist: '王菲'})
  await flush()
  const requestId = harness.dispatches()[0].args.callContext.requestId
  harness.registry.sync([makeExtension({revoked: true})])
  assert.deepEqual(
    harness.cancels().map(call => call.args),
    [{requestId}]
  )
  harness.pending.get(requestId).resolve([pluginResultItem])
  await pending
  assert.deepEqual(session.getState().selection, activeSelection)
  assert.deepEqual(session.getState().candidates, [])
  assert.equal(session.getState().loading, false)
  assert.match(session.getState().error, /^permission_denied:/)
  assert.equal(builtInCalls.length, 0)
})

test('same-key re-registration rejects old registration and late payloads for digest and reinstall', async () => {
  const harness = makeHarness()
  const [first] = harness.registry.sync([makeExtension({digest: 'digest-a'})])
  const firstSelection = selectionFor(first)
  const {session, builtInCalls} = makeSession(harness.registry)
  session.selectSource(firstSelection)
  const oldSearch = session.search({title: '红豆', artist: '王菲'})
  await flush()
  const oldRequestId = harness.dispatches()[0].args.callContext.requestId
  const [second] = harness.registry.sync([makeExtension({digest: 'digest-b'})])
  const secondSelection = selectionFor(second)
  assert.equal(second.key, first.key)
  assert.notEqual(second.registrationId, first.registrationId)
  assert.deepEqual(
    harness.cancels().map(call => call.args),
    [{requestId: oldRequestId}]
  )
  harness.pending.get(oldRequestId).resolve([{...pluginResultItem, id: 1, title: '旧结果'}])
  await oldSearch
  assert.deepEqual(session.getState().selection, firstSelection)
  assert.deepEqual(session.getState().candidates, [])
  assert.match(session.getState().error, /^stale_context:/)
  assert.equal(builtInCalls.length, 0)
  const staleLookup = harness.registry.resolve(firstSelection)
  assert.equal(staleLookup.status, 'unavailable')
  assert.equal(staleLookup.error.code, 'stale_context')
  assert.equal(harness.registry.resolve(secondSelection).status, 'ready')

  session.selectSource(secondSelection)
  const newSearch = session.search({title: '红豆', artist: '王菲'})
  await flush()
  const newRequestId = harness.dispatches()[1].args.callContext.requestId
  assert.notEqual(newRequestId, oldRequestId)
  harness.pending.get(newRequestId).resolve([{...pluginResultItem, id: 2, title: '红豆'}])
  await newSearch
  assert.equal(session.getState().error, '')
  assert.equal(session.getState().candidates[0].id, 2)
  assert.equal(session.getState().candidates[0].trackName, '红豆')

  harness.registry.sync([makeExtension({digest: 'digest-c'})])
  const fresh = makeSession(harness.registry)
  fresh.session.selectSource(secondSelection)
  await fresh.session.search({title: '红豆', artist: '王菲'})
  assert.equal(harness.dispatches().length, 2)
  assert.equal(fresh.builtInCalls.length, 0)
  assert.match(fresh.session.getState().error, /^stale_context:/)
  assert.deepEqual(fresh.session.getState().selection, secondSelection)

  const reinstallHarness = makeHarness()
  const [installed] = reinstallHarness.registry.sync([makeExtension({digest: 'same'})])
  const installedSelection = selectionFor(installed)
  const reinstallSession = makeSession(reinstallHarness.registry)
  reinstallSession.session.selectSource(installedSelection)
  const oldInstalled = reinstallSession.session.search({title: '红豆', artist: '王菲'})
  await flush()
  const installedRequestId = reinstallHarness.dispatches()[0].args.callContext.requestId
  reinstallHarness.registry.sync([])
  const [readded] = reinstallHarness.registry.sync([makeExtension({digest: 'same'})])
  const readdedSelection = selectionFor(readded)
  assert.equal(readded.key, installed.key)
  assert.notEqual(readded.registrationId, installed.registrationId)
  assert.ok(reinstallHarness.cancels().some(call => call.args.requestId === installedRequestId))
  reinstallHarness.pending.get(installedRequestId).resolve([pluginResultItem])
  await oldInstalled
  assert.match(reinstallSession.session.getState().error, /^stale_context:/)
  assert.deepEqual(reinstallSession.session.getState().selection, installedSelection)
  assert.equal(reinstallSession.builtInCalls.length, 0)
  reinstallSession.session.selectSource(readdedSelection)
  const readdedSearch = reinstallSession.session.search({title: '红豆', artist: '王菲'})
  await flush()
  const readdedRequestId = reinstallHarness.dispatches()[1].args.callContext.requestId
  reinstallHarness.pending.get(readdedRequestId).resolve([{...pluginResultItem, id: 9}])
  await readdedSearch
  assert.equal(reinstallSession.session.getState().candidates[0].id, 9)
})

test('account switch and dispose cancel in-flight plugin calls and block late updates', async () => {
  const harness = makeHarness()
  const [provider] = harness.registry.sync([makeExtension()])
  const selection = selectionFor(provider)
  const {session, setEpoch} = makeSession(harness.registry)
  session.selectSource(selection)
  let notifications = 0
  const unsubscribe = session.subscribe(() => {
    notifications++
  })
  const pending = session.search({title: '红豆', artist: '王菲'})
  await flush()
  const requestId = harness.dispatches()[0].args.callContext.requestId
  const beforeDispose = session.getState()
  const notificationsBefore = notifications
  setEpoch(2)
  session.dispose()
  assert.deepEqual(
    harness.cancels().map(call => call.args),
    [{requestId}]
  )
  assert.equal(session.getState(), beforeDispose)
  harness.pending.get(requestId).resolve([pluginResultItem])
  await pending
  assert.equal(session.getState(), beforeDispose)
  assert.equal(notifications, notificationsBefore)
  unsubscribe()

  const fresh = makeSession(harness.registry, {epoch: 2})
  fresh.session.selectSource({kind: 'builtin'})
  const builtInPending = deferred()
  const old = makeSession(harness.registry, {epoch: 1, builtInSearch: () => builtInPending.promise})
  const oldPending = old.session.search({title: '旧会话', artist: ''})
  old.setEpoch(2)
  old.session.dispose()
  builtInPending.resolve({candidates: [builtInCandidate], warning: 'old'})
  await oldPending
  assert.deepEqual(fresh.session.getState(), {
    selection: {kind: 'builtin'},
    candidates: [],
    loading: false,
    searched: false,
    error: '',
    warning: ''
  })
  assert.equal(fresh.builtInCalls.length, 0)

  const epochBlocked = makeSession(harness.registry, {epoch: 1})
  const initialState = epochBlocked.session.getState()
  epochBlocked.setEpoch(2)
  await epochBlocked.session.search({title: '红豆', artist: '王菲'})
  assert.equal(epochBlocked.builtInCalls.length, 0)
  assert.equal(epochBlocked.session.getState(), initialState)
})

test('built-in warning propagation and resolved query compatibility remain intact', async () => {
  const builtInCalls = []
  const session = createLyricSearchSession({
    epoch: 1,
    getAccountEpoch: () => 1,
    builtInProvider: {
      kind: 'builtin',
      key: 'builtin',
      title: 'Built-in',
      search: request => {
        builtInCalls.push(request)
        return Promise.resolve({candidates: [builtInCandidate], warning: 'QQ 暂不可用'})
      }
    },
    resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')})
  })
  await session.search({title: '红豆', artist: '王菲', durationSeconds: 243, forceRefresh: true})
  assert.equal(builtInCalls.length, 1)
  assert.equal(builtInCalls[0].durationMs, 243000)
  assert.equal(session.getState().warning, 'QQ 暂不可用')
  assert.equal(session.getState().error, '')
  assert.deepEqual(session.getState().candidates, [builtInCandidate])

  const calls = []
  const result = {candidates: [builtInCandidate], warning: '部分来源不可用'}
  const searchFn = async (...args) => {
    calls.push(args)
    return result
  }
  const response = await searchBuiltInLyrics({title: '红豆', artist: '王菲', forceRefresh: false, durationSeconds: 243, resolvedQuery: true}, searchFn)
  assert.equal(response, result)
  assert.equal(calls[0][2], false)
  assert.equal(calls[0][4].resolvedQuery, true)
  assert.equal(calls[0][4].durationSeconds, 243)
})

test('real searchLyrics observes AbortSignal through lookupSongs and stops later orientations', async () => {
  const previousWindow = globalThis.window
  globalThis.window = new EventTarget()
  const ipcCalls = []
  const firstGate = deferred()
  let searchCalls = 0
  globalThis.r11DesktopIpc = async (command, args) => {
    ipcCalls.push({command, args})
    if (command === 'lyrics_search') {
      searchCalls++
      if (searchCalls === 1) return firstGate.promise
      return {candidates: []}
    }
    return null
  }
  try {
    const controller = new AbortController()
    const pending = desktop.searchLyrics('王菲 - 红豆', undefined, false, undefined, {durationSeconds: 240, signal: controller.signal})
    await flush()
    assert.equal(ipcCalls.filter(call => call.command === 'lyrics_search').length, 1)
    controller.abort()
    firstGate.resolve({candidates: [{...builtInCandidate}]})
    await assert.rejects(pending, error => error.name === 'AbortError')
    assert.equal(ipcCalls.filter(call => call.command === 'lyrics_search').length, 1)
  } finally {
    globalThis.window = previousWindow
  }
})

test('real desktop search preserves warnings and ranking through built-in lyric search', async () => {
  const previousWindow = globalThis.window
  globalThis.window = new EventTarget()
  const ipcCalls = []
  globalThis.r11DesktopIpc = async (command, args) => {
    ipcCalls.push({command, args})
    if (command === 'lyrics_search') {
      return {
        candidates: [
          {provider: 'qq', id: 1, trackName: '其他歌曲', artistName: '其他歌手', duration: 240, syncedLyrics: '[00:01]x'},
          {provider: 'netease', id: 2, trackName: '红豆', artistName: '王菲', duration: 243, syncedLyrics: '[00:01]红豆'}
        ],
        warning: 'QQ 暂不可用'
      }
    }
    return null
  }
  try {
    const result = await desktop.searchBuiltInLyrics({title: '红豆', artist: '王菲', forceRefresh: true, durationSeconds: 243, resolvedQuery: true})
    assert.equal(result.warning, 'QQ 暂不可用')
    assert.deepEqual(
      result.candidates.map(item => item.id),
      [2, 1]
    )
    const call = ipcCalls.find(item => item.command === 'lyrics_search')
    assert.equal(call.args.title, '红豆')
    assert.equal(call.args.artist, '王菲')
    assert.equal(call.args.forceRefresh, true)
  } finally {
    globalThis.window = previousWindow
  }
})

const uiMockModules = new Map([
  ['/src/features/plugins/host', 'host'],
  ['/src/features/plugins/workspace', 'workspace'],
  ['/src/services/desktopApi', 'desktopApi'],
  ['/src/services/userErrors', 'userErrors'],
  ['/src/services/platform', 'platform'],
  ['/src/features/lyrics/saveTrackLyrics', 'saveTrackLyrics'],
  ['/src/shared/useModalFocus', 'useModalFocus'],
  ['/src/shared/useOverlayDismiss', 'useOverlayDismiss'],
  ['/src/shared/ActionMenu', 'ActionMenu'],
  ['/src/shared/MobilePage', 'MobilePage'],
  ['/src/shared/icons', 'icons']
])
const uiMockContents = {
  host: `
    import {useSyncExternalStore} from 'react'
    const state = {extensions: []}
    const listeners = new Set()
    const subscribe = listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    export const useDesktopExtensions = selector => useSyncExternalStore(subscribe, () => selector(state), () => selector(state))
    useDesktopExtensions.getState = () => state
    useDesktopExtensions.subscribe = subscribe
    export const dispatchProviderExtension = (...args) => globalThis.r11Ui.dispatch(...args)
    export const __setHostExtensions = extensions => {
      state.extensions = extensions
      for (const listener of [...listeners]) listener(state)
    }
  `,
  workspace: `
    export const providesContract = (grants, contract) =>
      grants.some(grant => grant.name === 'extensions.provide' && (!grant.scope || (Array.isArray(grant.scope.contracts) && grant.scope.contracts.includes(contract))))
  `,
  desktopApi: `
    export const commandErrorMessage = cause => (cause && cause.message) || String(cause)
    export const inDesktopShell = true
    export const getStoredLyrics = (...args) => globalThis.r11Ui.getStoredLyrics(...args)
    export const clearStoredLyrics = (...args) => globalThis.r11Ui.clearStoredLyrics(...args)
    export const searchLyrics = (...args) => globalThis.r11Ui.searchLyrics(...args)
  `,
  userErrors: `export const commandErrorMessage = cause => (cause && cause.message) || String(cause)`,
  platform: `export const isMobile = false, isIOS = false, isOHOS = false, isAndroid = false, isLargeScreen = false`,
  saveTrackLyrics: `export const saveTrackLyrics = (...args) => globalThis.r11Ui.saveTrackLyrics(...args)`,
  useModalFocus: `export const useModalFocus = () => {}`,
  useOverlayDismiss: `export const useOverlayDismiss = () => {}`,
  ActionMenu: `
    import {createElement} from 'react'
    export const ActionMenu = ({label, icon, children}) =>
      createElement('div', {'data-action-menu': label},
        createElement('span', {'data-source-label': ''}, icon),
        typeof children === 'function' ? children(() => {}) : children)
  `,
  MobilePage: `
    import {createElement} from 'react'
    export const MobilePage = ({children}) => createElement('section', {className: 'mock-mobile-page'}, children)
  `,
  icons: `
    import {createElement} from 'react'
    const Icon = props => createElement('svg', props)
    export const Check = Icon
    export const ChevronRight = Icon
    export const ClipboardPaste = Icon
    export const LoaderCircle = Icon
    export const Music2 = Icon
    export const Search = Icon
    export const UserRound = Icon
    export const X = Icon
    export const ListFilter = Icon
    export const Trash2 = Icon
  `
}
let uiModulePromise
function loadUiModule() {
  uiModulePromise ??= build({
    stdin: {
      contents: `
        export {TrackLyricsDialog} from './src/features/lyrics/TrackLyricsDialog'
        export {__setHostExtensions} from './src/features/plugins/host'
        export {lyricProviderListenerCount} from './src/features/plugins/lyricProviders'
      `,
      resolveDir: process.cwd()
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    loader: {'.css': 'empty'},
    external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', '@tanstack/react-query'],
    plugins: [
      {
        name: 'r11-ui-mocks',
        setup(builder) {
          builder.onResolve({filter: /.*/}, args => {
            if (!args.path.startsWith('.') && !args.path.startsWith('/')) return undefined
            const resolved = resolve(args.resolveDir, args.path)
              .replaceAll('\\', '/')
              .replace(/\.(?:ts|tsx|mjs|js)$/, '')
            for (const [suffix, name] of uiMockModules) {
              if (resolved.endsWith(suffix)) return {path: name, namespace: 'r11uimock'}
            }
            return undefined
          })
          builder.onLoad({filter: /.*/, namespace: 'r11uimock'}, ({path}) => ({loader: 'js', contents: uiMockContents[path]}))
        }
      }
    ]
  }).then(result => {
    const module = {exports: {}}
    new Function('require', 'module', 'exports', result.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
    return module.exports
  })
  return uiModulePromise
}

const dialogTrack = {
  id: 'bilibili:BVtest:1',
  source: {provider: 'bilibili', bvid: 'BVtest', cid: 1, page: 1},
  title: '红豆',
  artist: '王菲',
  album: '唱游',
  durationSeconds: 243
}

let uiDom
let uiTestingPromise
function ensureUiDom() {
  if (!uiDom) {
    uiDom = installDom()
    uiDom.window.matchMedia = media => ({media, matches: false, addEventListener() {}, removeEventListener() {}})
  }
  return uiDom
}
function loadUiTesting() {
  ensureUiDom()
  uiTestingPromise ??= import('@testing-library/react')
  return uiTestingPromise
}
after(() => {
  if (uiDom) {
    removeDom(uiDom)
    uiDom = null
  }
})

async function createUiFixture(t) {
  const ui = await loadUiModule()
  ensureUiDom()
  const testing = await loadUiTesting()
  const previousUi = globalThis.r11Ui
  globalThis.r11Ui = {
    searchLyrics: async () => ({candidates: []}),
    dispatch: async () => [],
    saveTrackLyrics: async () => undefined,
    getStoredLyrics: async () => null,
    clearStoredLyrics: async () => null
  }
  ui.__setHostExtensions([])
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
  const views = []
  t.after(() => {
    for (const view of views) view.unmount()
    client.clear()
    ui.__setHostExtensions([])
    if (previousUi === undefined) Reflect.deleteProperty(globalThis, 'r11Ui')
    else globalThis.r11Ui = previousUi
  })
  return {
    ui,
    testing,
    r11Ui: globalThis.r11Ui,
    setExtensions: extensions => ui.__setHostExtensions(extensions),
    renderDialog(props = {}, {strictMode = false} = {}) {
      const baseProps = {track: dialogTrack, stored: null, onClose: () => {}, ...props}
      const tree = createElement(QueryClientProvider, {client}, createElement(ui.TrackLyricsDialog, baseProps))
      const view = testing.render(strictMode ? createElement(StrictMode, null, tree) : tree)
      views.push(view)
      return view
    }
  }
}

test('dialog wires plugin source selection, unavailable label and built-in reset', async t => {
  const fixture = await createUiFixture(t)
  const {act, fireEvent, waitFor} = fixture.testing
  const searchCalls = []
  const dispatches = []
  fixture.r11Ui.searchLyrics = async (...args) => {
    searchCalls.push(args)
    return {candidates: [builtInCandidate]}
  }
  fixture.r11Ui.dispatch = async (plugin, kind, payload, callContext) => {
    dispatches.push({plugin, kind, payload, callContext})
    return [pluginResultItem]
  }
  fixture.setExtensions([makeExtension()])
  const view = fixture.renderDialog()
  const label = () => view.container.querySelector('[data-source-label]')?.textContent
  assert.equal(label(), '全部平台')

  fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  assert.equal(label(), 'Demo Lyrics')
  assert.equal(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}).getAttribute('aria-checked'), 'true')

  fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.ok(view.getByText('红豆')))
  assert.equal(searchCalls.length, 0)
  assert.equal(dispatches.length, 1)
  assert.equal(dispatches[0].plugin, 'demo.music')
  assert.equal(dispatches[0].payload.contract, 'catalog.lyrics-search')
  assert.equal(dispatches[0].payload.method, 'search')
  assert.ok(dispatches[0].callContext.requestId)
  assert.match(view.container.textContent, /Demo Lyrics · 逐行/)

  await act(async () => {
    fixture.setExtensions([])
  })
  assert.equal(label(), 'Demo Lyrics（不可用）')

  fireEvent.click(view.getByRole('menuitemradio', {name: '全部平台'}))
  assert.equal(label(), '全部平台')
  assert.equal(view.getByRole('menuitemradio', {name: '全部平台'}).getAttribute('aria-checked'), 'true')
  await waitFor(() => assert.equal(view.queryByText('Demo Lyrics · 逐行'), null))

  await act(async () => {
    fixture.setExtensions([makeExtension({digest: 'digest-b'})])
  })
  fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  assert.equal(label(), 'Demo Lyrics')
  fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.equal(dispatches.length, 2))
  assert.equal(dispatches[1].plugin, 'demo.music')
})

test('dialog manual import saves and cancels an in-flight plugin search', async t => {
  const fixture = await createUiFixture(t)
  const {act, fireEvent, waitFor} = fixture.testing
  const calls = []
  const pending = new Map()
  const invoker = createExtensionInvoker(async (command, args) => {
    calls.push({command, args})
    if (command === 'extension_dispatch') {
      const gate = deferred()
      pending.set(args.callContext.requestId, gate)
      return gate.promise
    }
    return undefined
  })
  fixture.r11Ui.dispatch = (plugin, kind, payload, callContext) => invoker(plugin, kind, payload, undefined, callContext)
  let builtInCalls = 0
  fixture.r11Ui.searchLyrics = async () => {
    builtInCalls++
    return {candidates: []}
  }
  const saveGate = deferred()
  const savedArgs = []
  fixture.r11Ui.saveTrackLyrics = (...args) => {
    savedArgs.push(args)
    return saveGate.promise
  }
  const saved = {trackId: dialogTrack.id, provider: 'local', providerLyricId: '0', rawText: '[00:01]红豆', parsedJson: '[]', biasMs: 0, biasSource: 'none', selectedManually: true}
  let savedValue
  let closed = 0
  fixture.setExtensions([makeExtension()])
  const view = fixture.renderDialog({
    onSaved: value => {
      savedValue = value
    },
    onClose: () => {
      closed++
    }
  })
  fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.equal(calls.filter(call => call.command === 'extension_dispatch').length, 1))
  const requestId = calls.find(call => call.command === 'extension_dispatch').args.callContext.requestId
  assert.match(view.container.textContent, /搜索中/)

  fireEvent.click(view.getByRole('button', {name: /粘贴歌词/}))
  const textarea = view.getByLabelText('粘贴歌词内容')
  fireEvent.change(textarea, {target: {value: '[00:01]红豆'}})
  await act(async () => {
    fireEvent.submit(textarea.closest('form'))
  })
  await waitFor(() => assert.equal(calls.filter(call => call.command === 'extension_cancel').length, 1))
  assert.equal(calls.find(call => call.command === 'extension_cancel').args.requestId, requestId)
  assert.equal(savedArgs.length, 1)
  assert.equal(savedArgs[0][0], dialogTrack)
  assert.equal(savedArgs[0][1].provider, 'local')
  assert.equal(savedArgs[0][1].syncedLyrics, '[00:01]红豆')
  assert.equal(savedArgs[0][2], false)
  assert.equal(builtInCalls, 0)

  pending.get(requestId).resolve([pluginResultItem])
  await act(async () => {
    saveGate.resolve(saved)
  })
  await waitFor(() => assert.equal(closed, 1))
  assert.equal(savedValue, saved)
})

test('dialog keeps built-in warning and onPick behavior', async t => {
  const fixture = await createUiFixture(t)
  const {fireEvent, waitFor} = fixture.testing
  const searchCalls = []
  fixture.r11Ui.searchLyrics = async (...args) => {
    searchCalls.push(args)
    return {candidates: [builtInCandidate], warning: 'QQ 暂不可用'}
  }
  const picked = []
  let closed = 0
  const view = fixture.renderDialog({
    onPick: (candidate, updateMetadata) => {
      picked.push([candidate, updateMetadata])
    },
    onClose: () => {
      closed++
    }
  })
  fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.ok(view.getByText('红豆')))
  assert.match(view.container.textContent, /QQ 暂不可用/)
  assert.equal(searchCalls.length, 1)
  assert.equal(searchCalls[0][0], '红豆')
  assert.equal(searchCalls[0][1], '王菲')
  assert.equal(searchCalls[0][2], true)
  assert.equal(searchCalls[0][4].durationSeconds, 243)

  fireEvent.click(view.getByText('红豆').closest('button'))
  assert.equal(picked.length, 1)
  assert.deepEqual(picked[0][0], builtInCandidate)
  assert.equal(picked[0][1], false)
  assert.equal(closed, 1)
})

test('dialog clear action saves cleared lyrics and closes', async t => {
  const fixture = await createUiFixture(t)
  const {fireEvent, waitFor} = fixture.testing
  const stored = {trackId: dialogTrack.id, provider: 'netease', providerLyricId: '11', rawText: '[00:01]红豆', parsedJson: '[]', biasMs: 0, biasSource: 'none', selectedManually: false}
  const cleared = {trackId: dialogTrack.id, provider: 'local', providerLyricId: 'cleared', rawText: '', parsedJson: '[]', biasMs: 0, biasSource: 'none', selectedManually: true}
  const clearCalls = []
  fixture.r11Ui.clearStoredLyrics = async expected => {
    clearCalls.push(expected)
    return cleared
  }
  const saved = []
  let closed = 0
  const view = fixture.renderDialog({
    stored,
    onSaved: value => saved.push(value),
    onClose: () => {
      closed++
    }
  })
  fireEvent.click(view.getByRole('button', {name: /移除当前歌词/}))
  fireEvent.click(view.getByRole('button', {name: '确认移除'}))
  await waitFor(() => assert.equal(closed, 1))
  assert.equal(clearCalls.length, 1)
  assert.equal(clearCalls[0], stored)
  assert.equal(saved[0], cleared)
})

test('unscoped to scoped grant transition rotates registrationId and searchPluginLyrics trims and honors signal', async () => {
  const harness = makeHarness()
  const unscopedExt = {
    ...makeExtension(),
    grants: [{name: 'extensions.provide'}]
  }
  const [first] = harness.registry.sync([unscopedExt])
  const [second] = harness.registry.sync([makeExtension()])
  assert.equal(first.key, second.key)
  assert.notEqual(first.registrationId, second.registrationId)

  const received = []
  globalThis.r11Core.dispatch = async (...args) => {
    received.push(args)
    return [pluginResultItem]
  }
  const mapped = await core.searchPluginLyrics(second, '  红豆  ', ' 王菲 ', 243.456)
  assert.equal(received.length, 1)
  assert.deepEqual(received[0][2].input, {title: '红豆', artist: '王菲', durationMs: 243456})
  assert.equal(received[0][3].authScope, 'foreground')
  assert.equal(mapped[0].duration, 243.456)

  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(core.searchPluginLyrics(second, '红豆', '王菲', 243, {signal: aborted.signal}), error => error.code === 'cancelled')
  assert.equal(received.length, 1)
  assert.deepEqual(await core.searchPluginLyrics(second, '   ', '王菲', 243), [])
  assert.equal(received.length, 1)
})

test('dialog never falls back to built-in when selected plugin disappears, revokes, or re-registers mid-flight', async t => {
  const fixture = await createUiFixture(t)
  const {act, fireEvent, waitFor} = fixture.testing
  const calls = []
  const pending = new Map()
  const invoker = createExtensionInvoker(async (command, args) => {
    calls.push({command, args})
    if (command === 'extension_dispatch') {
      const gate = deferred()
      pending.set(args.callContext.requestId, gate)
      return gate.promise
    }
    return undefined
  })
  fixture.r11Ui.dispatch = (plugin, kind, payload, callContext) => invoker(plugin, kind, payload, undefined, callContext)
  let builtInCalls = 0
  fixture.r11Ui.searchLyrics = async () => {
    builtInCalls++
    return {candidates: [builtInCandidate]}
  }

  fixture.setExtensions([makeExtension({digest: 'digest-1'})])
  const view = fixture.renderDialog()
  fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))

  // Disappear BEFORE clicking search -> explicit error, 0 built-in fallback
  await act(async () => {
    fixture.setExtensions([])
  })
  assert.equal(view.container.querySelector('[data-source-label]')?.textContent, 'Demo Lyrics（不可用）')
  fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.match(view.getByRole('alert').textContent, /不可用/))
  assert.equal(builtInCalls, 0)
  assert.equal(calls.length, 0)

  // Re-register and search -> revoke MID-FLIGHT -> cancels via extension_cancel, surfaces permission_denied, ignores late result
  await act(async () => {
    fixture.setExtensions([makeExtension({digest: 'digest-2'})])
  })
  fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.equal(calls.filter(call => call.command === 'extension_dispatch').length, 1))
  const firstId = calls.find(call => call.command === 'extension_dispatch').args.callContext.requestId
  await act(async () => {
    fixture.setExtensions([makeExtension({digest: 'digest-2', revoked: true})])
  })
  await waitFor(() => assert.equal(calls.filter(call => call.command === 'extension_cancel').length, 1))
  assert.equal(calls.find(call => call.command === 'extension_cancel').args.requestId, firstId)
  pending.get(firstId).resolve([pluginResultItem])
  await waitFor(() => assert.match(view.getByRole('alert').textContent, /授权已撤销/))
  assert.equal(view.queryByText('红豆'), null)
  assert.equal(builtInCalls, 0)

  // Re-grant and search -> same-key re-registration MID-FLIGHT -> cancels and rejects late payload
  await act(async () => {
    fixture.setExtensions([makeExtension({digest: 'digest-3'})])
  })
  fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.equal(calls.filter(call => call.command === 'extension_dispatch').length, 2))
  const secondId = calls.filter(call => call.command === 'extension_dispatch')[1].args.callContext.requestId
  await act(async () => {
    fixture.setExtensions([makeExtension({digest: 'digest-4'})])
  })
  await waitFor(() => assert.equal(calls.filter(call => call.command === 'extension_cancel').length, 2))
  assert.equal(calls.filter(call => call.command === 'extension_cancel')[1].args.requestId, secondId)
  pending.get(secondId).resolve([pluginResultItem])
  await waitFor(() => assert.match(view.getByRole('alert').textContent, /重新注册或更新/))
  assert.equal(view.queryByText('红豆'), null)
  assert.equal(builtInCalls, 0)
})

test('dialog account switch and unmount send extension_cancel and ignore late responses', async t => {
  const fixture = await createUiFixture(t)
  const {act, fireEvent, waitFor} = fixture.testing
  const calls = []
  const pending = new Map()
  const invoker = createExtensionInvoker(async (command, args) => {
    calls.push({command, args})
    if (command === 'extension_dispatch') {
      const gate = deferred()
      pending.set(args.callContext.requestId, gate)
      return gate.promise
    }
    return undefined
  })
  fixture.r11Ui.dispatch = (plugin, kind, payload, callContext) => invoker(plugin, kind, payload, undefined, callContext)
  fixture.setExtensions([makeExtension()])

  let closed = 0
  const view1 = fixture.renderDialog({
    onClose: () => {
      closed++
    }
  })
  fireEvent.click(view1.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  fireEvent.click(view1.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.equal(calls.filter(call => call.command === 'extension_dispatch').length, 1))
  const firstId = calls.find(call => call.command === 'extension_dispatch').args.callContext.requestId
  await act(async () => {
    window.dispatchEvent(new Event('bilimusic-account-changing'))
  })
  assert.equal(closed, 1)
  assert.equal(calls.filter(call => call.command === 'extension_cancel').length, 1)
  assert.equal(calls.find(call => call.command === 'extension_cancel').args.requestId, firstId)
  pending.get(firstId).resolve([pluginResultItem])
  view1.unmount()

  const view2 = fixture.renderDialog()
  fireEvent.click(view2.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  fireEvent.click(view2.getByRole('button', {name: '搜索歌词'}))
  await waitFor(() => assert.equal(calls.filter(call => call.command === 'extension_dispatch').length, 2))
  const secondId = calls.filter(call => call.command === 'extension_dispatch')[1].args.callContext.requestId
  view2.unmount()
  assert.equal(calls.filter(call => call.command === 'extension_cancel').length, 2)
  assert.equal(calls.filter(call => call.command === 'extension_cancel')[1].args.requestId, secondId)
  pending.get(secondId).resolve([pluginResultItem])
  await flush()
})

test('dialog blocks stale plugin candidates on same-tick click after uninstall, revoke or re-register on both save and chapter onPick paths while keeping manual paste working', async t => {
  const fixture = await createUiFixture(t)
  const {act, fireEvent, waitFor} = fixture.testing
  let builtInCalls = 0
  let saveCalls = 0
  let pickCalls = 0
  let lastSavedCandidate = null
  let lastPickedCandidate = null
  fixture.r11Ui.searchLyrics = async () => {
    builtInCalls++
    return {candidates: []}
  }
  fixture.r11Ui.saveTrackLyrics = async (_track, candidate) => {
    saveCalls++
    lastSavedCandidate = candidate
    return {trackId: 'track-1', provider: candidate.provider, providerLyricId: String(candidate.id), rawText: candidate.syncedLyrics || candidate.plainLyrics || '', parsedJson: '[]', biasMs: 0, biasSource: 'none', selectedManually: true, writeToken: 'tok', accountSession: 's1'}
  }
  fixture.r11Ui.dispatch = async () => [pluginResultItem]

  const invalidate = (mode, prefix) => {
    if (mode === 'uninstall') fixture.setExtensions([])
    else if (mode === 'revoke') fixture.setExtensions([makeExtension({digest: `${prefix}-${mode}-1`, revoked: true})])
    else fixture.setExtensions([makeExtension({digest: `${prefix}-${mode}-2`})])
  }

  // Path 1: chapter selection (onPick) — hold old button, invalidate + click oldButton in same act
  for (const mode of ['uninstall', 'revoke', 'reregister']) {
    fixture.setExtensions([makeExtension({digest: `pick-${mode}-1`})])
    const view = fixture.renderDialog({
      onPick: candidate => {
        pickCalls++
        lastPickedCandidate = candidate
      }
    })
    fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
    fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
    await waitFor(() => assert.ok(view.queryByText('红豆')))
    const oldButton = view.getByText('红豆').closest('button')

    await act(async () => {
      invalidate(mode, 'pick')
      fireEvent.click(oldButton)
    })

    assert.equal(pickCalls, 0, `stale plugin candidate must not invoke onPick after ${mode}`)
    assert.equal(view.queryByText('红豆'), null, `stale candidate remained visible after ${mode}`)
    assert.match(document.querySelector('[data-source-label]')?.textContent ?? '', /Demo Lyrics（不可用）/)
    assert.ok(view.getByRole('alert').textContent.length > 0)
    assert.equal(builtInCalls, 0)
    view.unmount()
  }

  // Manual paste still works on chapter onPick path even while plugin source is unavailable
  fixture.setExtensions([makeExtension({digest: 'pick-manual-1'})])
  let pickClosed = 0
  const pickView = fixture.renderDialog({
    onPick: candidate => {
      pickCalls++
      lastPickedCandidate = candidate
    },
    onClose: () => {
      pickClosed++
    }
  })
  fireEvent.click(pickView.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  await act(async () => {
    fixture.setExtensions([])
  })
  fireEvent.click(pickView.getByRole('button', {name: /粘贴歌词/}))
  const pickTextarea = pickView.getByLabelText('粘贴歌词内容')
  fireEvent.change(pickTextarea, {target: {value: '[00:02.00]章节手动粘贴'}})
  await act(async () => {
    fireEvent.submit(pickTextarea.closest('form'))
  })
  assert.equal(pickCalls, 1)
  assert.equal(pickClosed, 1)
  assert.equal(lastPickedCandidate.provider, 'local')
  assert.equal(lastPickedCandidate.syncedLyrics, '[00:02.00]章节手动粘贴')
  pickView.unmount()

  // Path 2: normal save path — hold old button, invalidate + click oldButton in same act for all 3 modes
  for (const mode of ['uninstall', 'revoke', 'reregister']) {
    fixture.setExtensions([makeExtension({digest: `save-${mode}-1`})])
    const view = fixture.renderDialog()
    fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
    fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
    await waitFor(() => assert.ok(view.queryByText('红豆')))
    const oldButton = view.getByText('红豆').closest('button')

    await act(async () => {
      invalidate(mode, 'save')
      fireEvent.click(oldButton)
    })

    assert.equal(saveCalls, 0, `stale plugin candidate must not invoke saveTrackLyrics after ${mode}`)
    assert.equal(view.queryByText('红豆'), null)
    assert.match(document.querySelector('[data-source-label]')?.textContent ?? '', /Demo Lyrics（不可用）/)
    assert.equal(builtInCalls, 0)
    view.unmount()
  }

  // Manual paste/import remains available on normal save path while selected plugin is unavailable
  fixture.setExtensions([makeExtension({digest: 'save-manual-1'})])
  let savedCount = 0
  let closedCount = 0
  const view = fixture.renderDialog({
    onSaved: () => {
      savedCount++
    },
    onClose: () => {
      closedCount++
    }
  })
  fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
  await act(async () => {
    fixture.setExtensions([])
  })
  fireEvent.click(view.getByRole('button', {name: /粘贴歌词/}))
  const textarea = view.getByLabelText('粘贴歌词内容')
  fireEvent.change(textarea, {target: {value: '[00:01.00]手动粘贴歌词'}})
  await act(async () => {
    fireEvent.submit(textarea.closest('form'))
  })
  await waitFor(() => assert.equal(saveCalls, 1))
  assert.equal(lastSavedCandidate.provider, 'local')
  assert.equal(savedCount, 1)
  assert.equal(closedCount, 1)
  assert.equal(builtInCalls, 0)
  view.unmount()
})

test('lyricSearch session canUseCandidate validates real mapped plugin candidates and keeps constructor side-effect-free', async () => {
  let available = true
  let registrationId = 'reg-1'
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const [pluginCandidate] = core.mapPluginLyricCandidates([pluginResultItem], 'Demo Lyrics')
  assert.equal(pluginCandidate.provider, 'local')

  const session = core.createLyricSearchSession({
    epoch: 1,
    getAccountEpoch: () => 1,
    resolvePluginProvider: selection => {
      if (!available || selection.registrationId !== registrationId) {
        return {status: 'unavailable', error: new Error('歌词插件来源已失效')}
      }
      return {
        status: 'ready',
        provider: {
          kind: 'plugin',
          key: selection.key,
          title: selection.title,
          plugin: selection.plugin,
          providerId: selection.providerId,
          registrationId,
          search: async () => ({candidates: [pluginCandidate]})
        }
      }
    },
    subscribeProviderChanges: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  })
  // Constructor must not attach global provider listeners until subscribed.
  assert.equal(listeners.size, 0)

  session.selectSource({
    kind: 'plugin',
    key: 'demo.lyrics:search',
    plugin: 'demo.lyrics',
    providerId: 'search',
    title: 'Demo Lyrics',
    registrationId: 'reg-1'
  })
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(session.getState().candidates.length, 1)
  assert.equal(session.canUseCandidate(pluginCandidate), true)
  // Unreturned local candidate must never bypass search-result ownership check.
  assert.equal(session.canUseCandidate({...pluginCandidate}), false)

  // Even without active subscription, direct re-check rejects real mapped plugin candidate after re-registration!
  registrationId = 'reg-2'
  assert.equal(session.canUseCandidate(pluginCandidate), false)
  assert.equal(session.getState().candidates.length, 0)

  // Subscribing attaches exactly one provider listener; unsubscribing detaches it back to zero.
  const unsubscribe = session.subscribe(() => {})
  assert.equal(listeners.size, 1)
  session.selectSource({
    kind: 'plugin',
    key: 'demo.lyrics:search',
    plugin: 'demo.lyrics',
    providerId: 'search',
    title: 'Demo Lyrics',
    registrationId: 'reg-2'
  })
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(session.getState().candidates.length, 1)
  available = false
  notify()
  assert.equal(session.getState().candidates.length, 0)
  assert.equal(session.canUseCandidate(pluginCandidate), false)
  assert.match(session.getState().error, /已失效/)

  unsubscribe()
  assert.equal(listeners.size, 0)
  session.dispose()
  assert.equal(listeners.size, 0)
})

test('dialog in StrictMode returns providerListeners.size to baseline across repeated mount and unmount', async t => {
  const fixture = await createUiFixture(t)
  const {fireEvent, waitFor} = fixture.testing
  fixture.r11Ui.dispatch = async () => [pluginResultItem]
  fixture.setExtensions([makeExtension()])
  const baseline = fixture.ui.lyricProviderListenerCount()
  assert.equal(baseline, 0)

  for (let round = 0; round < 3; round++) {
    const view = fixture.renderDialog({}, {strictMode: true})
    assert.equal(fixture.ui.lyricProviderListenerCount(), baseline + 1, `round ${round} mounted`)
    if (round === 1) {
      fireEvent.click(view.getByRole('menuitemradio', {name: 'Demo Lyrics'}))
      fireEvent.click(view.getByRole('button', {name: '搜索歌词'}))
      await waitFor(() => assert.ok(view.queryByText('红豆')))
    }
    view.unmount()
    assert.equal(fixture.ui.lyricProviderListenerCount(), baseline, `round ${round} unmounted leaked provider listener`)
  }
})
