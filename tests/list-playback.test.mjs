import {setImmediate} from 'node:timers/promises'
import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {createSeqId, duplicateSelectionAndManualRebindSample, hiddenPartCheckpointSample, manualBindingPreservedSample, pendingEntriesOrderSample, replaceQueueOnlySample} from './fixtures/m3-list-playback-samples.mjs'
const output = await build({entryPoints: ['src/features/player/listPlayback.ts'], bundle: true, write: false, platform: 'node', format: 'esm'})
const {prepareListPlayback, collectionPlayAction, buildListPlayback, trackListEntry, pendingListEntry} = await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString('base64')}`)
const queueOutput = await build({entryPoints: ['src/domain/playbackQueue.ts'], bundle: true, write: false, platform: 'node', format: 'esm'})
const {configureQueueIdGenerator, defaultQueueId, newQueue, legacyQueue, replaceOccurrence, trackOccurrence} = await import(`data:text/javascript;base64,${Buffer.from(queueOutput.outputFiles[0].text).toString('base64')}`)
const row = (cid, resolveParts = false) => ({id: `bilibili:BV123:${cid}`, source: {provider: 'bilibili', bvid: 'BV123', cid}, title: 'part', resolveParts})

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

const storeBuild = await build({
  stdin: {contents: "export * from './src/features/player/playerStore';export * from './src/features/player/offlinePlayback'", resolveDir: process.cwd()},
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'zustand/middleware'],
  plugins: [
    {
      name: 'list-playback-store-boundary',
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
          if (sharedMocks[path]) return {contents: `globalThis.fixtureName='desktopFixture';${sharedMocks[path]}`}
          if (path === 'platform') return {contents: 'export const isMobile=false;export const isIOS=false;export const isAndroid=false;export const isOHOS=false;'}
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

globalThis.window = new EventTarget()
const importBuild = await build({
  entryPoints: ['src/services/playlistImport.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'list-playback-import-boundary',
      setup(b) {
        b.onResolve({filter: /desktopApi$|accountScope$|^@tauri-apps\/api\/core$/}, args => ({path: args.path, namespace: 'import-mock'}))
        b.onLoad({filter: /.*/, namespace: 'import-mock'}, args => {
          if (args.path.endsWith('desktopApi'))
            return {
              contents: `export const inDesktopShell=false; export const loadRecognitionUploaderAffinities=async()=>new Map(); export const commandErrorMessage=e=>e.message||String(e); export const listPlaylistTracks=async()=>[]; export const searchBilibili=async()=>({items:[]}); export const getVideoParts=async()=>({parts:[]});`,
              loader: 'js'
            }
          if (args.path.endsWith('accountScope')) return {contents: 'export const accountEpoch=()=>0; export const advanceAccountEpoch=()=>{};', loader: 'js'}
          return {contents: 'export const invoke=async()=>null;', loader: 'js'}
        })
      }
    }
  ]
})
const importApi = await import(`data:text/javascript;base64,${Buffer.from(importBuild.outputFiles[0].text).toString('base64')}`)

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

function setupDesktop(ipc) {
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
  if (ipc) {
    window.location = {search: ''}
    window.__TAURI_INTERNALS__ = ipc
  }
  const module = evaluate(storeBuild)
  return {store: module.usePlayerStore, module, audio, listeners}
}

const storeTrack = (id, bvid, cid, extra = {}) => ({id, title: id, artist: '歌手', durationSeconds: 120, source: {provider: 'bilibili', bvid, cid, page: 1}, liked: false, ...extra})
test('unexpanded checkpoint resolves exact non-first part and retains its position', async () => {
  const result = await prepareListPlayback(
    [row(0, true)],
    {bvid: 'BV123', cid: 2, positionMs: 42000},
    async () => [row(1), row(2)],
    () => true
  )
  assert.equal(result.trackId, row(2).id)
  assert.equal(result.startAt, 42)
  assert.equal(result.queue.length, 2)
})
test('missing checkpoint never falls back to the first part and stale resolution does not commit', async () => {
  assert.equal(
    await prepareListPlayback(
      [row(0, true)],
      {bvid: 'BV123', cid: 3, positionMs: 42},
      async () => [row(1), row(2)],
      () => true
    ),
    null
  )
  let current = true
  assert.equal(
    await prepareListPlayback(
      [row(0, true)],
      {bvid: 'BV123', cid: 2, positionMs: 42},
      async () => {
        current = false
        return [row(2)]
      },
      () => current
    ),
    null
  )
})
test('play visible results uses only the supplied visible collection', async () => {
  const result = await prepareListPlayback(
    [row(2)],
    undefined,
    async () => {
      throw Error('unneeded')
    },
    () => true
  )
  assert.deepEqual(result.queue, [row(2)])
  assert.equal(result.trackId, row(2).id)
})
test('hidden resume chooses the next original part or wraps, starting at zero', async () => {
  const entries = [row(1), row(2), row(3)]
  let result = await prepareListPlayback(
    entries,
    {bvid: 'BV123', cid: 2, positionMs: 42000},
    async () => [],
    () => true,
    t => t.source.cid !== 2
  )
  assert.equal(result.trackId, row(3).id)
  assert.equal(result.startAt, 0)
  assert.equal(result.queue.length, 3)
  result = await prepareListPlayback(
    entries,
    {bvid: 'BV123', cid: 3, positionMs: 42000},
    async () => [],
    () => true,
    t => t.source.cid === 1
  )
  assert.equal(result.trackId, row(1).id)
  assert.equal(result.startAt, 0)
  assert.equal(
    await prepareListPlayback(
      entries,
      {bvid: 'BV123', cid: 2, positionMs: 42000},
      async () => [],
      () => true,
      () => false
    ),
    null
  )
})
test('a hidden whole BV checkpoint skips its lazy expansion without a network request', async () => {
  const first = row(0, true),
    second = {...row(5), id: 'bilibili:BVnext:5', source: {provider: 'bilibili', bvid: 'BVnext', cid: 5}}
  const result = await prepareListPlayback(
    [first, second],
    {bvid: 'BV123', cid: 2, positionMs: 60000},
    async () => {
      throw Error('must not request a hidden BV')
    },
    () => true,
    t => t.source.bvid !== 'BV123'
  )
  assert.equal(result.trackId, second.id)
  assert.equal(result.startAt, 0)
})
test('offline resume chooses the saved checkpoint part without replacing the source BV', async () => {
  const group = row(0, true),
    saved = row(2),
    entries = [group]
  const result = await prepareListPlayback(
    entries,
    {bvid: 'BV123', cid: 2, positionMs: 42000},
    async () => {
      throw Error('offline resume must not resolve remotely')
    },
    () => true,
    () => true,
    () => [row(1), saved]
  )
  assert.deepEqual(result, {queue: entries, trackId: saved.id, sourceTrackId: group.id, startAt: 42})
})
test('offline resume skips an unsaved BV in source order without transferring its position', async () => {
  const group = row(0, true),
    next = {...row(5), id: 'bilibili:BVNEXT:5', source: {provider: 'bilibili', bvid: 'BVNEXT', cid: 5}}
  const result = await prepareListPlayback(
    [group, next],
    {bvid: 'BV123', cid: 2, positionMs: 42000},
    async () => {
      throw Error('offline resume must not resolve remotely')
    },
    () => true,
    () => true,
    t => (t === next ? [t] : [])
  )
  assert.deepEqual(result, {queue: [group, next], trackId: next.id, sourceTrackId: next.id, startAt: 0})
})

test('one collection button follows the current section, visibility and query', () => {
  const progress = {bvid: 'BV123', cid: 2, positionMs: 42000}
  const action = (rows, query = '', point = progress) => collectionPlayAction(rows, point, query, track => !track.hidden)
  assert.equal(action([row(1)], '', null).label, '播放全部')
  assert.deepEqual(action([row(1), row(2)]), {label: '继续播放', resume: progress, disabled: false})
  assert.equal(action([row(0, true)]).resume, progress)
  assert.equal(action([row(1)]).label, '播放全部')
  assert.equal(action([row(1), {...row(2), hidden: true}]).resume, undefined)
  assert.deepEqual(action([row(2)], 'part'), {label: '播放搜索结果', resume: undefined, disabled: false})
  assert.equal(action([], 'not found').disabled, true)
})

test('duplicate selection and manual rebind target only the selected occurrence', () => {
  const sample = duplicateSelectionAndManualRebindSample
  const built = buildListPlayback(sample.input)
  assert.ok(built)
  assert.deepEqual(
    built.queue.entries.map(entry => entry.queueEntryId),
    sample.expected.queueEntryIds
  )
  assert.equal(built.selectedEntryId, sample.expected.selectedEntryId)
  assert.equal(built.selectedTrackId, sample.expected.selectedTrackId)
  assert.equal(built.queue.current, sample.expected.selectedEntryId)
  assert.equal(built.queue.entries[sample.expected.selectedIndex].queueEntryId, sample.expected.selectedEntryId)
  const byIndex = buildListPlayback({...sample.input, nextId: createSeqId('dup'), selection: {kind: 'index', index: 2}})
  assert.equal(byIndex.selectedEntryId, 'dup-3')
  const byOccurrence = buildListPlayback({...sample.input, nextId: createSeqId('dup'), selection: {kind: 'occurrence', queueEntryId: 'dup-3'}})
  assert.equal(byOccurrence.selectedEntryId, 'dup-3')
  const rebound = replaceOccurrence(built.queue, sample.expected.selectedEntryId, 0, {track: sample.expected.replacementTrack, manual: true})
  const reboundRow = rebound.entries[2]
  assert.equal(reboundRow.manual, true)
  assert.equal(reboundRow.bindingVersion, 1)
  assert.equal(reboundRow.track, sample.expected.replacementTrack)
  assert.equal(reboundRow.queueEntryId, sample.expected.selectedEntryId)
  const untouchedRow = rebound.entries[0]
  assert.equal(untouchedRow.track, sample.tracks.songA)
  assert.equal(untouchedRow.bindingVersion, 0)
  assert.ok(!untouchedRow.manual)
  assert.equal(untouchedRow.queueEntryId, 'dup-1')
})

test('hidden checkpoints skip to the next visible row or wrap without transferring position', () => {
  const sample = hiddenPartCheckpointSample
  const built = buildListPlayback(sample.input)
  assert.ok(built)
  assert.deepEqual(
    built.queue.entries.map(entry => entry.queueEntryId),
    sample.expected.queueEntryIds
  )
  assert.equal(built.selectedEntryId, sample.expected.selectedEntryId)
  assert.equal(built.selectedTrackId, sample.expected.selectedTrackId)
  assert.equal(built.queue.current, sample.expected.selectedEntryId)
  assert.equal(built.startAt, sample.expected.startAt)
  assert.equal(built.resumeCheckpoint, sample.expected.resumeCheckpoint)
  assert.deepEqual(built.visibleTracks, sample.expected.visibleTracks)
  for (const caseSample of [sample.wrapAround, sample.hiddenWholeBv]) {
    const result = buildListPlayback(caseSample.input)
    assert.ok(result)
    assert.deepEqual(
      result.queue.entries.map(entry => entry.queueEntryId),
      caseSample.expected.queueEntryIds
    )
    assert.equal(result.selectedEntryId, caseSample.expected.selectedEntryId)
    assert.equal(result.selectedTrackId, caseSample.expected.selectedTrackId)
    assert.equal(result.startAt, caseSample.expected.startAt)
    assert.equal(result.resumeCheckpoint, caseSample.expected.resumeCheckpoint)
    assert.deepEqual(result.visibleTracks, caseSample.expected.visibleTracks)
  }
  assert.equal(buildListPlayback(sample.allHidden.input), null)
})

test('localParts checkpoint selects the saved part and skips hidden or unsaved sources', () => {
  const group = row(0, true),
    saved = row(2),
    next = {...row(5), id: 'bilibili:BVNEXT:5', source: {provider: 'bilibili', bvid: 'BVNEXT', cid: 5}},
    checkpoint = {bvid: 'BV123', cid: 2, positionMs: 42000}
  const exact = buildListPlayback({
    entries: [trackListEntry(group, {sourceEntryId: 'group'})],
    selection: {kind: 'checkpoint', checkpoint},
    nextId: createSeqId('local'),
    localParts: () => [row(1), saved]
  })
  assert.ok(exact)
  assert.equal(exact.selectedEntryId, 'local-1')
  assert.equal(exact.selectedTrackId, saved.id)
  assert.equal(exact.sourceTrackId, group.id)
  assert.equal(exact.startAt, 42)
  assert.equal(exact.resumeCheckpoint, true)
  const firstPart = buildListPlayback({
    entries: [trackListEntry(group, {sourceEntryId: 'group'})],
    selection: {kind: 'checkpoint', checkpoint},
    nextId: createSeqId('local-first'),
    localParts: () => [row(1), row(3)]
  })
  assert.ok(firstPart)
  assert.equal(firstPart.selectedTrackId, row(1).id)
  assert.equal(firstPart.sourceTrackId, group.id)
  assert.equal(firstPart.startAt, 0)
  assert.equal(firstPart.resumeCheckpoint, false)
  const skipped = buildListPlayback({
    entries: [trackListEntry(group, {sourceEntryId: 'group', hidden: true}), trackListEntry(next, {sourceEntryId: 'next'})],
    selection: {kind: 'checkpoint', checkpoint},
    nextId: createSeqId('local-skip'),
    localParts: track => (track === next ? [next] : [row(1), saved])
  })
  assert.ok(skipped)
  assert.equal(skipped.selectedEntryId, 'local-skip-2')
  assert.equal(skipped.selectedTrackId, next.id)
  assert.equal(skipped.startAt, 0)
  assert.equal(skipped.resumeCheckpoint, false)
})

test('replace-queue mode keeps all entries and selects the first without starting playback', () => {
  const sample = replaceQueueOnlySample
  const built = buildListPlayback(sample.input)
  assert.ok(built)
  assert.equal(built.mode, sample.expected.mode)
  assert.deepEqual(
    built.queue.entries.map(entry => entry.queueEntryId),
    sample.expected.queueEntryIds
  )
  assert.equal(built.selectedEntryId, sample.expected.selectedEntryId)
  assert.equal(built.selectedTrackId, sample.expected.selectedTrackId)
  assert.equal(built.queue.current, undefined)
  assert.equal(built.startAt, sample.expected.startAt)
  assert.equal(built.resumeCheckpoint, sample.expected.resumeCheckpoint)
  assert.deepEqual(built.visibleTracks, sample.expected.visibleTracks)
  const empty = buildListPlayback({entries: [], mode: 'replace-queue', nextId: createSeqId('empty')})
  assert.ok(empty)
  assert.equal(empty.selectedEntryId, undefined)
  assert.equal(empty.selectedEntry, undefined)
  assert.deepEqual(empty.visibleTracks, [])
  assert.equal(buildListPlayback({entries: [], mode: 'play'}), null)
})

test('manual binding metadata is preserved verbatim on queue occurrences', () => {
  const sample = manualBindingPreservedSample
  const built = buildListPlayback(sample.input)
  assert.ok(built)
  assert.deepEqual(built.queue.entries[0], sample.expected.manualOccurrence)
  assert.deepEqual(built.queue.entries[1], sample.expected.autoOccurrence)
  assert.equal(built.queue.entries[0].manual, true)
  assert.equal(built.queue.entries[0].bindingVersion, 2)
})

test('pending entries preserve order and can be selected without a track', () => {
  const sample = pendingEntriesOrderSample
  const built = buildListPlayback(sample.input)
  assert.ok(built)
  assert.deepEqual(
    built.queue.entries.map(entry => entry.queueEntryId),
    sample.expected.queueEntryIds
  )
  assert.deepEqual(
    built.queue.entries.map(entry => entry.sourceEntryId),
    sample.expected.sourceEntryIds
  )
  assert.deepEqual(
    built.queue.entries.map(entry => entry.status),
    sample.expected.statuses
  )
  assert.equal(built.queue.current, sample.expected.queueCurrent)
  assert.equal(built.selectedEntryId, sample.expected.selectedEntryId)
  assert.equal(built.selectedTrackId, sample.expected.selectedTrackId)
  assert.equal(built.selectedEntry.status, 'pending')
  assert.deepEqual(built.visibleTracks, sample.expected.visibleTracks)
})

test('list entry helpers preserve source identity and optional metadata', () => {
  const imported = {...row(1), importedEntry: {entryId: 'imported-1'}}
  const entry = trackListEntry(imported, {manual: true, bindingVersion: 3})
  assert.equal(entry.sourceEntryId, 'imported-1')
  assert.equal(entry.track, imported)
  assert.equal(entry.manual, true)
  assert.equal(entry.bindingVersion, 3)
  assert.equal(trackListEntry(row(2)).sourceEntryId, row(2).id)
  const pending = pendingListEntry('pending-1', {sourceEntryId: 'pending-1', title: 'Pending'}, {sourceId: 'source-1'})
  assert.equal(pending.sourceEntryId, 'pending-1')
  assert.equal(pending.sourceId, 'source-1')
  assert.deepEqual(pending.content, {sourceEntryId: 'pending-1', title: 'Pending'})
})

test('defaultQueueId uses an injected generator or crypto.randomUUID and rejects insecure environments', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  try {
    const track = row(1)
    configureQueueIdGenerator(() => 'configured-id')
    assert.equal(defaultQueueId(), 'configured-id')
    assert.equal(newQueue([]).queueId, 'configured-id')
    assert.equal(trackOccurrence(track).queueEntryId, 'configured-id')
    assert.equal(legacyQueue({queue: [track], current: null}).queueId, 'configured-id')
    assert.equal(trackOccurrence(track, 'explicit-id').queueEntryId, 'explicit-id')
    assert.equal(newQueue([], undefined, {}, () => 'custom-queue').queueId, 'custom-queue')
    assert.equal(trackOccurrence(track, undefined, () => 'custom-entry').queueEntryId, 'custom-entry')
    assert.equal(legacyQueue({queue: [track], current: null}, undefined, () => 'custom-legacy').queueId, 'custom-legacy')
    configureQueueIdGenerator(undefined)
    Object.defineProperty(globalThis, 'crypto', {value: {randomUUID: () => 'native-uuid'}, configurable: true})
    assert.equal(defaultQueueId(), 'native-uuid')
    assert.equal(newQueue([]).queueId, 'native-uuid')
    assert.equal(trackOccurrence(track).queueEntryId, 'native-uuid')
    assert.equal(legacyQueue({queue: [track], current: null}).queueId, 'native-uuid')
    assert.equal(legacyQueue({queue: [track], current: null, queueId: 'existing'}).queueId, 'existing')
    Object.defineProperty(globalThis, 'crypto', {value: undefined, configurable: true})
    assert.throws(() => defaultQueueId(), /当前环境无法生成安全标识/)
    assert.throws(() => newQueue([]), /当前环境无法生成安全标识/)
    assert.throws(() => trackOccurrence(track), /当前环境无法生成安全标识/)
    assert.throws(() => legacyQueue({queue: [track], current: null}), /当前环境无法生成安全标识/)
  } finally {
    configureQueueIdGenerator(undefined)
    if (original) Object.defineProperty(globalThis, 'crypto', original)
    else delete globalThis.crypto
  }
})

test('real playerStore selects the requested duplicate occurrence and rebinds only that row', async () => {
  const {store, module, audio, listeners} = setupDesktop()
  const songA = storeTrack('bilibili:BV_DUP_A:1', 'BV_DUP_A', 1)
  const songB = storeTrack('bilibili:BV_DUP_B:2', 'BV_DUP_B', 2)
  const replacement = storeTrack('bilibili:BV_DUP_C:3', 'BV_DUP_C', 3)
  const entries = [
    {sourceEntryId: songA.id, track: songA},
    {sourceEntryId: songB.id, track: songB},
    {sourceEntryId: songA.id, track: songA}
  ]
  const built = await store.getState().applyListPlayback({entries, selection: {kind: 'track', trackId: songA.id, occurrenceIndex: 1}})
  assert.ok(built)
  const state = store.getState()
  assert.equal(state.current.id, songA.id)
  assert.equal(state.occurrences.entries.length, 3)
  assert.equal(state.occurrences.current, state.occurrences.entries[2].queueEntryId)
  assert.equal(state.occurrences.entries[2].track.id, songA.id)
  const queueId = state.occurrences.queueId
  const firstRowId = state.occurrences.entries[0].queueEntryId
  const selectedRowId = state.occurrences.entries[2].queueEntryId
  module.entryPlayer.rebind(queueId, selectedRowId, replacement)
  const rebound = store.getState().occurrences
  assert.equal(rebound.entries[2].queueEntryId, selectedRowId)
  assert.equal(rebound.entries[2].track, replacement)
  assert.equal(rebound.entries[2].manual, true)
  assert.equal(rebound.entries[2].bindingVersion, 1)
  assert.equal(rebound.entries[0].queueEntryId, firstRowId)
  assert.equal(rebound.entries[0].track, songA)
  assert.equal(rebound.entries[0].bindingVersion, 0)
  assert.ok(!rebound.entries[0].manual)
  assert.equal(audio[0].plays, 1)
  listeners.forEach((callbacks, type) => {
    if (type === 'pagehide') for (const callback of callbacks) callback(new Event(type))
  })
})

test('real playerStore hidden checkpoint skips hidden part and starts at zero', async () => {
  const {store, audio} = setupDesktop()
  const part1 = storeTrack('bilibili:BV_HIDDEN:1', 'BV_HIDDEN', 1)
  const part2 = storeTrack('bilibili:BV_HIDDEN:2', 'BV_HIDDEN', 2)
  const part3 = storeTrack('bilibili:BV_HIDDEN:3', 'BV_HIDDEN', 3)
  const built = await store.getState().applyListPlayback({
    entries: [
      {sourceEntryId: part1.id, track: part1},
      {sourceEntryId: part2.id, track: part2, hidden: true},
      {sourceEntryId: part3.id, track: part3}
    ],
    selection: {kind: 'checkpoint', checkpoint: {bvid: 'BV_HIDDEN', cid: 2, positionMs: 42000}}
  })
  assert.ok(built)
  assert.equal(store.getState().current.id, part3.id)
  assert.equal(store.getState().progressSeconds, 0)
  assert.equal(audio[0].currentTime, 0)
})

test('real playerStore replace-queue updates queue and occurrences without starting playback', async () => {
  const {store, audio} = setupDesktop()
  const songA = storeTrack('bilibili:BV_REPLACE_A:1', 'BV_REPLACE_A', 1)
  const songB = storeTrack('bilibili:BV_REPLACE_B:2', 'BV_REPLACE_B', 2)
  const entries = [
    {sourceEntryId: songA.id, track: songA},
    {sourceEntryId: songB.id, track: songB},
    {sourceEntryId: songA.id, track: songA}
  ]
  const built = await store.getState().applyListPlayback({entries, selection: {kind: 'first'}, mode: 'replace-queue'})
  assert.ok(built)
  let state = store.getState()
  assert.equal(state.status, 'paused')
  assert.equal(state.current, null)
  assert.equal(audio.length, 0)
  assert.equal(state.occurrences.entries.length, 3)
  assert.equal(state.queue.length, 3)
  assert.equal(state.queueId, built.queue.queueId)
  assert.equal(state.queueBase.length, 3)
  const replaced = await store.getState().replaceQueue({
    entries: [
      {sourceEntryId: songB.id, track: songB},
      {sourceEntryId: songA.id, track: songA},
      {sourceEntryId: songB.id, track: songB}
    ],
    selection: {kind: 'first'}
  })
  assert.ok(replaced)
  state = store.getState()
  assert.equal(state.status, 'paused')
  assert.equal(state.current, null)
  assert.equal(audio.length, 0)
  assert.equal(state.occurrences.entries.length, 3)
  assert.equal(state.occurrences.entries[0].track, songB)
  assert.equal(state.queueId, replaced.queue.queueId)
})

test('real playerStore preserves manual bindings and pending entries verbatim', async () => {
  const {store} = setupDesktop()
  const manualTrack = storeTrack('bilibili:BV_MANUAL:1', 'BV_MANUAL', 1)
  const autoTrack = storeTrack('bilibili:BV_AUTO:2', 'BV_AUTO', 2)
  const pendingContent = {sourceEntryId: 'pending-b', title: 'Pending B'}
  const built = await store.getState().replaceQueue({
    entries: [
      {sourceEntryId: 'manual-source', sourceId: 'source-manual', track: manualTrack, manual: true, bindingVersion: 2},
      {sourceEntryId: 'pending-b', content: pendingContent},
      {sourceEntryId: autoTrack.id, sourceId: 'source-auto', track: autoTrack}
    ],
    selection: {kind: 'sourceEntry', sourceEntryId: 'pending-b'},
    nextId: createSeqId('real')
  })
  assert.ok(built)
  const queue = store.getState().occurrences
  assert.equal(queue.queueId, 'real-4')
  assert.deepEqual(queue.entries[0], {
    queueEntryId: 'real-1',
    sourceEntryId: 'manual-source',
    sourceId: 'source-manual',
    track: manualTrack,
    manual: true,
    bindingVersion: 2,
    status: 'ready'
  })
  assert.deepEqual(queue.entries[1], {
    queueEntryId: 'real-2',
    sourceEntryId: 'pending-b',
    content: pendingContent,
    bindingVersion: 0,
    status: 'pending'
  })
  assert.deepEqual(queue.entries[2], {
    queueEntryId: 'real-3',
    sourceEntryId: autoTrack.id,
    sourceId: 'source-auto',
    track: autoTrack,
    bindingVersion: 0,
    status: 'ready'
  })
  assert.equal(built.selectedEntryId, 'real-2')
  assert.equal(queue.current, undefined)
})

test('applyImportedReplacementSnapshot updates matching job rows and ignores mismatched playlistId', () => {
  const {usePlaylistImport, applyImportedReplacementSnapshot} = importApi
  const song = {sourceId: '1', title: 'Song', artists: ['Artist'], durationSeconds: 180}
  const song2 = {...song, sourceId: '2'}
  const song3 = {...song, sourceId: '3'}
  const rows = [
    {
      order: 0,
      song,
      status: 'saved',
      candidates: [],
      entry: {entryId: 'e1', playlistId: 'pl-1', order: 0, song, trackId: 'old-track', revision: '1'},
      chosen: {track: {id: 'old-track'}, evidence: {}}
    },
    {order: 1, song: song2, status: 'pending', candidates: [], entry: {entryId: 'e2', playlistId: 'pl-1', order: 1, song: song2, revision: '1'}},
    {order: 2, song: song3, status: 'pending', candidates: []}
  ]
  usePlaylistImport.setState({
    job: {id: 'job-1', scope: 'scope', name: 'Import', source: 'text', playlistId: 'pl-1', rows, state: 'done', message: '', retries: 0},
    scope: 'scope'
  })
  const snapshot = {
    session: 'session-2',
    entries: [
      {entryId: 'e1', playlistId: 'pl-1', order: 0, song, trackId: 'new-track', revision: '2'},
      {entryId: 'e2', playlistId: 'pl-1', order: 1, song: song2, revision: '2'}
    ]
  }
  assert.equal(applyImportedReplacementSnapshot('other-playlist', snapshot), false)
  assert.equal(usePlaylistImport.getState().job.session, undefined)
  assert.equal(usePlaylistImport.getState().job.rows[0].entry.trackId, 'old-track')
  assert.equal(applyImportedReplacementSnapshot(undefined, snapshot), false)
  assert.equal(applyImportedReplacementSnapshot('pl-1', snapshot), true)
  const job = usePlaylistImport.getState().job
  assert.equal(job.session, 'session-2')
  assert.equal(job.rows[0].entry.trackId, 'new-track')
  assert.equal(job.rows[0].status, 'saved')
  assert.equal(job.rows[0].chosen, undefined)
  assert.equal(job.rows[0].candidates.length, 0)
  assert.equal(job.rows[1].entry.revision, '2')
  assert.equal(job.rows[1].status, 'missing')
  assert.equal(job.rows[2], rows[2])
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
const reviewTrack = cid => storeTrack('bilibili:BV123:' + cid, 'BV123', cid, {resolveParts: !cid})

test('R07: a collection can resume a downloaded part from the unexpanded video row', async () => {
  const {store, module, audio} = setupDesktop()
  const parent = reviewTrack(0),
    part = reviewTrack(2)
  module.useOfflinePlayback.setState({offline: true, library: module.indexOfflineTracks([part])})
  const prepared = await prepareListPlayback(
    [parent],
    {bvid: 'BV123', cid: 2, positionMs: 42000},
    async () => assert.fail('unexpected network request'),
    () => true,
    () => true,
    track => module.offlineEntries(track)
  )
  assert.equal(prepared.sourceTrackId, parent.id)
  assert.equal(prepared.trackId, part.id)
  await store.getState().applyListPlayback({entries: prepared.queue.map(t => trackListEntry(t)), selection: {kind: 'track', trackId: prepared.trackId}, source: {kind: 'season', title: 'Test'}, startAt: prepared.startAt, resumeCheckpoint: true})
  assert.equal(store.getState().current?.id, part.id)
  assert.equal(audio[0].currentTime, 42)
})

test('R07: hidden occurrence stays out of the standard playback sequence', async () => {
  const {store} = setupDesktop()
  const [a, b, c] = [1, 2, 3].map(reviewTrack)
  const built = await store.getState().applyListPlayback({entries: [trackListEntry(a), trackListEntry(b, {hidden: true}), trackListEntry(c)]})
  assert.deepEqual(
    built.visibleTracks.map(t => t.id),
    [a.id, c.id]
  )
  await store.getState().next()
  assert.equal(store.getState().current?.id, c.id)
})

test('R07: a later direct playback wins over a pending list command', async () => {
  const {store} = setupDesktop()
  const [a, b] = [1, 2].map(reviewTrack)
  const first = store.getState().applyListPlayback({entries: [trackListEntry(a)]})
  const later = store.getState().play(b)
  await Promise.all([first, later])
  assert.equal(store.getState().current?.id, b.id)
})
test('R07: replacing the queue must not transfer the current playback position on reload', async t => {
  const ipc = reviewJournal(t)
  const {store} = setupDesktop(ipc)
  await setImmediate()
  const a = storeTrack('bilibili:BVA:1', 'BVA', 1),
    b = storeTrack('bilibili:BVB:2', 'BVB', 2)
  await store.getState().play(a, 36)
  const entries = [b, a, b].map(track => ({sourceEntryId: track.id, track}))
  await store.getState().applyListPlayback({entries, mode: 'replace-queue'})
  assert.equal(store.getState().current?.id, a.id)
  window.dispatchEvent(new Event('pagehide'))
  await setImmediate()
  const restored = setupDesktop(ipc)
  await setImmediate()
  assert.deepEqual([restored.store.getState().current?.id, restored.store.getState().progressSeconds], [a.id, 36])
})
test('R07: replace-queue with the active track absent restores detached playback via QueueJournal', async t => {
  const ipc = reviewJournal(t)
  const {store} = setupDesktop(ipc)
  await setImmediate()
  const a = storeTrack('bilibili:BVA:1', 'BVA', 1),
    b = storeTrack('bilibili:BVB:2', 'BVB', 2),
    c = storeTrack('bilibili:BVC:3', 'BVC', 3)
  await store.getState().play(a, 36)
  const entries = [b, c, b].map(track => ({sourceEntryId: track.id, track}))
  await store.getState().applyListPlayback({entries, mode: 'replace-queue'})
  assert.equal(store.getState().current?.id, a.id)
  assert.equal(store.getState().occurrences.current, undefined)
  window.dispatchEvent(new Event('pagehide'))
  await setImmediate()
  const restored = setupDesktop(ipc)
  await setImmediate()
  assert.deepEqual([restored.store.getState().current?.id, restored.store.getState().progressSeconds], [a.id, 36])
})
test('R07: offline resume resolves an unexpanded whole-BV row with explicit localParts and offline mode', async () => {
  const parent = reviewTrack(0),
    part = reviewTrack(2)
  const explicit = setupDesktop()
  await explicit.store.getState().applyListPlayback({
    entries: [trackListEntry(parent)],
    selection: {kind: 'track', trackId: part.id},
    startAt: 42,
    resumeCheckpoint: true,
    localParts: () => [part]
  })
  assert.equal(explicit.store.getState().current?.id, part.id)
  assert.equal(explicit.audio[0].currentTime, 42)
  const offline = setupDesktop()
  offline.module.useOfflinePlayback.setState({offline: true, library: offline.module.indexOfflineTracks([part])})
  await offline.store.getState().applyListPlayback({
    entries: [trackListEntry(parent)],
    selection: {kind: 'track', trackId: part.id},
    startAt: 42,
    resumeCheckpoint: true
  })
  assert.equal(offline.store.getState().current?.id, part.id)
  assert.equal(offline.audio[0].currentTime, 42)
})

test('R07: latest selection wins while both clicks are waiting on the same offline library', async t => {
  const {store, module} = setupDesktop()
  const [a, b] = [1, 2].map(reviewTrack)
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {onLine: false}})
  const {promise, resolve} = Promise.withResolvers()
  const dispose = module.startOfflinePlayback(() => promise)
  t.after(() => {
    dispose()
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
    else delete globalThis.navigator
  })
  const entries = [a, b].map(track => trackListEntry(track))
  const first = store.getState().applyListPlayback({entries, selection: {kind: 'index', index: 0}})
  await setImmediate()
  const later = store.getState().applyListPlayback({entries, selection: {kind: 'index', index: 1}})
  resolve([a, b])
  await Promise.all([first, later])
  assert.equal(store.getState().current?.id, b.id)
})

test('R07: explicit hide in a duplicate queue survives offline and online transitions', async () => {
  const {store, module} = setupDesktop()
  const [a, b, c] = [1, 2, 3].map(reviewTrack)
  await store.getState().applyListPlayback({entries: [trackListEntry(a), trackListEntry(b, {hidden: true}), trackListEntry(c), trackListEntry(a)]})
  assert.deepEqual(
    store.getState().queue.map(t => t.id),
    [a.id, c.id, a.id]
  )
  module.useOfflinePlayback.setState({offline: true, library: null})
  module.useOfflinePlayback.setState({library: module.indexOfflineTracks([a, b, c])})
  module.useOfflinePlayback.setState({offline: false, library: null})
  await store.getState().next()
  assert.equal(store.getState().current?.id, c.id)
})

test('R07: only temporary exclusions return when the offline library reconnects', async () => {
  const {store, module} = setupDesktop()
  const [a, b, c] = [1, 2, 3].map(reviewTrack)
  module.useOfflinePlayback.setState({offline: true, library: module.indexOfflineTracks([a, b])})
  await store.getState().applyListPlayback({
    entries: [a, b, c, a].map(track => trackListEntry(track)),
    allowed: entry => entry.track !== b
  })
  assert.deepEqual(
    store.getState().queue.map(track => track.id),
    [a.id, a.id]
  )
  module.useOfflinePlayback.setState({offline: false, library: null})
  assert.deepEqual(
    store.getState().queue.map(track => track.id),
    [a.id, c.id, a.id]
  )
})
