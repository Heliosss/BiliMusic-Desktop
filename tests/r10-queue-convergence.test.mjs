import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {setImmediate as nextImmediate} from 'node:timers/promises'
import {build} from 'esbuild'
import {validateArgs, validateProtocolPayload} from '../packages/plugin-sdk/contract.mjs'
import {buildPlayerFixture} from './fixtures/extension-player.mjs'

const fixture = await buildPlayerFixture()
const {entryHandlers, EntryPlayer, PluginSession, createContentRegistry, orderDigest, musicHandlers, StandardPage} = fixture

const tick = () => nextImmediate()
async function until(predicate, label = 'condition', timeout = 15000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`)
    await tick()
  }
}

function makeRows(prefix, count, start = 0) {
  return Array.from({length: count}, (_, index) => {
    const n = start + index + 1
    return {
      sourceEntryId: `${prefix}-${index + 1}`,
      title: `${prefix} ${index + 1}`,
      artist: 'Artist',
      source: {provider: 'bilibili', bvid: `BV${String(n).padStart(10, '0')}`, cid: n, page: 1}
    }
  })
}
const expectedTrackId = row => `bilibili:${row.source.bvid}:${row.source.cid}`
const manualTrack = {id: 'manual:track:1', title: 'Manual Track', artist: 'Manual', durationSeconds: 90, liked: false, source: {provider: 'bilibili', bvid: 'BVMANUAL001', cid: 900001, page: 1}}
const adoptedTrack = {id: 'adopted:track:1', title: 'Adopted Track', artist: 'Adopted', durationSeconds: 100, liked: false, source: {provider: 'bilibili', bvid: 'BVADOPT0001', cid: 900002, page: 1}}
const restoredTrack = {id: 'restored:track:1', title: 'Restored Track', artist: 'Restored', durationSeconds: 110, liked: false, source: {provider: 'bilibili', bvid: 'BVREST00001', cid: 900003, page: 1}}

function detailLookup(rows) {
  const byBvid = new Map()
  for (const row of rows) {
    const list = byBvid.get(row.source.bvid) ?? []
    list.push(row)
    byBvid.set(row.source.bvid, list)
  }
  return bvid => {
    const list = byBvid.get(bvid)
    if (!list) return undefined
    const parts = [...new Map(list.map(row => [row.source.cid, row])).values()].map(row => ({
      cid: row.source.cid,
      page: row.source.page,
      title: row.title,
      durationSeconds: 120,
      coverUrl: undefined
    }))
    return {
      bvid,
      aid: 1,
      title: `Video ${bvid}`,
      uploaderId: 1,
      uploaderName: 'Uploader',
      parts,
      publishedAt: 0,
      playCount: 0,
      coverUrl: undefined
    }
  }
}

function contentEntry(row) {
  return {
    sourceEntryId: row.sourceEntryId,
    title: row.title,
    artists: [row.artist],
    playback: {kind: 'resolve', resolver: 'find'}
  }
}
function sourceCandidate(row) {
  return {kind: 'source', source: {provider: 'bilibili', videoId: row.source.bvid, partId: String(row.source.cid), part: row.source.page}}
}

function createProvider({rows, directories, pageSize = 50, continuous = false, indexed = false, hooks = {}}) {
  const dirs = new Map()
  for (const [name, list] of Object.entries(directories ?? {rank: rows})) {
    const ids = list.map(row => row.sourceEntryId)
    let digestPromise
    dirs.set(name, {
      rows: list,
      ids,
      byId: new Map(list.map(row => [row.sourceEntryId, row])),
      digest: () => (digestPromise ??= orderDigest(ids))
    })
  }
  return {
    async browse(input, context) {
      await hooks.onBrowse?.(input, context)
      const dir = dirs.get(input.directory)
      if (!dir) throw new Error(`unknown directory ${input.directory}`)
      if (input.entries) {
        return {
          directory: input.directory,
          listRevision: 'r1',
          reread: true,
          total: dir.rows.length,
          items: input.entries.map(id => {
            const row = dir.byId.get(id)
            if (!row) throw new Error(`unknown entry ${id}`)
            return contentEntry(row)
          })
        }
      }
      if (indexed) {
        if (input.orderOffset !== undefined) {
          return {
            directory: input.directory,
            listRevision: 'r1',
            reread: true,
            total: dir.rows.length,
            items: [],
            order: {offset: input.orderOffset, ids: dir.ids.slice(input.orderOffset, input.orderOffset + 200), digest: await dir.digest()}
          }
        }
        return {
          directory: input.directory,
          listRevision: 'r1',
          reread: true,
          total: dir.rows.length,
          items: dir.rows.slice(0, pageSize).map(contentEntry),
          order: {offset: 0, ids: dir.ids.slice(0, 200), digest: await dir.digest()}
        }
      }
      if (continuous) {
        const offset = input.cursor ? Number(input.cursor) : 0
        const end = Math.min(offset + pageSize, dir.rows.length)
        const page = {directory: input.directory, listRevision: 'r1', reread: false, continuous: true, items: dir.rows.slice(offset, end).map(contentEntry)}
        if (end < dir.rows.length) page.next = String(end)
        return page
      }
      return {directory: input.directory, listRevision: 'r1', reread: true, total: dir.rows.length, items: dir.rows.map(contentEntry)}
    },
    async resolve(input, context) {
      await hooks.onResolve?.(input, context)
      const dir = dirs.get(input.directory)
      const row = dir?.byId.get(input.sourceEntryId)
      if (!row) throw new Error(`unknown entry ${input.sourceEntryId}`)
      return hooks.resolveResult ? hooks.resolveResult(row, input) : sourceCandidate(row)
    }
  }
}

function extensionFor({id = 'acme.music', digest = 'a'.repeat(64), grants} = {}) {
  const contracts = ['bilimusic.content.browse', 'bilimusic.content.resolve']
  const manifest = {
    id,
    version: '1.0.0',
    hostApiVersion: 2,
    entry: 'code/main.js',
    platforms: ['desktop'],
    permissions: [],
    contributes: {
      providers: [
        {id: 'songs', contract: contracts[0], version: 1, title: 'Songs'},
        {id: 'find', contract: contracts[1], version: 1, title: 'Find'}
      ]
    }
  }
  return {manifest, digest, grants: grants ?? defaultGrants()}
}
function defaultGrants() {
  return [{name: 'player.control'}, {name: 'player.read'}, {name: 'player.queue.write'}, {name: 'catalog.search'}, {name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse', 'bilimusic.content.resolve']}}]
}

function createSimulator(handler) {
  let waitingForHost = false
  let tail = Promise.resolve()
  const calls = []
  const events = []
  const deadlocks = []
  const taskErrors = []
  let sequence = 0
  function dispatch(plugin, kind, payload, context) {
    if (waitingForHost) {
      const error = Object.assign(new Error('SELF_DEADLOCK'), {code: 'SELF_DEADLOCK'})
      deadlocks.push({plugin, method: payload?.method})
      events.push(`deadlock:${payload?.method}`)
      return Promise.reject(error)
    }
    const call = {plugin, kind, method: payload?.method, input: payload?.input, contract: payload?.contract, context, at: ++sequence}
    calls.push(call)
    events.push(`extension:${payload?.method}:${payload?.input?.directory ?? ''}`)
    const run = async () => handler(payload, context)
    const result = tail.then(run, run)
    tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  async function host(run) {
    const tasks = []
    waitingForHost = true
    let result
    try {
      result = await run(task => tasks.push(task))
    } finally {
      waitingForHost = false
    }
    events.push('host-complete')
    if (tasks.length) {
      setTimeout(() => {
        events.push('post-complete')
        for (const task of tasks) {
          try {
            task()
          } catch (error) {
            taskErrors.push(error)
          }
        }
      })
    }
    return result
  }
  return {dispatch, host, calls, events, deadlocks, taskErrors}
}

function createHarness({rows, directories, provider, providerOptions = {}, extensionId = 'acme.music', digest = 'a'.repeat(64), grants, sessionFor, offline = false, ahead = false, findImportCandidates} = {}) {
  const allRows = rows ?? Object.values(directories).flat()
  const activeProvider = provider ?? createProvider({rows, directories, ...providerOptions})
  const extension = extensionFor({id: extensionId, digest, grants})
  const simulator = createSimulator((payload, context) => {
    if (payload.method === 'browse') return activeProvider.browse(payload.input, context)
    if (payload.method === 'resolve') return activeProvider.resolve(payload.input, context)
    throw new Error(`unexpected extension method ${payload.method}`)
  })
  const player = {queue: [], current: null, shuffled: false, repeatMode: 'off', occurrences: undefined, queueId: undefined, queueBase: undefined, queueOrigins: {}, status: 'idle', progressSeconds: 0, durationSeconds: 0}
  const played = []
  const playedIds = []
  const errors = []
  let offlineMode = offline
  const engine = new EntryPlayer({
    read: () => player,
    commit(queue, options) {
      player.occurrences = queue
      player.queueId = queue.queueId
      player.shuffleState = options.shuffle
      player.queue = queue.entries.flatMap(row => (row.track ? [row.track] : []))
      player.queueBase = player.queue
    },
    waiting() {},
    stopped(error) {
      if (error) errors.push(error)
    },
    offline: () => offlineMode,
    ...(ahead ? {ahead: () => true} : {}),
    async play(track) {
      player.current = track
      played.push(track)
      playedIds.push(track.id)
    }
  })
  player.editOccurrences = edit => engine.change(edit)
  const baseDetail = detailLookup(allRows)
  let detailCalls = 0
  let findImportCalls = 0
  const detail = bvid => {
    detailCalls++
    return baseDetail(bvid)
  }
  const findImport = async (...args) => {
    findImportCalls++
    return findImportCandidates ? findImportCandidates(...args) : []
  }
  globalThis.extensionPlayerFixture = {player, engine, detail, findImportCandidates: findImport, uploaderAffinities: new Map()}
  let epoch = 0
  const registry = createContentRegistry(simulator.dispatch, () => epoch)
  registry.reconcile([extension])
  const session = new PluginSession('instance-1', extension.manifest, extension.grants)
  const handlers = {...musicHandlers, ...entryHandlers(registry, sessionFor)}
  let sequence = 0
  async function invoke(method, args, options = {}) {
    const activeSession = options.session ?? session
    validateArgs(method, args)
    const call = {
      request: `request-${++sequence}`,
      plugin: activeSession.manifest.id,
      version: activeSession.manifest.version,
      instance: activeSession.instance,
      method,
      args,
      context: {userInitiated: options.gesture ?? true},
      manifest: activeSession.manifest,
      grants: activeSession.grants,
      signal: options.signal ?? activeSession.signal
    }
    return simulator.host(task => {
      const handler = handlers[method]
      if (!handler) throw new Error(`missing handler ${method}`)
      return handler(activeSession, {...call, ...(options.afterComplete === false ? {} : {afterComplete: options.afterComplete ?? task})})
    })
  }
  return {
    rows: allRows,
    provider: activeProvider,
    extension,
    simulator,
    player,
    engine,
    registry,
    session,
    handlers,
    invoke,
    played,
    playedIds,
    errors,
    getOffline: () => offlineMode,
    setOffline: value => {
      offlineMode = value
    },
    getEpoch: () => epoch,
    setEpoch: value => {
      epoch = value
    },
    getDetailCalls: () => detailCalls,
    getFindImportCalls: () => findImportCalls,
    resetCounters() {
      detailCalls = 0
      findImportCalls = 0
    }
  }
}

function assertClean(harness) {
  assert.deepEqual(harness.simulator.deadlocks, [])
  assert.deepEqual(harness.simulator.taskErrors, [])
  assert.deepEqual(harness.errors, [])
}

test('same-plugin self-reentrancy: cold, multi-page cursor and indexed 3000-entry queues converge without reentrant dispatch', async () => {
  // Cold directory: hydration browses only after extension_complete.
  {
    const rows = makeRows('cold', 8)
    const harness = createHarness({rows})
    const selected = rows[3]
    const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]))
    assert.equal(harness.simulator.calls.length, 0)
    assert.equal(harness.simulator.events[0], 'host-complete')
    const queueId = position.queueId
    const current = position.current
    assert.equal(harness.engine.queue.queueId, queueId)
    assert.equal(harness.engine.queue.current, current)
    const seeded = harness.engine.queue.entries.find(row => row.queueEntryId === current)
    assert.equal(seeded.sourceEntryId, selected.sourceEntryId)
    await until(() => harness.played.length === 1, 'cold hydration playback')
    assert.equal(harness.engine.queue.queueId, queueId)
    assert.equal(harness.engine.queue.current, current)
    assert.equal(harness.engine.queue.entries.length, rows.length)
    assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === current).sourceEntryId, selected.sourceEntryId)
    assert.deepEqual(harness.playedIds, [expectedTrackId(selected)])
    assert.equal(harness.simulator.events.at(-1)?.startsWith('extension:') || harness.simulator.calls.length > 0, true)
    assertClean(harness)
  }

  // Multi-page cursor directory with a manual binding and an entry beyond the first cursor page.
  {
    const rows = makeRows('cursor', 6)
    const harness = createHarness({rows, providerOptions: {continuous: true, pageSize: 2}})
    const source = harness.registry.forPlugin(harness.extension.manifest.id)
    const directory = source.open({directory: 'rank'})
    await directory.ensure()
    await directory.more(directory.current)
    const shown = directory.current
    assert.deepEqual(
      shown.ids,
      rows.slice(0, 4).map(row => row.sourceEntryId)
    )
    const manualHandle = harness.session.handle('track', manualTrack, 'manual')
    source.bindings.set(shown, rows[1].sourceEntryId, {kind: 'track', track: manualHandle})
    const baseline = harness.simulator.calls.length
    const selected = rows[3]
    const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]))
    assert.equal(harness.simulator.calls.length, baseline)
    const queueId = position.queueId
    const current = position.current
    const seeded = new Map(harness.engine.queue.entries.map(row => [row.sourceEntryId, row.queueEntryId]))
    assert.equal(harness.engine.queue.queueId, queueId)
    assert.equal(harness.engine.queue.current, current)
    await until(() => harness.played.length === 1, 'cursor hydration playback')
    assert.equal(harness.engine.queue.queueId, queueId)
    assert.equal(harness.engine.queue.current, current)
    assert.equal(harness.engine.queue.entries.length, 4)
    for (const row of harness.engine.queue.entries) assert.equal(row.queueEntryId, seeded.get(row.sourceEntryId))
    const manualRow = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[1].sourceEntryId)
    assert.equal(manualRow.manual, true)
    assert.equal(manualRow.queueEntryId, seeded.get(rows[1].sourceEntryId))
    assert.equal(harness.playedIds[0], expectedTrackId(selected))
    await harness.engine.select(manualRow.queueEntryId)
    assert.equal(harness.playedIds[1], manualTrack.id)
    assertClean(harness)
  }

  // 3000-entry indexed directory: entry #37 is outside the first provider page.
  {
    const rows = makeRows('indexed', 3000)
    const harness = createHarness({rows, providerOptions: {indexed: true, pageSize: 20}})
    const source = harness.registry.forPlugin(harness.extension.manifest.id)
    const directory = source.open({directory: 'rank'})
    const snapshot = await directory.ensure()
    assert.equal(snapshot.items.size, 20)
    const manualHandle = harness.session.handle('track', manualTrack, 'manual')
    source.bindings.set(snapshot, rows[5].sourceEntryId, {kind: 'track', track: manualHandle})
    const baseline = harness.simulator.calls.length
    const selected = rows[36]
    const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]))
    assert.equal(harness.simulator.calls.length, baseline)
    const queueId = position.queueId
    const current = position.current
    const seeded = new Map(harness.engine.queue.entries.map(row => [row.sourceEntryId, row.queueEntryId]))
    assert.equal(seeded.size, 21)
    await until(() => harness.played.length === 1, 'indexed hydration playback', 20000)
    const queue = harness.engine.queue
    assert.equal(queue.queueId, queueId)
    assert.equal(queue.current, current)
    assert.equal(queue.entries.length, 3000)
    assert.deepEqual(
      queue.entries.map(row => row.sourceEntryId),
      rows.map(row => row.sourceEntryId)
    )
    assert.equal(new Set(queue.entries.map(row => row.queueEntryId)).size, 3000)
    for (const [sourceEntryId, queueEntryId] of seeded) assert.equal(queue.entries.find(row => row.sourceEntryId === sourceEntryId)?.queueEntryId, queueEntryId)
    const manualRow = queue.entries.find(row => row.sourceEntryId === rows[5].sourceEntryId)
    assert.equal(manualRow.manual, true)
    assert.equal(manualRow.queueEntryId, seeded.get(rows[5].sourceEntryId))
    assert.equal(queue.entries.find(row => row.queueEntryId === current)?.sourceEntryId, selected.sourceEntryId)
    assert.deepEqual(harness.playedIds, [expectedTrackId(selected)])
    assertClean(harness)
  }
})

test('duplicate playList during in-flight hydration deduplicates to the same queue without another browse', async () => {
  const rows = makeRows('dupe', 8)
  const gate = Promise.withResolvers()
  let browseStarted
  const started = new Promise(resolve => {
    browseStarted = resolve
  })
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          browseStarted()
          await gate.promise
        }
      }
    }
  })
  const selected = rows[2]
  const args = [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]
  const first = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', args))
  assert.equal(harness.simulator.calls.length, 0)
  await started
  assert.equal(harness.simulator.calls.length, 1)
  const second = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', args))
  assert.equal(second.queueId, first.queueId)
  assert.equal(second.current, first.current)
  assert.equal(harness.engine.queue.queueId, first.queueId)
  assert.equal(harness.engine.queue.entries.length, 1)
  assert.equal(harness.simulator.calls.length, 1)
  gate.resolve()
  await until(() => harness.played.length === 1, 'dedup hydration playback')
  assert.equal(harness.engine.queue.queueId, first.queueId)
  assert.equal(harness.engine.queue.current, first.current)
  assert.equal(harness.engine.queue.entries.length, rows.length)
  assert.deepEqual(harness.playedIds, [expectedTrackId(selected)])
  assertClean(harness)
})

test('editQueue addList deferred admission returns its revision before extension_complete and appends after hydration', async () => {
  const songs = makeRows('song', 4)
  const extra = makeRows('extra', 3, 100)
  const harness = createHarness({directories: {songs, extra}})
  const source = harness.registry.forPlugin(harness.extension.manifest.id)
  const directory = source.open({directory: 'songs'})
  await directory.ensure()
  const baseline = harness.simulator.calls.length
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'songs', sourceEntryId: songs[0].sourceEntryId}]))
  assert.equal(harness.simulator.calls.length, baseline)
  await until(() => harness.played.length === 1, 'initial queue playback')
  assert.equal(harness.engine.queue.entries.length, 4)
  const current = validateProtocolPayload('QueueEntries', await harness.invoke('player.getQueueEntries', []))
  assert.equal(current.queueId, position.queueId)
  const settled = harness.simulator.calls.length
  const revision = await harness.invoke('player.editQueue', [{revision: current.revision, edit: {kind: 'addList', snapshot: 'extra', where: 'last'}}])
  assert.equal(typeof revision, 'string')
  assert.notEqual(revision, current.revision)
  assert.equal(harness.simulator.calls.length, settled)
  assert.equal(harness.engine.queue.entries.length, 4)
  await until(() => harness.engine.queue.entries.length === 7, 'deferred addList append')
  assert.deepEqual(
    harness.engine.queue.entries.map(row => row.sourceEntryId),
    [...songs, ...extra].map(row => row.sourceEntryId)
  )
  assert.equal(harness.engine.queue.current, position.current)
  assertClean(harness)
})

test('a click on the seeded row shares hydration and starts exactly once', async () => {
  const rows = makeRows('click', 6)
  const gate = Promise.withResolvers()
  let browseStarted
  const started = new Promise(resolve => {
    browseStarted = resolve
  })
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          browseStarted()
          await gate.promise
        }
      }
    }
  })
  const selected = rows[4]
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]))
  await started
  const clicked = harness.engine.select(position.current)
  await tick()
  const row = harness.engine.queue.entries.find(item => item.queueEntryId === position.current)
  assert.equal(row.status, 'pending')
  assert.equal(row.status === 'unavailable', false)
  assertClean(harness)
  gate.resolve()
  assert.equal(await clicked, true)
  assert.equal(harness.simulator.calls.filter(call => call.method === 'resolve').length, 1)
  await until(() => harness.played.length === 1, 'post-hydration playback')
  assert.equal(harness.engine.queue.queueId, position.queueId)
  assert.equal(harness.engine.queue.current, position.current)
  assert.equal(harness.engine.queue.entries.find(item => item.queueEntryId === position.current).status, 'ready')
  assert.deepEqual(harness.playedIds, [expectedTrackId(selected)])
  assert.deepEqual(harness.simulator.deadlocks, [])
  assert.deepEqual(harness.simulator.taskErrors, [])
})

test('destroying a StandardPage aborts only its page-scoped read while the admitted queue resolves and plays', async () => {
  const rows = makeRows('page', 6)
  const gate = Promise.withResolvers()
  const browseContexts = []
  let browseStarted
  const started = new Promise(resolve => {
    browseStarted = resolve
  })
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async (input, context) => {
          browseContexts.push({input, context})
          browseStarted()
          await gate.promise
        }
      }
    }
  })
  const session = harness.session
  const page = new StandardPage(session, {id: 'list', title: 'List', directory: 'rank', ranked: false}, {manifest: session.manifest}, harness.registry)
  const directory = harness.registry.forPlugin(harness.extension.manifest.id).open({directory: 'rank'})
  const pageRead = directory.ensure({signal: page.signal})
  pageRead.catch(() => undefined)
  await started
  const selected = rows[2]
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]))
  assert.equal(harness.simulator.calls.length, 1)
  await until(() => harness.simulator.events.includes('post-complete'), 'hydration afterComplete')
  await tick()
  page.destroy()
  assert.equal(page.signal.aborted, true)
  await assert.rejects(pageRead, {code: 'cancelled'})
  assert.equal(browseContexts[0].context.signal?.aborted, false)
  gate.resolve()
  await until(() => harness.played.length === 1, 'queue playback after page destruction')
  assert.equal(harness.engine.queue.queueId, position.queueId)
  assert.equal(harness.engine.queue.current, position.current)
  assert.deepEqual(harness.playedIds, [expectedTrackId(selected)])
  assert.equal(harness.simulator.calls.filter(call => call.method === 'browse').length, 1)
  assertClean(harness)
})

test('revocation returns unresolved rows to pending, keeps manual playback, and recovery reattaches by grants without a new session', async () => {
  const rows = makeRows('revoke', 6)
  let resolveStarted
  const started = new Promise(resolve => {
    resolveStarted = resolve
  })
  const resolveGate = Promise.withResolvers()
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onResolve: async input => {
          if (input.sourceEntryId === rows[2].sourceEntryId) {
            resolveStarted()
            await resolveGate.promise
          }
        }
      }
    }
  })
  const selected = rows[2]
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]))
  await started
  assert.equal(harness.engine.queue.queueId, position.queueId)
  assert.equal(harness.engine.queue.entries.length, rows.length)
  const manualRow = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[1].sourceEntryId)
  harness.engine.rebind(harness.engine.queue.queueId, manualRow.queueEntryId, manualTrack)
  assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === manualRow.queueEntryId).manual, true)

  // Revoke the whole source while the selected row is resolving.
  const initialSource = harness.registry.forPlugin(harness.extension.manifest.id)
  harness.registry.reconcile([])
  assert.equal(initialSource.signal.aborted, true)
  assert.throws(() => harness.registry.forPlugin(harness.extension.manifest.id), {code: 'permission_denied'})
  const revokedRow = harness.engine.queue.entries.find(row => row.queueEntryId === position.current)
  assert.equal(revokedRow.status, 'pending')
  resolveGate.resolve()
  await tick()
  await tick()

  // Restricted resolution fails without unauthorized extension work and stays pending.
  const callsBefore = harness.simulator.calls.length
  const pendingRow = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[3].sourceEntryId)
  assert.equal(await harness.engine.select(pendingRow.queueEntryId), false)
  assert.equal(harness.simulator.calls.length, callsBefore)
  assert.equal(harness.errors.at(-1)?.code, 'permission_denied')
  assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === pendingRow.queueEntryId).status, 'pending')

  // Manual bindings keep playing directly/offline even after source revocation.
  harness.setOffline(true)
  const playedBeforeManual = harness.playedIds.length
  assert.equal(await harness.engine.select(manualRow.queueEntryId), true)
  assert.equal(harness.playedIds.length, playedBeforeManual + 1)
  assert.equal(harness.playedIds.at(-1), manualTrack.id)
  assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === manualRow.queueEntryId).manual, true)
  harness.setOffline(false)

  // The old reverse-RPC session is gone; restoration must reattach from source grants alone.
  harness.session.stop()
  assert.equal(harness.session.signal.aborted, true)
  harness.registry.reconcile([harness.extension])
  const restoredSource = harness.registry.forPlugin(harness.extension.manifest.id)
  assert.equal(restoredSource.signal.aborted, false)
  assert.equal(restoredSource.directories.size, 0)
  const restoredRow = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[3].sourceEntryId)
  assert.equal(await harness.engine.select(restoredRow.queueEntryId), true)
  assert.equal(harness.playedIds.at(-1), expectedTrackId(rows[3]))
  assert.equal(restoredSource.directories.size, 1)

  // Revoking only catalog.search blocks materialization with zero getVideoParts/findImportCandidates work.
  const limited = {...harness.extension, grants: harness.extension.grants.filter(grant => grant.name !== 'catalog.search')}
  harness.registry.reconcile([limited])
  const limitedSource = harness.registry.forPlugin(harness.extension.manifest.id)
  assert.equal(limitedSource.directories.size, 0)
  harness.resetCounters()
  const limitedRow = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[4].sourceEntryId)
  const callsBeforeLimited = harness.simulator.calls.length
  assert.equal(await harness.engine.select(limitedRow.queueEntryId), false)
  assert.equal(harness.errors.at(-1)?.code, 'permission_denied')
  assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === limitedRow.queueEntryId).status, 'pending')
  assert.equal(harness.getDetailCalls(), 0)
  assert.equal(harness.getFindImportCalls(), 0)
  assert.ok(harness.simulator.calls.length >= callsBeforeLimited)
  assert.equal(limitedSource.directories.size, 1)

  // Restoring catalog.search resolves and plays the previously pending row.
  harness.registry.reconcile([harness.extension])
  const fullSource = harness.registry.forPlugin(harness.extension.manifest.id)
  assert.equal(fullSource.directories.size, 0)
  const stillPending = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[4].sourceEntryId)
  assert.equal(await harness.engine.select(stillPending.queueEntryId), true)
  assert.equal(harness.playedIds.at(-1), expectedTrackId(rows[4]))
  assert.equal(harness.getDetailCalls(), 1)
  assert.equal(harness.getFindImportCalls(), 0)
  assert.deepEqual(harness.simulator.deadlocks, [])
  assert.deepEqual(harness.simulator.taskErrors, [])
})

test('account switch never reattaches an Account A queue to an Account B source', async () => {
  const rows = makeRows('account', 4)
  let resolveStarted
  const started = new Promise(resolve => {
    resolveStarted = resolve
  })
  const resolveGate = Promise.withResolvers()
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onResolve: async input => {
          if (input.sourceEntryId === rows[1].sourceEntryId) {
            resolveStarted()
            await resolveGate.promise
          }
        }
      }
    }
  })
  const selected = rows[1]
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]))
  await started
  assert.equal(harness.engine.queue.entries.length, rows.length)
  const callsBefore = harness.simulator.calls.length
  harness.setEpoch(1)
  harness.registry.reconcile([harness.extension])
  const accountB = harness.registry.forPlugin(harness.extension.manifest.id)
  assert.equal(accountB.accountSession, '1')
  assert.equal(accountB.directories.size, 0)
  resolveGate.resolve()
  await tick()
  await tick()
  const pendingRow = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[2].sourceEntryId)
  assert.equal(await harness.engine.select(pendingRow.queueEntryId), false)
  assert.equal(harness.errors.at(-1)?.code, 'permission_denied')
  assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === pendingRow.queueEntryId).status, 'pending')
  assert.equal(harness.simulator.calls.length, callsBefore)
  assert.equal(accountB.directories.size, 0)
  assert.equal(harness.engine.queue.queueId, position.queueId)
  assert.deepEqual(harness.simulator.deadlocks, [])
  assert.deepEqual(harness.simulator.taskErrors, [])
})

test('cold continuous list paginates into later pages with valid source identity', async () => {
  const rows = makeRows('item', 8)
  const harness = createHarness({rows, providerOptions: {continuous: true, pageSize: 2}})
  const selected = rows[1]
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: selected.sourceEntryId}]))
  await until(() => harness.played.length === 1, 'cold continuous initial playback')
  await harness.engine.advance(1, true)
  assert.deepEqual(harness.playedIds, rows.slice(1, 3).map(expectedTrackId))
  const queue = harness.engine.queue
  assert.equal(queue.queueId, position.queueId)
  assert.deepEqual(
    queue.entries.map(row => row.sourceEntryId),
    rows.slice(0, 4).map(row => row.sourceEntryId)
  )
  for (const row of queue.entries) assert.ok(row.sourceId && queue.sources[row.sourceId])
  assertClean(harness)
})

test('warm continuous list resumes pagination after revoke and regrant and preserves duplicate songs', async () => {
  async function runWarm(rows) {
    const harness = createHarness({rows, providerOptions: {continuous: true, pageSize: 2}})
    await harness.registry.forPlugin(harness.extension.manifest.id).open({directory: 'rank'}).ensure()
    await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: rows[1].sourceEntryId}])
    await until(() => harness.played.length === 1, 'warm initial playback')
    await harness.engine.advance(1, true)
    await harness.engine.advance(1, true)
    harness.registry.reconcile([])
    harness.session.stop()
    harness.registry.reconcile([harness.extension])
    await harness.engine.advance(1, true)
    return harness
  }
  const rows = makeRows('item', 8)
  const harness = await runWarm(rows)
  assert.deepEqual(harness.playedIds, rows.slice(1, 5).map(expectedTrackId))
  assert.deepEqual(
    harness.engine.queue.entries.map(row => row.sourceEntryId),
    rows.slice(0, 6).map(row => row.sourceEntryId)
  )
  for (const row of harness.engine.queue.entries) assert.ok(row.sourceId && harness.engine.queue.sources[row.sourceId])
  assertClean(harness)

  const duplicates = makeRows('dup', 8)
  duplicates[3] = {...duplicates[3], title: duplicates[1].title, artist: duplicates[1].artist, source: {...duplicates[1].source}}
  const duplicateHarness = await runWarm(duplicates)
  assert.deepEqual(duplicateHarness.playedIds, duplicates.slice(1, 5).map(expectedTrackId))
  assert.deepEqual(
    duplicateHarness.engine.queue.entries.map(row => row.sourceEntryId),
    duplicates.slice(0, 6).map(row => row.sourceEntryId)
  )
  assert.equal(duplicateHarness.engine.queue.entries.length, 6)
  assert.equal(duplicateHarness.engine.queue.entries.filter(row => row.sourceEntryId === duplicates[1].sourceEntryId || row.sourceEntryId === duplicates[3].sourceEntryId).length, 2)
  assertClean(duplicateHarness)
})

test('pausing during first browse prevents hydration autoplay and keeps manual play available', async () => {
  const rows = makeRows('pause', 6)
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          started.resolve()
          await gate.promise
        }
      }
    }
  })
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId}]))
  await started.promise
  harness.engine.pause()
  gate.resolve()
  await until(() => harness.engine.queue.entries.length >= rows.length, 'hydration after pause', 2000)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(harness.playedIds, [])
  assert.equal(await harness.engine.select(position.current), true)
  assert.deepEqual(harness.playedIds, [expectedTrackId(rows[0])])
  assertClean(harness)
})

test('appending and selecting a manual track during first browse survives hydration and keeps playing', async () => {
  const rows = makeRows('append', 6)
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          started.resolve()
          await gate.promise
        }
      }
    }
  })
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId}]))
  await started.promise
  harness.engine.append([manualTrack], 'last')
  const manualRow = harness.engine.queue.entries.at(-1)
  assert.equal(await harness.engine.select(manualRow.queueEntryId), true)
  gate.resolve()
  await until(() => harness.engine.queue.entries.length >= rows.length, 'hydration after append', 2000)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(harness.playedIds, [manualTrack.id])
  const queue = harness.engine.queue
  assert.deepEqual(
    queue.entries.map(row => row.sourceEntryId),
    [...rows.map(row => row.sourceEntryId), manualTrack.id]
  )
  assert.equal(queue.entries.find(row => row.queueEntryId === manualRow.queueEntryId)?.track?.id, manualTrack.id)
  assert.equal(queue.current, manualRow.queueEntryId)
  assert.equal(queue.entries.find(row => row.sourceEntryId === rows[0].sourceEntryId)?.queueEntryId, position.current)
  assertClean(harness)
})

test('revoking and regranting during first browse recovers on re-select with a second browse', async () => {
  const rows = makeRows('regrant', 6)
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let browseCalls = 0
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          browseCalls++
          started.resolve()
          await gate.promise
        }
      }
    }
  })
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId}]))
  await started.promise
  harness.registry.reconcile([])
  harness.session.stop()
  gate.resolve()
  await until(() => harness.errors.length > 0, 'initial browse failure', 2000)
  assert.equal(harness.errors.at(-1)?.code, 'stale_context')
  harness.registry.reconcile([harness.extension])
  assert.equal(await harness.engine.select(position.current), true)
  assert.equal(browseCalls, 2)
  assert.equal(harness.engine.queue.entries.length, rows.length)
  assert.equal(harness.engine.queue.current, position.current)
  assert.deepEqual(harness.playedIds, [expectedTrackId(rows[0])])
  assert.deepEqual(harness.simulator.deadlocks, [])
  assert.deepEqual(harness.simulator.taskErrors, [])
})

test('timing out during first browse recovers on re-select with a second browse', async () => {
  const rows = makeRows('timeout', 6)
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let browseCalls = 0
  const harness = createHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          browseCalls++
          started.resolve()
          await gate.promise
          if (browseCalls === 1) throw Object.assign(new Error('slow'), {code: 'timeout'})
        }
      }
    }
  })
  const position = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId}]))
  await started.promise
  gate.resolve()
  await until(() => harness.errors.length > 0, 'initial timeout', 2000)
  assert.equal(harness.errors.at(-1)?.code, 'timeout')
  assert.equal(await harness.engine.select(position.current), true)
  assert.equal(browseCalls, 2)
  assert.equal(harness.engine.queue.entries.length, rows.length)
  assert.equal(harness.engine.queue.current, position.current)
  assert.deepEqual(harness.playedIds, [expectedTrackId(rows[0])])
  assert.deepEqual(harness.simulator.deadlocks, [])
  assert.deepEqual(harness.simulator.taskErrors, [])
})

test('two consecutive cold addList edits advance pending revisions and preserve order', async () => {
  const songs = makeRows('song', 4)
  const extra = makeRows('extra', 3, 100)
  const other = makeRows('more', 2, 200)
  const harness = createHarness({directories: {songs, extra, other}})
  await harness.registry.forPlugin(harness.extension.manifest.id).open({directory: 'songs'}).ensure()
  await harness.invoke('player.playList', [{snapshot: 'songs', sourceEntryId: songs[0].sourceEntryId}])
  await until(() => harness.played.length === 1, 'initial songs playback')
  const current = validateProtocolPayload('QueueEntries', await harness.invoke('player.getQueueEntries', []))
  const add = (revision, snapshot) => harness.invoke('player.editQueue', [{revision, edit: {kind: 'addList', snapshot, where: 'last'}}])
  const a = await add(current.revision, 'extra')
  assert.notEqual(a, current.revision)
  const b = await add(a, 'other')
  assert.notEqual(b, a)
  assert.notEqual(b, current.revision)
  await assert.rejects(add(current.revision, 'other'), {code: 'conflict'})
  await until(() => harness.engine.queue.entries.length === songs.length + extra.length + other.length, 'both deferred addList edits applied', 2000)
  assert.deepEqual(
    harness.engine.queue.entries.map(row => row.sourceEntryId),
    [...songs, ...extra, ...other].map(row => row.sourceEntryId)
  )
  assert.equal(harness.engine.queue.current, harness.engine.queue.entries.find(row => row.sourceEntryId === songs[0].sourceEntryId)?.queueEntryId)
  await assert.rejects(add(current.revision, 'extra'), {code: 'conflict'})
  assertClean(harness)
})

// Real playerStore bundle for unified admission and list-playback race semantics.
const realStoreMocks = {
  transport: `export const invoke = (...args) => globalThis.transport(...args)`,
  visibility: `import {create} from 'zustand'; export const useContentVisibility=create(()=>({session:'test-session',rules:[]})); export const ensureVisibility=()=>globalThis.r10Store.visibilityGate ?? Promise.resolve();`,
  positions: `export const playbackPositionScope=async()=>undefined; export const readPlaybackPosition=async()=>globalThis.r10Store.checkpoint ?? 0; export const readPlaybackCheckpoint=async()=>null; export const writePlaybackPosition=async()=>{}; export const usablePlaybackPosition=p=>p;`,
  media: `export const videoDetailFromTrack=()=>({parts:[]});`,
  pages: `export const getVideoPages=async()=>[];`,
  demo: `export const demoTracks=[];`,
  iosAudio: `export const iosListenerAge=()=>0; export const restartIOSAudioObservation=async()=>{}; export const syncIOSQueue=async()=>{};`,
  androidAudio: `export const syncAndroidQueue=async()=>'account-A1';`,
  ohosAudio: `export const syncOHOSQueue=async()=>'account-A1';`,
  mobileAudio: `export const observeMobileAudio=async()=>{}; export const snapshotMobileAudio=async()=>({}); export const mobilePlaybackClock=()=>0; export const setMobileCollection=async()=>{}; export const prepareMobileAudio=async()=>{}; export const playMobileAudio=async()=>{}; export const controlMobileAudio=async()=>{};`
}
const realStoreOutput = await build({
  stdin: {
    contents:
      "export {usePlayerStore, entryPlayer} from './src/features/player/playerStore'; export {useContentVisibility} from './src/services/contentVisibility'; export {useOfflinePlayback, indexOfflineTracks} from './src/features/player/offlinePlayback'; export {newQueue, trackOccurrence, queueToken} from './src/domain/playbackQueue'; export {buildListPlayback, trackListEntry} from './src/features/player/listPlayback'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'zustand/middleware'],
  plugins: [
    {
      name: 'r10-real-store-boundary',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, args => (args.importer.endsWith('queueJournal.ts') ? {path: 'transport', namespace: 'r10mock'} : undefined))
        builder.onResolve({filter: /services\/contentVisibility$/}, () => ({path: 'visibility', namespace: 'r10mock'}))
        builder.onResolve({filter: /services\/platform$/}, () => ({path: 'platform', namespace: 'r10mock'}))
        builder.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'api', namespace: 'r10mock'}))
        builder.onResolve({filter: /^\.\/(mobileAudio|iosAudio|androidAudio|ohosAudio)$/}, args => ({path: args.path.slice(2), namespace: 'r10mock'}))
        builder.onResolve({filter: /\/playbackPosition$/}, () => ({path: 'positions', namespace: 'r10mock'}))
        builder.onResolve({filter: /services\/mediaSources$/}, () => ({path: 'media', namespace: 'r10mock'}))
        builder.onResolve({filter: /services\/videoPages$/}, () => ({path: 'pages', namespace: 'r10mock'}))
        builder.onResolve({filter: /library\/demoTracks$/}, () => ({path: 'demo', namespace: 'r10mock'}))
        builder.onLoad({filter: /.*/, namespace: 'r10mock'}, ({path}) => {
          if (realStoreMocks[path]) return {contents: realStoreMocks[path]}
          if (path === 'platform') return {contents: 'export const isMobile=false;export const isIOS=false;export const isAndroid=false;export const isOHOS=false;'}
          if (path === 'api')
            return {
              contents: `export const inDesktopShell=true; export const recordPlayedTrack=async t=>t; export const getVideoParts=async()=>({parts:[]}); export const getTrackPlaybackUrl=async t=>'local://'+t.id; export const configureLoudnessMode=async()=>({gainDb:0}); export const getTrackPlaybackPlan=async t=>({url:'local://'+t.id});`
            }
          return {contents: ''}
        })
      }
    }
  ]
})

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
    clearTimeout,
    location: {search: ''}
  }
}

function createRealStore() {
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
  globalThis.r10Store = {visibilityGate: undefined, checkpoint: 0}
  const module = {exports: {}}
  new Function('require', 'module', 'exports', realStoreOutput.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return {module: module.exports, audio, listeners, storage}
}

const storeTrack = (id, cid, extra = {}) => ({id, title: id, artist: '歌手', durationSeconds: 120, liked: false, source: {provider: 'bilibili', bvid: 'BVTEST00001', cid, page: 1}, ...extra})

test('admitEntryQueue bumps selectionRevision so older async applyListPlayback and playFromList cannot overwrite it', async () => {
  for (const kind of ['applyListPlayback', 'playFromList']) {
    const {module} = createRealStore()
    const store = module.usePlayerStore
    const gate = Promise.withResolvers()
    globalThis.r10Store.visibilityGate = gate.promise
    module.useContentVisibility.setState({session: null, rules: []})
    const oldTrack = storeTrack('old-a', 1)
    const newTrack = storeTrack('new-b', 2)
    const pending = kind === 'applyListPlayback' ? store.getState().applyListPlayback({entries: [{sourceEntryId: oldTrack.id, track: oldTrack}], source: {kind: 'playlist', title: 'Old'}}) : store.getState().playFromList([oldTrack], oldTrack.id, {kind: 'playlist', title: 'Old'})
    await tick()
    const origin = {plugin: 'test.music', digest: 'a'.repeat(64), query: {directory: 'songs'}, listRevision: '1', orderDigest: 'b'.repeat(64)}
    const controller = new AbortController()
    const queue = module.newQueue([module.trackOccurrence(newTrack, 'entry-b')], 'entry-b', {source: origin})
    const adapter = {signal: controller.signal, origin, resolutionOwner: 'plugin', details: async () => [], resolve: async () => undefined}
    assert.equal(store.getState().admitEntryQueue({queue, title: 'New', sourceId: 'source', adapter, selectNow: false}), true)
    module.useContentVisibility.setState({session: 'test-session', rules: []})
    gate.resolve()
    await pending
    assert.equal(store.getState().occurrences?.queueId, queue.queueId)
    assert.equal(store.getState().occurrences?.entries[0].track?.id, newTrack.id)
    assert.equal(
      store.getState().queue.some(track => track.id === oldTrack.id),
      false
    )
  }
})

test('playFromList routes through applyListPlayback preserving deduplication, visibility and resume semantics', async () => {
  const {module, audio} = createRealStore()
  const store = module.usePlayerStore
  const first = storeTrack('1', 1)
  const second = storeTrack('2', 2)
  const third = storeTrack('3', 3)
  await store.getState().playFromList([first, first, second], second.id, {kind: 'playlist', title: 'Dedup'})
  assert.deepEqual(
    store.getState().queue.map(track => track.id),
    [first.id, second.id]
  )
  assert.equal(store.getState().current.id, second.id)

  module.useContentVisibility.setState({rules: [{scope: 'video:BVTEST00001', target: 'cid:2', hidden: true}]})
  await store.getState().playFromList([first, second, third], second.id, {kind: 'season', title: 'Season'}, 85, true)
  assert.equal(store.getState().current.id, third.id)
  assert.equal(audio.at(-1).currentTime, 0)
  assert.deepEqual(
    store.getState().queue.map(track => track.id),
    [first.id, third.id]
  )
})

test('v1 content provider and resolver work for arbitrary plugin ids through playList, rebind, refresh, native sync and late rejection', async () => {
  const rows = makeRows('v1', 6)
  let reversed = false
  let gateState
  const provider = {
    async browse(input) {
      if (input.directory !== 'songs') throw new Error('unknown directory')
      if (input.entries) {
        return {directory: 'songs', listRevision: 'v1', reread: true, total: rows.length, items: input.entries.map(id => contentEntry(rows.find(row => row.sourceEntryId === id)))}
      }
      const list = reversed ? rows.toReversed() : rows
      return {directory: 'songs', listRevision: reversed ? 'v2' : 'v1', reread: true, total: list.length, items: list.map(contentEntry)}
    },
    async resolve(input) {
      if (gateState && input.sourceEntryId === gateState.id) {
        gateState.started.resolve()
        await gateState.gate.promise
        if (gateState.reject) throw new Error('late resolver failure')
      }
      const row = rows.find(item => item.sourceEntryId === input.sourceEntryId)
      if (!row) throw new Error('unknown entry')
      return sourceCandidate(row)
    }
  }
  const harness = createHarness({rows, provider, extensionId: 'acme.charts'})
  const session = harness.session
  const source = harness.registry.forPlugin('acme.charts')
  const directory = source.open({directory: 'songs'})
  const snapshot = await directory.ensure()
  const firstSelected = rows[2]
  const firstPosition = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'songs', sourceEntryId: firstSelected.sourceEntryId}]))
  await until(() => harness.played.length === 1, 'initial v1 playback')
  assert.equal(harness.engine.queue.entries.length, rows.length)
  assert.equal(harness.engine.queue.current, firstPosition.current)
  assert.deepEqual(harness.playedIds, [expectedTrackId(firstSelected)])
  harness.registry.actions.select(session, snapshot, rows[1].sourceEntryId, manualTrack)
  const initialManual = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[1].sourceEntryId)
  assert.equal(initialManual.manual, true)
  assert.equal(initialManual.track?.id, manualTrack.id)

  // Sort refresh replaces the snapshot and playList follows the new order.
  reversed = true
  const refreshed = await directory.refresh()
  assert.equal(refreshed.revision, 'v2')
  assert.deepEqual(
    refreshed.ids,
    rows.toReversed().map(row => row.sourceEntryId)
  )
  const secondSelected = rows[4]
  const secondPosition = validateProtocolPayload('QueuePosition', await harness.invoke('player.playList', [{snapshot: 'songs', sourceEntryId: secondSelected.sourceEntryId}]))
  await until(() => harness.played.length === 2, 'v1 refreshed playback')
  let queue = harness.engine.queue
  assert.equal(queue.queueId, secondPosition.queueId)
  assert.deepEqual(
    queue.entries.map(row => row.sourceEntryId),
    rows.toReversed().map(row => row.sourceEntryId)
  )
  assert.equal(queue.current, secondPosition.current)
  assert.equal(harness.playedIds.at(-1), expectedTrackId(secondSelected))
  harness.registry.actions.select(session, refreshed, rows[1].sourceEntryId, manualTrack)
  queue = harness.engine.queue
  const manualRow = queue.entries.find(row => row.sourceEntryId === rows[1].sourceEntryId)
  assert.equal(manualRow.manual, true)
  assert.equal(manualRow.track?.id, manualTrack.id)

  // Late resolver rejection cannot disturb the paused selection or later playback.
  const gatedRow = queue.entries.find(row => row.sourceEntryId === rows[0].sourceEntryId)
  const alternateRow = queue.entries.find(row => row.sourceEntryId === rows[2].sourceEntryId)
  gateState = {id: rows[0].sourceEntryId, started: Promise.withResolvers(), gate: Promise.withResolvers(), reject: true}
  const playedBeforeLate = harness.playedIds.length
  const firstSelection = harness.engine.select(gatedRow.queueEntryId)
  await gateState.started.promise
  assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === gatedRow.queueEntryId).status, 'resolving')
  harness.engine.pause()
  assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === gatedRow.queueEntryId).status, 'pending')
  gateState.gate.resolve()
  assert.equal(await firstSelection, false)
  assert.equal(harness.playedIds.length, playedBeforeLate)
  gateState = undefined
  assert.equal(await harness.engine.select(alternateRow.queueEntryId), true)
  assert.equal(harness.playedIds.at(-1), expectedTrackId(rows[2]))
  assert.equal(harness.engine.queue.current, alternateRow.queueEntryId)
  assert.equal(harness.engine.queue.entries.find(row => row.queueEntryId === gatedRow.queueEntryId).status, 'pending')

  // Lock-screen advance, adoptNative and restoreNative keep manual bindings and do not restart audio.
  const playedBeforeLock = harness.playedIds.length
  await harness.engine.advance(1, true)
  assert.equal(harness.playedIds.length, playedBeforeLock + 1)
  assert.equal(harness.playedIds.at(-1), manualTrack.id)
  assert.equal(harness.engine.queue.current, manualRow.queueEntryId)
  const currentQueue = harness.engine.queue
  const adoptedRow = currentQueue.entries.find(row => row.sourceEntryId === rows[0].sourceEntryId)
  assert.equal(adoptedRow.track, undefined)
  const nativeSnapshot = {...adoptedTrack, queueId: currentQueue.queueId, queueEntryId: adoptedRow.queueEntryId, queueRevision: currentQueue.revision, bindingVersion: adoptedRow.bindingVersion + 1, bindingStatus: 'ready'}
  assert.equal(harness.engine.adoptNative({...nativeSnapshot, queueId: 'retired'}), undefined)
  const adopted = harness.engine.adoptNative(nativeSnapshot)
  assert.equal(adopted.id, adoptedTrack.id)
  assert.equal(harness.engine.queue.current, adoptedRow.queueEntryId)
  assert.equal(harness.playedIds.length, playedBeforeLock + 1)
  const playedBeforeRestore = harness.playedIds.length
  const active = harness.engine.queue
  const restoredRow = active.entries.find(row => row.sourceEntryId === rows[5].sourceEntryId)
  const saved = {...active, entries: active.entries.map(row => (row.queueEntryId === restoredRow.queueEntryId ? {...row, track: restoredTrack, bindingVersion: row.bindingVersion + 1, status: 'ready'} : row))}
  harness.engine.restoreNative(saved)
  const restored = harness.engine.queue.entries.find(row => row.queueEntryId === restoredRow.queueEntryId)
  assert.equal(restored.track?.id, restoredTrack.id)
  assert.equal(restored.status, 'ready')
  const stillManual = harness.engine.queue.entries.find(row => row.sourceEntryId === rows[1].sourceEntryId)
  assert.equal(stillManual.manual, true)
  assert.equal(stillManual.track?.id, manualTrack.id)
  assert.equal(harness.engine.queue.current, adoptedRow.queueEntryId)
  assert.equal(harness.playedIds.length, playedBeforeRestore)
  assertClean(harness)
})

const playFromHarness = (harness, row, snapshot = 'rank') => harness.invoke('player.playList', [{snapshot, sourceEntryId: row.sourceEntryId}])
const warmDirectory = (harness, directory = 'rank') => harness.registry.forPlugin(harness.extension.manifest.id).open({directory}).ensure()
const queueIds = (harness, count) => harness.engine.queue.entries.slice(0, count).map(row => row.sourceEntryId)

function createRealHarness(options = {}) {
  globalThis.isTauri = Boolean(options.journal)
  const harness = createHarness(options)
  const {module, audio} = createRealStore()
  const store = module.usePlayerStore
  const engine = module.entryPlayer
  const fixture = globalThis.extensionPlayerFixture
  fixture.engine = engine
  Object.defineProperty(fixture, 'player', {get: () => store.getState()})
  return {...harness, store, engine, audio}
}

test('real store toggle pause during cold first browse keeps paused after hydration', async () => {
  const rows = makeRows('song', 5)
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const harness = createRealHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          started.resolve()
          await gate.promise
        }
      }
    }
  })
  const {store, engine, audio} = harness
  const old = storeTrack('old', 1)
  await store.getState().playFromList([old], old.id, {kind: 'playlist', title: 'Old'})
  await playFromHarness(harness, rows[0])
  await started.promise
  await store.getState().toggle()
  assert.equal(store.getState().status, 'paused')
  gate.resolve()
  await until(() => engine.queue.entries.length === rows.length, 'hydration after toggle pause', 2000)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(store.getState().status, 'paused')
  assert.equal(engine.pausedIntent, true)
  assert.equal(engine.pauseCount > 0, true)
  assert.equal(audio.at(-1)?.paused, true)
})

test('late first browse timeout after switching to manual track keeps playing', async () => {
  const rows = makeRows('song', 5)
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const harness = createRealHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          started.resolve()
          await gate.promise
          throw Object.assign(new Error('failed'), {code: 'timeout'})
        }
      }
    }
  })
  const {store, engine} = harness
  await playFromHarness(harness, rows[0])
  await started.promise
  engine.append([manualTrack], 'last')
  assert.equal(await engine.select(engine.queue.entries.at(-1).queueEntryId), true)
  assert.equal(store.getState().current?.id, manualTrack.id)
  assert.equal(store.getState().status, 'playing')
  gate.resolve()
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(store.getState().status, 'playing')
  assert.equal(store.getState().current?.id, manualTrack.id)
})

test('background addList timeout keeps playback and rejects the failed revision', async () => {
  const songs = makeRows('song', 5)
  const extra = makeRows('extra', 3, 100)
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const harness = createRealHarness({
    directories: {rank: songs, extra},
    providerOptions: {
      hooks: {
        onBrowse: async input => {
          if (input.directory === 'rank') return
          started.resolve()
          await gate.promise
          throw Object.assign(new Error('failed'), {code: 'timeout'})
        }
      }
    }
  })
  const {store, engine} = harness
  await warmDirectory(harness)
  await playFromHarness(harness, songs[0])
  await until(() => store.getState().status === 'playing', 'initial edit-error playback', 1500)
  const {revision} = validateProtocolPayload('QueueEntries', await harness.invoke('player.getQueueEntries', []))
  const before = harness.session.values.size
  const failed = await harness.invoke('player.editQueue', [{revision, edit: {kind: 'addList', snapshot: 'extra', where: 'last'}}])
  await started.promise
  gate.resolve()
  await until(() => harness.session.values.size === before, 'discard failed reservation')
  assert.equal(store.getState().status, 'playing')
  assert.equal(store.getState().current?.id, expectedTrackId(songs[0]))
  await assert.rejects(harness.invoke('player.editQueue', [{revision: failed, edit: {kind: 'addList', snapshot: 'extra', where: 'last'}}]), {code: 'conflict'})
  assert.equal(engine.queue.entries.length, songs.length)
})

async function startIndexedHydration() {
  const rows = makeRows('s', 210)
  const gate = Promise.withResolvers()
  const seen = Promise.withResolvers()
  const harness = createHarness({
    rows,
    providerOptions: {
      indexed: true,
      pageSize: 5,
      hooks: {
        onBrowse: async input => {
          if (input.orderOffset === undefined) return
          seen.resolve()
          await gate.promise
        }
      }
    }
  })
  await warmDirectory(harness)
  await playFromHarness(harness, rows[0])
  await seen.promise
  return {harness, rows, gate}
}

test('remove during indexed incremental hydration keeps the deleted row removed', async () => {
  const {harness, rows, gate} = await startIndexedHydration()
  assert.deepEqual(queueIds(harness, 5), ['s-1', 's-2', 's-3', 's-4', 's-5'])
  const target = harness.engine.queue.entries[1]
  assert.equal(target.sourceEntryId, 's-2')
  harness.engine.change({kind: 'remove', ids: [target.queueEntryId]})
  gate.resolve()
  await until(() => harness.played.length > 0, 'hydration after remove', 2000)
  const ids = harness.engine.queue.entries.map(row => row.sourceEntryId)
  assert.equal(ids.includes('s-2'), false)
  assert.equal(ids.length, rows.length - 1)
  assert.deepEqual(ids.slice(0, 5), ['s-1', 's-3', 's-4', 's-5', 's-6'])
  assertClean(harness)
})

test('reverse during indexed incremental hydration preserves reversed order', async () => {
  const {harness, rows, gate} = await startIndexedHydration()
  harness.engine.change({kind: 'reverse'})
  gate.resolve()
  await until(() => harness.played.length > 0, 'hydration after reverse', 2000)
  const ids = harness.engine.queue.entries.map(row => row.sourceEntryId)
  assert.equal(ids.length, rows.length)
  assert.ok(ids.indexOf('s-5') < ids.indexOf('s-1'))
  assert.deepEqual(ids.slice(0, 3), ['s-210', 's-209', 's-208'])
  assert.deepEqual(ids.slice(-3), ['s-3', 's-2', 's-1'])
  assertClean(harness)
})

test('play-next during indexed incremental hydration keeps the manual track after current', async () => {
  const {harness, gate} = await startIndexedHydration()
  harness.engine.append([manualTrack], 'next')
  assert.equal(queueIds(harness, 2)[1], manualTrack.id)
  gate.resolve()
  await until(() => harness.played.length > 0, 'hydration after play-next', 2000)
  const ids = harness.engine.queue.entries.map(row => row.sourceEntryId)
  assert.equal(ids[0], 's-1')
  assert.equal(ids[1], manualTrack.id)
  assert.equal(ids[2], 's-2')
  assert.equal(ids.length, 211)
  assertClean(harness)
})

async function runChainedAddList() {
  const songs = makeRows('song', 4)
  const extra = makeRows('extra', 3, 100)
  const other = makeRows('more', 2, 200)
  const harness = createHarness({directories: {songs, extra, other}})
  await warmDirectory(harness, 'songs')
  await playFromHarness(harness, songs[0], 'songs')
  await until(() => harness.played.length === 1, 'initial chained songs playback')
  const current = validateProtocolPayload('QueueEntries', await harness.invoke('player.getQueueEntries', []))
  const add = (revision, snapshot) => harness.invoke('player.editQueue', [{revision, edit: {kind: 'addList', snapshot, where: 'last'}}])
  const a = await add(current.revision, 'extra')
  const b = await add(a, 'other')
  await until(() => harness.engine.queue.entries.length === songs.length + extra.length + other.length, 'chained addList edits', 2000)
  await tick()
  const settled = validateProtocolPayload('QueueEntries', await harness.invoke('player.getQueueEntries', []))
  return {harness, a, b, current, settled, songs, extra, other}
}

async function runPostSettleAddList() {
  const songs = makeRows('song', 4)
  const extra = makeRows('extra', 3, 100)
  const other = makeRows('more', 2, 200)
  const harness = createHarness({directories: {songs, extra, other}})
  await warmDirectory(harness, 'songs')
  await playFromHarness(harness, songs[0], 'songs')
  await until(() => harness.played.length === 1, 'initial post-settle songs playback')
  const current = validateProtocolPayload('QueueEntries', await harness.invoke('player.getQueueEntries', []))
  const add = (revision, snapshot) => harness.invoke('player.editQueue', [{revision, edit: {kind: 'addList', snapshot, where: 'last'}}])
  const first = await add(current.revision, 'extra')
  await until(() => harness.engine.queue.entries.length === songs.length + extra.length, 'first post-settle addList', 2000)
  await tick()
  const now = validateProtocolPayload('QueueEntries', await harness.invoke('player.getQueueEntries', []))
  const second = await add(first, 'other')
  await until(() => harness.engine.queue.entries.length === songs.length + extra.length + other.length, 'follow-up post-settle addList', 2000)
  await tick()
  const settled = validateProtocolPayload('QueueEntries', await harness.invoke('player.getQueueEntries', []))
  return {harness, first, now, second, settled, songs, extra, other}
}

test('addList revision is usable for follow-up edits before and after the queue settles', async () => {
  const chained = await runChainedAddList()
  assert.notEqual(chained.a, chained.current.revision)
  assert.notEqual(chained.b, chained.a)
  assert.equal(chained.b, chained.settled.revision)
  assert.deepEqual(
    chained.harness.engine.queue.entries.map(row => row.sourceEntryId),
    [...chained.songs, ...chained.extra, ...chained.other].map(row => row.sourceEntryId)
  )
  const settled = await runPostSettleAddList()
  assert.equal(settled.first, settled.now.revision)
  assert.notEqual(settled.second, settled.first)
  assert.equal(settled.second, settled.settled.revision)
  assert.deepEqual(
    settled.harness.engine.queue.entries.map(row => row.sourceEntryId),
    [...settled.songs, ...settled.extra, ...settled.other].map(row => row.sourceEntryId)
  )
  assertClean(chained.harness)
  assertClean(settled.harness)
})

function journalTransport(state) {
  return async (command, args) => {
    if (command === 'playback_queue_read') return {session: 'A'}
    if (command === 'playback_queue_commit') {
      state.doc = args.change.document ?? state.doc
      state.docs.push(state.doc)
      return 'stamp'
    }
    if (command === 'playback_queue_resolve') {
      const row = state.doc.entries.find(item => item.queueEntryId === args.target.entryId)
      const revision = state.doc.sources[row.sourceId].listRevision
      state.resolutions.push({revision, hasContent: Boolean(row.content), count: state.doc.entries.length})
      if (!row.content && revision !== 'r1') throw Object.assign(new Error('listRevision mismatch'), {code: 'stale_context'})
      return {track: manualTrack}
    }
    return undefined
  }
}

async function runJournalRecovery(op) {
  globalThis.isTauri = true
  const state = {doc: undefined, docs: [], resolutions: []}
  globalThis.transport = journalTransport(state)
  const rows = makeRows('s', 6)
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let browseCalls = 0
  const harness = createRealHarness({
    journal: true,
    rows,
    providerOptions: {
      hooks: {
        onBrowse: async () => {
          browseCalls++
          started.resolve()
          await gate.promise
          if (browseCalls === 1 && op === 'timeout') throw Object.assign(new Error('slow'), {code: 'timeout'})
        }
      }
    }
  })
  await tick()
  const position = await playFromHarness(harness, rows[0])
  await started.promise
  if (op === 'regrant') {
    harness.registry.reconcile([])
    harness.session.stop()
  }
  gate.resolve()
  await until(() => harness.store.getState().status === 'error', 'initial journal failure', 1500)
  if (op === 'regrant') harness.registry.reconcile([harness.extension])
  const ok = await harness.engine.select(position.current)
  return {harness, ok, browseCalls, state, position, rows}
}

function assertJournalRecovery(run) {
  assert.equal(run.ok, true)
  assert.equal(run.harness.engine.queue.entries.length, 6)
  assert.equal(run.browseCalls, 2)
  assert.equal(run.state.resolutions.length > 0, true)
  assert.equal(run.state.resolutions[0].revision, 'r1')
  assert.equal(run.state.resolutions[0].hasContent, true)
  assert.equal(run.state.resolutions[0].count, 6)
  const hydrated = run.state.docs.find(doc => doc?.entries?.length === 6)
  assert.ok(hydrated)
  assert.equal(hydrated.sources[hydrated.entries[0].sourceId].listRevision, 'r1')
  assert.equal(run.harness.store.getState().current?.id, manualTrack.id)
  assert.equal(run.harness.store.getState().status, 'playing')
  assertClean(run.harness)
}

test('native journal timeout recovers on re-select through pending hydration adapter', async () => {
  const run = await runJournalRecovery('timeout')
  assertJournalRecovery(run)
})

test('native journal regrant recovers on re-select through pending hydration adapter', async () => {
  const run = await runJournalRecovery('regrant')
  assertJournalRecovery(run)
})

// Hold extension_complete so each request can be acknowledged or cancelled independently.
function stagedRpc(harness, method, input) {
  const controller = new AbortController()
  const tasks = []
  const result = harness.invoke(method, [input], {signal: controller.signal, afterComplete: task => tasks.push(task)})
  return {
    result,
    cancel: () => controller.abort(),
    complete: () => tasks.forEach(task => task())
  }
}

test('warm concurrent playList calls share admission and only the first acknowledgement starts playback', async () => {
  const rows = makeRows('song', 4)
  const h = createHarness({rows})
  await warmDirectory(h)
  const play = () => stagedRpc(h, 'player.playList', {snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId})
  const a = play()
  const b = play()
  const [first, second] = await Promise.all([a.result, b.result])
  assert.deepEqual(first, second)
  const retry = play()
  assert.deepEqual(await retry.result, first)
  assert.equal(h.played.length, 0)
  b.complete()
  a.complete()
  retry.complete()
  await until(() => h.played.length > 0)
  await tick()
  assert.equal(h.played.length, 1)
  assert.equal(h.simulator.calls.filter(call => call.method === 'resolve').length, 1)
  assertClean(h)
})

test('cancelling one caller during warm preparation preserves another caller’s playback', async () => {
  const rows = makeRows('song', 4)
  const h = createHarness({rows})
  await warmDirectory(h)
  const input = {snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId}
  const a = stagedRpc(h, 'player.playList', input)
  const b = stagedRpc(h, 'player.playList', input)
  a.cancel()
  await assert.rejects(a.result, {code: 'cancelled'})
  await b.result
  b.complete()
  await until(() => h.played.length === 1)
  assertClean(h)
})

test('cancelling the last reply releases a cold admission immediately and a late callback cannot steal the retry', async () => {
  const rows = makeRows('song', 4)
  const h = createHarness({rows})
  const input = {snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId}
  const a = stagedRpc(h, 'player.playList', input)
  await a.result
  a.cancel()
  const retry = stagedRpc(h, 'player.playList', input)
  await retry.result
  a.complete()
  assert.equal(h.simulator.calls.length, 0)
  retry.complete()
  await until(() => h.played.length === 1)
  assert.deepEqual(
    h.simulator.calls.map(call => call.method),
    ['browse', 'resolve']
  )
  assertClean(h)
})

async function stagedEdits() {
  const songs = makeRows('song', 4)
  const extra = makeRows('extra', 3, 100)
  const other = makeRows('other', 2, 200)
  const h = createHarness({directories: {songs, extra, other}})
  await warmDirectory(h, 'songs')
  await playFromHarness(h, songs[0], 'songs')
  await until(() => h.played.length === 1)
  const read = () => h.invoke('player.getQueueEntries', [])
  const current = await read()
  const add = (revision, snapshot) => stagedRpc(h, 'player.editQueue', {revision, edit: {kind: 'addList', snapshot, where: 'last'}})
  const a = add(current.revision, 'extra')
  const b = add(await a.result, 'other')
  await b.result
  return {h, songs, extra, other, a, b, current, read, add}
}

test('out-of-order addList acknowledgements still append in accepted order', async () => {
  const {h, songs, extra, other, a, b, read} = await stagedEdits()
  b.complete()
  await tick()
  assert.equal(h.engine.queue.entries.length, songs.length)
  a.complete()
  const expected = [...songs, ...extra, ...other].map(row => row.sourceEntryId)
  await until(() => h.engine.queue.entries.length === expected.length)
  assert.deepEqual(
    h.engine.queue.entries.map(row => row.sourceEntryId),
    expected
  )
  assert.equal((await read()).revision, await b.result)
  assertClean(h)
})

for (const cause of ['reverse', 'cancel']) {
  test(`failed addList after ${cause} invalidates dependent edits even after a fresh read`, async () => {
    const {h, songs, other, a, b, current, read, add} = await stagedEdits()
    if (cause === 'reverse') h.engine.change({kind: 'reverse'})
    else a.cancel()
    a.complete()
    b.complete()
    await tick()
    const latest = await read()
    for (const revision of [await a.result, await b.result]) {
      assert.notEqual(latest.revision, revision)
      await assert.rejects(h.invoke('player.editQueue', [{revision, edit: {kind: 'removeEntries', entryIds: [current.items[1].queueEntryId]}}]), {code: 'conflict'})
    }
    const retry = add(latest.revision, 'other')
    await retry.result
    retry.complete()
    await until(() => h.engine.queue.entries.length === songs.length + other.length)
    const original = cause === 'reverse' ? [...songs].reverse() : songs
    assert.deepEqual(
      h.engine.queue.entries.map(row => row.sourceEntryId),
      [...original, ...other].map(row => row.sourceEntryId)
    )
    assert.equal((await read()).revision, await retry.result)
    assertClean(h)
  })
}

async function playOldTrack(h) {
  const old = storeTrack('old', 1)
  await h.store.getState().playFromList([old], old.id, {kind: 'playlist', title: 'Old'})
  return h.audio.at(-1)
}

for (const mode of ['another row', 'latest click', 'pause']) {
  test('real store, indexed hydration: ' + mode, async () => {
    const rows = makeRows('click', 210)
    const started = Promise.withResolvers(),
      gate = Promise.withResolvers()
    const h = createRealHarness({
      rows,
      providerOptions: {
        indexed: true,
        pageSize: 5,
        hooks: {
          onBrowse: async input => {
            if (input.orderOffset !== undefined) {
              started.resolve()
              await gate.promise
            }
          }
        }
      }
    })
    await warmDirectory(h)
    const audio = await playOldTrack(h)
    await playFromHarness(h, rows[0])
    await started.promise
    assert.equal(h.engine.queue.entries.length, 5)
    const click = index => h.engine.select(h.engine.queue.entries[index].queueEntryId)
    const first = click(1)
    const second = mode === 'latest click' ? click(3) : undefined
    await tick()
    assert.equal(h.store.getState().status, 'playing')
    assert.equal(h.store.getState().current.id, 'old')
    assert.equal(audio.paused, false)
    if (mode === 'pause') await h.store.getState().toggle()
    gate.resolve()
    assert.equal(await first, mode === 'another row')
    if (second) assert.equal(await second, true)
    await tick()
    assert.equal(h.engine.queue.entries.length, 210)
    const selected = rows[second ? 3 : 1]
    assert.equal(h.store.getState().current.id, mode === 'pause' ? 'old' : expectedTrackId(selected))
    assert.equal(h.store.getState().status, mode === 'pause' ? 'paused' : 'playing')
    assert.equal(
      h.audio.reduce((total, item) => total + item.plays, 0),
      mode === 'pause' ? 1 : 2
    )
    assertClean(h)
  })
}

for (const rpc of [true, false]) {
  test('pause while hashing warm directory cancels ' + (rpc ? 'RPC' : 'direct') + ' admission', async t => {
    const rows = makeRows('warm', 5)
    const h = createRealHarness({rows})
    const shown = await warmDirectory(h)
    const audio = await playOldTrack(h)
    const started = Promise.withResolvers(),
      gate = Promise.withResolvers()
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    t.mock.method(crypto.subtle, 'digest', async (...args) => {
      started.resolve()
      await gate.promise
      return digest(...args)
    })
    const play = () => (rpc ? playFromHarness(h, rows[0]) : h.registry.actions.play(h.session, shown, rows[0].sourceEntryId, 'Rank'))
    const pending = play()
    await started.promise
    await h.store.getState().toggle()
    gate.resolve()
    await assert.rejects(pending, {code: 'cancelled'})
    assert.equal(h.store.getState().status, 'paused')
    assert.equal(h.store.getState().current.id, 'old')
    assert.equal(audio.paused, true)
    assert.equal(h.engine.pausedIntent, true)
    await play()
    await until(() => h.store.getState().current?.id === expectedTrackId(rows[0]))
  })
}

test('a cold browse timeout leaves audible playback intact and allows explicit retry', async () => {
  const rows = makeRows('retry', 5)
  let attempts = 0
  const h = createRealHarness({
    rows,
    providerOptions: {
      hooks: {
        onBrowse: () => {
          if (++attempts === 1) throw Object.assign(new Error('failed'), {code: 'timeout'})
        }
      }
    }
  })
  const audio = await playOldTrack(h)
  const failed = Promise.withResolvers()
  const original = h.engine.failHydration.bind(h.engine)
  h.engine.failHydration = (...args) => {
    original(...args)
    failed.resolve(args.at(-1))
  }
  const position = await playFromHarness(h, rows[0])
  assert.equal((await failed.promise).code, 'timeout')
  assert.equal(h.store.getState().status, 'playing')
  assert.equal(h.store.getState().current.id, 'old')
  assert.equal(audio.paused, false)
  assert.equal(await h.engine.select(position.current), true)
  assert.equal(h.store.getState().current.id, expectedTrackId(rows[0]))
})

test('all removals precede source recovery and callbacks fail independently', () => {
  const h = createHarness({rows: makeRows('src', 5)})
  const old = h.registry.forPlugin(h.extension.manifest.id)
  const notifications = []
  h.registry.actions.onSourceReady = source => {
    notifications.push([source.plugin, old.signal.aborted])
    if (notifications.length === 1) throw new Error('recovery failed')
  }
  h.registry.reconcile(['acme.second', 'acme.third'].map(id => extensionFor({id})))
  assert.deepEqual(notifications, [
    ['acme.second', true],
    ['acme.third', true]
  ])
})

test('cancelled addList reservations release resources without making old handles valid', async () => {
  const h = createHarness({directories: {songs: makeRows('song', 3), extra: makeRows('extra', 2, 100)}})
  await warmDirectory(h, 'songs')
  await playFromHarness(h, h.rows[0], 'songs')
  await until(() => h.played.length === 1)
  const {revision} = await h.invoke('player.getQueueEntries', [])
  const before = h.session.values.size
  const edit = {kind: 'addList', snapshot: 'extra', where: 'last'}
  for (let i = 0; i < 12; i++) {
    const staged = stagedRpc(h, 'player.editQueue', {revision, edit})
    const cancelled = await staged.result
    staged.cancel()
    await tick()
    await assert.rejects(h.invoke('player.editQueue', [{revision: cancelled, edit}]), {code: 'conflict'})
  }
  assert.equal(h.session.values.size, before)
})

test('host extension_complete rejection releases play admission and pending edits before retry', async t => {
  const h = createHarness({directories: {songs: makeRows('song', 3), extra: makeRows('extra', 2, 100)}})
  const listeners = new Map()
  let reply,
    rejectResult,
    serial = 0
  const invoke = async (name, args) => {
    if (name === 'extension_active') return []
    if (name === 'extension_stop_all') return
    assert.equal(name, 'extension_complete')
    if (args.error) reply.reject(args.error)
    else if (rejectResult) throw Object.assign(new Error('IPC disconnected'), {code: 'disconnected'})
    else reply.resolve(args.result)
  }
  const {installTestHost} = await import('./fixtures/plugin-request-host.mjs')
  await installTestHost(t, {invoke, listeners, handlers: h.handlers})
  const call = (method, args, fail = false) => {
    reply = Promise.withResolvers()
    rejectResult = fail
    const {manifest, grants} = h.extension
    listeners.get('bilimusic-extension-request')({payload: {request: String(++serial), instance: 'test-host', method, args, manifest: {...manifest, permissions: grants}, grants, context: {userInitiated: true}}})
    return reply.promise
  }
  const play = [{snapshot: 'songs', sourceEntryId: h.rows[0].sourceEntryId}]
  await assert.rejects(call('player.playList', play, true), {code: 'disconnected'})
  const abandoned = h.engine.queue.queueId
  assert.equal(h.simulator.calls.length, 0)
  const accepted = await call('player.playList', play)
  assert.notEqual(accepted.queueId, abandoned)
  await until(() => h.played.length === 1)
  const {revision} = await call('player.getQueueEntries', [])
  const append = [{revision, edit: {kind: 'addList', snapshot: 'extra', where: 'last'}}]
  await assert.rejects(call('player.editQueue', append, true), {code: 'disconnected'})
  assert.equal(h.engine.queue.entries.length, 3)
  await call('player.editQueue', append)
  await until(() => h.engine.queue.entries.length === 5)
  assert.equal(h.played.length, 1)
  assertClean(h)
})

test('a click before the first RPC reply waits for acknowledgement and cannot double-start', async () => {
  const rows = makeRows('early', 4)
  const h = createHarness({rows})
  const rpc = stagedRpc(h, 'player.playList', {snapshot: 'rank', sourceEntryId: rows[1].sourceEntryId})
  const position = await rpc.result
  const clicked = h.engine.select(position.current)
  await tick()
  assert.deepEqual(h.simulator.calls, [])
  rpc.complete()
  assert.equal(await clicked, true)
  await tick()
  assert.deepEqual(h.playedIds, [expectedTrackId(rows[1])])
  assert.deepEqual(
    h.simulator.calls.map(call => call.method),
    ['browse', 'resolve']
  )
  assertClean(h)
})

for (const old of [false, true]) {
  test('explicit selection recovers a cancelled cold queue ' + (old ? 'while playing' : 'from idle'), async () => {
    const rows = makeRows('cancel', 4)
    const h = createRealHarness({rows})
    if (old) await playOldTrack(h)
    const rpc = stagedRpc(h, 'player.playList', {snapshot: 'rank', sourceEntryId: rows[1].sourceEntryId})
    const position = await rpc.result
    rpc.cancel()
    rpc.complete()
    await tick()
    assert.deepEqual(h.simulator.calls, [])
    assert.equal(await h.engine.select(position.current), true)
    assert.equal(h.engine.queue.queueId, position.queueId)
    assert.equal(h.engine.queue.entries.length, rows.length)
    assert.equal(h.store.getState().current.id, expectedTrackId(rows[1]))
    assert.equal(h.store.getState().status, 'playing')
    assert.equal(
      h.audio.reduce((n, a) => n + a.plays, 0),
      old ? 2 : 1
    )
    assertClean(h)
  })
}

test('a fresh click does not join a cancelled pre-ack click or bypass source revocation', async () => {
  const rows = makeRows('retry', 4)
  const h = createHarness({rows})
  const start = () => stagedRpc(h, 'player.playList', {snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId})
  const rpc = start()
  const position = await rpc.result
  const early = h.engine.select(position.current)
  rpc.cancel()
  const retry = h.engine.select(position.current)
  assert.equal(await early, false)
  assert.equal(await retry, true)
  assert.deepEqual(h.playedIds, [expectedTrackId(rows[0])])
  assertClean(h)
  const other = createHarness({rows})
  const cancelled = stagedRpc(other, 'player.playList', {snapshot: 'rank', sourceEntryId: rows[0].sourceEntryId})
  const seed = await cancelled.result
  cancelled.cancel()
  other.registry.reconcile([])
  assert.equal(await other.engine.select(seed.current), false)
  assert.deepEqual(other.simulator.calls, [])
  assert.deepEqual(other.playedIds, [])
})
