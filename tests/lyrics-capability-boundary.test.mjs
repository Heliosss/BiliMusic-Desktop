import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const stubs = {
  '../../services/accountScope': 'export const accountEpoch = () => 1',
  '../../services/desktopApi': 'export const searchLyrics = async () => ({candidates: []})',
  '../../services/userErrors': 'export const commandErrorMessage = cause => String(cause?.message ?? cause)'
}

const bundle = await build({
  stdin: {
    contents: `
      export * as domain from './src/domain/capabilitySelection.ts'
      export * as legacy from './src/features/plugins/capabilitySelection.ts'
      export {createBuiltInLyricProvider, createLyricSearchSession, searchBuiltInLyrics} from './src/features/lyrics/lyricSearch.ts'
    `,
    resolveDir: process.cwd(),
    loader: 'js'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  logLevel: 'silent',
  plugins: [
    {
      name: 'lyrics-boundary-stubs',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'lyrics-stub'} : null))
        builder.onLoad({filter: /.*/, namespace: 'lyrics-stub'}, ({path}) => ({loader: 'js', contents: stubs[path]}))
      }
    }
  ]
})

const core = (() => {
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

function builtInProvider(key, search, title = key) {
  return {kind: 'builtin', key, title, search}
}

function builtInCandidate(id = 'builtin') {
  return {
    provider: 'netease',
    id,
    trackName: '红豆',
    artistName: '王菲',
    albumName: '唱游',
    duration: 243,
    instrumental: false,
    syncedLyrics: '[00:01]红豆'
  }
}

test('selectBuiltInProvider sorts deterministically, prefers the default key and rejects missing explicit keys without fallback', () => {
  const providers = [
    {key: 'zeta', title: 'Zeta'},
    {key: 'builtin', title: 'Default'},
    {key: 'alpha', title: 'Alpha'}
  ]
  const original = providers.map(item => item.key)
  assert.deepEqual(core.domain.selectBuiltInProvider(providers), {status: 'selected', provider: {key: 'builtin', title: 'Default'}, source: 'default'})
  assert.deepEqual(core.domain.selectBuiltInProvider([...providers].reverse()), {status: 'selected', provider: {key: 'builtin', title: 'Default'}, source: 'default'})
  assert.deepEqual(core.domain.selectBuiltInProvider(providers, {preference: {kind: 'builtin', key: 'alpha'}}), {status: 'selected', provider: {key: 'alpha', title: 'Alpha'}, source: 'user'})
  assert.deepEqual(core.domain.selectBuiltInProvider(providers, {preference: {kind: 'builtin', key: 'missing'}}), {status: 'unavailable', reason: 'not_found'})
  assert.deepEqual(core.domain.selectBuiltInProvider(providers, {defaultKey: 'alpha'}), {status: 'selected', provider: {key: 'alpha', title: 'Alpha'}, source: 'default'})
  assert.deepEqual(core.domain.selectBuiltInProvider(providers, {defaultKey: 'missing'}), {status: 'selected', provider: {key: 'alpha', title: 'Alpha'}, source: 'default'})
  assert.deepEqual(core.domain.selectBuiltInProvider([{key: 'zeta'}, {key: 'alpha'}]), {status: 'selected', provider: {key: 'alpha'}, source: 'default'})
  assert.deepEqual(core.domain.selectBuiltInProvider([]), {status: 'unavailable', reason: 'not_found'})
  assert.deepEqual(
    providers.map(item => item.key),
    original
  )
  assert.equal(core.legacy.selectBuiltInProvider, core.domain.selectBuiltInProvider)
})

test('selectBuiltInProvider rejects duplicate keys deterministically in any input order', () => {
  const forward = [{key: 'builtin-alt'}, {key: 'builtin'}, {key: 'builtin-alt'}]
  const backward = [...forward].reverse()
  assert.deepEqual(core.domain.selectBuiltInProvider(forward), {status: 'unavailable', reason: 'duplicate_key'})
  assert.deepEqual(core.domain.selectBuiltInProvider(backward), {status: 'unavailable', reason: 'duplicate_key'})
  assert.deepEqual(core.domain.selectBuiltInProvider(forward, {preference: {kind: 'builtin', key: 'builtin'}}), {status: 'unavailable', reason: 'duplicate_key'})
})

test('createBuiltInLyricProvider keeps legacy defaults and accepts a keyed second built-in source', () => {
  const search = async () => ({candidates: []})
  const legacy = core.createBuiltInLyricProvider(search)
  assert.equal(legacy.kind, 'builtin')
  assert.equal(legacy.key, 'builtin')
  assert.equal(legacy.title, '内置歌词源')
  const alternate = core.createBuiltInLyricProvider(search, {key: 'builtin-alt', title: '备用内置歌词源'})
  assert.equal(alternate.key, 'builtin-alt')
  assert.equal(alternate.title, '备用内置歌词源')
})

test('session keeps legacy selection shape and resolves default and keyed built-in providers independently', async () => {
  const calls = []
  const defaultProvider = builtInProvider('builtin', async request => {
    calls.push({key: 'builtin', signal: request.signal})
    return {candidates: [builtInCandidate(1)]}
  })
  const alternateProvider = builtInProvider('builtin-alt', async request => {
    calls.push({key: 'builtin-alt', signal: request.signal})
    return {candidates: [builtInCandidate(2)]}
  })
  const session = core.createLyricSearchSession({
    epoch: 1,
    builtInProviders: [alternateProvider, defaultProvider],
    resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')})
  })

  assert.deepEqual(session.getState().selection, {kind: 'builtin'})
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(calls.at(-1).key, 'builtin')
  assert.deepEqual(session.getState().candidates, [builtInCandidate(1)])
  assert.deepEqual(session.getState().selection, {kind: 'builtin'})
  const defaultCandidate = session.getState().candidates[0]
  assert.equal(session.canUseCandidate(defaultCandidate), true)

  session.selectSource({kind: 'builtin', key: 'builtin-alt'})
  assert.deepEqual(session.getState().selection, {kind: 'builtin', key: 'builtin-alt'})
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(calls.at(-1).key, 'builtin-alt')
  assert.deepEqual(session.getState().candidates, [builtInCandidate(2)])
  const alternateCandidate = session.getState().candidates[0]
  assert.equal(session.canUseCandidate(defaultCandidate), false)
  assert.equal(session.canUseCandidate(alternateCandidate), true)

  session.selectSource({kind: 'builtin', key: 'builtin'})
  assert.deepEqual(session.getState().selection, {kind: 'builtin', key: 'builtin'})
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(calls.at(-1).key, 'builtin')
  assert.deepEqual(session.getState().candidates, [builtInCandidate(1)])

  session.selectSource({kind: 'builtin'})
  assert.deepEqual(session.getState().selection, {kind: 'builtin'})
  await session.search({title: '红豆', artist: '王菲'})
  assert.equal(calls.at(-1).key, 'builtin')
})

test('session rejects duplicate built-in keys at construction deterministically', () => {
  const search = async () => ({candidates: []})
  const duplicate = () => [builtInProvider('builtin', search), builtInProvider('builtin', search), builtInProvider('alpha', search)]
  for (const providers of [duplicate(), [...duplicate()].reverse()]) {
    assert.throws(
      () => core.createLyricSearchSession({epoch: 1, builtInProviders: providers, resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')})}),
      error => error instanceof Error && error.message === '内置歌词源 key 重复: builtin'
    )
  }
})

test('builtInProviders takes precedence over builtInProvider and an explicit empty list does not silently fall back', async () => {
  const used = []
  const alternate = builtInProvider('builtin-alt', async () => {
    used.push('builtin-alt')
    return {candidates: [builtInCandidate(2)]}
  })
  const single = builtInProvider('builtin', async () => {
    used.push('builtin')
    return {candidates: [builtInCandidate(1)]}
  })

  const both = core.createLyricSearchSession({
    epoch: 1,
    builtInProvider: single,
    builtInProviders: [alternate],
    resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')})
  })
  await both.search({title: '红豆', artist: '王菲'})
  assert.deepEqual(used, ['builtin-alt'])
  assert.deepEqual(both.getState().candidates, [builtInCandidate(2)])

  used.length = 0
  const empty = core.createLyricSearchSession({
    epoch: 1,
    builtInProvider: single,
    builtInProviders: [],
    resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')}),
    formatError: cause => cause.message
  })
  await empty.search({title: '红豆', artist: '王菲'})
  assert.deepEqual(used, [])
  assert.equal(empty.getState().error, '内置歌词源不可用')
  assert.deepEqual(empty.getState().candidates, [])
})

test('explicit missing built-in key is unavailable, never falls back and invalidates candidates', async () => {
  const calls = []
  const provider = builtInProvider('builtin', async () => {
    calls.push('builtin')
    return {candidates: [builtInCandidate(1)]}
  })
  const session = core.createLyricSearchSession({
    epoch: 1,
    builtInProviders: [provider],
    resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')}),
    formatError: cause => cause.message
  })
  session.selectSource({kind: 'builtin', key: 'missing'})
  await session.search({title: '红豆', artist: '王菲'})
  assert.deepEqual(calls, [])
  assert.equal(session.getState().error, '内置歌词源不可用')
  assert.deepEqual(session.getState().selection, {kind: 'builtin', key: 'missing'})
  assert.deepEqual(session.getState().candidates, [])

  const invalidated = core.createLyricSearchSession({
    epoch: 1,
    builtInProviders: [provider],
    initialSelection: {kind: 'builtin', key: 'missing'},
    resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')}),
    formatError: cause => cause.message
  })
  assert.equal(invalidated.canUseCandidate(builtInCandidate(1)), false)
  assert.equal(invalidated.getState().error, '内置歌词源不可用')
})

test('switching between built-in providers aborts the old request and rejects late results and candidates', async () => {
  const first = deferred()
  const second = deferred()
  const signals = []
  const firstProvider = builtInProvider('builtin', request => {
    signals.push(request.signal)
    return first.promise
  })
  const secondProvider = builtInProvider('builtin-alt', request => {
    signals.push(request.signal)
    return second.promise
  })
  const session = core.createLyricSearchSession({
    epoch: 1,
    builtInProviders: [firstProvider, secondProvider],
    resolvePluginProvider: () => ({status: 'unavailable', error: new Error('unused')})
  })

  const oldSearch = session.search({title: '红豆', artist: '王菲'})
  assert.equal(session.getState().loading, true)
  session.selectSource({kind: 'builtin', key: 'builtin-alt'})
  assert.equal(signals[0].aborted, true)
  const newSearch = session.search({title: '红豆', artist: '王菲'})
  second.resolve({candidates: [builtInCandidate(2)]})
  await newSearch
  assert.deepEqual(session.getState().candidates, [builtInCandidate(2)])
  const newCandidate = session.getState().candidates[0]
  assert.equal(session.canUseCandidate(newCandidate), true)

  first.resolve({candidates: [builtInCandidate(1)]})
  await oldSearch
  assert.deepEqual(session.getState().candidates, [builtInCandidate(2)])
  assert.equal(session.canUseCandidate(builtInCandidate(1)), false)
  assert.equal(session.canUseCandidate(newCandidate), true)
  assert.equal(session.getState().loading, false)
})

test('switching built-in to plugin and back keeps stale results and candidates tied to their selection', async () => {
  const pluginGate = deferred()
  const pluginSearch = request => {
    pluginSearch.signal = request.signal
    return pluginGate.promise
  }
  const pluginSelection = {kind: 'plugin', key: 'plugin-a', plugin: 'plugin-a', providerId: 'lyrics', title: 'Plugin A', registrationId: 'plugin-a#1'}
  const pluginProvider = {...pluginSelection, kind: 'plugin', search: pluginSearch}
  const builtInCalls = []
  const builtIn = builtInProvider('builtin-alt', async () => {
    builtInCalls.push('builtin-alt')
    return {candidates: [builtInCandidate(3)]}
  })
  const session = core.createLyricSearchSession({
    epoch: 1,
    builtInProviders: [builtIn],
    resolvePluginProvider: selection => (selection.registrationId === pluginSelection.registrationId ? {status: 'ready', provider: pluginProvider} : {status: 'unavailable', error: new Error('missing')})
  })

  session.selectSource(pluginSelection)
  const pendingPlugin = session.search({title: '红豆', artist: '王菲'})
  session.selectSource({kind: 'builtin', key: 'builtin-alt'})
  assert.equal(pluginSearch.signal.aborted, true)
  const builtInSearch = session.search({title: '红豆', artist: '王菲'})
  await builtInSearch
  assert.deepEqual(builtInCalls, ['builtin-alt'])
  assert.deepEqual(session.getState().candidates, [builtInCandidate(3)])
  const builtInCandidateResult = session.getState().candidates[0]
  assert.equal(session.canUseCandidate(builtInCandidateResult), true)

  pluginGate.resolve({candidates: [builtInCandidate(4)]})
  await pendingPlugin
  assert.deepEqual(session.getState().candidates, [builtInCandidate(3)])
  assert.equal(session.canUseCandidate(builtInCandidate(4)), false)

  session.selectSource(pluginSelection)
  const freshGate = deferred()
  pluginProvider.search = () => freshGate.promise
  const freshPlugin = session.search({title: '红豆', artist: '王菲'})
  freshGate.resolve({candidates: [builtInCandidate(5)]})
  await freshPlugin
  assert.deepEqual(session.getState().candidates, [builtInCandidate(5)])
  assert.equal(session.canUseCandidate(builtInCandidateResult), false)
  assert.equal(session.canUseCandidate(session.getState().candidates[0]), true)
})
