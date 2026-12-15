import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {build} from 'esbuild'
import {checkExternalStateWrites} from '../scripts/architecture-guards.mjs'

const output = await build({
  stdin: {
    contents: "export * from './src/features/player/playerStore'; export * from './src/features/player/playerShell'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'zustand/middleware'],
  plugins: [
    {
      name: 'visibility-boundary',
      setup(b) {
        b.onResolve({filter: /services\/contentVisibility$/}, () => ({path: 'visibility', namespace: 'visibility-test'}))
        b.onLoad({filter: /.*/, namespace: 'visibility-test'}, () => ({contents: `import {create} from 'zustand'; export const useContentVisibility=create(()=>({session:'test-session',rules:[]})); export const ensureVisibility=async()=>{};`}))
      }
    },
    {
      name: 'desktop-boundary',
      setup(builder) {
        builder.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'desktop-api', namespace: 'test'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, args => (/(?:^|[\\/])playbackPosition\.ts$/.test(args.importer) ? {path: 'position-api', namespace: 'test'} : undefined))
        builder.onLoad({filter: /.*/, namespace: 'test'}, ({path}) => ({
          contents:
            path === 'position-api'
              ? `
      export const isTauri = () => true;
      export const invoke = async (command,args) => command === 'listening_scope' ? 'scope'
        : command === 'playback_checkpoint' ? globalThis.testApi.readCheckpoint?.(args) ?? null
        : args.seconds === undefined ? globalThis.testApi.readPosition ? globalThis.testApi.readPosition(args.trackId) : globalThis.testApi.positions.get(args.trackId) || 0 : globalThis.testApi.writes.push(args);
    `
              : `
      export const inDesktopShell = true;
      export const recordPlayedTrack = track => globalThis.testApi.record(track);
      export const getVideoParts = async () => ({ parts: [] });
      export const getTrackPlaybackUrl = (track, refresh) => globalThis.testApi.resolve(track, refresh);
      export const configureLoudnessMode = async (...args) => globalThis.testApi.configureLoudness?.(...args) ?? {gainDb: 0};
      export const getTrackPlaybackPlan = async (t,r,p,o,l) => globalThis.testApi.plan ? globalThis.testApi.plan(t,r,p,o,l) : ({url:await getTrackPlaybackUrl(t,r)});
    `
        }))
      }
    }
  ]
})

function setup(snapshot) {
  const listeners = {}
  const audio = []
  const storage = new Map(snapshot ? [['resonance-player-v1', JSON.stringify(snapshot)]] : [])
  globalThis.window = {
    addEventListener: (name, callback) => {
      listeners[name] = callback
    },
    dispatchEvent() {}
  }
  globalThis.localStorage = {getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key)}
  globalThis.sessionStorage = {removeItem() {}}
  globalThis.Audio = class {
    src = ''
    currentTime = 0
    volume = 1
    callbacks = {}
    plays = 0
    readyState = 3
    seeking = false
    paused = true
    duration = 120
    handlers = new Map()
    constructor() {
      audio.push(this)
    }
    addEventListener(name, callback) {
      if (!this.handlers.has(name)) this.handlers.set(name, new Set())
      this.handlers.get(name).add(callback)
      this.callbacks[name] = () => {
        for (const fn of [...this.handlers.get(name)]) fn()
      }
    }
    removeEventListener(name, callback) {
      this.handlers.get(name)?.delete(callback)
    }
    pause() {
      this.paused = true
      this.callbacks.pause?.()
    }
    load() {}
    removeAttribute() {
      this.src = ''
    }
    async play() {
      this.paused = false
      this.plays++
      this.callbacks.playing?.()
    }
  }
  globalThis.testApi = {
    writes: [],
    positions: new Map(),
    record: async track => track,
    resolve: async track => `local://${track.id}`
  }
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return {store: module.exports.usePlayerStore, shell: module.exports, audio, listeners, storage}
}

const track = id => ({id, source: {provider: 'bilibili', bvid: 'BVTEST00001', cid: Number(id), page: 1}, title: id, durationSeconds: 120, liked: false})

function spyPlayback(store) {
  const calls = []
  const original = store.getState()
  store.setState({
    play: async (...args) => {
      calls.push('play')
      return original.play(...args)
    },
    toggle: async (...args) => {
      calls.push('toggle')
      return original.toggle(...args)
    }
  })
  return calls
}

test('queue panel commands only update queueOpen without triggering playback', () => {
  const {store, shell, audio} = setup()
  const calls = spyPlayback(store)
  const before = store.getState()
  const snapshot = {status: before.status, current: before.current, progressSeconds: before.progressSeconds, error: before.error}

  shell.openQueuePanel()
  assert.equal(store.getState().queueOpen, true)
  const openState = store.getState()
  shell.setQueueOpen(true)
  assert.strictEqual(store.getState(), openState)
  shell.closeQueuePanel()
  assert.equal(store.getState().queueOpen, false)
  const closedState = store.getState()
  shell.setQueueOpen(false)
  assert.strictEqual(store.getState(), closedState)
  shell.setQueueOpen(true)
  assert.equal(store.getState().queueOpen, true)
  store.getState().toggleQueue()
  assert.equal(store.getState().queueOpen, false)
  store.getState().toggleQueue()
  assert.equal(store.getState().queueOpen, true)

  const after = store.getState()
  assert.equal(after.status, snapshot.status)
  assert.strictEqual(after.current, snapshot.current)
  assert.equal(after.progressSeconds, snapshot.progressSeconds)
  assert.strictEqual(after.error, snapshot.error)
  assert.deepEqual(calls, [])
  assert.equal(audio.length, 0)
})

test('queue feedback dismissal ignores stale serials and same-serial title updates', () => {
  const {store, shell} = setup()
  store.setState({queueFeedback: {serial: 1, title: 'first'}})
  store.setState({queueFeedback: {serial: 2, title: 'second'}})
  shell.dismissQueueFeedback(1)
  assert.deepEqual(store.getState().queueFeedback, {serial: 2, title: 'second'})
  shell.dismissQueueFeedback(2)
  assert.equal(store.getState().queueFeedback, undefined)

  const cleared = store.getState()
  shell.dismissQueueFeedback()
  assert.strictEqual(store.getState(), cleared)
  shell.dismissQueueFeedback(2)
  assert.strictEqual(store.getState(), cleared)

  store.setState({queueFeedback: {serial: 3, title: 'old'}})
  store.setState({queueFeedback: {serial: 3, title: 'updated'}})
  shell.dismissQueueFeedback(3)
  assert.equal(store.getState().queueFeedback, undefined)
})

test('an expired queue feedback timer cannot dismiss newer feedback', t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const {store, shell} = setup()
  store.setState({queueFeedback: {serial: 1, title: 'first'}})
  setTimeout(() => shell.dismissQueueFeedback(1), 2400)
  t.mock.timers.tick(1000)
  store.setState({queueFeedback: {serial: 2, title: 'second'}})
  setTimeout(() => shell.dismissQueueFeedback(2), 2400)
  t.mock.timers.tick(1400)
  assert.deepEqual(store.getState().queueFeedback, {serial: 2, title: 'second'})
  t.mock.timers.tick(1000)
  assert.equal(store.getState().queueFeedback, undefined)
})

test('clearPlaybackError clears only the error without changing playback state', () => {
  const {store, shell, audio} = setup()
  const calls = spyPlayback(store)
  const current = track('1')
  const error = {code: 'audio-playback', message: 'failed'}
  for (const status of ['error', 'paused']) {
    store.setState({status, error, current, queue: [current], progressSeconds: 37, queueOpen: true})
    const before = store.getState()
    shell.clearPlaybackError()
    const after = store.getState()
    assert.equal(after.error, null)
    assert.equal(after.status, status)
    assert.strictEqual(after.current, current)
    assert.equal(after.progressSeconds, 37)
    assert.strictEqual(after.queue, before.queue)
    assert.equal(after.queueOpen, true)
  }
  const cleared = store.getState()
  shell.clearPlaybackError()
  assert.strictEqual(store.getState(), cleared)
  assert.deepEqual(calls, [])
  assert.equal(audio.length, 0)
})

test('read-only facade subscriptions observe state updates without exposing setState', () => {
  const {store, shell} = setup()
  const initial = shell.getPlayerReadonlyState()
  assert.equal(initial.queueOpen, false)
  assert.equal(Object.isFrozen(initial), true)
  assert.equal('setState' in initial, false)
  assert.equal('setQueueOpen' in initial, false)
  assert.equal('toggle' in initial, false)
  assert.equal(typeof shell.usePlayerReadonly, 'function')

  store.setState({queueFeedback: {serial: 7, title: '新队列'}, queueSource: {kind: 'playlist', id: 'p-1', title: '新队列'}})
  const withOptionals = shell.getPlayerReadonlyState()
  assert.equal(Object.isFrozen(withOptionals), true)
  assert.deepEqual(withOptionals.queueFeedback, {serial: 7, title: '新队列'})
  assert.deepEqual(withOptionals.queueSource, {kind: 'playlist', id: 'p-1', title: '新队列'})

  const events = []
  const unsubscribe = shell.subscribePlayerReadonly((state, previous) => {
    events.push({queueOpen: state.queueOpen, previousQueueOpen: previous.queueOpen, hasSetState: 'setState' in state})
  })
  shell.openQueuePanel()
  assert.equal(shell.getPlayerReadonlyState().queueOpen, true)
  shell.setQueueOpen(true)
  shell.closeQueuePanel()
  assert.equal(shell.getPlayerReadonlyState().queueOpen, false)
  unsubscribe()
  shell.openQueuePanel()
  assert.equal(shell.getPlayerReadonlyState().queueOpen, true)
  assert.equal(store.getState().queueOpen, true)
  assert.deepEqual(events, [
    {queueOpen: true, previousQueueOpen: false, hasSetState: false},
    {queueOpen: false, previousQueueOpen: true, hasSetState: false}
  ])
})

test('readonly snapshots reject nested mutations without changing the store or notifying subscribers', () => {
  const {store, shell} = setup()
  const current = track('1')
  store.setState({current, queue: [current], queueSource: {kind: 'playlist', id: 'p-1', title: 'list'}})
  const snapshot = shell.getPlayerReadonlyState()
  let notifications = 0
  const unsubscribe = shell.subscribePlayerReadonly(() => {
    notifications++
  })
  assert.throws(() => snapshot.queue.pop(), TypeError)
  assert.throws(() => snapshot.queue.push(current), TypeError)
  assert.throws(() => {
    snapshot.current.title = 'changed'
  }, TypeError)
  assert.throws(() => {
    snapshot.current.source.bvid = 'hack'
  }, TypeError)
  assert.throws(() => {
    snapshot.queue[0].title = 'hack'
  }, TypeError)
  assert.throws(() => {
    snapshot.queueSource.title = 'z'
  }, TypeError)
  assert.throws(() => {
    snapshot.queue[0] = current
  }, TypeError)
  assert.equal(store.getState().queue.length, 1)
  assert.equal(store.getState().current.title, '1')
  assert.equal(store.getState().current.source.bvid, 'BVTEST00001')
  assert.equal(store.getState().queueSource.title, 'list')
  assert.equal(notifications, 0)
  unsubscribe()

  let observed
  const unsubscribePayload = shell.subscribePlayerReadonly(state => {
    observed = state
  })
  shell.openQueuePanel()
  assert.equal(notifications, 0)
  assert.throws(() => observed.queue.pop(), TypeError)
  assert.throws(() => {
    observed.current.title = 'changed'
  }, TypeError)
  assert.equal(store.getState().queue.length, 1)
  assert.equal(store.getState().current.title, '1')
  unsubscribePayload()

  let selected
  let selectedQueue
  function Probe() {
    selected = shell.usePlayerReadonly(state => state)
    selectedQueue = shell.usePlayerReadonly(state => state.queue)
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  assert.equal(Object.isFrozen(selected), true)
  assert.throws(() => selectedQueue.pop(), TypeError)
  assert.throws(() => selected.queue.push(current), TypeError)
  assert.throws(() => {
    selected.sleep.expired = true
  }, TypeError)
  assert.equal(store.getState().queue.length, 1)
  assert.equal(store.getState().current.title, '1')
  assert.equal(store.getState().sleep.expired, false)
})

test('readonly snapshots structurally share unchanged nested state without freezing store objects', () => {
  const {store, shell} = setup()
  const tracks = Array.from({length: 200}, (_, index) => track(String(index + 1)))
  const originalTrack = tracks[0]
  store.setState({queue: tracks, current: originalTrack})
  const first = shell.getPlayerReadonlyState()
  store.setState({progressSeconds: 12.5})
  const second = shell.getPlayerReadonlyState()
  assert.notStrictEqual(first, second)
  assert.strictEqual(first.queue, second.queue)
  assert.strictEqual(first.current, second.current)
  assert.strictEqual(first.queue[0], second.queue[0])
  assert.equal(first.queue.length, 200)
  assert.equal(second.progressSeconds, 12.5)
  assert.equal(Object.isFrozen(originalTrack), false)
  assert.equal(Object.isFrozen(originalTrack.source), false)
  assert.equal(Object.isFrozen(tracks), false)
  assert.strictEqual(store.getState().queue, tracks)
  assert.strictEqual(store.getState().current, originalTrack)
  assert.throws(() => {
    first.queue[0].title = 'changed'
  }, TypeError)
  assert.equal(store.getState().queue[0].title, '1')
})

test('no external source file writes directly to usePlayerStore state', async () => {
  const exceptions = JSON.parse(await readFile('tests/fixtures/architecture-exceptions.json', 'utf8'))
  const {violations, staleExceptions, writes} = await checkExternalStateWrites(process.cwd(), exceptions)
  assert.deepEqual(violations, [])
  assert.deepEqual(staleExceptions, [])
  assert.deepEqual(
    writes.filter(write => write.store === 'usePlayerStore'),
    []
  )
})

test('second review: enqueue shallow-frozen track keeps nested source read-only', () => {
  const {store, shell} = setup()
  const song = Object.freeze(track('1'))
  store.getState().enqueue([song])
  const snap = shell.getPlayerReadonlyState()
  assert.equal(snap.queue[0].source.cid, 1)
  assert.throws(() => {
    snap.queue[0].source.cid = 999
  }, TypeError)
  assert.equal(store.getState().queue[0].source.cid, 1)
  assert.equal(song.source.cid, 1)
  store.setState({progressSeconds: 12.5})
  const next = shell.getPlayerReadonlyState()
  assert.strictEqual(snap.queue, next.queue)
  assert.strictEqual(snap.queue[0], next.queue[0])
})
