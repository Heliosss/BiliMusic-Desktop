import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate} from 'node:timers/promises'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {createSeqId} from './fixtures/m3-list-playback-samples.mjs'
import {createFixedResponseAdapter} from './fixtures/fixed-response-adapter.mjs'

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

const hostMocks = {
  'tauri-core': `export const isTauri=()=>false; export const invoke=async(command,args)=>{const fixture=globalThis.hostFixture; if(command==='extension_dispatch'){fixture?.extensionDispatches.push(args); return null} if(command==='extension_active') return []; return null};`,
  'tauri-event': `export const listen=async()=>()=>{}; export const emit=async()=>{};`,
  hostCapabilities: `export const networkServeCapability={available:false};`,
  pluginRegistry: `let state={snapshot:{installed:[],platform:'desktop',appVersion:'0',status:'online'}}; const listeners=new Set(); export const usePluginStore={getState:()=>state,subscribe:callback=>{listeners.add(callback); return ()=>listeners.delete(callback)},setState:patch=>{const previous=state; state={...state,...patch}; for(const callback of [...listeners]) callback(state,previous)}}; export const isPluginActive=()=>false; export const pluginCapability=()=>({available:false}); export const readPluginSnapshot=async()=>state.snapshot; export const supportsPluginPermission=()=>false;`,
  extensionIconTheme: `export const ICON_THEME_CHANGED='icon-theme-changed'; export const useExtensionIconTheme={getState:()=>({}),subscribe:()=>()=>{}}; export const createExtensionIconTheme=()=>({refresh(){},stop(){}});`,
  systemNotifications: `export const requestSystemNotificationPermission=async()=>'denied'; export const systemNotificationPermission=async()=>'denied';`,
  'host:entryHandlers': `export const entryHandlers=()=>({});`,
  'host:contentProviders': `export const createContentRegistry=()=>({clear(){},reconcile(){},forPlugin(){throw new Error('unavailable')},actions:{}});`,
  'host:music': `export const musicHandlers={}; export const playerSnapshot=()=>({}); export const trackInfo=()=>({});`,
  'host:library': `export const downloadInfo=()=>({}); export const libraryHandlers={};`,
  'host:io': `export const audioCaptureAvailable=()=>false; export const disconnectedAccountView=()=>null; export const ioHandlers={};`,
  'host:workspace': `export const appearance=()=>({}); export const createApplicationHandlers=()=>({}); export const disposeHostedState=()=>{}; export const reconcileScheduledTasks=()=>{}; export const suspendScheduledTasks=()=>{};`,
  'host:notifications': `export const notificationHandlers={};`,
  'host:context': `export class PluginSession {} export class PluginCallError extends Error {} export const checkCall=()=>{}; export const failure=()=>{throw new Error('failure')}; export const record=value=>value; export const requireAction=()=>{}; export const string=value=>String(value ?? '');`,
  'host:appearanceRuntime': `export const installExtensionAppearance=()=>({stop(){},refresh(){}});`,
  'host:theme': `export const isPureTheme=()=>false; export const themeDeclarations=()=>[];`,
  'host:selection': `export const holdSelection=()=>({release(){}});`,
  'host:downloadEvents': `export const installDownloadEvents=()=>({stop(){},refresh(){}});`,
  'host:embeddedView': `export const dismissEmbeddedView=()=>{}; export const forgetEmbeddedView=()=>{};`
}

function boundaryPlugin({host = false} = {}) {
  return {
    name: host ? 'catalog-resolution-host-boundary' : 'catalog-resolution-store-boundary',
    setup(builder) {
      builder.onResolve({filter: /services\/contentVisibility$/}, () => ({path: 'visibility', namespace: 'mock'}))
      builder.onResolve({filter: /services\/platform$/}, () => ({path: 'platform', namespace: 'mock'}))
      builder.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'api', namespace: 'mock'}))
      builder.onResolve({filter: /^\.\/(mobileAudio|iosAudio|androidAudio|ohosAudio)$/}, args => ({path: args.path.slice(2), namespace: 'mock'}))
      builder.onResolve({filter: /\/playbackPosition$/}, () => ({path: 'positions', namespace: 'mock'}))
      builder.onResolve({filter: /services\/mediaSources$/}, () => ({path: 'media', namespace: 'mock'}))
      builder.onResolve({filter: /services\/videoPages$/}, () => ({path: 'pages', namespace: 'mock'}))
      builder.onResolve({filter: /library\/demoTracks$/}, () => ({path: 'demo', namespace: 'mock'}))
      if (host) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'mock'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/event$/}, () => ({path: 'tauri-event', namespace: 'mock'}))
        builder.onResolve({filter: /services\/hostCapabilities$/}, () => ({path: 'hostCapabilities', namespace: 'mock'}))
        builder.onResolve({filter: /services\/pluginRegistry$/}, () => ({path: 'pluginRegistry', namespace: 'mock'}))
        builder.onResolve({filter: /services\/extensionIconTheme$/}, () => ({path: 'extensionIconTheme', namespace: 'mock'}))
        builder.onResolve({filter: /services\/systemNotifications$/}, () => ({path: 'systemNotifications', namespace: 'mock'}))
        builder.onResolve({filter: /^\.\/(entryHandlers|contentProviders|music|library|io|workspace|notifications|context|appearanceRuntime|theme|selection|downloadEvents|embeddedView)$/}, args => {
          if (!args.importer.replaceAll('\\', '/').endsWith('/src/features/plugins/host.ts')) return null
          return {path: `host:${args.path.slice(2)}`, namespace: 'mock'}
        })
      }
      builder.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => {
        if (sharedMocks[path]) return {contents: `globalThis.fixtureName='desktopFixture';${sharedMocks[path]}`}
        if (hostMocks[path]) return {contents: hostMocks[path]}
        if (path === 'platform') return {contents: 'export const isMobile=false;export const isIOS=false;export const isAndroid=false;export const isOHOS=false;'}
        if (path === 'api')
          return {
            contents: `export const inDesktopShell=true;export const recordPlayedTrack=async t=>t;export const getVideoParts=async()=>({parts:[]});export const getTrackPlaybackUrl=async t=>'local://'+t.id;export const configureLoudnessMode=async()=>({gainDb:0});export const getTrackPlaybackPlan=async t=>globalThis[globalThis.fixtureName].plan?globalThis[globalThis.fixtureName].plan(t):({url:'local://'+t.id});`
          }
        return {contents: ''}
      })
    }
  }
}

const storeBuild = await build({
  stdin: {
    contents: `export {usePlayerStore, entryPlayer} from './src/features/player/playerStore';export * from './src/features/player/catalogResolution';export {EntryPlayer} from './src/features/player/entryPlayer';export {buildListPlayback} from './src/features/player/listPlayback'`,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'zustand/middleware'],
  plugins: [boundaryPlugin()]
})

const hostBuild = await build({
  stdin: {
    contents: `export {usePlayerStore} from './src/features/player/playerStore';export * from './src/features/player/catalogResolution';export {installExtensionHost} from './src/features/plugins/host'`,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'zustand/middleware'],
  plugins: [boundaryPlugin({host: true})]
})

function evaluate(output) {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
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

function setupGlobals() {
  const listeners = new Map()
  const audio = []
  const storage = new Map()
  globalThis.window = makeWindow(listeners)
  globalThis.document = {hidden: false, visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, documentElement: {dataset: {}}}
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
  return {audio, listeners}
}

function setupDesktop(ipc) {
  const {audio, listeners} = setupGlobals()
  if (ipc) {
    window.location = {search: ''}
    window.__TAURI_INTERNALS__ = ipc
  }
  const module = evaluate(storeBuild)
  return {module, store: module.usePlayerStore, audio, listeners}
}

const storeTrack = (id, bvid, cid, extra = {}) => ({id, title: id, artist: '歌手', durationSeconds: 120, source: {provider: 'bilibili', bvid, cid, page: 1}, liked: false, ...extra})

function createEngine({ahead = true, resolvePort} = {}) {
  const state = {repeatMode: 'off', shuffled: false, playing: false, offline: false}
  const played = []
  const errors = []
  const engine = new module.EntryPlayer({
    read: () => state,
    commit(q, options) {
      state.occurrences = q
      if (options.shuffle) state.shuffleState = options.shuffle
    },
    waiting() {
      state.playing = false
    },
    stopped(error) {
      state.playing = false
      if (error) errors.push(error)
    },
    async play(t) {
      state.playing = true
      played.push(t.id)
    },
    offline: () => state.offline,
    ahead: () => ahead && state.playing,
    resolve: resolvePort
  })
  return {engine, state, played, errors}
}

setupGlobals()
const module = evaluate(storeBuild)

function mixedEntries() {
  const songA = storeTrack('bilibili:BV_DUP_A:1', 'BV_DUP_A', 1)
  const manualTrack = storeTrack('bilibili:BV_MANUAL:1', 'BV_MANUAL', 1)
  const hiddenTrack = storeTrack('bilibili:BV_HIDDEN:1', 'BV_HIDDEN', 1)
  const refTrack = storeTrack('bilibili:BV_REF:1', 'BV_REF', 1)
  const pendingTrack = storeTrack('bilibili:BV_PENDING:1', 'BV_PENDING', 1)
  const pendingDetailsTrack = storeTrack('bilibili:BV_DETAILS:1', 'BV_DETAILS', 1)
  const entries = [
    {sourceEntryId: 'dup-1', track: songA},
    {sourceEntryId: 'dup-2', track: songA},
    {sourceEntryId: 'manual-1', track: manualTrack, manual: true, bindingVersion: 2},
    {sourceEntryId: 'ref-1', content: {sourceEntryId: 'ref-1', title: 'Ref', playback: {kind: 'track', track: 'ref-1'}}},
    {sourceEntryId: 'pending-content', content: {sourceEntryId: 'pending-content', title: 'Pending Content'}},
    {sourceEntryId: 'pending-details'},
    {sourceEntryId: 'hidden-1', track: hiddenTrack, hidden: true}
  ]
  return {entries, tracks: {songA, manualTrack, hiddenTrack, refTrack, pendingTrack, pendingDetailsTrack}}
}

async function runMixed(kind) {
  const {store, module: active, audio} = setupDesktop()
  const {entries, tracks} = mixedEntries()
  const calls = []
  const played = []
  store.subscribe((state, previous) => {
    if (state.current && state.current.id !== previous.current?.id) played.push(state.current.id)
  })
  const tracksByRef = {'ref-1': tracks.refTrack}
  const detailsById = {'pending-details': {sourceEntryId: 'pending-details', title: 'Pending Details'}}
  const resolveById = {'pending-content': tracks.pendingTrack, 'pending-details': tracks.pendingDetailsTrack}
  const adapter =
    kind === 'builtin'
      ? active.createBuiltInCatalogAdapter({
          readTrack: ref => {
            calls.push(`read:${ref}`)
            return tracksByRef[ref]
          },
          details: async ids => {
            calls.push(`details:${ids.join(',')}`)
            return ids.flatMap(id => (detailsById[id] ? [detailsById[id]] : []))
          },
          resolve: async item => {
            calls.push(`resolve:${item.sourceEntryId}`)
            return resolveById[item.sourceEntryId]
          }
        })
      : createFixedResponseAdapter({
          tracksByRef,
          detailsById,
          resolveById,
          onReadTrack: ref => calls.push(`read:${ref}`),
          onDetails: ids => calls.push(`details:${ids.join(',')}`),
          onResolve: id => calls.push(`resolve:${id}`)
        })
  const built = await store.getState().admitCatalogPlayback({
    entries,
    sourceId: 'catalog-1',
    adapter,
    selection: {kind: 'sourceEntry', sourceEntryId: 'dup-2'},
    nextId: createSeqId('parity')
  })
  assert.ok(built)
  const snapshot = state => ({
    entries: state.occurrences.entries.map(row => ({sourceEntryId: row.sourceEntryId, sourceId: row.sourceId, bindingVersion: row.bindingVersion, manual: row.manual ?? false, status: row.status, trackId: row.track?.id})),
    current: state.current?.id
  })
  const initial = {entries: snapshot(store.getState()).entries, selectedTrackId: built.selectedTrackId}
  for (let step = 0; step < 5; step += 1) await active.entryPlayer.advance(1, true)
  return {initial, final: {...snapshot(store.getState()), played, calls}, audio, built}
}

test('built-in and fixed-response adapters produce identical catalog playback and resolution order', async () => {
  const builtin = await runMixed('builtin')
  const fixed = await runMixed('fixed')
  assert.deepEqual(builtin.initial, fixed.initial)
  assert.deepEqual(builtin.final, fixed.final)
  assert.equal(builtin.final.entries.length, 7)
  assert.deepEqual(
    builtin.final.entries.map(row => row.sourceEntryId),
    ['dup-1', 'dup-2', 'manual-1', 'ref-1', 'pending-content', 'pending-details', 'hidden-1']
  )
  assert.equal(builtin.initial.entries[2].manual, true)
  assert.equal(builtin.initial.entries[2].bindingVersion, 2)
  assert.equal(builtin.final.entries[2].manual, true)
  assert.equal(builtin.final.entries[2].bindingVersion, 2)
  assert.deepEqual(builtin.final.calls, ['read:ref-1', 'resolve:pending-content', 'details:pending-details', 'resolve:pending-details'])
  assert.deepEqual(builtin.final.played, ['bilibili:BV_DUP_A:1', 'bilibili:BV_MANUAL:1', 'bilibili:BV_REF:1', 'bilibili:BV_PENDING:1', 'bilibili:BV_DETAILS:1', 'bilibili:BV_DUP_A:1'])
})

test('an existing track reference reads directly without resolving or searching', async () => {
  for (const kind of ['builtin', 'fixed']) {
    const refTrack = storeTrack('bilibili:BV_REF:1', 'BV_REF', 1)
    const readCalls = []
    const matchIndex = {inits: 0}
    let resolveCalls = 0
    let searchCalls = 0
    let portResolveCalls = 0
    const search = () => {
      matchIndex.inits += 1
      return undefined
    }
    const adapter =
      kind === 'builtin'
        ? module.createBuiltInCatalogAdapter({
            readTrack: ref => {
              readCalls.push(ref)
              return ref === 'ref-1' ? refTrack : undefined
            },
            details: async () => {
              searchCalls += 1
              return [search()].filter(Boolean)
            },
            resolve: async () => {
              resolveCalls += 1
              return search()
            }
          })
        : createFixedResponseAdapter({
            tracksByRef: {'ref-1': refTrack},
            onReadTrack: ref => readCalls.push(ref),
            onDetails: () => {
              searchCalls += 1
              search()
            },
            onResolve: () => {
              resolveCalls += 1
              search()
            }
          })
    const {engine, played} = createEngine({
      resolvePort: async () => {
        portResolveCalls += 1
        return undefined
      }
    })
    const built = module.admitCatalogSnapshot({
      entries: [{sourceEntryId: 'ref-1', content: {sourceEntryId: 'ref-1', title: 'Ref', playback: {kind: 'track', track: 'ref-1'}}}],
      sourceId: 'catalog',
      adapter,
      nextId: createSeqId(`ref-${kind}`)
    })
    assert.ok(built)
    engine.admit(built.queue, {sourceId: 'catalog', source: adapter})
    await engine.select(built.queue.current)
    engine.schedule()
    assert.deepEqual(readCalls, ['ref-1'])
    assert.equal(resolveCalls, 0)
    assert.equal(searchCalls, 0)
    assert.equal(matchIndex.inits, 0)
    assert.equal(portResolveCalls, 0)
    assert.deepEqual(played, [refTrack.id])
    assert.equal(engine.queue.entries[0].track, refTrack)
    assert.equal(engine.queue.entries[0].bindingVersion, 1)
    assert.equal(engine.queue.entries[0].status, 'ready')
  }
  const direct = module.createBuiltInCatalogAdapter({
    readTrack: ref => (ref === 'ref-1' ? storeTrack('bilibili:BV_REF:1', 'BV_REF', 1) : undefined),
    resolve: async () => {
      throw new Error('resolve must not be called for a track reference')
    }
  })
  const resolved = await direct.resolve({sourceEntryId: 'ref-1', title: 'Ref', playback: {kind: 'track', track: 'ref-1'}}, new AbortController().signal)
  assert.equal(resolved.id, 'bilibili:BV_REF:1')
  assert.equal(module.hasExistingTrackReference({queueEntryId: 'q', sourceEntryId: 's', bindingVersion: 0, status: 'pending', content: {sourceEntryId: 's', title: 'S', playback: {kind: 'track', track: 'ref'}}}), true)
  assert.equal(module.needsOccurrenceResolution({queueEntryId: 'q', sourceEntryId: 's', bindingVersion: 0, status: 'unavailable'}), false)
})

test('already-bound and manual occurrences never resolve again and keep their metadata', async () => {
  const auto1 = storeTrack('bilibili:BV_AUTO:1', 'BV_AUTO', 1)
  const manual = storeTrack('bilibili:BV_MANUAL:2', 'BV_MANUAL', 2)
  const auto2 = storeTrack('bilibili:BV_AUTO:3', 'BV_AUTO', 3)
  let portResolveCalls = 0
  let adapterResolveCalls = 0
  let adapterDetailsCalls = 0
  let adapterReadCalls = 0
  const adapter = module.createBuiltInCatalogAdapter({
    readTrack: () => {
      adapterReadCalls += 1
      return undefined
    },
    details: async () => {
      adapterDetailsCalls += 1
      return []
    },
    resolve: async () => {
      adapterResolveCalls += 1
      return undefined
    }
  })
  const {engine, state, played} = createEngine({
    resolvePort: async () => {
      portResolveCalls += 1
      return undefined
    }
  })
  state.repeatMode = 'all'
  const built = module.admitCatalogSnapshot({
    entries: [
      {sourceEntryId: 'auto-1', track: auto1},
      {sourceEntryId: 'manual-1', track: manual, manual: true, bindingVersion: 2},
      {sourceEntryId: 'auto-2', track: auto2}
    ],
    sourceId: 'catalog',
    adapter,
    nextId: createSeqId('bound')
  })
  assert.ok(built)
  engine.admit(built.queue, {sourceId: 'catalog', source: adapter})
  await engine.select(built.queue.current)
  await engine.advance(1, true)
  await engine.advance(1, true)
  engine.schedule()
  assert.equal(portResolveCalls, 0)
  assert.equal(adapterResolveCalls, 0)
  assert.equal(adapterDetailsCalls, 0)
  assert.equal(adapterReadCalls, 0)
  assert.deepEqual(played, [auto1.id, manual.id, auto2.id])
  assert.equal(engine.queue.entries[1].manual, true)
  assert.equal(engine.queue.entries[1].bindingVersion, 2)
  assert.equal(engine.queue.entries[1].track, manual)
  assert.equal(engine.queue.entries[0].bindingVersion, 0)
  assert.equal(engine.queue.entries[2].bindingVersion, 0)
})

test('pending entries keep order, resolve current first, and prefetch only the upcoming window', async () => {
  const ready = storeTrack('bilibili:BV_READY:1', 'BV_READY', 1)
  const pendingTracks = Object.fromEntries([0, 2, 3, 4, 5].map(index => [`pending-${index}`, storeTrack(`bilibili:BV_PENDING_${index}:1`, `BV_PENDING_${index}`, 1)]))
  const entries = [
    {sourceEntryId: 'pending-0', content: {sourceEntryId: 'pending-0', title: 'Pending 0'}},
    {sourceEntryId: 'ready-1', track: ready},
    {sourceEntryId: 'pending-2', content: {sourceEntryId: 'pending-2', title: 'Pending 2'}},
    {sourceEntryId: 'pending-3', content: {sourceEntryId: 'pending-3', title: 'Pending 3'}},
    {sourceEntryId: 'pending-4', content: {sourceEntryId: 'pending-4', title: 'Pending 4'}},
    {sourceEntryId: 'pending-5', content: {sourceEntryId: 'pending-5', title: 'Pending 5'}}
  ]
  const calls = []
  const adapter = module.createBuiltInCatalogAdapter({
    details: async () => {
      throw new Error('pending entries already carry content')
    },
    resolve: async item => {
      calls.push(item.sourceEntryId)
      return pendingTracks[item.sourceEntryId]
    }
  })
  const built = module.admitCatalogSnapshot({
    entries,
    sourceId: 'catalog',
    adapter,
    nextId: createSeqId('window')
  })
  assert.ok(built)
  assert.deepEqual(
    built.queue.entries.map(row => row.sourceEntryId),
    ['pending-0', 'ready-1', 'pending-2', 'pending-3', 'pending-4', 'pending-5']
  )
  assert.deepEqual(
    built.queue.entries.map(row => row.bindingVersion),
    [0, 0, 0, 0, 0, 0]
  )
  const {engine, played} = createEngine()
  engine.admit(built.queue, {sourceId: 'catalog', source: adapter})
  await engine.select(built.queue.current)
  await setImmediate()
  await setImmediate()
  assert.deepEqual(calls, ['pending-0', 'pending-2'])
  assert.deepEqual(played, [pendingTracks['pending-0'].id])
  assert.equal(engine.queue.entries[0].bindingVersion, 1)
  assert.equal(engine.queue.entries[1].bindingVersion, 0)
  assert.equal(engine.queue.entries[2].bindingVersion, 1)
  assert.equal(engine.queue.entries[3].bindingVersion, 0)
  assert.equal(engine.queue.entries[4].bindingVersion, 0)
  assert.equal(engine.queue.entries[5].bindingVersion, 0)

  await engine.advance(1, true)
  await setImmediate()
  await setImmediate()
  assert.deepEqual(calls, ['pending-0', 'pending-2', 'pending-3'])
  assert.deepEqual(played, [pendingTracks['pending-0'].id, ready.id])
  assert.equal(engine.queue.entries[0].bindingVersion, 1)
  assert.equal(engine.queue.entries[1].bindingVersion, 0)
  assert.equal(engine.queue.entries[2].bindingVersion, 1)
  assert.equal(engine.queue.entries[3].bindingVersion, 1)
  assert.equal(engine.queue.entries[4].bindingVersion, 0)
  assert.equal(engine.queue.entries[5].bindingVersion, 0)

  const {store, audio} = setupDesktop()
  let resolveCalls = 0
  let detailsCalls = 0
  let readCalls = 0
  const replaceAdapter = module.createBuiltInCatalogAdapter({
    readTrack: () => {
      readCalls += 1
      return undefined
    },
    details: async () => {
      detailsCalls += 1
      return []
    },
    resolve: async () => {
      resolveCalls += 1
      return undefined
    }
  })
  const replaced = await store.getState().admitCatalogPlayback({
    entries,
    sourceId: 'catalog',
    adapter: replaceAdapter,
    mode: 'replace-queue',
    nextId: createSeqId('replace')
  })
  assert.ok(replaced)
  assert.deepEqual(
    store.getState().occurrences.entries.map(row => row.sourceEntryId),
    ['pending-0', 'ready-1', 'pending-2', 'pending-3', 'pending-4', 'pending-5']
  )
  assert.deepEqual(
    store.getState().occurrences.entries.map(row => row.bindingVersion),
    [0, 0, 0, 0, 0, 0]
  )
  assert.equal(resolveCalls, 0)
  assert.equal(detailsCalls, 0)
  assert.equal(readCalls, 0)
  assert.equal(store.getState().current, null)
  assert.equal(store.getState().status, 'paused')
  assert.equal(audio.length, 0)
})

test('prefetch window stays bounded for manual bindings, repeat-one, shuffle, play-next and queue edits', async () => {
  const trackFor = sourceEntryId => storeTrack(`bilibili:${sourceEntryId}:1`, sourceEntryId, 1)
  const pending = sourceEntryId => ({sourceEntryId, content: {sourceEntryId, title: sourceEntryId}})
  const ready = sourceEntryId => ({sourceEntryId, track: trackFor(sourceEntryId)})
  const settle = async () => {
    await setImmediate()
    await setImmediate()
  }
  function harness(entries, options = {}) {
    const calls = []
    const adapter = module.createBuiltInCatalogAdapter({
      details: async () => {
        throw new Error('pending entries already carry content')
      },
      resolve: async item => {
        calls.push(item.sourceEntryId)
        return trackFor(item.sourceEntryId)
      }
    })
    const built = module.admitCatalogSnapshot({
      entries,
      sourceId: 'catalog',
      adapter,
      nextId: options.nextId ?? createSeqId('bounded')
    })
    assert.ok(built)
    const queue = options.mutateQueue ? options.mutateQueue(built.queue) : built.queue
    const {engine, state, played} = createEngine()
    state.repeatMode = options.repeatMode ?? 'off'
    state.shuffled = options.shuffled ?? false
    if (options.shuffleState) state.shuffleState = options.shuffleState
    engine.admit(queue, {sourceId: 'catalog', source: adapter})
    return {engine, state, played, calls, queue}
  }

  const manualTrack = trackFor('manual')
  const manual = harness([pending('p0'), {sourceEntryId: 'manual', track: manualTrack, manual: true, bindingVersion: 2}, pending('p2'), pending('p3'), pending('p4')])
  await manual.engine.select(manual.queue.current)
  await settle()
  assert.deepEqual(manual.calls, ['p0', 'p2'])
  assert.equal(manual.engine.queue.entries[1].manual, true)
  assert.equal(manual.engine.queue.entries[1].bindingVersion, 2)

  const repeatOne = harness([pending('p0'), pending('p1'), pending('p2'), pending('p3')], {repeatMode: 'one'})
  await repeatOne.engine.select(repeatOne.queue.current)
  await settle()
  assert.deepEqual(repeatOne.calls, ['p0'])
  repeatOne.state.repeatMode = 'all'
  repeatOne.engine.schedule()
  await settle()
  assert.deepEqual(repeatOne.calls, ['p0', 'p1', 'p2'])

  const shuffleState = {version: 1, remaining: ['shuffle-3', 'shuffle-2', 'shuffle-5', 'shuffle-4'], played: ['shuffle-1'], history: ['shuffle-1'], cursor: 0}
  const shuffled = harness([pending('p0'), pending('p1'), ready('r2'), pending('p3'), pending('p4')], {shuffled: true, shuffleState, nextId: createSeqId('shuffle')})
  await shuffled.engine.select(shuffled.queue.current)
  await settle()
  assert.deepEqual(shuffled.calls, ['p0', 'p1'])

  const requested = harness([pending('p0'), pending('p1'), pending('p2'), ready('r3')], {
    mutateQueue: queue => ({...queue, requested: [queue.entries[3].queueEntryId, queue.entries[2].queueEntryId]})
  })
  await requested.engine.select(requested.queue.current)
  await settle()
  assert.deepEqual(requested.calls, ['p0', 'p2'])

  const edited = harness([pending('p0'), ready('r1'), pending('p2'), pending('p3'), pending('p4')])
  await edited.engine.select(edited.queue.current)
  await settle()
  assert.deepEqual(edited.calls, ['p0', 'p2'])
  edited.engine.change({kind: 'move', id: edited.queue.entries[4].queueEntryId, where: 'next'})
  await settle()
  assert.deepEqual(edited.calls, ['p0', 'p2', 'p4'])
})

test('built-in playlist and collection playback dispatch no extension work when extensions are disabled', async t => {
  const {audio, listeners} = setupGlobals()
  globalThis.hostFixture = {extensionDispatches: [], workers: 0}
  const originalWorker = globalThis.Worker
  globalThis.Worker = class {
    constructor() {
      globalThis.hostFixture.workers += 1
    }
  }
  const host = evaluate(hostBuild)
  const stop = host.installExtensionHost()
  t.after(() => {
    stop()
    if (originalWorker === undefined) delete globalThis.Worker
    else globalThis.Worker = originalWorker
    delete globalThis.hostFixture
  })
  await setImmediate()
  await setImmediate()
  globalThis.window.dispatchEvent(new Event('bilimusic-plugin-safe-mode-changed'))
  await setImmediate()

  const playlistA = storeTrack('bilibili:BV_PLAYLIST_A:1', 'BV_PLAYLIST_A', 1)
  const playlistB = storeTrack('bilibili:BV_PLAYLIST_B:2', 'BV_PLAYLIST_B', 2)
  const playlist = await host.usePlayerStore.getState().applyListPlayback({
    entries: [
      {sourceEntryId: 'playlist-a', track: playlistA},
      {sourceEntryId: 'playlist-b', track: playlistB}
    ],
    source: {kind: 'playlist', title: 'Playlist'}
  })
  assert.ok(playlist)
  assert.equal(host.usePlayerStore.getState().current?.id, playlistA.id)

  const collectionReady = storeTrack('bilibili:BV_COLLECTION_A:1', 'BV_COLLECTION_A', 1)
  const collectionRef = storeTrack('bilibili:BV_COLLECTION_B:2', 'BV_COLLECTION_B', 2)
  const adapter = host.createBuiltInCatalogAdapter({
    readTrack: ref => (ref === 'collection-ref' ? collectionRef : undefined)
  })
  const collection = await host.usePlayerStore.getState().admitCatalogPlayback({
    entries: [
      {sourceEntryId: 'collection-a', track: collectionReady},
      {sourceEntryId: 'collection-b', content: {sourceEntryId: 'collection-b', title: 'Collection B', playback: {kind: 'track', track: 'collection-ref'}}}
    ],
    sourceId: 'catalog',
    adapter,
    selection: {kind: 'sourceEntry', sourceEntryId: 'collection-b'},
    source: {kind: 'season', title: 'Collection'},
    nextId: createSeqId('host')
  })
  assert.ok(collection)
  assert.equal(host.usePlayerStore.getState().current?.id, collectionRef.id)
  await setImmediate()
  await setImmediate()
  assert.equal(globalThis.hostFixture.extensionDispatches.length, 0)
  assert.equal(globalThis.hostFixture.workers, 0)
  assert.ok(audio.length > 0)
  assert.ok(listeners.size > 0)
})

function reviewJournal(t) {
  const prior = globalThis.isTauri
  t.after(() => {
    if (prior === undefined) delete globalThis.isTauri
    else globalThis.isTauri = prior
  })
  globalThis.isTauri = true
  const db = {session: 'review'}
  const resolved = []
  async function invoke(cmd, input) {
    if (cmd === 'playback_queue_read') return structuredClone(db)
    if (cmd === 'playback_queue_commit') {
      if (input.change.document) db.document = structuredClone(input.change.document)
      db.checkpoint = structuredClone(input.change.checkpoint)
      return 'stamp'
    }
    if (cmd === 'playback_queue_resolve') {
      resolved.push(input.target.entryId)
      throw Error('No active plugin for this built-in catalog')
    }
  }
  return {invoke, resolved}
}
test('R08: built-in pending rows still use the built-in adapter in the main Tauri window', async t => {
  const ipc = reviewJournal(t)
  const {store, module} = setupDesktop(ipc)
  await setImmediate()
  const a = storeTrack('bilibili:BVA:1', 'BVA', 1),
    reads = []
  const adapter = module.createBuiltInCatalogAdapter({
    resolve: async row => {
      reads.push(row.sourceEntryId)
      return a
    }
  })
  const entries = [{sourceEntryId: 'p', content: {sourceEntryId: 'p', title: 'P', playback: {kind: 'match', title: 'P', artists: ['P']}}}]
  await store.getState().admitCatalogPlayback({entries, sourceId: 'catalog', adapter})
  await setImmediate()
  assert.deepEqual({reads, nativeResolves: ipc.resolved.length, current: store.getState().current?.id}, {reads: ['p'], nativeResolves: 0, current: a.id})
})
test('R08: replacing the queue must not transfer the current playback position on reload', async t => {
  const ipc = reviewJournal(t)
  const {store} = setupDesktop(ipc)
  await setImmediate()
  const a = storeTrack('bilibili:BVA:1', 'BVA', 1),
    b = storeTrack('bilibili:BVB:2', 'BVB', 2)
  await store.getState().play(a, 36)
  const entries = [b, a, b].map(track => ({sourceEntryId: track.id, track}))
  await store.getState().admitCatalogPlayback({entries, mode: 'replace-queue'})
  assert.equal(store.getState().current?.id, a.id)
  assert.equal(store.getState().status, 'playing')
  window.dispatchEvent(new Event('pagehide'))
  await setImmediate()
  const restored = setupDesktop(ipc)
  await setImmediate()
  assert.deepEqual([restored.store.getState().current?.id, restored.store.getState().progressSeconds], [a.id, 36])
})
test('R08: replacing the queue with an unrelated list keeps the detached playback checkpoint', async t => {
  const ipc = reviewJournal(t)
  const {store} = setupDesktop(ipc)
  await setImmediate()
  const a = storeTrack('bilibili:BVA:1', 'BVA', 1),
    b = storeTrack('bilibili:BVB:2', 'BVB', 2),
    c = storeTrack('bilibili:BVC:3', 'BVC', 3)
  await store.getState().play(a, 36)
  const entries = [b, c, b].map(track => ({sourceEntryId: track.id, track}))
  await store.getState().admitCatalogPlayback({entries, mode: 'replace-queue'})
  assert.deepEqual(
    store.getState().occurrences.entries.map(row => row.track?.id),
    [b.id, c.id, b.id]
  )
  assert.equal(store.getState().occurrences.current, undefined)
  assert.equal(store.getState().current?.id, a.id)
  assert.equal(store.getState().status, 'playing')
  window.dispatchEvent(new Event('pagehide'))
  await setImmediate()
  const restored = setupDesktop(ipc)
  await setImmediate()
  assert.deepEqual([restored.store.getState().current?.id, restored.store.getState().progressSeconds], [a.id, 36])
})
test('R08: admitCatalogPlayback discards a stale intent when a later play wins', async () => {
  const {store} = setupDesktop()
  const a = storeTrack('bilibili:BVA:1', 'BVA', 1),
    b = storeTrack('bilibili:BVB:2', 'BVB', 2)
  let resolves = 0
  const adapter = module.createBuiltInCatalogAdapter({
    resolve: async () => {
      resolves += 1
      return a
    }
  })
  const entries = [{sourceEntryId: 'a', content: {sourceEntryId: 'a', title: 'A', playback: {kind: 'match', title: 'A', artists: ['A']}}}]
  const pending = store.getState().admitCatalogPlayback({entries, sourceId: 'catalog', adapter})
  const later = store.getState().play(b, 12)
  assert.equal(await pending, null)
  await later
  assert.equal(resolves, 0)
  assert.equal(store.getState().current?.id, b.id)
  assert.equal(store.getState().occurrences, undefined)
})

test('R08: a reference and a ready track start at the same explicit position', async () => {
  const a = storeTrack('bilibili:BVA:1', 'BVA', 1)
  const b = storeTrack('bilibili:BVB:2', 'BVB', 2)
  for (const row of [{track: a}, {content: {sourceEntryId: 'p', title: 'P', playback: {kind: 'track', track: 'ref'}}}, {content: {sourceEntryId: 'p', title: 'P', playback: {kind: 'match', title: 'P', artists: ['A']}}}]) {
    const {store, module, audio} = setupDesktop()
    const adapter = module.createBuiltInCatalogAdapter({readTrack: ref => (ref === 'ref' ? a : undefined), resolve: async () => a})
    const entries = [
      {sourceEntryId: 'p', ...row},
      {sourceEntryId: 'next', track: b}
    ]
    const response = await store.getState().admitCatalogPlayback({entries, sourceId: 'catalog', adapter, startAt: 42})
    assert.deepEqual([response?.startAt, store.getState().current?.id, audio[0].currentTime], [42, a.id, 42])
    await store.getState().next()
    assert.deepEqual([store.getState().current?.id, audio[0].currentTime], [b.id, 0])
  }
})

test('R08: queue-only replacement cancels a pending resolution and clears its waiting state', async () => {
  const {store, module, audio} = setupDesktop()
  const a = storeTrack('bilibili:BVA:1', 'BVA', 1)
  const {promise, resolve} = Promise.withResolvers()
  const adapter = module.createBuiltInCatalogAdapter({resolve: async () => promise})
  const entries = [{sourceEntryId: 'p', content: {sourceEntryId: 'p', title: 'P', playback: {kind: 'match', title: 'P', artists: ['A']}}}]
  const previous = store.getState().admitCatalogPlayback({entries, sourceId: 'catalog', adapter})
  await setImmediate()
  assert.equal(store.getState().status, 'resolving')
  await store.getState().admitCatalogPlayback({entries: [{sourceEntryId: 'a', track: a}], mode: 'replace-queue'})
  resolve(a)
  await previous
  assert.equal(module.entryPlayer.resolving, false)
  assert.equal(store.getState().current, null)
  assert.equal(
    audio.some(item => item.plays > 0),
    false
  )
  assert.notEqual(store.getState().status, 'resolving')
})
