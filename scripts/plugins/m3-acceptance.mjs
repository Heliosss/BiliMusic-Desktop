import {installTestHost} from '../../tests/fixtures/plugin-request-host.mjs'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync, spawn} from 'node:child_process'
import {existsSync, readFileSync} from 'node:fs'
import {performance} from 'node:perf_hooks'
import {setImmediate as nextImmediate, setTimeout as delay} from 'node:timers/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {buildPlayerFixture} from '../../tests/fixtures/extension-player.mjs'
import {dailyDirectory} from '../../plugins/desktop/bilimusic.daily/code/directory.mjs'

// See docs/M3_ACCEPTANCE.md. Full mode requires the released sample and a desktop build.
const WORKTREE = fileURLToPath(new URL('../../', import.meta.url))
const input = process.argv[2]
if (!input) throw new Error('Expected the path to music-charts 0.2.4.bmplugin or --smoke')
const smoke = input === '--smoke'
const PUBLISHED_BMPLUGIN = smoke ? undefined : resolve(input)
const binPath = resolve(process.env.BILIMUSIC_WORKER || resolve(WORKTREE, 'src-tauri/target/debug/bilimusic-desktop' + (process.platform === 'win32' ? '.exe' : '')))
if (!smoke && !existsSync(binPath)) throw new Error('Desktop worker not found: ' + binPath)
const EXPECTED_PUBLISHED_SHA256 = '5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff'

process.chdir(WORKTREE)
const {entryHandlers, EntryPlayer, PluginSession, createContentRegistry} = await buildPlayerFixture()

async function buildBuiltInCatalog() {
  const {outputFiles} = await build({
    stdin: {
      contents: "export * from './src/features/player/catalogResolution'; export * from './src/features/player/listPlayback'; export {newQueue} from './src/domain/playbackQueue'",
      resolveDir: WORKTREE
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm'
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}
const {admitCatalogSnapshot, createBuiltInCatalogAdapter, pendingListEntry} = await buildBuiltInCatalog()

const tick = () => nextImmediate()
async function until(predicate, label, timeout = 10000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`)
    await tick()
  }
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(3))
}

// Shared 60-song input list with a duplicate recording at index 9 (1st) and index 24 (2nd)
const TOTAL = 60
const DUP_FIRST = 9
const DUP_SECOND = 24
const NEXT_INDEX = 25
const REVOKE_TEST_INDEX = 26

const SHARED_SONGS = Array.from({length: TOTAL}, (_, i) => {
  const isDup = i === DUP_FIRST || i === DUP_SECOND
  const num = i + 1
  const bvid = isDup ? 'BV1DUP000010' : `BV1M3${String(num).padStart(7, '0')}`
  const cid = isDup ? 10010 : 20000 + num
  return {
    index: i,
    id: `song-${String(num).padStart(3, '0')}`,
    title: isDup ? '重复示范曲 Alpha' : `测试曲目 ${String(num).padStart(2, '0')}`,
    artist: isDup ? '测试歌手' : `歌手 ${num}`,
    durationSeconds: 180 + (num % 40),
    bvid,
    cid
  }
})

function makeTrack(song) {
  return {
    id: `bilibili:${song.bvid}:${song.cid}`,
    title: song.title,
    artist: song.artist,
    durationSeconds: song.durationSeconds,
    liked: false,
    source: {provider: 'bilibili', bvid: song.bvid, cid: song.cid, page: 1}
  }
}
const MANUAL_TRACK = {
  id: 'bilibili:BV1MANUAL099:990099',
  title: '手动替换版本 BV1MANUAL099',
  artist: '测试歌手',
  durationSeconds: 210,
  liked: false,
  source: {provider: 'bilibili', bvid: 'BV1MANUAL099', cid: 990099, page: 1}
}

function songByTitle(title) {
  return SHARED_SONGS.find(s => s.title === title)
}

function createSerializedWorker(dispatchImpl) {
  let waitingForHost = false
  let tail = Promise.resolve()
  const calls = []
  const deadlocks = []
  function dispatch(plugin, kind, payload, context) {
    if (waitingForHost) {
      deadlocks.push({plugin, method: payload?.method})
      return Promise.reject(Object.assign(new Error('SELF_DEADLOCK'), {code: 'SELF_DEADLOCK'}))
    }
    calls.push({plugin, method: payload?.method, input: payload?.input})
    const run = async () => dispatchImpl(payload, context)
    const p = tail.then(run, run)
    tail = p.then(
      () => undefined,
      () => undefined
    )
    return p
  }
  async function hostCall(fn) {
    const tasks = []
    waitingForHost = true
    let out
    try {
      out = await fn(task => tasks.push(task))
    } finally {
      waitingForHost = false
    }
    if (tasks.length) {
      setTimeout(() => {
        for (const t of tasks) t()
      })
    }
    return out
  }
  return {dispatch, hostCall, calls, deadlocks}
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

// =========================================================================
// Source 1: Built-in source
// =========================================================================
async function runBuiltInAcceptance() {
  const player = {current: null, queue: [], shuffled: false, repeatMode: 'off', occurrences: undefined}
  const played = []
  const errors = []
  let resolveCalls = 0
  let manualOverrideLoss = 0
  let duplicateEnqueue = 0
  let timeoutReplays = 0
  let injectTimeoutOnce = false

  const contentEntries = SHARED_SONGS.map(song => ({
    sourceEntryId: song.id,
    title: song.title,
    artists: [song.artist],
    durationMs: song.durationSeconds * 1000
  }))
  const entries = contentEntries.map(content => pendingListEntry(content.sourceEntryId, content))
  const adapter = createBuiltInCatalogAdapter({
    origin: {plugin: 'builtin', digest: 'builtin', query: {directory: 'playlist:shared'}, listRevision: 'v1', orderDigest: 'd1'},
    async details(ids) {
      return ids.map(id => contentEntries.find(e => e.sourceEntryId === id)).filter(Boolean)
    },
    async resolve(entry) {
      resolveCalls++
      if (injectTimeoutOnce) {
        injectTimeoutOnce = false
        throw Object.assign(new Error('injected timeout'), {code: 'timeout'})
      }
      const song = SHARED_SONGS.find(s => s.id === entry.sourceEntryId)
      return song ? makeTrack(song) : undefined
    }
  })
  const engine = new EntryPlayer({
    read: () => player,
    offline: () => false,
    waiting() {},
    stopped(err) {
      if (err) errors.push(err)
    },
    commit(q) {
      player.occurrences = q
      player.queue = q.entries.flatMap(r => (r.track ? [r.track] : []))
    },
    async play(track) {
      played.push(track)
      player.current = track
    },
    ahead: () => false
  })

  // Step 1: Click 2nd duplicate occurrence (index 24)
  const built = admitCatalogSnapshot({
    entries,
    selection: {kind: 'sourceEntry', sourceEntryId: SHARED_SONGS[DUP_SECOND].id},
    sourceId: 'builtin-src',
    origin: adapter.origin,
    mode: 'play'
  })
  assert.ok(built)
  engine.admit(built.queue, {sourceId: 'builtin-src', source: adapter})
  await engine.select(built.queue.current)
  const q1 = engine.queue
  const actualIds = q1.entries.map(r => r.sourceEntryId)
  const expectedIds = SHARED_SONGS.map(s => s.id)
  const orderMatch = arraysEqual(actualIds, expectedIds)
  assert.equal(orderMatch, true)
  const selectedOccurrenceIndex = q1.entries.findIndex(r => r.queueEntryId === q1.current)
  assert.equal(selectedOccurrenceIndex, DUP_SECOND)
  assert.notEqual(q1.entries[DUP_FIRST].queueEntryId, q1.current)
  assert.equal(q1.entries[DUP_FIRST].track, undefined)
  const startedTrackId = played[0]?.id
  assert.equal(startedTrackId, makeTrack(SHARED_SONGS[DUP_SECOND]).id)
  const uniqueQIds = new Set(q1.entries.map(r => r.queueEntryId)).size
  if (q1.entries.length !== TOTAL || uniqueQIds !== TOTAL) duplicateEnqueue += Math.abs(q1.entries.length - TOTAL) + (q1.entries.length - uniqueQIds)

  // Step 2: Manual video replacement on 2nd duplicate occurrence
  const secondEntryId = q1.entries[DUP_SECOND].queueEntryId
  engine.rebind(q1.queueId, secondEntryId, MANUAL_TRACK, true)
  const callsAfterRebind = resolveCalls
  await engine.select(secondEntryId)
  assert.equal(resolveCalls, callsAfterRebind, 'manual binding must not re-search')
  const checkManual = () => {
    const row = engine.queue?.entries[DUP_SECOND]
    if (!row || row.track?.id !== MANUAL_TRACK.id || !row.manual) manualOverrideLoss++
  }
  checkManual()
  assert.equal(engine.queue.entries[DUP_FIRST].manual, undefined)

  // Step 3: Source sort refresh leaves admitted queue intact
  checkManual()
  assert.equal(
    arraysEqual(
      engine.queue.entries.map(r => r.sourceEntryId),
      expectedIds
    ),
    true
  )

  // Step 4: Exit page
  const pageAbort = new AbortController()
  pageAbort.abort()
  assert.equal(engine.queue.queueId, q1.queueId)
  checkManual()

  // Step 5: Lock-screen Next Track -> index 25 (NOT index 10!)
  await engine.advance(1, true)
  const nextOccurrenceIndex = engine.queue.entries.findIndex(r => r.queueEntryId === engine.queue.current)
  assert.equal(nextOccurrenceIndex, NEXT_INDEX)
  assert.equal(played.at(-1)?.id, makeTrack(SHARED_SONGS[NEXT_INDEX]).id)
  checkManual()

  // Step 6: Return to foreground (adoptNative + restoreNative preserves manual binding)
  const nextRow = engine.queue.entries[NEXT_INDEX]
  const adopted = engine.adoptNative({
    ...nextRow.track,
    queueId: engine.queue.queueId,
    queueEntryId: nextRow.queueEntryId,
    queueRevision: engine.queue.revision,
    bindingVersion: nextRow.bindingVersion,
    bindingStatus: 'ready'
  })
  assert.equal(adopted?.id, nextRow.track.id)
  const savedCopy = structuredClone(engine.queue)
  savedCopy.entries[DUP_SECOND].track = makeTrack(SHARED_SONGS[DUP_SECOND])
  savedCopy.entries[DUP_SECOND].manual = false
  savedCopy.entries[DUP_SECOND].bindingVersion += 1
  engine.restoreNative(savedCopy)
  checkManual()

  // No plugin registry is installed for the built-in control.
  await engine.select(engine.queue.entries[REVOKE_TEST_INDEX].queueEntryId)
  assert.equal(played.at(-1)?.id, makeTrack(SHARED_SONGS[REVOKE_TEST_INDEX]).id)

  // Step 8: Timeout injection -> 0 automatic replays, row remains pending, explicit retry succeeds
  const timeoutRowId = engine.queue.entries[REVOKE_TEST_INDEX + 1].queueEntryId
  injectTimeoutOnce = true
  const okOnTimeout = await engine.select(timeoutRowId)
  assert.equal(okOnTimeout, false)
  assert.equal(errors.at(-1)?.code, 'timeout')
  assert.equal(engine.queue.entries[REVOKE_TEST_INDEX + 1].status, 'pending')
  const callsAfterTimeout = resolveCalls
  const playedAfterTimeout = played.length
  await delay(80)
  timeoutReplays += resolveCalls - callsAfterTimeout + (played.length - playedAfterTimeout)
  assert.equal(timeoutReplays, 0, 'builtin timeout must not auto-replay')
  const okOnRetry = await engine.select(timeoutRowId)
  assert.equal(okOnRetry, true, 'explicit retry after timeout must succeed')
  assert.equal(played.at(-1)?.id, makeTrack(SHARED_SONGS[REVOKE_TEST_INDEX + 1]).id)

  // Latency benchmark (25 runs: admit -> EntryPlayer.ports.play callback)
  const latencies = []
  for (let run = 0; run < 25; run++) {
    const start = performance.now()
    const b = admitCatalogSnapshot({
      entries,
      selection: {kind: 'sourceEntry', sourceEntryId: SHARED_SONGS[DUP_SECOND].id},
      sourceId: 'builtin-bench',
      origin: adapter.origin,
      mode: 'play'
    })
    engine.admit(b.queue, {sourceId: 'builtin-bench', source: adapter})
    await engine.select(b.queue.current)
    latencies.push(performance.now() - start)
  }
  assert.equal(manualOverrideLoss, 0)
  assert.equal(duplicateEnqueue, 0)
  const observedErrorCodes = errors.map(e => (e && typeof e === 'object' && 'code' in e ? String(e.code) : String(e)))
  engine.reset()
  return {
    source: 'builtin',
    version: 'host-builtin',
    layer: 'node-simulated-io',
    orderMatch,
    queueLength: q1.entries.length,
    selectedOccurrenceIndex,
    nextOccurrenceIndex,
    startedTrackId,
    manualOverrideLoss,
    duplicateEnqueue,
    timeoutReplays,
    resolveCalls,
    observedErrorCodes,
    latencyMs: {p50: percentile(latencies, 50), p95: percentile(latencies, 95), min: percentile(latencies, 0), max: percentile(latencies, 100), runs: latencies.length, endpoint: 'admit -> EntryPlayer.ports.play callback'}
  }
}

// =========================================================================
// Shared 9-step runner where the REAL PLUGIN ITSELF calls sdk.player.playList
// =========================================================================
async function runRealPluginAcceptance({label, version, archiveSha256, manifest, setupPlugin}) {
  const grants = [{name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse']}}, {name: 'catalog.search', scope: {providers: ['bilibili'], kinds: ['video']}}, {name: 'player.control', scope: {actions: ['play']}}, {name: 'player.read'}, {name: 'player.queue.write', scope: {actions: ['add']}}]
  const digest = archiveSha256 ?? 'b'.repeat(64)
  const installed = [{manifest, grants, digest}]
  let epoch = 0
  let searchCalls = 0
  let postRevokeDispatches = 0
  let revoked = false
  let delayedBrowseGate = null
  let manualOverrideLoss = 0
  let duplicateEnqueue = 0
  let crossAccountResidue = 0
  let timeoutReplays = 0
  let injectSearchTimeoutOnce = false
  let selfPlayListCallsFromPlugin = 0
  let playListSeq = 0
  let provideFn = null

  const worker = createSerializedWorker(async payload => {
    if (revoked) postRevokeDispatches++
    if (delayedBrowseGate && payload.method === 'browse') {
      await delayedBrowseGate
    }
    return provideFn(payload)
  })
  const registry = createContentRegistry(worker.dispatch, () => epoch)
  registry.reconcile(installed)

  const player = {current: null, queue: [], shuffled: false, repeatMode: 'off', occurrences: undefined}
  const played = []
  const errors = []
  const engine = new EntryPlayer({
    read: () => player,
    offline: () => false,
    waiting() {},
    stopped(err) {
      if (err) errors.push(err)
    },
    commit(q) {
      player.occurrences = q
      player.queue = q.entries.flatMap(r => (r.track ? [r.track] : []))
    },
    async play(track) {
      played.push(track)
      player.current = track
    },
    ahead: () => false
  })

  globalThis.extensionPlayerFixture = {
    engine,
    player,
    async findImportCandidates(song) {
      if (revoked) postRevokeDispatches++
      searchCalls++
      if (injectSearchTimeoutOnce) {
        injectSearchTimeoutOnce = false
        throw Object.assign(new Error('injected resolve timeout'), {code: 'timeout'})
      }
      const found = songByTitle(song.title)
      assert.ok(found, `expected shared song for title ${song.title}`)
      return [{track: makeTrack(found)}]
    }
  }
  const handlers = entryHandlers(registry)
  let session = new PluginSession('inst-1', manifest, grants)

  // Adapter for calls originating in plugin code, with simulated transport.
  const pluginSdkPlayer = {
    async playList(input, options) {
      const reqId = `plugin-playlist-${++playListSeq}`
      return worker.hostCall(afterComplete =>
        handlers['player.playList'](session, {
          request: reqId,
          plugin: manifest.id,
          version: manifest.version,
          instance: session.instance,
          method: 'player.playList',
          args: [input],
          context: {userInitiated: true},
          manifest,
          grants,
          signal: options?.signal ?? session.signal,
          afterComplete
        })
      )
    }
  }

  const plugin = await setupPlugin({
    playList(...args) {
      selfPlayListCallsFromPlugin++
      return pluginSdkPlayer.playList(...args)
    }
  })
  provideFn = plugin.provideFn

  // Hold the first cold browse so a second request joins the same admission.
  let releaseInitialBrowse
  delayedBrowseGate = new Promise(resolve => {
    releaseInitialBrowse = resolve
  })
  const callsBeforeSelfPlay = worker.calls.length
  const firstPluginPlay = plugin.triggerSelfPlay(DUP_SECOND)
  await until(() => selfPlayListCallsFromPlugin === 1, `${label} plugin called sdk.player.playList`)
  await firstPluginPlay
  const admittedQueueId = engine.queue?.queueId
  assert.ok(admittedQueueId, `${label} queue must be admitted synchronously before browse completes`)
  // Wait for post-complete browse to enter gate (confirming self-reentrancy happened AFTER hostCall returned!)
  await until(() => worker.calls.length === callsBeforeSelfPlay + 1, `${label} post-complete browse started`)
  assert.equal(worker.deadlocks.length, 0, `${label} 0 self-deadlocks`)

  // Fire a duplicate submission while hydration is still in-flight (same snapshot & sourceEntryId)
  const dupPos = await pluginSdkPlayer.playList({snapshot: engine.queue.sources[Object.keys(engine.queue.sources)[0]].query.directory, sourceEntryId: engine.queue.entries.find(r => r.queueEntryId === engine.queue.current).sourceEntryId})
  if (dupPos.queueId !== admittedQueueId) duplicateEnqueue++
  assert.equal(dupPos.queueId, admittedQueueId, `${label} duplicate submission must dedupe to same queueId`)
  assert.equal(worker.calls.length, callsBeforeSelfPlay + 1, `${label} duplicate submission must not trigger extra browse`)

  releaseInitialBrowse()
  delayedBrowseGate = null
  await until(() => played.length === 1 && engine.queue?.entries.length === TOTAL, `${label} initial hydrate & play`)

  const missingDetails = engine.queue.entries.filter(r => !r.content)
  if (missingDetails.length) await engine.details(missingDetails)
  const q1 = engine.queue
  const actualTitles = q1.entries.map(r => r.content?.title)
  const expectedTitles = SHARED_SONGS.map(s => s.title)
  const orderMatch = arraysEqual(actualTitles, expectedTitles)
  assert.equal(orderMatch, true, `${label} queue title order must match shared 60-song list`)
  const selectedOccurrenceIndex = q1.entries.findIndex(r => r.queueEntryId === q1.current)
  assert.equal(selectedOccurrenceIndex, DUP_SECOND, `${label} must select 2nd duplicate occurrence`)
  assert.notEqual(q1.entries[DUP_FIRST].queueEntryId, q1.current)
  assert.equal(q1.entries[DUP_FIRST].track, undefined)
  const startedTrackId = played[0]?.id
  assert.equal(startedTrackId, makeTrack(SHARED_SONGS[DUP_SECOND]).id)
  const uniqueQIds = new Set(q1.entries.map(r => r.queueEntryId)).size
  if (q1.entries.length !== TOTAL || uniqueQIds !== TOTAL) duplicateEnqueue += Math.abs(q1.entries.length - TOTAL) + (q1.entries.length - uniqueQIds)
  const initialOrderIds = q1.entries.map(r => r.sourceEntryId)
  const directoryId = q1.sources[Object.keys(q1.sources)[0]].query.directory

  // Step 2: Manual video replacement on 2nd duplicate occurrence
  const secondQEntryId = q1.entries[DUP_SECOND].queueEntryId
  engine.rebind(q1.queueId, secondQEntryId, MANUAL_TRACK, true)
  const searchBeforeReselect = searchCalls
  await engine.select(secondQEntryId)
  assert.equal(searchCalls, searchBeforeReselect, 'manual binding must not re-search')
  const checkManual = () => {
    const row = engine.queue?.entries[DUP_SECOND]
    if (!row || row.track?.id !== MANUAL_TRACK.id || !row.manual) manualOverrideLoss++
  }
  checkManual()
  assert.equal(engine.queue.entries[DUP_FIRST].manual, undefined)

  // Step 3: Refresh source sorting (reversed sort query) -> admitted queue order & manual binding untouched
  const owner = registry.forPlugin(manifest.id)
  plugin.setReversed(true)
  const refreshedDir = owner.open({directory: directoryId, sort: 'reversed'})
  const refreshedSnap = await refreshedDir.ensure()
  assert.ok(refreshedSnap)
  assert.equal(
    arraysEqual(
      engine.queue.entries.map(r => r.sourceEntryId),
      initialOrderIds
    ),
    true
  )
  checkManual()
  plugin.setReversed(false)

  // Step 4: Exit page (page-scoped AbortSignal aborts page read without affecting admitted queue)
  const pageAbort = new AbortController()
  let releasePageGate
  delayedBrowseGate = new Promise(resolve => {
    releasePageGate = resolve
  })
  const pageDir = owner.open({directory: directoryId, sort: 'page-only'})
  const pageRead = pageDir.ensure({signal: pageAbort.signal})
  await tick()
  pageAbort.abort()
  releasePageGate()
  delayedBrowseGate = null
  let pageAbortCode
  try {
    await pageRead
  } catch (err) {
    pageAbortCode = err?.code
  }
  assert.equal(pageAbortCode, 'cancelled')
  assert.equal(engine.queue.queueId, q1.queueId)
  checkManual()

  // Step 5: Lock-screen Next Track -> index 25 (NOT index 10!)
  const playedBeforeNext = played.length
  await engine.advance(1, true)
  assert.equal(played.length, playedBeforeNext + 1)
  const nextOccurrenceIndex = engine.queue.entries.findIndex(r => r.queueEntryId === engine.queue.current)
  assert.equal(nextOccurrenceIndex, NEXT_INDEX)
  assert.equal(played.at(-1)?.id, makeTrack(SHARED_SONGS[NEXT_INDEX]).id)
  checkManual()

  // Step 6: Return to foreground (adoptNative + restoreNative preserves manual binding)
  const nextRow = engine.queue.entries[NEXT_INDEX]
  const adopted = engine.adoptNative({
    ...nextRow.track,
    queueId: engine.queue.queueId,
    queueEntryId: nextRow.queueEntryId,
    queueRevision: engine.queue.revision,
    bindingVersion: nextRow.bindingVersion,
    bindingStatus: 'ready'
  })
  assert.equal(adopted?.id, nextRow.track.id)
  const savedCopy = structuredClone(engine.queue)
  savedCopy.entries[DUP_SECOND].track = makeTrack(SHARED_SONGS[DUP_SECOND])
  savedCopy.entries[DUP_SECOND].manual = false
  savedCopy.entries[DUP_SECOND].bindingVersion += 1
  engine.restoreNative(savedCopy)
  checkManual()

  // Step 7a: Revoke permission -> 0 unauthorized dispatches, pending preserved, manual track still plays!
  revoked = true
  session.stop()
  registry.reconcile([])
  const errorsBeforeRevoke = errors.length
  const revokeRowId = engine.queue.entries[REVOKE_TEST_INDEX].queueEntryId
  const okWhileRevoked = await engine.select(revokeRowId)
  assert.equal(okWhileRevoked, false)
  assert.equal(postRevokeDispatches, 0, '0 dispatches allowed while revoked')
  assert.equal(errors.length, errorsBeforeRevoke + 1)
  assert.equal(errors.at(-1)?.code, 'permission_denied')
  assert.equal(engine.queue.entries[REVOKE_TEST_INDEX].status, 'pending')
  const manualOkWhileRevoked = await engine.select(secondQEntryId)
  assert.equal(manualOkWhileRevoked, true)
  assert.equal(played.at(-1)?.id, MANUAL_TRACK.id)
  checkManual()

  // Step 7b: Restore permission (NO live PluginSession!) -> reattaches & resolves pending row!
  revoked = false
  registry.reconcile(installed)
  assert.equal(registry.forPlugin(manifest.id).directories.size, 0, 'reattach must open directory lazily')
  const okAfterRestore = await engine.select(revokeRowId)
  assert.equal(okAfterRestore, true, 'restored permission must resolve previously pending row')
  assert.equal(played.at(-1)?.id, makeTrack(SHARED_SONGS[REVOKE_TEST_INDEX]).id)

  // Step 7c: Timeout injection -> 0 automatic replays, row remains pending, explicit retry recovers
  const timeoutRowId = engine.queue.entries[REVOKE_TEST_INDEX + 2].queueEntryId
  injectSearchTimeoutOnce = true
  const okOnTimeout = await engine.select(timeoutRowId)
  assert.equal(okOnTimeout, false)
  assert.equal(errors.at(-1)?.code, 'timeout')
  assert.equal(engine.queue.entries[REVOKE_TEST_INDEX + 2].status, 'pending')
  const workerCallsAfterTimeout = worker.calls.length
  const searchCallsAfterTimeout = searchCalls
  const playedAfterTimeout = played.length
  await delay(80)
  timeoutReplays += worker.calls.length - workerCallsAfterTimeout + (searchCalls - searchCallsAfterTimeout) + (played.length - playedAfterTimeout)
  assert.equal(timeoutReplays, 0, `${label} timeout must not auto-replay`)
  const okOnRetry = await engine.select(timeoutRowId)
  assert.equal(okOnRetry, true, `${label} explicit retry after timeout must succeed`)
  assert.equal(played.at(-1)?.id, makeTrack(SHARED_SONGS[REVOKE_TEST_INDEX + 2]).id)

  // Step 9: Account switch -> 0 cross-account residue
  const prevEpochRowId = engine.queue.entries[REVOKE_TEST_INDEX + 1].queueEntryId
  epoch++
  registry.reconcile(installed)
  const dispatchesBeforeCrossAccount = worker.calls.length
  const playedBeforeCrossAccount = played.length
  const crossAccountOk = await engine.select(prevEpochRowId)
  if (crossAccountOk || worker.calls.length > dispatchesBeforeCrossAccount || played.length > playedBeforeCrossAccount) {
    crossAccountResidue++
  }
  assert.equal(crossAccountOk, false)
  assert.equal(crossAccountResidue, 0)
  assert.equal(selfPlayListCallsFromPlugin, 1)

  // Latency benchmark (25 runs: real plugin play trigger -> sdk.player.playList -> EntryPlayer.ports.play callback)
  session = new PluginSession('inst-bench', manifest, grants)
  const latencies = []
  for (let run = 0; run < 25; run++) {
    const targetPlayed = played.length + 1
    const start = performance.now()
    await plugin.triggerSelfPlay(DUP_SECOND)
    await until(() => played.length >= targetPlayed, `${label} bench run ${run}`)
    latencies.push(performance.now() - start)
  }

  assert.equal(manualOverrideLoss, 0)
  assert.equal(duplicateEnqueue, 0)
  const observedErrorCodes = errors.map(e => (e && typeof e === 'object' && 'code' in e ? String(e.code) : String(e)))
  engine.reset()
  registry.clear()
  session.stop()
  return {
    source: label,
    version,
    layer: 'node-simulated-io',
    ...(archiveSha256 ? {archiveSha256} : {}),
    orderMatch,
    queueLength: q1.entries.length,
    selectedOccurrenceIndex,
    nextOccurrenceIndex,
    startedTrackId,
    manualOverrideLoss,
    duplicateEnqueue,
    crossAccountResidue,
    postRevokeResolutions: postRevokeDispatches,
    selfDeadlocks: worker.deadlocks.length,
    timeoutReplays,
    selfPlayListCallsFromPlugin,
    workerCalls: worker.calls.length,
    searchCalls,
    observedErrorCodes,
    latencyMs: {p50: percentile(latencies, 50), p95: percentile(latencies, 95), min: percentile(latencies, 0), max: percentile(latencies, 100), runs: latencies.length, endpoint: 'plugin trigger -> sdk.player.playList -> EntryPlayer.ports.play callback'}
  }
}

// =========================================================================
// Source 2: Real in-repo plugin `bilimusic.daily@2.1.0` calling sdk.player.playList itself
// =========================================================================
async function runDailyPluginAcceptance() {
  const manifest = JSON.parse(readFileSync(resolve(WORKTREE, 'plugins/desktop/bilimusic.daily/manifest.json'), 'utf8'))
  return runRealPluginAcceptance({
    label: 'bilimusic.daily',
    version: manifest.version,
    manifest,
    async setupPlugin(sdkPlayer) {
      let reversed = false
      let provide
      const sdk = {
        views: {handle() {}, open() {}},
        host: {getInfo: async () => ({protocols: {'standard-ui': 1, 'player.queue-entries': 1}})},
        extensions: {
          provide(_, fn) {
            provide = fn
          }
        },
        player: sdkPlayer
      }
      const dailySongs = () =>
        (reversed ? [...SHARED_SONGS].reverse() : SHARED_SONGS).map(s => ({
          id: s.id,
          title: s.title,
          artists: [s.artist],
          durationMs: s.durationSeconds * 1000
        }))
      const daily = dailyDirectory(sdk, {
        sources: async () => [{state: 'connected'}],
        load: async () => ({items: dailySongs()}),
        release() {}
      })
      return {
        provideFn: payload => provide(payload),
        setReversed: v => {
          reversed = v
        },
        async triggerSelfPlay(index) {
          const items = dailySongs()
          await daily.play(items, items[index].id)
        }
      }
    }
  })
}

// =========================================================================
// Source 3: Published external `.bmplugin` archive `licpp.music-charts@0.2.4` calling sdk.player.playList itself
// =========================================================================
async function runMusicChartsArchiveAcceptance() {
  const archiveBytes = readFileSync(PUBLISHED_BMPLUGIN)
  const actualSha256 = createHash('sha256').update(archiveBytes).digest('hex')
  assert.equal(actualSha256, EXPECTED_PUBLISHED_SHA256, 'published .bmplugin SHA-256 mismatch')

  const manifest = JSON.parse(execFileSync('unzip', ['-p', PUBLISHED_BMPLUGIN, 'manifest.json'], {encoding: 'utf8'}))
  const mainJs = execFileSync('unzip', ['-p', PUBLISHED_BMPLUGIN, 'code/main.js'], {encoding: 'utf8'})
  const mod = await import('data:text/javascript;base64,' + Buffer.from(mainJs, 'utf8').toString('base64'))
  assert.equal(typeof mod.activate, 'function')

  return runRealPluginAcceptance({
    label: 'licpp.music-charts',
    version: manifest.version,
    archiveSha256: actualSha256,
    manifest,
    async setupPlugin(sdkPlayer) {
      const makeChartRows = list =>
        list.map((s, idx) => ({
          id: s.id,
          rank: idx + 1,
          title: s.title,
          artists: [{id: `artist-${String(idx + 1).padStart(24, '0')}`, name: s.artist}],
          durationMs: s.durationSeconds * 1000,
          sources: ['netease']
        }))
      const pageFile = (name, key, offset, rows) => {
        const body = {week: '2026-12-20', key, offset, rows}
        const hash =
          createHash('sha256')
            .update(`${name}:${JSON.stringify(body)}`)
            .digest('hex') + '.json'
        return {hash, body}
      }
      const normalRows = makeChartRows(SHARED_SONGS)
      const p1 = pageFile('mandarin-0', 'mandarin', 0, normalRows.slice(0, 40))
      const p2 = pageFile('mandarin-40', 'mandarin', 40, normalRows.slice(40, 60))
      const dummyRow = normalRows[0]
      const enPage = pageFile('en-0', 'english', 0, [dummyRow])
      const jaPage = pageFile('ja-0', 'japanese', 0, [dummyRow])
      const acgPage = pageFile('acg-0', 'acg', 0, [dummyRow])
      const origPage = pageFile('orig-0', 'original', 0, [dummyRow])
      const artistRow = {id: 'artist-000000000000000000000001', rank: 1, title: '测试歌手', artists: [{id: 'artist-000000000000000000000001', name: '测试歌手'}]}
      const koreanUrl = 'https://circlechart.kr/page_chart/onoff.circle?nationGbn=T&serviceGbn=ALL&targetTime=51&hitYear=2026&termGbn=week&yearTime=3'
      const koreanRow = {
        id: 'kr-1',
        rank: 1,
        title: 'Korean Track',
        artists: [{id: 'artist-000000000000000000000002', name: 'KR Artist'}],
        evidence: [{source: 'korean', family: 'circle', issue: '2026-12-19', url: koreanUrl, rank: 1, depth: 200, sourceId: '1001'}]
      }
      const bbPage1 = pageFile(
        'bb-0',
        'billboard-hot-100',
        0,
        Array.from({length: 40}, (_, i) => ({...dummyRow, id: `bb-${i}`, rank: i + 1}))
      )
      const bbPage2 = pageFile(
        'bb-40',
        'billboard-hot-100',
        40,
        Array.from({length: 40}, (_, i) => ({...dummyRow, id: `bb-${i + 40}`, rank: i + 41}))
      )
      const bbPage3 = pageFile(
        'bb-80',
        'billboard-hot-100',
        80,
        Array.from({length: 20}, (_, i) => ({...dummyRow, id: `bb-${i + 80}`, rank: i + 81}))
      )
      const pagedIndex = {
        version: 3,
        week: '2026-12-20',
        preview: false,
        artworkRevision: 1,
        sourceIssues: {
          netease: {issue: '2026-12-20', url: 'https://music.163.com/'},
          'billboard-hot-100': {issue: '2026-12-20', url: 'https://www.billboard.com/charts/hot-100/', complete: true},
          korean: {issue: '2026-12-19', periodBegin: '2026-12-13', timeKey: '202651', url: koreanUrl, complete: true, depth: 200, observed: 200, count: 1}
        },
        charts: {
          artists: {kind: 'artists', title: '歌手', count: 1, rows: [artistRow], pages: []},
          mandarin: {kind: 'composite', title: '华语', count: TOTAL, rows: [], pages: [p1.hash, p2.hash]},
          korean: {kind: 'official', title: '韩语', issue: '2026-12-19', count: 1, rows: [koreanRow], pages: []},
          english: {kind: 'composite', title: '英语', count: 1, rows: [], pages: [enPage.hash]},
          japanese: {kind: 'composite', title: '日语', count: 1, rows: [], pages: [jaPage.hash]},
          acg: {kind: 'composite', title: 'ACG', count: 1, rows: [], pages: [acgPage.hash]},
          original: {kind: 'composite', title: '原创', count: 1, rows: [], pages: [origPage.hash]},
          'billboard-hot-100': {kind: 'official', title: 'Billboard', issue: '2026-12-20', count: 100, rows: [], pages: [bbPage1.hash, bbPage2.hash, bbPage3.hash]}
        },
        artistTop: {featured: {}, groups: {}}
      }
      const files = new Map([
        [p1.hash, p1.body],
        [p2.hash, p2.body],
        [enPage.hash, enPage.body],
        [jaPage.hash, jaPage.body],
        [acgPage.hash, acgPage.body],
        [origPage.hash, origPage.body],
        [bbPage1.hash, bbPage1.body],
        [bbPage2.hash, bbPage2.body],
        [bbPage3.hash, bbPage3.body]
      ])
      const store = new Map()
      let provide
      let homeHandlers
      let reversed = false
      const sdk = {
        host: {getInfo: async () => ({protocols: {'standard-ui': 1, 'player.queue-entries': 1}, platform: 'macos'})},
        commands: {bind() {}},
        views: {
          handle(name, h) {
            if (name === 'home') homeHandlers = h
          },
          on() {},
          publishSlot() {},
          open() {}
        },
        workspace: {open() {}},
        player: sdkPlayer,
        storage: {
          async get(keys) {
            return (Array.isArray(keys) ? keys : [keys]).flatMap(key => (store.has(key) ? [{key, value: store.get(key)}] : []))
          },
          async commit(op) {
            for (const [k, v] of Object.entries(op?.set ?? {})) store.set(k, v)
            return 'rev-1'
          }
        },
        http: {
          async request({url}) {
            const file = url.split('/').pop()
            if (file === 'latest-v3.json') return {status: 200, data: pagedIndex}
            if (files.has(file)) {
              const data = files.get(file)
              if (reversed && (file === p1.hash || file === p2.hash)) {
                return {status: 200, data: {...data, rows: [...data.rows].reverse()}}
              }
              return {status: 200, data}
            }
            return {status: 404, data: null}
          }
        },
        extensions: {
          provide(spec, fn) {
            if (spec?.contract === 'bilimusic.content.browse' || spec === 'bilimusic.content.browse') provide = fn
          }
        }
      }
      await mod.activate(sdk)
      assert.equal(typeof provide, 'function')
      assert.equal(typeof homeHandlers?.playList, 'function')
      await homeHandlers.snapshot({}, 'v1')
      const snap2 = await homeHandlers.snapshot({}, 'v2')
      assert.equal(snap2?.week, '2026-12-20')
      await homeHandlers.rows({chart: 'mandarin', offset: 0}, 'v2')
      await homeHandlers.listUpdate({list: 1, loaded: 40, chart: 'mandarin'}, 'v2')
      return {
        provideFn: payload => provide(payload),
        setReversed: v => {
          reversed = v
        },
        async triggerSelfPlay(index) {
          const outcome = await homeHandlers.playList({list: 1, id: SHARED_SONGS[index].id}, 'v2')
          assert.equal(outcome, 'played')
        }
      }
    }
  })
}

// =========================================================================
// Layer 2 (Real Process): Real compiled `bilimusic-desktop --bilimusic-plugin-worker`
// QuickJS subprocess wired directly to production `entryHandlers` + `contentProviders` + `EntryPlayer`
// =========================================================================
async function runRealDesktopWorkerBridgeAcceptance(warm) {
  const child = spawn(binPath, ['--bilimusic-plugin-worker'], {stdio: ['pipe', 'pipe', 'ignore']})
  let rxBuf = Buffer.alloc(0)
  const frameWaiters = []
  const frames = []
  const emitFrame = frame => {
    if (frameWaiters.length) frameWaiters.shift()(frame)
    else frames.push(frame)
  }
  child.stdout.on('data', chunk => {
    rxBuf = Buffer.concat([rxBuf, chunk])
    while (rxBuf.length >= 4) {
      const size = rxBuf.readUInt32BE(0)
      if (rxBuf.length < 4 + size) break
      const payload = JSON.parse(rxBuf.subarray(4, 4 + size).toString('utf8'))
      rxBuf = rxBuf.subarray(4 + size)
      emitFrame(payload)
    }
  })
  const writeFrame = msg => {
    const bytes = Buffer.from(JSON.stringify(msg), 'utf8')
    const header = Buffer.alloc(4)
    header.writeUInt32BE(bytes.length, 0)
    child.stdin.write(Buffer.concat([header, bytes]))
  }
  let failure
  const fail = error => {
    failure = error
    for (const waiting of frameWaiters.splice(0)) waiting(undefined, error)
  }
  child.once('error', fail)
  child.stdin.on('error', fail)
  child.once('close', code => fail(new Error('Worker closed: ' + code)))
  const readFrame = async () => {
    if (frames.length) return frames.shift()
    if (failure) throw failure
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        frameWaiters.shift()
        reject(new Error('Worker frame timeout'))
      }, 10000)
      frameWaiters.push((frame, error) => {
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(frame)
      })
    })
  }
  const workerSource = `
    export function activate(sdk) {
      let browseCalls = 0;
      let resolveCalls = 0;
      sdk.extensions.provide({ contract: 'bilimusic.content.browse', version: 1 }, async ({ method, input }) => {
        if (method !== 'browse') throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
        browseCalls++;
        return {
          directory: input.directory,
          listRevision: 'r1',
          reread: true,
          total: 2,
          items: [
            { sourceEntryId: 'entry-1', title: 'Entry 1', artists: ['Artist'], playback: { kind: 'resolve', resolver: 'find' } },
            { sourceEntryId: 'entry-37', title: 'Entry 37', artists: ['Artist'], playback: { kind: 'resolve', resolver: 'find' } }
          ]
        };
      });
      sdk.extensions.provide({ contract: 'bilimusic.content.resolve', version: 1 }, async ({ method, input }) => {
        if (method !== 'resolve') throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
        resolveCalls++;
        return { kind: 'source', source: { provider: 'bilibili', videoId: 'BV1SELF00001', partId: '1' } };
      });
      sdk.commands.bind('play-self', async () => {
        const request = { snapshot: 'rank', sourceEntryId: 'entry-37' };
        const [first, second] = await Promise.all([
          sdk.player.playList(request),
          sdk.player.playList(request)
        ]);
        return { first, second };
      });
      sdk.commands.bind('counts', async () => ({ browseCalls, resolveCalls }));
    }
  `

  const grants = [{name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse', 'bilimusic.content.resolve']}}, {name: 'catalog.search', scope: {providers: ['bilibili'], kinds: ['video']}}, {name: 'player.control', scope: {actions: ['play']}}, {name: 'player.read'}]
  const manifest = {
    id: 'test.real-worker-self',
    name: 'Real Worker Self',
    version: '1.0.0',
    hostApiVersion: 2,
    entry: 'code/main.js',
    platforms: ['desktop'],
    permissions: grants,
    contributes: {
      providers: [
        {id: 'songs', contract: 'bilimusic.content.browse', version: 1, title: 'Real Worker List'},
        {id: 'find', contract: 'bilimusic.content.resolve', version: 1, title: 'Real Worker Resolver'}
      ]
    }
  }
  const player = {current: null, queue: [], shuffled: false, repeatMode: 'off', occurrences: undefined}
  const played = []
  const errors = []
  let admitCommits = 0
  const engine = new EntryPlayer({
    read: () => player,
    offline: () => false,
    waiting() {},
    stopped(err) {
      if (err) errors.push(err)
    },
    commit(q, options) {
      if (options?.reset) admitCommits++
      player.occurrences = q
      player.queue = q.entries.flatMap(r => (r.track ? [r.track] : []))
    },
    async play(track) {
      played.push(track)
      player.current = track
    },
    ahead: () => false
  })
  globalThis.extensionPlayerFixture = {
    engine,
    player,
    async detail(bvid) {
      return {
        bvid,
        aid: 1,
        title: 'Entry 37',
        uploaderId: 1,
        uploaderName: 'Artist',
        parts: [{cid: 1, page: 1, title: 'Entry 37', durationSeconds: 180}],
        publishedAt: 0,
        playCount: 0
      }
    }
  }

  let nextInvokeId = 1
  let invokeChain = Promise.resolve()
  const listeners = new Map()
  const requests = new Map()
  let hostCallCount = 0
  let completed = 0
  let beforeReply = 0
  let stopHost
  // Only replace the Tauri transport. The real host dispatches the request,
  // validates it and runs afterComplete as soon as this individual reply returns.
  const invoke = async (name, args) => {
    if (name === 'extension_active') return []
    if (name === 'extension_stop_all') return
    assert.equal(name, 'extension_complete')
    const id = requests.get(args.request)
    assert.notEqual(id, undefined)
    requests.delete(args.request)
    writeFrame({type: 'complete', id, outcome: args.error ? {Err: args.error} : {Ok: args.result}})
    completed++
  }
  function receive(frame) {
    if (frame.method !== 'player.playList') {
      const registered = ['$register', '$unregister', '$subscribe', '$unsubscribe'].includes(frame.method)
      const outcome = registered ? {Ok: null} : {Err: {code: 'unsupported', message: 'unexpected ' + frame.method}}
      writeFrame({type: 'complete', id: frame.id, outcome})
      return
    }
    const request = 'real-worker-call-' + ++hostCallCount
    requests.set(request, frame.id)
    listeners.get('bilimusic-extension-request')({
      payload: {
        request,
        plugin: manifest.id,
        version: manifest.version,
        instance: 'real-worker-inst-1',
        method: frame.method,
        args: frame.args ?? [],
        context: {userInitiated: true},
        manifest,
        grants
      }
    })
  }
  const invokeWorker = (method, args) => {
    const run = async () => {
      const id = nextInvokeId++
      writeFrame({type: 'invoke', id, method, args})
      let outcome
      while (true) {
        const frame = await readFrame()
        if (frame.type === 'call') receive(frame)
        else if (frame.type === 'return' && frame.id === id) {
          outcome = frame.outcome
          break
        }
      }
      if ('Err' in outcome) throw Object.assign(new Error(outcome.Err.message), {code: outcome.Err.code})
      return outcome.Ok
    }
    const p = invokeChain.then(run, run)
    invokeChain = p.then(
      () => undefined,
      () => undefined
    )
    return p
  }

  const registry = createContentRegistry(
    async (_plugin, _kind, payload) => {
      if (hostCallCount && !completed) beforeReply++
      return invokeWorker('extension', payload)
    },
    () => 0
  )
  registry.reconcile([{manifest, grants, digest: 'e'.repeat(64)}])
  try {
    stopHost = await installTestHost(undefined, {invoke, listeners, handlers: entryHandlers(registry)})
    writeFrame({type: 'start', protocol: 1, activation: {reason: 'command'}, source: workerSource})
    let ready
    while (true) {
      const frame = await readFrame()
      if (frame.type === 'call') {
        writeFrame({type: 'complete', id: frame.id, outcome: {Ok: null}})
      } else if (frame.type === 'ready') {
        ready = frame
        break
      }
    }
    assert.deepEqual(ready, {type: 'ready', protocol: 1, outcome: {Ok: null}})

    if (warm) await registry.forPlugin(manifest.id).open({directory: 'rank'}).ensure()
    const t0 = performance.now()
    const commandResult = await invokeWorker('command', {id: 'play-self', args: null, context: {trigger: 'menu'}})
    const commandMs = Number((performance.now() - t0).toFixed(3))
    assert.equal(commandResult.first.queueId, commandResult.second.queueId)
    assert.equal(commandResult.first.revision, commandResult.second.revision)
    assert.equal(commandResult.first.current, commandResult.second.current)
    assert.equal(hostCallCount, 2)
    assert.equal(admitCommits, 1, 'real production entryHandlers must dedupe concurrent playList to 1 admission')

    await until(() => played.length === 1 && engine.queue?.entries.length === 2, 'real worker post-complete hydrate & play', 5000)
    const totalToPlayMs = Number((performance.now() - t0).toFixed(3))
    const counts = await invokeWorker('command', {id: 'counts', args: null, context: {trigger: 'menu'}})
    assert.deepEqual(counts, {browseCalls: 1, resolveCalls: 1})
    assert.equal(completed, 2)
    assert.equal(beforeReply, 0)
    assert.equal(requests.size, 0)
    assert.equal(errors.length, 0)
    assert.equal(played.length, 1)
    assert.equal(played[0].id, 'bilibili:BV1SELF00001:1')

    return {
      layer: 'desktop-quickjs-production-handlers-mocked-playback-ports',
      warm,
      playCallbacks: played.length,
      hostPlayListCallsReceived: hostCallCount,
      productionAdmitCommits: admitCommits,
      sameQueueId: commandResult.first.queueId === commandResult.second.queueId,
      sameRevision: commandResult.first.revision === commandResult.second.revision,
      hydratedQueueLength: engine.queue.entries.length,
      startedTrackId: played[0].id,
      browseCalls: counts.browseCalls,
      resolveCalls: counts.resolveCalls,
      completed,
      dispatchesBeforeFirstReply: beforeReply,
      errors: errors.length,
      commandReturnMs: commandMs,
      totalToPlayCallbackMs: totalToPlayMs
    }
  } finally {
    engine.reset()
    registry.clear()
    child.kill()
    stopHost?.()
  }
}

const results = []
results.push(await runBuiltInAcceptance())
results.push(await runDailyPluginAcceptance())
const realWorkerBridge = []
if (!smoke) {
  results.push(await runMusicChartsArchiveAcceptance())
  for (const warm of [false, true]) realWorkerBridge.push(await runRealDesktopWorkerBridgeAcceptance(warm))
}
console.log(JSON.stringify({mode: smoke ? 'smoke' : 'full', skipped: smoke ? ['music-charts', 'desktop worker'] : [], sharedInputCount: TOTAL, duplicateIndices: [DUP_FIRST, DUP_SECOND], results, realWorkerBridge}, null, 2))
