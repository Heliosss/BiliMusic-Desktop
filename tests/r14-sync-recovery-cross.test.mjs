import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'

const bundle = await build({
  stdin: {
    contents: `
      export {startBackgroundSync} from './src/services/backgroundSync'
      export {saveTrackLyrics} from './src/features/lyrics/saveTrackLyrics'
      export {accountEpoch, advanceAccountEpoch} from './src/services/accountScope'
      export {useSyncAttention} from './src/services/syncAttention'
      export {setStoredLyricsBias, clearStoredLyrics} from './src/services/desktopApi'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'r14-cross-mocks',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'r14'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/event$/}, () => ({path: 'tauri-event', namespace: 'r14'}))
        builder.onResolve({filter: /^@tauri-apps\/plugin-dialog$/}, () => ({path: 'tauri-dialog', namespace: 'r14'}))
        builder.onResolve({filter: /.*/}, args => {
          if (!args.path.startsWith('.')) return undefined
          const target = resolve(args.resolveDir, args.path)
            .replaceAll('\\', '/')
            .replace(/\.(?:ts|tsx|mjs|js)$/, '')
          if (target.endsWith('/src/services/platform')) return {path: 'platform', namespace: 'r14'}
          if (target.endsWith('/src/services/playlistImport')) return {path: 'playlistImport', namespace: 'r14'}
          if (target.endsWith('/src/features/player/playerStore')) return {path: 'playerStore', namespace: 'r14'}
          if (target.endsWith('/src/services/batchMatching')) return {path: 'batchMatching', namespace: 'r14'}
          return undefined
        })
        builder.onLoad({filter: /.*/, namespace: 'r14'}, ({path}) => {
          if (path === 'tauri-core') {
            return {
              loader: 'js',
              contents: `
                export class Channel { constructor() { this.onmessage = null } }
                export const isTauri = () => true
                export const invoke = (...args) => globalThis.r14Cross.invoke(...args)
              `
            }
          }
          if (path === 'tauri-event') {
            return {loader: 'js', contents: `export const listen = async () => () => {}`}
          }
          if (path === 'tauri-dialog') {
            return {loader: 'js', contents: `export const open = async () => null`}
          }
          if (path === 'platform') {
            return {loader: 'js', contents: `export const isMobile = false, isIOS = false, isAndroid = false, isOHOS = false, isLargeScreen = false`}
          }
          if (path === 'playlistImport') {
            return {loader: 'js', contents: `export const usePlaylistImport = {getState: () => ({job: null})}`}
          }
          if (path === 'playerStore') {
            return {
              loader: 'js',
              contents: `
                export const usePlayerStore = {
                  getState: () => ({
                    updateTrack: track => globalThis.r14Cross.updatedTracks.push({epoch: globalThis.r14Cross.currentEpoch(), track})
                  })
                }
              `
            }
          }
          return {
            loader: 'js',
            contents: `export const metadataForLyric = candidate => globalThis.r14Cross.metadataForLyric(candidate)`
          }
        })
      }
    }
  ]
})

const flush = () => new Promise(setImmediate)
if (!globalThis.CustomEvent) {
  globalThis.CustomEvent = class extends Event {
    constructor(type, init) {
      super(type)
      this.detail = init?.detail
    }
  }
}

function deferred() {
  let resolvePromise
  let rejectPromise
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return {promise, resolve: resolvePromise, reject: rejectPromise}
}

test('R14 cross-scenario: changing lyrics and switching account during sync retry writes zero old lyrics, data or rollback state to new session', async t => {
  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key)
  }
  const win = Object.assign(new EventTarget(), {
    setInterval(fn) {
      fixture.tick = fn
      return 1
    },
    clearInterval() {},
    __TAURI_INTERNALS__: {}
  })
  globalThis.window = win
  globalThis.document = Object.assign(new EventTarget(), {hidden: false})

  let activeSession = 'session-account-A'
  const syncAttempt1 = deferred()
  const syncAttempt2Retry = deferred()
  const syncNewAccount = deferred()
  const lyricSavePlain = deferred()
  const lyricSaveMeta = deferred()
  const lyricBiasSave = deferred()
  const metadataLookup = deferred()
  let syncCallCount = 0

  const fixture = {
    tick: null,
    invocations: [],
    updatedTracks: [],
    currentEpoch: () => mod.accountEpoch(),
    metadataForLyric: () => metadataLookup.promise,
    invoke(command, args) {
      fixture.invocations.push({command, args, sessionAtCall: activeSession})
      if (command === 'account_session') return Promise.resolve(activeSession)
      if (command === 'sync_background') {
        syncCallCount++
        if (syncCallCount === 1) return syncAttempt1.promise
        if (syncCallCount === 2) return syncAttempt2Retry.promise
        if (syncCallCount === 3) return syncNewAccount.promise
        return Promise.resolve({statistics: false})
      }
      if (command === 'lyric_match_version') return Promise.resolve('pair-v1')
      if (command === 'lyrics_save') return lyricSavePlain.promise
      if (command === 'lyrics_save_with_metadata') return lyricSaveMeta.promise
      if (command === 'lyrics_set_bias') return lyricBiasSave.promise
      return Promise.resolve(null)
    }
  }
  globalThis.r14Cross = fixture

  const moduleBox = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), moduleBox, moduleBox.exports)
  const mod = moduleBox.exports

  const lyricsEvents = []
  const librarySyncedEvents = []
  const syncStatusEvents = []
  const dataChangedEvents = []
  const libraryCallbacks = []
  const invalidations = []

  win.addEventListener('bilimusic-lyrics-updated', event => lyricsEvents.push({epoch: mod.accountEpoch(), detail: event.detail}))
  win.addEventListener('bilimusic-library-synced', () => librarySyncedEvents.push({epoch: mod.accountEpoch()}))
  win.addEventListener('bilimusic-sync-status', event => syncStatusEvents.push({epoch: mod.accountEpoch(), detail: event.detail}))
  win.addEventListener('bilimusic-data-changed', () => dataChangedEvents.push({epoch: mod.accountEpoch()}))

  const queryClient = {
    invalidateQueries: async args => {
      invalidations.push({epoch: mod.accountEpoch(), args})
    }
  }
  const stop = mod.startBackgroundSync(queryClient, async (outcome, epoch) => {
    libraryCallbacks.push({outcome, epoch, currentEpoch: mod.accountEpoch()})
  })
  t.after(() => {
    stop()
    delete globalThis.r14Cross
  })

  // 1) First background sync fails transiently -> enters retry on next tick/data hint.
  const epochA = mod.accountEpoch()
  syncAttempt1.resolve({statistics: false, libraryError: '503 service unavailable'})
  await flush()
  assert.equal(mod.useSyncAttention.getState().library, '同步待处理')
  assert.notEqual(mod.useSyncAttention.getState().libraryIssue, null)

  // 2) Retry starts and stays in flight.
  fixture.tick()
  await flush()
  assert.equal(syncCallCount, 2)

  // 3) While sync retry is in flight, user triggers lyric changes on account A
  //    (both plain lyrics save, lyrics+metadata save, and bias adjustment).
  const trackA = {id: 'bilibili:BV1qFuQz2EVx:1', title: 'Song A', artist: 'Artist A'}
  const candidateA = {
    provider: 'lrclib',
    id: '101',
    title: 'Song A',
    artist: 'Artist A',
    durationSeconds: 180,
    syncedLyrics: '[00:01.00]Account A new lyric'
  }
  const storedA = {
    trackId: trackA.id,
    provider: 'lrclib',
    providerLyricId: '100',
    rawText: '[00:01.00]Old A lyric',
    parsedJson: '[]',
    biasMs: 0,
    biasSource: 'none',
    selectedManually: true,
    writeToken: 'tok-A',
    accountSession: 'session-account-A'
  }

  const plainSavePromise = mod.saveTrackLyrics(trackA, candidateA, false, queryClient, () => true).catch(err => err)
  const metaSavePromise = mod.saveTrackLyrics(trackA, candidateA, true, queryClient, () => true).catch(err => err)
  const biasSavePromise = mod.setStoredLyricsBias(trackA.id, 300, storedA, 'manual').catch(err => err)
  await flush()

  // 4) Switch account A -> B mid-retry and mid-lyric-change!
  mod.advanceAccountEpoch()
  activeSession = 'session-account-B'
  const epochB = mod.accountEpoch()
  assert.notEqual(epochB, epochA)
  assert.equal(mod.useSyncAttention.getState().library, '', 'account switch clears old sync error attention')
  assert.equal(mod.useSyncAttention.getState().libraryIssue, null)
  win.dispatchEvent(new Event('bilimusic-account-changed'))
  await flush()
  assert.equal(syncCallCount, 3, 'new account starts its own configured sync')

  // Record baseline counts in new session B before all stale A tasks settle.
  const inSessionB = items => items.filter(item => item.epoch === epochB)
  assert.equal(inSessionB(lyricsEvents).length, 0)
  assert.equal(inSessionB(fixture.updatedTracks).length, 0)
  assert.equal(inSessionB(librarySyncedEvents).length, 0)
  assert.equal(inSessionB(syncStatusEvents).length, 0)
  assert.equal(inSessionB(dataChangedEvents).length, 0)
  assert.equal(inSessionB(invalidations).length, 0)
  assert.equal(libraryCallbacks.filter(item => item.currentEpoch === epochB).length, 0)

  // 5) Late completions arrive from Account A:
  //    - stale sync retry completes with conflicts/rollback-style error and changed library
  //    - stale lyric save, metadata lookup, and bias save resolve late
  syncAttempt2Retry.resolve({
    statistics: true,
    library: {changed: true, conflicts: [{key: 'lyric:old'}], importError: 'stale partial'},
    libraryError: 'stale retry failure'
  })
  lyricSavePlain.resolve({...storedA, providerLyricId: '101', rawText: '[00:01.00]Account A new lyric'})
  metadataLookup.resolve({title: 'Stale A Meta', artist: 'Stale A Artist'})
  lyricSaveMeta.resolve([
    {...storedA, providerLyricId: '101'},
    {...trackA, title: 'Stale A Meta'}
  ])
  lyricBiasSave.resolve({status: 'saved', lyrics: {...storedA, biasMs: 300}})

  const [plainResult, metaResult, biasResult] = await Promise.all([plainSavePromise, metaSavePromise, biasSavePromise])
  await flush()

  // Stale writes must be rejected/ignored after accountEpoch changed.
  assert.ok(plainResult instanceof Error && plainResult.message === 'ACCOUNT_SESSION_EXPIRED')
  assert.equal(metaResult, undefined)
  assert.ok(biasResult instanceof Error && biasResult.message === 'ACCOUNT_SESSION_EXPIRED')
  assert.equal(fixture.invocations.filter(call => call.command === 'lyrics_save_with_metadata').length, 0, 'lyrics_save_with_metadata must never even be invoked after account switch')

  // Strict zero-write checks in new session B:
  assert.equal(inSessionB(lyricsEvents).length, 0, 'oldLyricsWrites in new session must be 0')
  assert.equal(inSessionB(fixture.updatedTracks).length, 0, 'oldMetadataWrites in new session must be 0')
  assert.equal(inSessionB(dataChangedEvents).length, 0, 'oldDataChanged events in new session must be 0')
  assert.equal(inSessionB(librarySyncedEvents).length, 0, 'oldLibrarySynced events in new session must be 0')
  assert.equal(inSessionB(syncStatusEvents).length, 0, 'oldSyncStatus events in new session must be 0')
  assert.equal(inSessionB(invalidations).length, 0, 'oldQueryInvalidations in new session must be 0')
  assert.equal(libraryCallbacks.filter(item => item.currentEpoch === epochB).length, 0, 'oldLibraryCallbacks in new session must be 0')
  assert.equal(mod.useSyncAttention.getState().library, '', 'stale retry error must not set attention in new session')
  assert.equal(mod.useSyncAttention.getState().libraryIssue, null, 'stale retry issue must not leak to new session')
  assert.equal(mod.useSyncAttention.getState().outcome, null, 'stale conflicts must not set attention in new session')

  // 6) Account B's own sync completes cleanly and updates ONLY session B.
  syncNewAccount.resolve({statistics: true, library: {changed: true, conflicts: []}})
  await flush()
  assert.equal(libraryCallbacks.filter(item => item.currentEpoch === epochB).length, 1)
  assert.equal(inSessionB(librarySyncedEvents).length, 1)
  assert.equal(mod.useSyncAttention.getState().library, '')
  assert.equal(mod.useSyncAttention.getState().libraryIssue, null)
})
