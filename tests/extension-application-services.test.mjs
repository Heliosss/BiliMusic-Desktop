import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const stubs = {
  '@tauri-apps/api/core': 'export const invoke = (...args) => globalThis.extensionServiceProbe(...args)',
  '@tauri-apps/plugin-dialog': 'export const open = null, save = null, ask = null',
  '../../services/accountScope': 'export const accountEpoch = () => 1',
  '../../services/desktopApi': 'export const getAccountProfile = null, getTrackPlaybackPlan = null, fromStoredTrack = null, lyricMatchVersion = null, toTrackInput = null',
  '../../services/pluginPrivateStorage': 'export const legacyPluginRows = null',
  '../../services/recommendations': 'export const listRecommendationSources = null',
  '../player/playerStore': 'export const logicalPlaybackIdentity = null, usePlayerStore = null',
  '../../services/platform': 'export const isMobile = false, isLargeScreen = false',
  './workspace': 'export const requestNeteaseLogin = null, requestPluginFiles = null, requestServiceSecret = null, showAudioSampling = null'
}
const {outputFiles} = await build({
  stdin: {contents: "export {ioHandlers} from './io'; export {PluginSession} from './context'", resolveDir: 'src/features/plugins'},
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'service-fixture',
      setup(plugin) {
        plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
        plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
      }
    }
  ]
})
const {ioHandlers, PluginSession} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const route = 'netease.legacy-daily'
const input = {route, query: {day: '2026-11-29'}}
const connection = {provider: 'netease', uid: 'account', credential: 'credential', label: '测试帐号'}
const grant = {name: 'accounts.request', scope: {routes: [route]}}
const request = (session, payload, signal = new AbortController().signal) => ioHandlers['accounts.request'](session, {args: [payload], signal})
const snapshot = {
  source: {credentialToken: 'credential', session: 'private-session'},
  day: '2026-11-29',
  fetchedAt: 123,
  songs: [{neteaseSongId: '42', title: '晚风来信', artists: ['北岸电台'], durationSeconds: 203.1, secret: 'token'}]
}

test('two independent plugins can read the same scoped account resource, with separate non-transferable handles', async t => {
  const calls = []
  t.mock.method(globalThis, 'extensionServiceProbe', async (...args) => {
    calls.push(args)
    return snapshot
  })
  const first = new PluginSession('a', {id: 'test-author.first'}, [grant])
  const second = new PluginSession('b', {id: 'test-author.second'}, [grant])
  const firstRef = first.handle('connection', connection)
  const secondRef = second.handle('connection', connection)
  await assert.rejects(request(second, {...input, connection: firstRef}), {code: 'stale_context'})
  for (const [session, ref] of [
    [first, firstRef],
    [second, secondRef]
  ]) {
    const result = await request(session, {...input, connection: ref})
    assert.deepEqual(result, {
      status: 200,
      data: {
        day: '2026-11-29',
        fetchedAt: 123,
        songs: [{id: '42', title: '晚风来信', artists: ['北岸电台'], durationMs: 203100}]
      }
    })
  }
  assert.deepEqual(calls, Array(2).fill(['recommendation_daily', {day: '2026-11-29', sourceId: 'account'}]))
})

test('the resource gateway refuses unapproved routes, arbitrary arguments, and stale credentials', async t => {
  const calls = []
  t.mock.method(globalThis, 'extensionServiceProbe', async (...args) => {
    calls.push(args)
    return {...snapshot, source: {credentialToken: 'new-credential'}}
  })
  const allowed = new PluginSession('a', {id: 'test-author.authorized'}, [grant])
  const blocked = new PluginSession('b', {id: 'test-author.blocked'}, [])
  const ref = allowed.handle('connection', connection)
  await assert.rejects(request(blocked, {...input, connection: blocked.handle('connection', connection)}), {code: 'permission_denied'})
  await assert.rejects(request(allowed, {...input, connection: ref, query: {...input.query, sourceId: 'another-account'}}), {code: 'invalid_argument'})
  await assert.rejects(request(allowed, {...input, connection: ref}), {code: 'stale_context'})
  assert.equal(calls.length, 1)
})

globalThis.extensionServiceProbe = async () => null

test('built-in services preserve the feed page without accepting unlisted queries, params or bodies', async t => {
  const calls = []
  t.mock.method(globalThis, 'extensionServiceProbe', async (...args) => {
    calls.push(args)
    return {status: 200, data: {}}
  })
  const route = 'bilibili.personalized-feed'
  const session = new PluginSession('app', {id: 'test.author'}, [{name: 'accounts.request', scope: {routes: [route]}}])
  const ref = session.handle('connection', {provider: 'bilibili', session: 'valid'})
  const payload = {route, connection: ref}
  for (const extra of [{query: {url: 'https://example.org/'}}, {params: {ps: 100}}, {body: {}}, {body: null}]) {
    await assert.rejects(request(session, {...payload, ...extra}), {code: 'permission_denied'})
  }
  await assert.rejects(request(session, {...payload, query: {page: 1.5}}), {code: 'invalid_argument'})
  await request(session, {...payload, query: {page: 5}})
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'extension_service')
  assert.equal(calls[0][1].page, 5)
  assert.equal(calls[0][1].session, 'valid')
})
