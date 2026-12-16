import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
globalThis.CustomEvent = dom.window.CustomEvent
globalThis.IS_REACT_ACT_ENVIRONMENT = true
dom.window.matchMedia = media => ({media, matches: false})
globalThis.isTauri = true
let invoke = async command => {
  if (command === 'account_session') return 'session'
  if (command === 'playback_queue_read') return {session: 'session', stamp: null, document: null, checkpoint: null}
  return null
}
window.__TAURI_INTERNALS__ = {invoke: (...args) => invoke(...args)}

const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {QueryClient, QueryClientProvider} = require('@tanstack/react-query')
const {act, cleanup, fireEvent, render, screen, waitFor} = require('@testing-library/react')

let storeValues = {}
let storeGet = async key => storeValues[key] ?? ''
const stubs = {
  '@tauri-apps/plugin-store': 'export const load = (...args) => globalThis.__r13Store.load(...args)',
  '@tauri-apps/plugin-dialog': 'export const open = (...args) => globalThis.__r13Dialog.open(...args); export const save = async () => null; export const ask = async () => false; export const confirm = async () => false; export const message = async () => {}'
}
globalThis.__r13Store = {
  load: async () => ({
    get: key => storeGet(key),
    set: async (key, value) => {
      storeValues[key] = value
    },
    save: async () => {}
  })
}
globalThis.__r13Dialog = {open: async () => null}

const bundle = await build({
  stdin: {
    contents: "export * from './src/large-screen/DownloadDialog'; export * from './src/features/downloads/downloadRequest'; export * from './src/services/accountScope'; export * from './src/features/downloads/downloadOptions'; export * from './src/features/downloads/downloadBatch'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  loader: {'.css': 'empty'},
  define: {'import.meta.env': '{}'},
  external: ['react', 'react-dom', '@tanstack/react-query'],
  plugins: [
    {
      name: 'r13-dialog-fixture',
      setup(plugin) {
        plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
        plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
      }
    }
  ]
})
const module = {exports: {}}
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, require)
const {LargeDownloadDialogHost, chooseDownload, clearDownloadRequest, useDownloadRequest, advanceAccountEpoch, downloadOptionsStorageKey, useDownloadBatch} = module.exports

const track = (cid, title = `歌曲 ${cid}`) => ({
  id: `bilibili:BVtest:${cid}`,
  source: {provider: 'bilibili', bvid: 'BVtest', cid, page: cid},
  title,
  durationSeconds: 180,
  liked: false
})

function installInvoke() {
  invoke = async (command, args) => {
    if (command === 'account_session') return 'session'
    if (command === 'playback_queue_read') return {session: 'session', stamp: null, document: null, checkpoint: null}
    if (command === 'bili_media_options') {
      return {
        audio: [
          {id: 30280, label: '高品质 AAC'},
          {id: 30251, label: 'Hi-Res FLAC'}
        ],
        video: []
      }
    }
    if (command === 'library_save_track') {
      return {
        ...args.track,
        titleOverridden: false,
        sourceDisplayTitle: args.track.title,
        sourceVideoTitle: args.track.sourceTitle || args.track.title,
        liked: false
      }
    }
    if (command === 'download_run') return 'completed'
    return null
  }
}

function renderHost() {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
  const container = document.body.appendChild(document.createElement('div'))
  render(createElement(QueryClientProvider, {client}, createElement(LargeDownloadDialogHost)), {container})
  return {client}
}

test.afterEach(() => {
  cleanup()
  window.dispatchEvent(new Event('bilimusic-account-changing'))
  clearDownloadRequest()
  localStorage.clear()
  document.body.innerHTML = ''
  storeValues = {}
  storeGet = async key => storeValues[key] ?? ''
})

test.after(() => {
  cleanup()
  removeDom(dom)
})

test('chooseDownload, clearDownloadRequest and account change share one request owner', () => {
  const first = track(1, 'First')
  const second = track(2, 'Second')
  const local = {id: 'local:1', source: {provider: 'local'}, title: 'Local', durationSeconds: 60, liked: false}
  chooseDownload([first, {...first, title: 'Duplicate'}, second, local], '/music', {'bilibili:BVtest:1': '/retry'})
  const request = useDownloadRequest.getState().request
  assert.equal(request.tracks.length, 2)
  assert.deepEqual(
    request.tracks.map(item => item.id),
    [first.id, second.id]
  )
  assert.equal(request.directory, '/music')
  assert.deepEqual(request.retryDirectories, {'bilibili:BVtest:1': '/retry'})

  clearDownloadRequest()
  assert.equal(useDownloadRequest.getState().request, null)
  chooseDownload([local], '/music')
  assert.equal(useDownloadRequest.getState().request, null)

  chooseDownload([first], '/music')
  assert.equal(useDownloadRequest.getState().request.tracks[0].id, first.id)
  window.dispatchEvent(new Event('bilimusic-account-changing'))
  assert.equal(useDownloadRequest.getState().request, null)
})

test('large download dialog cancel clears the request when idle', async () => {
  installInvoke()
  localStorage.setItem(downloadOptionsStorageKey, JSON.stringify({audioId: 30280, exportFormat: 'auto'}))
  chooseDownload([track(1)], '/music')
  renderHost()
  await waitFor(() => assert.equal(screen.getByRole('button', {name: '开始下载'}).disabled, false))
  assert.ok(screen.getByRole('dialog', {name: '下载歌曲'}))
  fireEvent.click(screen.getByRole('button', {name: '取消'}))
  assert.equal(useDownloadRequest.getState().request, null)
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null))
})

test('large download dialog ignores cancel while a download batch is starting', async () => {
  installInvoke()
  let resolveDirectory
  const directory = new Promise(resolve => {
    resolveDirectory = resolve
  })
  storeGet = key => (key === 'downloadDirectory' ? directory : Promise.resolve(''))
  chooseDownload([track(1)])
  renderHost()
  await waitFor(() => assert.equal(screen.getByRole('button', {name: '开始下载'}).disabled, false))
  fireEvent.click(screen.getByRole('button', {name: '开始下载'}))
  await waitFor(() => assert.equal(screen.getByRole('button', {name: '取消'}).disabled, true))
  fireEvent.click(screen.getByRole('button', {name: '取消'}))
  assert.ok(useDownloadRequest.getState().request)
  assert.ok(screen.getByRole('dialog', {name: '下载歌曲'}))
  resolveDirectory('')
  await waitFor(() => assert.equal(screen.getByRole('button', {name: '取消'}).disabled, false))
  assert.ok(useDownloadRequest.getState().request)
})

test('large download dialog saves options and clears the request after a successful batch', async () => {
  installInvoke()
  localStorage.setItem(downloadOptionsStorageKey, JSON.stringify({audioId: 30280, exportFormat: 'auto'}))
  chooseDownload([track(1)], '/music')
  renderHost()
  await waitFor(() => assert.equal(screen.getByRole('button', {name: '开始下载'}).disabled, false))
  fireEvent.click(screen.getByRole('button', {name: '原始封装'}))
  fireEvent.click(screen.getByRole('button', {name: '开始下载'}))
  await waitFor(() => assert.equal(useDownloadRequest.getState().request, null))
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null))
  assert.deepEqual(JSON.parse(localStorage.getItem(downloadOptionsStorageKey)), {audioId: 30280, exportFormat: 'original'})
  await waitFor(() => assert.equal(useDownloadBatch.getState().busy, false))
})

test('account change mid-submit keeps newer options and request intact', async () => {
  installInvoke()
  localStorage.setItem(downloadOptionsStorageKey, JSON.stringify({audioId: 30280, exportFormat: 'auto'}))
  const first = track(1, 'First')
  const second = track(2, 'Second')
  chooseDownload([first], '/music')
  renderHost()
  await waitFor(() => assert.equal(screen.getByRole('button', {name: '开始下载'}).disabled, false))
  fireEvent.click(screen.getByRole('button', {name: '开始下载'}))
  const newerOptions = JSON.stringify({audioId: 30251, exportFormat: 'flac'})
  act(() => {
    advanceAccountEpoch()
    chooseDownload([second], '/music')
    localStorage.setItem(downloadOptionsStorageKey, newerOptions)
  })
  await act(async () => {
    await Promise.resolve()
    await new Promise(resolve => setImmediate(resolve))
  })
  assert.equal(useDownloadRequest.getState().request.tracks[0].id, second.id)
  assert.equal(localStorage.getItem(downloadOptionsStorageKey), newerOptions)
  act(() => clearDownloadRequest())
})

test('architecture exceptions keep no R13 state write entries', async () => {
  const exceptions = JSON.parse(await readFile('tests/fixtures/architecture-exceptions.json', 'utf8'))
  assert.equal(exceptions.stateWriteExceptions.filter(entry => entry.targetTask === 'R13').length, 0)
  assert.equal(
    exceptions.stateWriteExceptions.some(entry => entry.store === 'useDownloadRequest'),
    false
  )
})
