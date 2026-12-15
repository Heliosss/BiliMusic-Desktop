import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const sharedMocks = {
  visibility: `import {create} from 'zustand'; export const useContentVisibility=create(()=>({session:'test-session',rules:[]})); export const ensureVisibility=async()=>{};`,
  positions: `export const playbackPositionScope=async()=>undefined; export const readPlaybackPosition=async()=>globalThis[globalThis.fixtureName]?.checkpoint ?? 0; export const readPlaybackCheckpoint=async()=>globalThis[globalThis.fixtureName]?.readCheckpoint?.() ?? null; export const writePlaybackPosition=async(...args)=>globalThis[globalThis.fixtureName]?.writes?.push(args); export const usablePlaybackPosition=p=>p;`,
  media: `export const videoDetailFromTrack=()=>({parts:[]});`,
  pages: `export const getVideoPages=async()=>[];`,
  demo: `export const demoTracks=[];`,
  iosAudio: `export const iosListenerAge=()=>0; export const restartIOSAudioObservation=async()=>{}; export const syncIOSQueue=async(...args)=>{globalThis[globalThis.fixtureName]?.queues?.push(args)};`,
  androidAudio: `export const syncAndroidQueue=async(...args)=>{globalThis[globalThis.fixtureName]?.queues?.push(args); return 'account-A1'};`,
  ohosAudio: `export const syncOHOSQueue=async(...args)=>{globalThis[globalThis.fixtureName]?.queues?.push(args); return 'account-A1'};`,
  mobileAudio: `export const observeMobileAudio=async cb=>{globalThis[globalThis.fixtureName].receive=state=>{globalThis[globalThis.fixtureName].lastEvent=state;cb(state)}}; export const snapshotMobileAudio=async()=>globalThis[globalThis.fixtureName].snapshot?globalThis[globalThis.fixtureName].snapshot():globalThis[globalThis.fixtureName].state||{}; export const mobilePlaybackClock=()=>globalThis[globalThis.fixtureName].clock??0; export const setMobileCollection=async()=>{}; export const prepareMobileAudio=async(track,position)=>{globalThis[globalThis.fixtureName].prepares.push([track.id,position])}; export const playMobileAudio=async(...args)=>{globalThis[globalThis.fixtureName].plays.push(args)}; export const controlMobileAudio=async(...args)=>{globalThis[globalThis.fixtureName].controls.push(args);await globalThis[globalThis.fixtureName].control?.(...args)};`
}

function storeBuild({mobile}) {
  const fixtureName = mobile ? 'mobileFixture' : 'desktopFixture'
  return build({
    entryPoints: ['src/features/player/playerStore.ts'],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['zustand', 'zustand/middleware'],
    plugins: [
      {
        name: 'handoff-store-boundary',
        setup(b) {
          b.onResolve({filter: /services\/contentVisibility$/}, () => ({path: 'visibility', namespace: 'mock'}))
          b.onResolve({filter: /services\/platform$/}, () => ({path: 'platform', namespace: 'mock'}))
          b.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'api', namespace: 'mock'}))
          b.onResolve({filter: /^\.\/(mobileAudio|iosAudio|androidAudio|ohosAudio)$/}, args => ({path: args.path.slice(2), namespace: 'mock'}))
          b.onResolve({filter: /\/playbackPosition$/}, () => ({path: 'positions', namespace: 'mock'}))
          b.onResolve({filter: /services\/mediaSources$/}, () => ({path: 'media', namespace: 'mock'}))
          b.onResolve({filter: /services\/videoPages$/}, () => ({path: 'pages', namespace: 'mock'}))
          b.onResolve({filter: /library\/demoTracks$/}, () => ({path: 'demo', namespace: 'mock'}))
          b.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => {
            if (sharedMocks[path]) return {contents: `globalThis.fixtureName='${fixtureName}';${sharedMocks[path]}`}
            if (path === 'platform')
              return {
                contents: mobile ? 'export const isMobile=true;export const isIOS=false;export const isAndroid=true;export const isOHOS=false;' : 'export const isMobile=false;export const isIOS=false;export const isAndroid=false;export const isOHOS=false;'
              }
            if (path === 'api')
              return {
                contents: `export const inDesktopShell=true;export const recordPlayedTrack=async t=>t;export const getVideoParts=async()=>({parts:[]});export const getTrackPlaybackUrl=async t=>'local://'+t.id;export const configureLoudnessMode=async()=>({gainDb:0});export const getTrackPlaybackPlan=async t=>globalThis[globalThis.fixtureName].plan?globalThis[globalThis.fixtureName].plan(t):({url:'local://'+t.id});`
              }
            return {contents: ''}
          })
        }
      }
    ]
  })
}

const [handoffBuild, orderBuild, audioBuild, desktopBuild, mobileBuild] = await Promise.all([
  build({entryPoints: ['src/features/player/playbackHandoff.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'}),
  build({entryPoints: ['src/features/player/snapshotOrder.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'}),
  build({
    entryPoints: ['src/features/player/nativeAudio.ts', 'src/features/player/iosAudio.ts'],
    outdir: 'out',
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    plugins: [
      {
        name: 'ipc-boundary',
        setup(b) {
          b.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'ipc', namespace: 'mock'}))
          b.onLoad({filter: /.*/, namespace: 'mock'}, () => ({contents: 'export const invoke=(...args)=>globalThis.mediaIPC(...args);export const addPluginListener=(...args)=>globalThis.iosListenerIPC(...args);'}))
        }
      }
    ]
  }),
  storeBuild({mobile: false}),
  storeBuild({mobile: true})
])

function evaluate(output) {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}
function loadAudio(name) {
  const module = {exports: {}}
  const file = audioBuild.outputFiles.find(file => file.path.split(/[/\\]/).pop() === `${name}.js`)
  new Function('require', 'module', 'exports', file.text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}
const handoffModule = evaluate(handoffBuild)
const orderModule = evaluate(orderBuild)
const {createPlaybackHandoff} = handoffModule
const {createSnapshotOrder} = orderModule
const flush = () => new Promise(resolve => setImmediate(resolve))
const track = id => ({id, title: `song ${id}`, artist: '歌手', durationSeconds: 120, source: {provider: 'bilibili', bvid: 'BV123', cid: Number(id), page: Number(id)}, liked: false})

function dispatchWindow(listeners, type) {
  for (const callback of [...(listeners.get(type) ?? [])]) callback(new Event(type))
}

function makeWindow(listeners) {
  return {
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(callback)
    },
    removeEventListener(type, callback) {
      listeners.get(type)?.delete(callback)
    },
    dispatchEvent(event) {
      for (const callback of [...(listeners.get(event.type) ?? [])]) callback(event)
      return true
    },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout,
    clearTimeout
  }
}

function setupDesktop() {
  const listeners = new Map()
  const audio = []
  const storage = new Map()
  globalThis.window = makeWindow(listeners)
  globalThis.document = {hidden: false, addEventListener() {}, removeEventListener() {}}
  globalThis.localStorage = {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key)}
  globalThis.sessionStorage = {removeItem() {}}
  globalThis.Audio = class {
    src = ''
    currentTime = 0
    volume = 1
    duration = 120
    playbackRate = 1
    paused = true
    ended = false
    seeking = false
    readyState = 3
    error = null
    plays = 0
    handlers = new Map()
    callbacks = {}
    constructor() {
      audio.push(this)
    }
    addEventListener(name, callback) {
      if (!this.handlers.has(name)) this.handlers.set(name, new Set())
      this.handlers.get(name).add(callback)
      this.callbacks[name] = () => {
        for (const handler of [...this.handlers.get(name)]) handler()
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
  globalThis.fixtureName = 'desktopFixture'
  globalThis.desktopFixture = {writes: [], controls: [], plays: [], queues: [], events: [], resolve: async t => `local://${t.id}`}
  const module = evaluate(desktopBuild)
  return {store: module.usePlayerStore, module, audio, listeners, fixture: globalThis.desktopFixture}
}

async function setupMobile() {
  const listeners = new Map()
  globalThis.window = makeWindow(listeners)
  globalThis.document = {hidden: false, addEventListener() {}, removeEventListener() {}}
  globalThis.localStorage = {getItem: () => null, setItem() {}, removeItem() {}}
  globalThis.sessionStorage = {removeItem() {}}
  globalThis.Audio = class {
    constructor() {
      throw new Error('Mobile playback must not create WebView audio')
    }
  }
  globalThis.fixtureName = 'mobileFixture'
  globalThis.mobileFixture = {writes: [], controls: [], plays: [], queues: [], prepares: [], events: [], listeners, resolve: async t => `local://${t.id}`}
  const module = evaluate(mobileBuild)
  await flush()
  await flush()
  globalThis.mobileFixture.controls.length = 0
  globalThis.mobileFixture.plays.length = 0
  globalThis.mobileFixture.queues.length = 0
  return {store: module.usePlayerStore, module, fixture: globalThis.mobileFixture}
}

test('playback handoff records explicit pause intent and rejects stale or interruption resumes until fresh playback advances', () => {
  const handoff = createPlaybackHandoff()
  assert.equal(handoff.observeEngine('engine-1'), true)
  assert.equal(handoff.shouldAcceptNativeSnapshot({engineInstanceId: 'engine-1', sessionId: 'session-1', sourceRevision: 1, revision: 1, sequence: 5, id: 'a', status: 'playing'}), true)
  const firstGeneration = handoff.generation
  const watermark = handoff.markExplicitPause({engineInstanceId: 'engine-1', sessionId: 'session-1', sourceRevision: 1, revision: 1, sequence: 5, trackId: 'a', playRequest: 3, logicalPlaybackVersion: 2})
  assert.equal(watermark.intentGeneration, handoff.generation)
  assert.ok(handoff.generation > firstGeneration)
  assert.equal(handoff.currentIntent().kind, 'pause')
  assert.equal(handoff.isExplicitPauseActive(), true)
  assert.deepEqual(handoff.pauseWatermark, watermark)

  const staleResume = {action: 'resume', engineInstanceId: 'engine-1', sessionId: 'session-1', sourceRevision: 1, revision: 1, sequence: 5, id: 'a'}
  assert.equal(handoff.shouldAcceptNativeAction(staleResume, {source: 'native'}), false)
  assert.equal(handoff.shouldAcceptNativeAction({...staleResume, sourceRevision: 0, revision: 0, sequence: 99}, {source: 'native'}), false)
  assert.equal(handoff.shouldAcceptNativeAction({...staleResume, sourceRevision: 2, revision: 2, sequence: 10}, {source: 'focus'}), false)
  assert.equal(handoff.shouldAcceptNativeAction({...staleResume, sourceRevision: 2, revision: 2, sequence: 10}, {source: 'interruption'}), false)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'resume'}, {source: 'native'}), false)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'resume'}, {source: 'media-key', userInitiated: true}), true)
  assert.equal(handoff.shouldAcceptNativeAction({...staleResume, sequence: 6}, {source: 'media-key', userInitiated: true}), true)

  assert.equal(handoff.shouldAcceptNativeSnapshot({engineInstanceId: 'engine-1', sessionId: 'session-1', sourceRevision: 1, revision: 1, sequence: 5, id: 'a', status: 'playing'}), false)
  assert.equal(handoff.shouldAcceptNativeSnapshot({engineInstanceId: 'engine-1', sessionId: 'session-1', sourceRevision: 1, revision: 1, sequence: 6, id: 'a', status: 'playing'}), true)
  handoff.clearExplicitPause()
  assert.equal(handoff.isExplicitPauseActive(), false)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'resume'}, {source: 'native'}), true)
  const playGeneration = handoff.markPlayIntent({trackId: 'b'})
  assert.ok(playGeneration.intentGeneration > watermark.intentGeneration)
  assert.equal(handoff.currentIntent().kind, 'play')
  assert.equal(handoff.pauseWatermark, undefined)
})

test('playback handoff deduplicates ended and media actions while preserving distinct presses and replays', () => {
  const handoff = createPlaybackHandoff()
  const ended = {engineInstanceId: 'engine', sessionId: 'session', sourceRevision: 1, trackId: 'a', playRequest: 1}
  assert.equal(handoff.shouldAcceptEnded(ended), true)
  assert.equal(handoff.shouldAcceptEnded({...ended}), false)
  assert.equal(handoff.shouldAcceptEnded({...ended, playRequest: 2}), false)
  assert.equal(handoff.shouldAcceptEnded({...ended, sourceRevision: 2, playRequest: 2}), true)
  assert.equal(handoff.shouldAcceptEnded('desktop:desktop:0:a:1'), true)
  assert.equal(handoff.shouldAcceptEnded('desktop:desktop:0:a:1'), false)
  assert.equal(handoff.shouldAcceptEnded('desktop:desktop:0:a:2'), true)

  const stamped = {action: 'next', engineInstanceId: 'engine', sessionId: 'session', sourceRevision: 1, sequence: 7, id: 'a'}
  assert.equal(handoff.shouldAcceptNativeAction(stamped), true)
  assert.equal(handoff.shouldAcceptNativeAction({...stamped}), false)
  assert.equal(handoff.shouldAcceptNativeAction({...stamped, sequence: 8}), true)
  assert.equal(handoff.shouldAcceptNativeAction({...stamped, sequence: 8, action: 'previous'}), true)

  assert.equal(handoff.shouldAcceptNativeAction({action: 'next'}, {playRequest: 1}), true)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'next'}, {playRequest: 1}), false)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'previous'}, {playRequest: 1}), true)
  handoff.completeAdvance()
  assert.equal(handoff.shouldAcceptNativeAction({action: 'next'}, {playRequest: 1}), true)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'next'}, {autonomousQueue: true}), true)
})

test('playback handoff retires stopped engines and accepts only a rebuilt engine from sequence one', () => {
  const handoff = createPlaybackHandoff()
  assert.equal(handoff.shouldAcceptNativeSnapshot({engineInstanceId: 'old-engine', sessionId: 'old-session', sourceRevision: 4, sequence: 9, id: 'a', status: 'playing'}), true)
  assert.equal(handoff.shouldAcceptNativeSnapshot({stopped: true}), true)
  assert.equal(handoff.isRetiredEngine('old-engine'), true)
  assert.equal(handoff.activeEngineInstanceId, undefined)
  assert.equal(handoff.shouldAcceptNativeSnapshot({engineInstanceId: 'old-engine', sessionId: 'old-session', sourceRevision: 5, sequence: 10, id: 'a', status: 'playing'}), false)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'next', engineInstanceId: 'old-engine', sessionId: 'old-session', sourceRevision: 5, sequence: 11, id: 'a'}), false)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'ended', engineInstanceId: 'old-engine', sessionId: 'old-session', sourceRevision: 5, sequence: 12, id: 'a'}), false)
  assert.equal(handoff.shouldAcceptNativeSnapshot({engineInstanceId: 'new-engine', sessionId: 'new-session', sourceRevision: 1, sequence: 1, id: 'a', status: 'playing'}), true)
  assert.equal(handoff.shouldAcceptNativeSnapshot({engineInstanceId: 'old-engine', sessionId: 'old-session', sourceRevision: 6, sequence: 13, id: 'a', status: 'playing'}), false)
  assert.equal(handoff.shouldAcceptNativeAction({action: 'resume', engineInstanceId: 'old-engine', sessionId: 'old-session', sourceRevision: 6, sequence: 14, id: 'a'}), false)
})

test('snapshot order drops duplicate action signatures and action-only packets after a stamped sample', () => {
  const order = createSnapshotOrder()
  const sample = {engineInstanceId: 'engine', sessionId: 'session', sourceRevision: 2, sequence: 4, id: 'a', status: 'playing'}
  const stamped = {action: 'next', engineInstanceId: 'engine', sessionId: 'session', sourceRevision: 2, sequence: 5, id: 'a'}
  assert.equal(order.accept(sample), true)
  assert.equal(order.accept(stamped), true)
  assert.equal(order.accept({...stamped}), false)
  assert.equal(order.accept({...stamped, sequence: 6}), true)
  assert.equal(order.accept({...stamped, sequence: 6}), false)
  assert.equal(order.accept({action: 'next'}), false)
  assert.equal(order.accept({action: 'previous'}), false)
  assert.equal(order.accept({action: 'resume', id: 'a'}), false)
  assert.equal(order.accept({engineInstanceId: 'engine', sessionId: 'session', sourceRevision: 2, sequence: 7, id: 'a', status: 'playing'}), true)
  assert.equal(order.accept({...stamped, sequence: 8}), true)
})

test('native audio adapter deduplicates media actions and survives service retirement without a latest snapshot', async () => {
  const {createNativeAudio} = loadAudio('nativeAudio')
  let receive
  const events = []
  const audio = createNativeAudio('android-player', callback => {
    receive = callback
    return Promise.resolve()
  })
  await audio.observe(state => events.push(state))
  const playing = {engineInstanceId: 'engine-1', sessionId: 'session-1', id: 'a', sourceRevision: 1, sequence: 4, status: 'playing', position: 12}
  receive(playing)
  receive({...playing, sequence: 5, action: 'next'})
  receive({...playing, sequence: 5, action: 'next'})
  assert.equal(events.filter(event => event.action === 'next').length, 1)
  receive({...playing, sequence: 6, action: 'previous'})
  receive({...playing, sequence: 6, action: 'previous'})
  assert.equal(events.filter(event => event.action === 'previous').length, 1)
  receive({...playing, sequence: 7, action: 'ended'})
  receive({...playing, sequence: 7, action: 'ended'})
  assert.equal(events.filter(event => event.action === 'ended').length, 1)
  receive({...playing, sequence: 8, action: 'resume'})
  assert.equal(events.filter(event => event.action === 'resume').length, 1)

  globalThis.mediaIPC = async () => ({stopped: true})
  const stopped = await audio.snapshot()
  assert.equal(stopped.stopped, true)
  assert.equal(audio.playbackClock(), 12)
  receive({...playing, sourceRevision: 2, sequence: 5, status: 'playing', position: 99})
  assert.equal(events.at(-1).sequence, 8)
  receive({...playing, sourceRevision: 2, sequence: 9, action: 'ended'})
  assert.equal(events.filter(event => event.action === 'ended').length, 1)
  globalThis.mediaIPC = async () => ({...playing, sourceRevision: 2, sequence: 5, status: 'playing', position: 99})
  const retiredFallback = await audio.snapshot()
  assert.equal(retiredFallback.stopped, true)
  assert.equal(retiredFallback.position, undefined)
  receive({engineInstanceId: 'engine-2', sessionId: 'session-2', id: 'a', sourceRevision: 1, sequence: 1, status: 'playing', position: 12})
  assert.equal(events.at(-1).engineInstanceId, 'engine-2')
  assert.equal(events.at(-1).sequence, 1)
  assert.equal(events.at(-1).position, 12)
})

test('iOS audio adapter routes action packets through order and snapshot handoff and retires stopped engines', async () => {
  const {observeIOSAudio, snapshotIOSAudio, iosPlaybackClock} = loadAudio('iosAudio')
  let active
  globalThis.iosListenerIPC = async (_plugin, _event, callback) => {
    active = callback
    return {unregister: async () => {}}
  }
  const events = []
  await observeIOSAudio(state => events.push(state))
  const playing = {engineInstanceId: 'ios-engine-1', sessionId: 'ios-session-1', id: 'a', sourceRevision: 1, sequence: 2, status: 'playing', position: 15}
  active(playing)
  active({...playing, sequence: 3, action: 'next'})
  active({...playing, sequence: 3, action: 'next'})
  assert.equal(events.filter(event => event.action === 'next').length, 1)
  assert.equal(iosPlaybackClock(), 15)
  globalThis.mediaIPC = async () => ({stopped: true})
  const stopped = await snapshotIOSAudio()
  assert.equal(stopped.stopped, true)
  assert.equal(iosPlaybackClock(), 15)
  active({...playing, sourceRevision: 2, sequence: 4, status: 'playing', position: 80})
  assert.equal(events.at(-1).sequence, 3)
  globalThis.mediaIPC = async () => ({...playing, sourceRevision: 2, sequence: 4, status: 'playing', position: 80})
  const fallback = await snapshotIOSAudio()
  assert.equal(fallback.stopped, true)
  active({engineInstanceId: 'ios-engine-2', sessionId: 'ios-session-2', id: 'a', sourceRevision: 1, sequence: 1, status: 'playing', position: 15})
  assert.equal(events.at(-1).engineInstanceId, 'ios-engine-2')
  assert.equal(events.at(-1).sequence, 1)
})

test('desktop advances once per ended event and accepts a later replay of the same track', async () => {
  const {store, audio, listeners} = setupDesktop()
  const first = track('1')
  const second = track('2')
  const third = track('3')
  await store.getState().playFromList([first, second, third], first.id)
  const player = audio[0]
  assert.equal(store.getState().status, 'playing')
  player.ended = true
  player.callbacks.ended()
  player.callbacks.ended()
  await flush()
  assert.equal(store.getState().current.id, second.id)
  assert.equal(player.plays, 2)
  player.ended = false
  player.callbacks.ended()
  await flush()
  assert.equal(store.getState().current.id, second.id)
  player.ended = true
  player.callbacks.ended()
  player.callbacks.ended()
  await flush()
  assert.equal(store.getState().current.id, third.id)
  await store.getState().play(first)
  player.ended = true
  player.callbacks.ended()
  player.callbacks.ended()
  await flush()
  assert.equal(store.getState().current.id, second.id)
  await store.getState().toggle()
  assert.equal(store.getState().status, 'paused')
  assert.equal(player.paused, true)
  await store.getState().toggle()
  assert.equal(store.getState().status, 'playing')
  assert.equal(globalThis.desktopFixture.controls.length, 0)
  assert.equal(globalThis.desktopFixture.plays.length, 0)
  dispatchWindow(listeners, 'pagehide')
})

test('desktop sleep expiry marks an explicit pause and blocks delayed ended advancement', async () => {
  let now = 1_800_000_000_000
  const originalNow = Date.now
  Date.now = () => now
  try {
    const {store, audio, listeners, module} = setupDesktop()
    await store.getState().playFromList([track('1'), track('2')], '1')
    await module.controlDesktopSleep('sleepStart', 60)
    now += 60_001
    dispatchWindow(listeners, 'focus')
    assert.equal(store.getState().status, 'paused')
    assert.equal(audio[0].paused, true)
    audio[0].ended = true
    audio[0].callbacks.ended()
    await flush()
    assert.equal(store.getState().current.id, '1')
    dispatchWindow(listeners, 'pagehide')
  } finally {
    Date.now = originalNow
  }
})

test('mobile ended action advances at most once with and without sequence', async () => {
  const {store, fixture} = await setupMobile()
  const first = track('1')
  const second = track('2')
  const third = track('3')
  await store.getState().playFromList([first, second, third], first.id)
  const initialPlays = fixture.plays.length
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 5, status: 'playing', position: 10})
  assert.equal(store.getState().status, 'playing')
  const ended = {engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 6, action: 'ended'}
  fixture.receive(ended)
  fixture.receive(ended)
  fixture.receive({...ended, sequence: 7})
  await flush()
  assert.equal(store.getState().current.id, second.id)
  assert.equal(fixture.plays.length, initialPlays + 1)

  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-b', id: second.id, sourceRevision: 1, revision: 1, sequence: 8, status: 'playing', position: 2})
  const unsequencedEnded = {engineInstanceId: 'engine-1', sessionId: 'session-b', id: second.id, sourceRevision: 1, revision: 1, action: 'ended'}
  fixture.receive(unsequencedEnded)
  fixture.receive(unsequencedEnded)
  await flush()
  assert.equal(store.getState().current.id, third.id)
  assert.equal(fixture.plays.length, initialPlays + 2)
})

test('mobile duplicate next and previous media keys advance only once, including an unstamped duplicate in flight', async () => {
  const {store, fixture} = await setupMobile()
  const first = track('1')
  const second = track('2')
  const third = track('3')
  await store.getState().playFromList([first, second, third], first.id)
  const initialPlays = fixture.plays.length
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 5, status: 'playing', position: 1})
  const next = {engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 6, action: 'next'}
  fixture.receive(next)
  fixture.receive(next)
  await flush()
  assert.equal(store.getState().current.id, second.id)
  assert.equal(fixture.plays.length, initialPlays + 1)
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-b', id: second.id, sourceRevision: 1, revision: 1, sequence: 7, status: 'playing', position: 3})
  const previous = {engineInstanceId: 'engine-1', sessionId: 'session-b', id: second.id, sourceRevision: 1, revision: 1, sequence: 8, action: 'previous'}
  fixture.receive(previous)
  fixture.receive(previous)
  await flush()
  assert.equal(store.getState().current.id, first.id)
  assert.equal(fixture.plays.length, initialPlays + 2)

  const legacy = await setupMobile()
  await legacy.store.getState().playFromList([first, second, third], first.id)
  const legacyPlays = legacy.fixture.plays.length
  legacy.fixture.receive({id: first.id, status: 'playing', position: 1, revision: 1, sequence: 5})
  let releasePlan
  legacy.fixture.plan = () => new Promise(resolve => (releasePlan = resolve))
  legacy.fixture.receive({action: 'next'})
  legacy.fixture.receive({action: 'next'})
  await flush()
  assert.equal(legacy.store.getState().current.id, second.id)
  assert.equal(legacy.fixture.plays.length, legacyPlays)
  while (!releasePlan) await Promise.resolve()
  releasePlan({url: 'local://second'})
  await flush()
  assert.equal(legacy.fixture.plays.length, legacyPlays + 1)
  assert.equal(legacy.store.getState().current.id, second.id)
})

test('mobile explicit pause rejects late resume packets and explicit pause while resolving prevents autoplay', async () => {
  const {store, fixture} = await setupMobile()
  const first = track('1')
  const second = track('2')
  await store.getState().playFromList([first, second], first.id)
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 5, status: 'playing', position: 12})
  await store.getState().toggle()
  assert.equal(store.getState().status, 'paused')
  assert.deepEqual(fixture.controls.at(-1), ['pause'])
  const controlsAfterPause = fixture.controls.length
  const playsAfterPause = fixture.plays.length
  const staleResume = {engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 5, action: 'resume'}
  fixture.receive(staleResume)
  fixture.receive({...staleResume, sourceRevision: 0, revision: 0, sequence: 99})
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 5, status: 'playing', position: 13})
  await flush()
  assert.equal(store.getState().status, 'paused')
  assert.equal(fixture.controls.length, controlsAfterPause)
  assert.equal(fixture.plays.length, playsAfterPause)

  fixture.control = async action => {
    if (action === 'resume-user') fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 7, status: 'playing', position: 13})
  }
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 6, action: 'resume'})
  await flush()
  assert.deepEqual(fixture.controls.at(-1), ['resume-user'])
  assert.equal(store.getState().status, 'playing')
  assert.equal(store.getState().progressSeconds, 13)

  const resolving = await setupMobile()
  let releasePlan
  resolving.fixture.plan = () => new Promise(resolve => (releasePlan = resolve))
  const pending = resolving.store.getState().play(first)
  while (!releasePlan) await Promise.resolve()
  assert.equal(resolving.store.getState().status, 'resolving')
  await resolving.store.getState().toggle()
  assert.equal(resolving.store.getState().status, 'paused')
  releasePlan({url: 'local://late'})
  await pending
  assert.equal(resolving.fixture.plays.length, 0)
  assert.equal(resolving.store.getState().status, 'paused')
})

test('autonomous native queue foreground only adopts validated snapshots and ignores transport actions', async () => {
  const {store, fixture} = await setupMobile()
  const first = track('1')
  const second = track('2')
  const third = track('3')
  await store.getState().playFromList([first, second, third], first.id)
  fixture.receive({engineInstanceId: 'engine-a', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 1, status: 'playing', position: 5, capabilities: {autonomousQueue: true}})
  const plays = fixture.plays.length
  await store.getState().next()
  assert.deepEqual(fixture.controls.at(-1), ['next'])
  assert.equal(store.getState().current.id, first.id)
  assert.equal(fixture.plays.length, plays)
  await store.getState().previous()
  assert.deepEqual(fixture.controls.at(-1), ['previous'])
  assert.equal(store.getState().current.id, first.id)
  const controls = fixture.controls.length
  fixture.receive({engineInstanceId: 'engine-a', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 2, action: 'ended'})
  fixture.receive({engineInstanceId: 'engine-a', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 3, action: 'next'})
  fixture.receive({engineInstanceId: 'engine-a', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 4, action: 'previous'})
  await flush()
  assert.equal(store.getState().current.id, first.id)
  assert.equal(fixture.controls.length, controls)
  assert.equal(fixture.plays.length, plays)
  fixture.receive({engineInstanceId: 'engine-a', sessionId: 'session-b', id: second.id, sourceRevision: 1, revision: 1, sequence: 5, status: 'playing', position: 2, capabilities: {autonomousQueue: true}, track: second})
  assert.equal(store.getState().current.id, second.id)
  assert.equal(store.getState().progressSeconds, 2)
})

test('service stop retires the old engine, rejects late events, preserves detached position and accepts the rebuilt engine', async () => {
  const {store, fixture} = await setupMobile()
  const first = track('1')
  const second = track('2')
  await store.getState().playFromList([first, second], first.id)
  fixture.receive({engineInstanceId: 'engine-old', sessionId: 'session-old', id: first.id, sourceRevision: 1, revision: 1, sequence: 4, status: 'playing', position: 35})
  assert.equal(store.getState().status, 'playing')
  assert.equal(store.getState().progressSeconds, 35)
  fixture.receive({stopped: true})
  await flush()
  assert.equal(store.getState().status, 'paused')
  fixture.receive({engineInstanceId: 'engine-old', sessionId: 'session-old', id: first.id, sourceRevision: 2, revision: 2, sequence: 5, status: 'playing', position: 36})
  fixture.receive({engineInstanceId: 'engine-old', sessionId: 'session-old', id: first.id, sourceRevision: 2, revision: 2, sequence: 6, action: 'ended'})
  await flush()
  assert.equal(store.getState().status, 'paused')
  assert.equal(store.getState().current.id, first.id)
  assert.equal(store.getState().progressSeconds, 35)
  fixture.receive({engineInstanceId: 'engine-new', sessionId: 'session-new', id: first.id, sourceRevision: 1, revision: 1, sequence: 1, status: 'playing', position: 35})
  assert.equal(store.getState().status, 'playing')
  assert.equal(store.getState().progressSeconds, 35)
  fixture.receive({stopped: true})
  await flush()
  const plays = fixture.plays.length
  await store.getState().toggle()
  await flush()
  assert.equal(fixture.plays.length, plays + 1)
  assert.equal(fixture.plays.at(-1)[0].id, first.id)
  assert.equal(fixture.plays.at(-1)[2], 35)
})

test('same-track replay, A to B to A, and quality switch preserve ended and session ownership', async () => {
  const {store, fixture, module} = await setupMobile()
  const first = track('1')
  const second = track('2')
  await store.getState().playFromList([first, second], first.id)
  const plays = fixture.plays.length
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 1, status: 'playing', position: 4})
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 2, action: 'ended'})
  await flush()
  assert.equal(store.getState().current.id, second.id)
  assert.equal(fixture.plays.length, plays + 1)
  await store.getState().play(first)
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 2, revision: 2, sequence: 3, status: 'playing', position: 0})
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 2, revision: 2, sequence: 4, action: 'ended'})
  await flush()
  assert.equal(store.getState().current.id, second.id)
  assert.equal(fixture.plays.length, plays + 3)

  await store.getState().play(first)
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 5, status: 'playing', position: 1})
  await store.getState().play(second)
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-b', id: second.id, sourceRevision: 1, revision: 1, sequence: 6, status: 'playing', position: 1})
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a', id: first.id, sourceRevision: 1, revision: 1, sequence: 7, action: 'ended'})
  await flush()
  assert.equal(store.getState().current.id, second.id)
  await store.getState().play(first)
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a2', id: first.id, sourceRevision: 1, revision: 1, sequence: 8, status: 'playing', position: 1})
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-b', id: second.id, sourceRevision: 1, revision: 1, sequence: 9, action: 'ended'})
  await flush()
  assert.equal(store.getState().current.id, first.id)

  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a2', id: first.id, sourceRevision: 1, revision: 1, sequence: 10, status: 'playing', position: 8})
  const identity = module.logicalPlaybackIdentity()
  const sourcePlays = fixture.plays.length
  await module.reloadCurrentAudioSource()
  assert.equal(fixture.plays.length, sourcePlays + 1)
  assert.equal(fixture.plays.at(-1)[7], true)
  assert.equal(module.logicalPlaybackIdentity(), identity)
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a2', id: first.id, sourceRevision: 2, revision: 2, sequence: 11, status: 'playing', position: 8})
  fixture.receive({engineInstanceId: 'engine-1', sessionId: 'session-a2', id: first.id, sourceRevision: 2, revision: 2, sequence: 12, action: 'ended'})
  await flush()
  assert.equal(store.getState().current.id, second.id)
})

async function bridge() {
  const {store, fixture} = await setupMobile()
  const {createNativeAudio} = loadAudio('nativeAudio')
  let receive
  const audio = createNativeAudio('android-player', cb => {
    receive = cb
    return Promise.resolve()
  })
  await audio.observe(s => fixture.receive(s))
  await store.getState().playFromList([track('1'), track('2'), track('3')], '1')
  return {store, fixture, receive, audio}
}
const sample = {engineInstanceId: 'e', sessionId: 'a1', id: '1', sourceRevision: 1, sequence: 1, status: 'playing', position: 5}
test('review bridge capability omission', async () => {
  const {store, receive} = await bridge()
  receive({...sample, autonomousQueue: true})
  receive({...sample, sequence: 2, action: 'next'})
  await flush()
  assert.equal(store.getState().current.id, '1')
})
test('review real second unstamped action', async () => {
  const {store, receive} = await bridge()
  receive({id: '1', status: 'playing'})
  receive({action: 'next'})
  await flush()
  assert.equal(store.getState().current.id, '2')
  receive({id: '2', status: 'playing'})
  receive({action: 'next'})
  await flush()
  assert.equal(store.getState().current.id, '3')
})
test('review explicit pause followed by late desktop ended', async () => {
  const {store, audio} = setupDesktop()
  await store.getState().playFromList([track('1'), track('2')], '1')
  await store.getState().toggle()
  assert.equal(store.getState().status, 'paused')
  audio[0].ended = true
  audio[0].callbacks.ended()
  await flush()
  assert.deepEqual([store.getState().current.id, store.getState().status], ['1', 'paused'])
})
test('review late old same-id ended after A B A', async () => {
  const {store, fixture, receive} = await bridge()
  receive(sample)
  await store.getState().play(track('2'))
  receive({...sample, id: '2', sessionId: 'b', sourceRevision: 2, sequence: 2})
  await store.getState().play(track('1'))
  receive({...sample, sessionId: 'a2', sourceRevision: 3, sequence: 3})
  const plays = fixture.plays.length
  receive({...sample, sourceRevision: 3, sequence: 4, action: 'ended'})
  await flush()
  assert.deepEqual([store.getState().current.id, fixture.plays.length], ['1', plays])
})
test('review repeated ended in single-repeat', async () => {
  const {store, fixture, receive} = await bridge()
  store.setState({repeatMode: 'one'})
  receive(sample)
  const plays = fixture.plays.length
  receive({...sample, sequence: 2, action: 'ended'})
  receive({...sample, sequence: 3, action: 'ended'})
  await flush()
  assert.equal(fixture.prepares.length, 2)
  assert.equal(fixture.plays.length, plays + 1)
})
test('review late mobile ended following manual pause', async () => {
  const {store, fixture, receive} = await bridge()
  receive(sample)
  await store.getState().toggle()
  assert.equal(store.getState().status, 'paused')
  receive({...sample, sequence: 2, action: 'ended'})
  await flush()
  assert.deepEqual([store.getState().current.id, fixture.plays.length], ['1', 1])
})
test('review delayed second ended in repeat-one', async () => {
  const {store, fixture, receive} = await bridge()
  store.setState({repeatMode: 'one'})
  receive(sample)
  const plays = fixture.plays.length
  receive({...sample, sequence: 2, action: 'ended'})
  await flush()
  receive({...sample, sequence: 3, action: 'ended'})
  await flush()
  assert.equal(fixture.plays.length, plays + 1)
})

test('second review: service stopped twice through actual snapshot normalization', async () => {
  const {store, fixture, receive, audio} = await bridge()
  globalThis.mediaIPC = async () => ({stopped: true})
  for (const engineInstanceId of ['first', 'second']) {
    receive({...sample, engineInstanceId, position: 37})
    assert.equal(store.getState().status, 'playing')
    fixture.receive(await audio.snapshot())
    await flush()
    assert.deepEqual([engineInstanceId, store.getState().status, store.getState().progressSeconds], [engineInstanceId, 'paused', 37])
  }
})
test('second review: empty startup snapshot then actual service death', async () => {
  const {store, fixture, receive, audio} = await bridge()
  globalThis.mediaIPC = async () => ({stopped: true})
  fixture.receive(await audio.snapshot())
  receive({...sample, position: 37})
  assert.equal(store.getState().status, 'playing')
  fixture.receive(await audio.snapshot())
  await flush()
  assert.equal(store.getState().status, 'paused')
})
test('second review: obsolete session cannot resume A2 after explicit pause', async () => {
  const {store, fixture, receive} = await bridge()
  receive(sample)
  await store.getState().play(track('2'))
  receive({...sample, id: '2', sessionId: 'b', sourceRevision: 2, sequence: 2})
  await store.getState().play(track('1'))
  receive({...sample, sessionId: 'a2', sourceRevision: 3, sequence: 3})
  await store.getState().toggle()
  assert.equal(store.getState().status, 'paused')
  const n = fixture.controls.length
  receive({...sample, sourceRevision: 3, sequence: 4, action: 'resume'})
  await flush()
  assert.deepEqual([store.getState().status, fixture.controls.slice(n)], ['paused', []])
})
test('second review: obsolete action with track payload cannot replace the current track', async () => {
  const {store, receive} = await bridge()
  receive(sample)
  await store.getState().play(track('2'))
  receive({...sample, id: '2', sessionId: 'b', sourceRevision: 2, sequence: 2})
  receive({...sample, track: track('1'), sourceRevision: 2, sequence: 3, action: 'favorite'})
  await flush()
  assert.equal(store.getState().current.id, '2')
})
test('second review: valid current-session media resume still works after explicit pause and legacy driver recovers after service stop', async () => {
  const {store, fixture, receive, audio} = await bridge()
  receive(sample)
  await store.getState().toggle()
  assert.equal(store.getState().status, 'paused')
  const beforeControls = fixture.controls.length
  receive({...sample, sequence: 2, action: 'resume'})
  await flush()
  assert.equal(
    fixture.controls.slice(beforeControls).some(([action]) => action === 'resume-user' || action === 'resume'),
    true
  )
  globalThis.mediaIPC = async () => ({stopped: true})
  receive({id: '1', status: 'playing', position: 21})
  fixture.receive(await audio.snapshot())
  await flush()
  assert.equal(store.getState().status, 'paused')
  receive({id: '1', status: 'playing', position: 25})
  assert.deepEqual([store.getState().status, store.getState().progressSeconds], ['playing', 25])
})
test('desktop A to B to A ignores a late failure and stale ended from the first play', async () => {
  const {store, module, audio, listeners, fixture} = setupDesktop()
  const first = track('1')
  const second = track('2')
  let rejectFirst
  fixture.plan = item => {
    if (item.id === first.id && !rejectFirst) return new Promise((_resolve, reject) => (rejectFirst = reject))
    return {url: `local://${item.id}`}
  }
  const opening = store.getState().play(first)
  while (!rejectFirst) await Promise.resolve()
  const a1 = module.logicalPlaybackIdentity()
  await store.getState().play(second)
  await store.getState().play(first)
  const a2 = module.logicalPlaybackIdentity()
  assert.notEqual(a1, a2)
  rejectFirst(new Error('Network error'))
  await opening
  await flush()
  assert.deepEqual([store.getState().current.id, module.logicalPlaybackIdentity(), store.getState().status, store.getState().progressSeconds, store.getState().error], [first.id, a2, 'playing', 0, null])
  const plays = audio[0].plays
  audio[0].ended = false
  audio[0].callbacks.ended()
  await flush()
  assert.deepEqual([store.getState().current.id, audio[0].plays], [first.id, plays])
  assert.equal(module.logicalPlaybackIdentity(), a2)
  dispatchWindow(listeners, 'pagehide')
})

for (const [action, id, target] of [
  ['next', '1', '2'],
  ['previous', '2', '1']
]) {
  test('recheck: ' + action + ' after Android autonomous service exit', async () => {
    const {store, fixture, receive, audio} = await bridge()
    if (id === '2') await store.getState().play(track(id))
    receive({...sample, id, position: 1, capabilities: {autonomousQueue: true}})
    globalThis.mediaIPC = async () => ({stopped: true})
    fixture.receive(await audio.snapshot())
    await flush()
    assert.equal(store.getState().status, 'paused')
    const controls = fixture.controls.length,
      plays = fixture.plays.length
    await store.getState()[action]()
    await flush()
    assert.deepEqual({id: store.getState().current.id, commands: fixture.controls.slice(controls).filter(([a]) => a === action), plays: fixture.plays.length - plays}, {id: target, commands: [], plays: 1})
  })
}

test('recheck: rebuilt Android autonomous service owns transport again', async () => {
  const {store, fixture, receive, audio} = await bridge()
  receive({...sample, capabilities: {autonomousQueue: true}})
  globalThis.mediaIPC = async () => ({stopped: true})
  fixture.receive(await audio.snapshot())
  await flush()
  receive({...sample, engineInstanceId: 'restarted', sessionId: 's2', capabilities: {autonomousQueue: true}})
  const n = fixture.plays.length
  await store.getState().next()
  await flush()
  assert.deepEqual(fixture.controls.at(-1), ['next'])
  assert.equal(store.getState().current.id, '1')
  assert.equal(fixture.plays.length, n)
})
