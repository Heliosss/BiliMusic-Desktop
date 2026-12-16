import {getEventListeners} from 'node:events'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {setImmediate} from 'node:timers/promises'
import {build} from 'esbuild'
import {entries} from './fixtures/ui-plugin/content.mjs'
import {createSeqId, duplicateSelectionAndManualRebindSample, hiddenPartCheckpointSample, manualBindingPreservedSample, pendingEntriesOrderSample, replaceQueueOnlySample} from './fixtures/m3-list-playback-samples.mjs'
const {outputFiles} = await build({
  stdin: {
    contents: "export * from './callContext'; export * from './content'; export * from './contentProviders'; export * from './hostDispatch'; export * from './sourceQueue'; export {buildListPlayback, trackListEntry} from '../player/listPlayback'; export {isBuiltInResolution} from '../player/catalogResolution'",
    resolveDir: 'src/features/plugins'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false
})
const {createCallContext, createContentRegistry, createExtensionInvoker, prepareSource, buildListPlayback, trackListEntry, isBuiltInResolution} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const rows = entries(8).map(({sourceEntryId, title, artist}) => ({
  sourceEntryId,
  title,
  artists: [artist],
  playback: {kind: 'resolve', resolver: 'find'}
}))
const ids = rows.map(row => row.sourceEntryId)
function digestOf(list) {
  return createHash('sha256').update(JSON.stringify(list)).digest('hex')
}
const orderDigestValue = digestOf(ids)
const contracts = ['bilimusic.content.browse', 'bilimusic.content.resolve']
const providers = contracts.map((contract, index) => ({id: ['songs', 'find'][index], contract, title: 'Music', version: 1}))
const baseGrants = [{name: 'extensions.provide', scope: {contracts}}]
function extension(id = 'demo.music', over = {}) {
  return {
    manifest: {id, hostApiVersion: 2, contributes: {providers}},
    digest: 'a'.repeat(64),
    grants: baseGrants,
    ...over
  }
}
function page(input) {
  if (input.entries) {
    return {
      directory: 'music',
      listRevision: 'v1',
      reread: true,
      total: rows.length,
      items: input.entries.map(key => rows[ids.indexOf(key)]).reverse()
    }
  }
  return {
    directory: 'music',
    listRevision: 'v1',
    reread: true,
    total: rows.length,
    items: rows.slice(0, 2),
    order: {offset: 0, ids, digest: orderDigestValue}
  }
}
function deferred() {
  let settleResolve, settleReject
  const promise = new Promise((resolve, reject) => {
    settleResolve = resolve
    settleReject = reject
  })
  return {promise, resolve: settleResolve, reject: settleReject}
}
function defaultResponse(call) {
  if (call.payload.method === 'resolve') return {kind: 'unavailable'}
  if (call.payload.method === 'browse') return page(call.payload.input)
  return 'ref1'
}
function setup(respond = defaultResponse) {
  const calls = []
  let account = 1
  const registry = createContentRegistry(
    async (plugin, kind, payload, context) => {
      const call = {plugin, kind, payload, context}
      calls.push(call)
      return respond(call)
    },
    () => account
  )
  const mount = (...extensions) => registry.reconcile(extensions)
  const host = id => registry.forPlugin(id)
  const tick = () => setImmediate()
  return {registry, calls, mount, host, tick, switchAccount: () => account++}
}
async function openList(host) {
  const list = host.open({directory: 'music'})
  const first = await list.refresh()
  const order = await list.freeze(first, ids[2], new AbortController().signal)
  return {list, first, order}
}

test('shared browse read rejects only the cancelled consumer and dispatches once', async () => {
  const gate = deferred()
  const {calls, mount, host} = setup(call => {
    if (call.payload.input.entries) {
      assert.equal(call.payload.method, 'browse')
      return gate.promise.then(() => page(call.payload.input))
    }
    return call.payload.method === 'resolve' ? {kind: 'unavailable'} : page(call.payload.input)
  })
  mount(extension())
  const source = host('demo.music')
  const {list, order} = await openList(source)
  const before = calls.length
  const a = new AbortController()
  const b = new AbortController()
  const first = list.entries(order, [ids[2]], a.signal)
  const second = list.entries(order, [ids[2]], b.signal)
  assert.equal(calls.length, before + 1)
  const call = calls.at(-1)
  assert.deepEqual(Object.keys(call.payload).sort(), ['contract', 'digest', 'id', 'input', 'method', 'version'])
  assert.equal(call.payload.contract, contracts[0])
  assert.equal(call.payload.method, 'browse')
  assert.equal(call.context.signal instanceof AbortSignal, true)
  assert.equal(call.context.signal.aborted, false)
  a.abort()
  await assert.rejects(first, {code: 'cancelled'})
  assert.equal(call.context.signal.aborted, false)
  assert.equal(calls.length, before + 1)
  gate.resolve()
  assert.deepEqual(await second, [rows[2]])
  assert.equal(call.context.signal.aborted, false)
  assert.equal(calls.length, before + 1)
  assert.deepEqual(await list.entries(order, [ids[2]], new AbortController().signal), [rows[2]])
  assert.equal(calls.length, before + 2)
})

test('shared read aborts the dispatch only after the last consumer leaves and never commits a late result', async () => {
  const gate = deferred()
  const {calls, mount, host, tick} = setup(call => {
    if (call.payload.input.entries) return gate.promise.then(() => page(call.payload.input))
    return call.payload.method === 'resolve' ? {kind: 'unavailable'} : page(call.payload.input)
  })
  mount(extension())
  const source = host('demo.music')
  const {list, order} = await openList(source)
  const settled = list.current
  const before = calls.length
  const a = new AbortController()
  const b = new AbortController()
  const first = list.entries(order, [ids[2]], a.signal)
  const second = list.entries(order, [ids[2]], b.signal)
  assert.equal(calls.length, before + 1)
  const call = calls.at(-1)
  a.abort()
  await assert.rejects(first, {code: 'cancelled'})
  assert.equal(call.context.signal.aborted, false)
  b.abort()
  await assert.rejects(second, {code: 'cancelled'})
  assert.equal(call.context.signal.aborted, true)
  gate.resolve()
  await tick()
  assert.equal(list.current, settled)
  assert.deepEqual(await list.entries(order, [ids[2]], new AbortController().signal), [rows[2]])
  assert.equal(calls.length, before + 2)
})

test('shared resolve reads follow the same consumer cancellation ownership', async () => {
  const gate = deferred()
  const {calls, mount, host} = setup(call => {
    if (call.payload.method === 'resolve') return gate.promise.then(() => ({kind: 'unavailable'}))
    return call.payload.method === 'browse' ? page(call.payload.input) : 'ref1'
  })
  mount(extension())
  const source = host('demo.music')
  const {list, first} = await openList(source)
  const before = calls.length
  const a = new AbortController()
  const b = new AbortController()
  const left = list.resolve(first, 'find', rows[0], 'play', a.signal)
  const right = list.resolve(first, 'find', rows[0], 'play', b.signal)
  assert.equal(calls.length, before + 1)
  const call = calls.at(-1)
  assert.equal(call.payload.method, 'resolve')
  a.abort()
  await assert.rejects(left, {code: 'cancelled'})
  assert.equal(call.context.signal.aborted, false)
  gate.resolve()
  assert.deepEqual(await right, {kind: 'unavailable'})
  assert.equal(calls.length, before + 1)
})

test('shared metadata reads keep consumer cancellation ownership and separate kinds', async () => {
  const details = deferred()
  const lyrics = deferred()
  const artwork = deferred()
  const {calls, mount, host, registry, tick} = setup(call => {
    if (call.payload.method === 'details') return details.promise
    if (call.payload.method === 'lyrics') return lyrics.promise
    if (call.payload.method === 'artwork') return artwork.promise
    return call.payload.method === 'browse' ? page(call.payload.input) : {kind: 'unavailable'}
  })
  mount(extension())
  const source = host('demo.music')
  const {list, first} = await openList(source)
  const before = calls.length
  const a = new AbortController()
  const b = new AbortController()
  const left = list.metadata(first, rows[0], 'details', a.signal)
  const right = list.metadata(first, rows[0], 'details', b.signal)
  assert.equal(calls.length, before + 1)
  const detailCall = calls.at(-1)
  assert.equal(detailCall.payload.method, 'details')
  assert.deepEqual(detailCall.payload.input, {directory: 'music', listRevision: 'v1', sourceEntryId: rows[0].sourceEntryId})
  a.abort()
  await assert.rejects(left, {code: 'cancelled'})
  assert.equal(detailCall.context.signal.aborted, false)
  const words = list.metadata(first, rows[0], 'lyrics', new AbortController().signal)
  assert.equal(calls.length, before + 2)
  const wordsCall = calls.at(-1)
  assert.equal(wordsCall.payload.method, 'lyrics')
  details.resolve({title: 'details'})
  lyrics.resolve('lyrics text')
  assert.deepEqual(await right, {title: 'details'})
  assert.equal(await words, 'lyrics text')
  assert.equal(calls.length, before + 2)
  assert.deepEqual(await list.metadata(first, rows[0], 'details', new AbortController().signal), {title: 'details'})
  assert.equal(calls.length, before + 3)
  const c = new AbortController()
  const d = new AbortController()
  const coverA = list.metadata(first, rows[0], 'artwork', c.signal)
  const coverB = list.metadata(first, rows[0], 'artwork', d.signal)
  assert.equal(calls.length, before + 4)
  const coverCall = calls.at(-1)
  assert.equal(coverCall.payload.method, 'artwork')
  c.abort()
  await assert.rejects(coverA, {code: 'cancelled'})
  assert.equal(coverCall.context.signal.aborted, false)
  d.abort()
  await assert.rejects(coverB, {code: 'cancelled'})
  assert.equal(coverCall.context.signal.aborted, true)
  artwork.resolve('ref1')
  await tick()
  registry.clear()
  await assert.rejects(list.metadata(first, rows[0], 'details', new AbortController().signal), {code: 'stale_context'})
  assert.throws(() => host('demo.music'), {code: 'permission_denied'})
})

test('reconcile revokes old source handles and drops late results without touching another source', async () => {
  const gateA = deferred()
  const gateB = deferred()
  const {calls, mount, host, tick} = setup(call => {
    if (call.plugin === 'demo.a' && call.payload.method === 'browse' && call.payload.input.entries) return gateA.promise.then(() => page(call.payload.input))
    if (call.plugin === 'demo.b' && call.payload.method === 'browse' && call.payload.input.entries) return gateB.promise.then(() => page(call.payload.input))
    if (call.payload.method === 'resolve') return {kind: 'unavailable'}
    return page(call.payload.input)
  })
  const a = extension('demo.a')
  const b = extension('demo.b', {digest: 'b'.repeat(64)})
  mount(a, b)
  const sourceA = host('demo.a')
  const sourceB = host('demo.b')
  const listA = await openList(sourceA)
  const listB = await openList(sourceB)
  const before = calls.length
  const cancelA = new AbortController()
  const cancelB = new AbortController()
  const inflightA = listA.list.entries(listA.order, [ids[2]], cancelA.signal)
  const inflightB = listB.list.entries(listB.order, [ids[2]], cancelB.signal)
  assert.equal(calls.length, before + 2)
  const callA = calls.find(call => call.plugin === 'demo.a' && call.payload.input.entries)
  const callB = calls.find(call => call.plugin === 'demo.b' && call.payload.input.entries)
  // Revoking A must not disturb B's source, signal or in-flight read.
  mount(extension('demo.a', {grants: []}), b)
  await assert.rejects(inflightA, {code: 'stale_context'})
  assert.equal(callA.context.signal.aborted, true)
  assert.equal(sourceA.signal.aborted, true)
  assert.equal(sourceB.signal.aborted, false)
  assert.equal(callB.context.signal.aborted, false)
  assert.throws(() => sourceA.open({directory: 'music'}), {code: 'stale_context'})
  assert.throws(() => listA.list.current, {code: 'stale_context'})
  await assert.rejects(listA.list.refresh(), {code: 'stale_context'})
  assert.throws(() => host('demo.a'), {code: 'permission_denied'})
  gateA.resolve()
  await tick()
  gateB.resolve()
  assert.deepEqual(await inflightB, [rows[2]])
  assert.deepEqual(await listB.list.entries(listB.order, [ids[3]], new AbortController().signal), [rows[3]])
  // Reinstalling A creates a fresh source; the old handle remains unusable.
  const freshGrants = [{name: 'extensions.provide', scope: {contracts: baseGrants[0].scope.contracts}}]
  mount(extension('demo.a', {digest: 'c'.repeat(64), grants: freshGrants}), b)
  const freshA = host('demo.a')
  assert.notEqual(freshA, sourceA)
  assert.equal(freshA.signal.aborted, false)
  const freshList = freshA.open({directory: 'music'})
  const freshPage = await freshList.refresh()
  assert.equal(freshPage.revision, 'v1')
  assert.throws(() => listA.list.current, {code: 'stale_context'})
})

test('upgrading a source closes its old handles and in-flight dispatch while new work uses a new source', async () => {
  const gate = deferred()
  let first = true
  const {calls, mount, host, tick} = setup(call => {
    if (first && call.payload.input.entries) return gate.promise.then(() => page(call.payload.input))
    return call.payload.method === 'resolve' ? {kind: 'unavailable'} : page(call.payload.input)
  })
  mount(extension())
  const oldSource = host('demo.music')
  const {list, order} = await openList(oldSource)
  const before = calls.length
  const inflight = list.entries(order, [ids[2]], new AbortController().signal)
  assert.equal(calls.length, before + 1)
  const call = calls.at(-1)
  first = false
  mount(extension('demo.music', {digest: 'd'.repeat(64)}))
  await assert.rejects(inflight, {code: 'stale_context'})
  assert.equal(call.context.signal.aborted, true)
  assert.equal(oldSource.signal.aborted, true)
  gate.resolve()
  await tick()
  assert.throws(() => list.current, {code: 'stale_context'})
  const newSource = host('demo.music')
  assert.notEqual(newSource, oldSource)
  const {list: newList, order: newOrder} = await openList(newSource)
  const freshBaseline = calls.length
  assert.deepEqual(await newList.entries(newOrder, [ids[2]], new AbortController().signal), [rows[2]])
  assert.equal(calls.length, freshBaseline + 1)
})

test('account epoch changes invalidate old handles and distinct read inputs dispatch separately', async () => {
  const gate = deferred()
  const {calls, mount, host, switchAccount} = setup(call => {
    if (call.payload.method === 'resolve') return {kind: 'unavailable'}
    if (call.payload.method !== 'browse') return 'ref1'
    if (call.payload.input.entries) return gate.promise.then(() => page(call.payload.input))
    return page(call.payload.input)
  })
  mount(extension())
  const source = host('demo.music')
  const {list, order} = await openList(source)
  const before = calls.length
  const first = list.entries(order, [ids[2]], new AbortController().signal)
  const second = list.metadata(order.snapshot, rows[0], 'artwork', new AbortController().signal)
  const third = list.metadata(order.snapshot, rows[1], 'artwork', new AbortController().signal)
  assert.equal(calls.length, before + 3)
  gate.resolve()
  assert.deepEqual(await first, [rows[2]])
  assert.equal(await second, 'ref1')
  assert.equal(await third, 'ref1')
  switchAccount()
  assert.throws(() => source.open({directory: 'music'}), {code: 'stale_context'})
  assert.throws(() => list.current, {code: 'stale_context'})
})

test('sourceQueue maps cancellation and stale ownership to typed errors without late mutation', async () => {
  const entriesGate = deferred()
  const resolveGate = deferred()
  const staleGate = deferred()
  const {calls, mount, host, tick} = setup(call => {
    const input = call.payload.input
    if (call.payload.method === 'resolve') {
      return input.sourceEntryId === ids[1] ? resolveGate.promise.then(() => ({kind: 'unavailable'})) : {kind: 'unavailable'}
    }
    if (call.payload.input.entries) {
      if (input.entries.includes(ids[3])) return staleGate.promise.then(() => page(input))
      return entriesGate.promise.then(() => page(input))
    }
    return page(input)
  })
  mount(extension())
  const source = host('demo.music')
  const {list, first} = await openList(source)
  const owner = {plugin: source.plugin, digest: source.digest, signal: source.signal, bindings: source.bindings}
  const materialize = async () => undefined
  await assert.rejects(prepareSource({...owner, signal: AbortSignal.abort()}, list, first, ids[0], new AbortController().signal, materialize), {
    code: 'stale_context'
  })
  await assert.rejects(prepareSource(owner, list, first, ids[0], AbortSignal.abort(), materialize), {code: 'cancelled'})
  const prepared = await prepareSource(owner, list, first, ids[0], new AbortController().signal, materialize)
  const baseline = calls.length
  assert.deepEqual(await prepared.adapter.details([ids[0]], new AbortController().signal), [rows[0]])
  assert.equal(calls.length, baseline)
  await assert.rejects(prepared.adapter.details([ids[2]], AbortSignal.abort()), {code: 'cancelled'})
  assert.equal(calls.length, baseline)
  await assert.rejects(prepared.adapter.details(['missing'], new AbortController().signal), {code: 'stale_context'})
  assert.equal(calls.length, baseline)
  const cancel = new AbortController()
  const cancelled = prepared.adapter.details([ids[2]], cancel.signal)
  assert.equal(calls.length, baseline + 1)
  const cancelledCall = calls.at(-1)
  cancel.abort()
  await assert.rejects(cancelled, {code: 'cancelled'})
  assert.equal(cancelledCall.context.signal.aborted, true)
  entriesGate.resolve()
  await tick()
  assert.deepEqual(await prepared.adapter.details([ids[2]], new AbortController().signal), [rows[2]])
  assert.equal(calls.length, baseline + 2)
  const entry0 = prepared.queue.entries[0].content
  const entry1 = prepared.queue.entries[1].content
  assert.equal(await prepared.adapter.resolve(entry0, AbortSignal.abort()), undefined)
  assert.equal(await prepared.adapter.resolve(entry0, new AbortController().signal), undefined)
  const resolveCancel = new AbortController()
  const pendingResolve = prepared.adapter.resolve(entry1, resolveCancel.signal)
  assert.equal(calls.at(-1).payload.method, 'resolve')
  const resolveCall = calls.at(-1)
  resolveCancel.abort()
  await assert.rejects(pendingResolve, {code: 'cancelled'})
  assert.equal(resolveCall.context.signal.aborted, true)
  resolveGate.resolve()
  await tick()
  const staleResolve = prepared.adapter.details([ids[3]], new AbortController().signal)
  assert.equal(calls.at(-1).context.signal.aborted, false)
  const staleCall = calls.at(-1)
  mount(extension('demo.music', {digest: 'z'.repeat(64)}))
  await assert.rejects(staleResolve, {code: 'stale_context'})
  assert.equal(staleCall.context.signal.aborted, true)
  assert.equal(await prepared.adapter.resolve(entry0, new AbortController().signal), undefined)
  await assert.rejects(prepared.adapter.details([ids[2]], new AbortController().signal), {code: 'stale_context'})
  assert.throws(() => list.current, {code: 'stale_context'})
  staleGate.resolve()
  await tick()
  const freshSource = host('demo.music')
  const fresh = freshSource.open({directory: 'music'})
  assert.equal((await fresh.refresh()).revision, 'v1')
})

test('sourceQueue continuous more rejects cancellation and revocation without replacing its origin', async () => {
  const moreGate = deferred()
  const staleGate = deferred()
  const {calls, mount, host, tick} = setup(call => {
    const input = call.payload.input
    if (call.payload.method === 'resolve') return {kind: 'unavailable'}
    if (call.payload.method !== 'browse') return 'ref1'
    if (input.cursor === '2') {
      return moreGate.promise.then(() => ({
        directory: 'music',
        listRevision: 'v1',
        reread: false,
        continuous: true,
        items: rows.slice(2, 4),
        next: '4'
      }))
    }
    if (input.cursor === '4') {
      return staleGate.promise.then(() => ({
        directory: 'music',
        listRevision: 'v1',
        reread: false,
        continuous: true,
        items: rows.slice(4, 6)
      }))
    }
    return {
      directory: 'music',
      listRevision: 'v1',
      reread: false,
      continuous: true,
      items: rows.slice(0, 2),
      next: '2'
    }
  })
  mount(extension())
  const source = host('demo.music')
  const list = source.open({directory: 'music', limit: 2})
  const first = await list.refresh()
  assert.deepEqual(first.ids, [ids[0], ids[1]])
  const owner = {plugin: source.plugin, digest: source.digest, signal: source.signal, bindings: source.bindings}
  const prepared = await prepareSource(owner, list, first, ids[1], new AbortController().signal, async () => undefined)
  const initialOrigin = prepared.adapter.origin
  assert.deepEqual(initialOrigin, {
    plugin: 'demo.music',
    digest: source.digest,
    query: {directory: 'music', limit: 2},
    listRevision: 'v1',
    orderDigest: digestOf([ids[0], ids[1]]),
    continuous: true
  })
  const baseline = calls.length
  await assert.rejects(prepared.adapter.more(AbortSignal.abort()), {code: 'cancelled'})
  assert.equal(calls.length, baseline)
  const cancel = new AbortController()
  const pending = prepared.adapter.more(cancel.signal)
  assert.equal(calls.length, baseline + 1)
  const cancelledCall = calls.at(-1)
  cancel.abort()
  await assert.rejects(pending, {code: 'cancelled'})
  assert.equal(cancelledCall.context.signal.aborted, true)
  moreGate.resolve()
  await tick()
  assert.deepEqual(prepared.adapter.origin, initialOrigin)
  assert.equal(list.current, first)
  const added = await prepared.adapter.more(new AbortController().signal)
  assert.deepEqual(
    added.map(item => item.sourceEntryId),
    [ids[2], ids[3]]
  )
  assert.deepEqual(
    added.map(item => item.content.title),
    [rows[2].title, rows[3].title]
  )
  assert.equal(prepared.adapter.origin.orderDigest, digestOf([ids[0], ids[1], ids[2], ids[3]]))
  assert.notEqual(list.current, first)
  const updatedOrigin = prepared.adapter.origin
  const staleCancel = new AbortController()
  const staleMore = prepared.adapter.more(staleCancel.signal)
  assert.equal(calls.at(-1).payload.input.cursor, '4')
  const staleCall = calls.at(-1)
  mount(extension('demo.music', {digest: 'y'.repeat(64)}))
  await assert.rejects(staleMore, {code: 'stale_context'})
  assert.equal(staleCall.context.signal.aborted, true)
  await assert.rejects(prepared.adapter.more(new AbortController().signal), {code: 'stale_context'})
  assert.deepEqual(prepared.adapter.origin, updatedOrigin)
  staleGate.resolve()
  await tick()
  const fresh = host('demo.music').open({directory: 'music', limit: 2})
  assert.equal((await fresh.refresh()).revision, 'v1')
})

test('a refreshed continuous snapshot detaches an older adapter from further pagination', async () => {
  const {calls, mount, host} = setup(call => {
    if (call.payload.method === 'resolve') return {kind: 'unavailable'}
    if (call.payload.method !== 'browse') return 'ref1'
    const input = call.payload.input
    if (input.cursor === '2') return {directory: 'music', listRevision: 'v1', reread: false, continuous: true, items: rows.slice(2, 4), next: '4'}
    return {directory: 'music', listRevision: 'v1', reread: false, continuous: true, items: rows.slice(0, 2), next: '2'}
  })
  mount(extension())
  const source = host('demo.music')
  const list = source.open({directory: 'music', limit: 2})
  const first = await list.refresh()
  const continuous = await list.more(first)
  assert.ok(continuous.next)
  const owner = {plugin: source.plugin, digest: source.digest, signal: source.signal, bindings: source.bindings}
  const prepared = await prepareSource(owner, list, continuous, ids[0], new AbortController().signal, async () => undefined)
  assert.equal(prepared.adapter.origin.orderDigest, digestOf(continuous.ids))
  const previousOrigin = prepared.adapter.origin
  const before = calls.length
  const refreshed = await list.refresh()
  assert.notEqual(refreshed, continuous)
  assert.equal(refreshed.revision, continuous.revision)
  await assert.rejects(prepared.adapter.more(new AbortController().signal), {code: 'stale_context'})
  assert.equal(calls.length, before + 1)
  assert.equal(prepared.adapter.origin, previousOrigin)
  assert.equal(prepared.adapter.origin.orderDigest, digestOf(continuous.ids))
})

test('empty pages and unavailable resolutions stay normal while missing reread entries are stale_context', async () => {
  const {calls, mount, host} = setup(call => {
    const input = call.payload.input
    if (call.payload.method === 'resolve') return {kind: 'unavailable'}
    if (call.payload.method !== 'browse') return 'ref1'
    if (input.directory === 'empty') return {directory: 'empty', listRevision: 'v1', reread: true, total: 0, items: []}
    if (input.entries) return {...page(input), items: []}
    return page(input)
  })
  mount(extension())
  const source = host('demo.music')
  const empty = source.open({directory: 'empty'})
  const emptyPage = await empty.refresh()
  assert.deepEqual(emptyPage.ids, [])
  assert.equal(emptyPage.total, 0)
  assert.equal(emptyPage.items.size, 0)
  const {list, first, order} = await openList(source)
  assert.deepEqual(await list.resolve(first, 'find', rows[0], 'prefetch', new AbortController().signal), {kind: 'unavailable'})
  const before = calls.length
  await assert.rejects(list.entries(order, [ids[2]], new AbortController().signal), {code: 'stale_context'})
  assert.equal(calls.length, before + 1)
})

test('an active refresh with the same listRevision still detaches old snapshots from pagination', async () => {
  const {calls, mount, host} = setup(call => {
    if (call.payload.method === 'resolve') return {kind: 'unavailable'}
    if (call.payload.method !== 'browse') return 'ref1'
    const input = call.payload.input
    if (input.cursor) {
      return {
        directory: 'music',
        listRevision: 'v1',
        reread: false,
        continuous: true,
        items: rows.slice(2, 4),
        next: '4'
      }
    }
    return {
      directory: 'music',
      listRevision: 'v1',
      reread: false,
      continuous: true,
      items: rows.slice(0, 2),
      next: '2'
    }
  })
  mount(extension())
  const list = host('demo.music').open({directory: 'music', limit: 2})
  const first = await list.refresh()
  const before = calls.length
  const second = await list.refresh()
  assert.notEqual(second, first)
  assert.equal(second.revision, first.revision)
  assert.equal(list.current, second)
  await assert.rejects(list.more(first), {code: 'stale_context'})
  assert.equal(calls.length, before + 1)
  assert.equal(list.current, second)
})

test('explicit dispatch failures stay unchanged and source close aborts shared waiters once', async () => {
  for (const code of ['cancelled', 'permission_denied']) {
    const gate = deferred()
    const {calls, mount, host} = setup(call => {
      if (call.payload.input.entries) return gate.promise
      return call.payload.method === 'resolve' ? {kind: 'unavailable'} : page(call.payload.input)
    })
    mount(extension())
    const source = host('demo.music')
    const {list, order} = await openList(source)
    const before = calls.length
    const a = list.entries(order, [ids[2]], new AbortController().signal)
    const b = list.entries(order, [ids[2]], new AbortController().signal)
    assert.equal(calls.length, before + 1)
    const failure = Object.assign(new Error(`plugin ${code}`), {code})
    gate.reject(failure)
    for (const pending of [a, b]) {
      await assert.rejects(pending, error => {
        assert.equal(error, failure)
        assert.equal(error.code, code)
        return true
      })
    }
    assert.equal(calls.length, before + 1)
  }
  const syncError = Object.assign(new Error('sync failure'), {code: 'cancelled'})
  const syncRegistry = createContentRegistry(
    () => {
      throw syncError
    },
    () => 1
  )
  syncRegistry.reconcile([extension()])
  const syncList = syncRegistry.forPlugin('demo.music').open({directory: 'music'})
  await assert.rejects(syncList.refresh(), error => error === syncError)
  const gate = deferred()
  const {calls, mount, host, tick} = setup(call => {
    if (call.payload.input.entries) return gate.promise.then(() => page(call.payload.input))
    return call.payload.method === 'resolve' ? {kind: 'unavailable'} : page(call.payload.input)
  })
  mount(extension())
  const source = host('demo.music')
  const {list, order} = await openList(source)
  const before = calls.length
  const a = list.entries(order, [ids[2]], new AbortController().signal)
  const b = list.entries(order, [ids[2]], new AbortController().signal)
  assert.equal(calls.length, before + 1)
  const call = calls.at(-1)
  let aborts = 0
  call.context.signal.addEventListener('abort', () => {
    aborts++
  })
  mount(extension('demo.music', {digest: 'g'.repeat(64)}))
  await assert.rejects(a, {code: 'stale_context'})
  await assert.rejects(b, {code: 'stale_context'})
  assert.equal(aborts, 1)
  assert.equal(call.context.signal.aborted, true)
  gate.resolve()
  await tick()
  assert.equal(calls.length, before + 1)
})

test('different canonical queries do not share the same in-flight read', async () => {
  const gates = new Map()
  const gateFor = sort => {
    if (!gates.has(sort)) gates.set(sort, deferred())
    return gates.get(sort)
  }
  const {calls, mount, host, tick} = setup(call => {
    const input = call.payload.input
    if (call.payload.method === 'resolve') return {kind: 'unavailable'}
    if (call.payload.method !== 'browse') return 'ref1'
    if (input.entries) return gateFor(input.sort).promise.then(() => page(input))
    return page(input)
  })
  mount(extension())
  const source = host('demo.music')
  const rank = source.open({directory: 'music', sort: 'rank'})
  const latest = source.open({directory: 'music', sort: 'latest'})
  const rankOrder = await rank.freeze(await rank.refresh(), ids[2], new AbortController().signal)
  const latestOrder = await latest.freeze(await latest.refresh(), ids[2], new AbortController().signal)
  const before = calls.length
  const rankCancel = new AbortController()
  const latestCancel = new AbortController()
  const rankRead = rank.entries(rankOrder, [ids[2]], rankCancel.signal)
  const latestRead = latest.entries(latestOrder, [ids[2]], latestCancel.signal)
  assert.equal(calls.length, before + 2)
  const rankCall = calls.find(call => call.payload.input.entries && call.payload.input.sort === 'rank')
  const latestCall = calls.find(call => call.payload.input.entries && call.payload.input.sort === 'latest')
  assert.notEqual(rankCall.context.signal, latestCall.context.signal)
  rankCancel.abort()
  await assert.rejects(rankRead, {code: 'cancelled'})
  assert.equal(rankCall.context.signal.aborted, true)
  assert.equal(latestCall.context.signal.aborted, false)
  gateFor('latest').resolve()
  assert.deepEqual(await latestRead, [rows[2]])
  gateFor('rank').resolve()
  await tick()
  assert.equal(calls.length, before + 2)
})

test('account clearing aborts in-flight shared reads immediately and isolates old handles', async () => {
  const gate = deferred()
  const {registry, calls, mount, host, switchAccount, tick} = setup(call => {
    if (call.payload.input.entries) return gate.promise.then(() => page(call.payload.input))
    return call.payload.method === 'resolve' ? {kind: 'unavailable'} : page(call.payload.input)
  })
  mount(extension())
  const source = host('demo.music')
  const {list, order} = await openList(source)
  const before = calls.length
  const pending = list.entries(order, [ids[2]], new AbortController().signal)
  assert.equal(calls.length, before + 1)
  const call = calls.at(-1)
  assert.equal(call.context.signal.aborted, false)
  // host.ts clearSessions() calls contentProviders.clear() on account-changing.
  switchAccount()
  registry.clear()
  await assert.rejects(pending, {code: 'stale_context'})
  assert.equal(call.context.signal.aborted, true)
  assert.equal(source.signal.aborted, true)
  assert.throws(() => list.current, {code: 'stale_context'})
  assert.throws(() => host('demo.music'), {code: 'permission_denied'})
  gate.resolve()
  await tick()
  assert.equal(calls.length, before + 1)
})

test('concurrent continuous tail reads advance the adapter once and stale refreshes never commit', async () => {
  const ownerController = new AbortController()
  const owner = {plugin: 'demo.music', digest: 'a'.repeat(64), signal: ownerController.signal, bindings: {get: () => undefined}}
  const pageSeries = Symbol('original')
  const snapshot = (ordered, next) => ({
    pageSeries,
    owner: 'source',
    query: 'query',
    revision: 'v1',
    ids: ordered,
    items: new Map(ordered.map(id => [id, rows[ids.indexOf(id)]])),
    ...(next && {next}),
    continuous: true,
    reread: false
  })
  let state = snapshot([ids[0], ids[1]], '2')
  const gate = deferred()
  const next = snapshot([ids[0], ids[1], ids[2], ids[3]], '4')
  const directory = {
    query: {directory: 'music', limit: 2},
    get current() {
      return state
    },
    async more() {
      await gate.promise
      state = next
      return next
    }
  }
  const prepared = await prepareSource(owner, directory, state, ids[0], new AbortController().signal, async () => undefined)
  assert.equal(prepared.adapter.origin.orderDigest, digestOf([ids[0], ids[1]]))
  const first = prepared.adapter.more(new AbortController().signal)
  const second = prepared.adapter.more(new AbortController().signal)
  gate.resolve()
  const [left, right] = await Promise.all([first, second])
  assert.deepEqual(
    [left.length, right.length].sort((a, b) => a - b),
    [0, 2]
  )
  const added = [...left, ...right]
  assert.deepEqual(added.map(item => item.sourceEntryId).sort(), [ids[2], ids[3]].sort())
  assert.equal(prepared.adapter.origin.orderDigest, digestOf([ids[0], ids[1], ids[2], ids[3]]))
  // A refresh with the same listRevision advances directory.current while more is
  // waiting; the old tail must not mutate the adapter or append to the new page.
  const staleGate = deferred()
  const olderNext = snapshot([ids[0], ids[1], ids[2], ids[3], ids[4], ids[5]], '6')
  const refreshed = {...snapshot([ids[0], ids[1], ids[4], ids[5]], '6'), pageSeries: Symbol('refreshed')}
  directory.more = async () => {
    await staleGate.promise
    return olderNext
  }
  const updatedOrigin = prepared.adapter.origin
  const pending = prepared.adapter.more(new AbortController().signal)
  state = refreshed
  staleGate.resolve()
  await assert.rejects(pending, {code: 'stale_context'})
  assert.equal(prepared.adapter.origin.orderDigest, updatedOrigin.orderDigest)
  assert.equal(state, refreshed)
})

test('sourceQueue occurrences follow the fixed R07 pending-order and manual-binding samples', async () => {
  const {mount, host} = setup(call => {
    const input = call.payload.input
    if (call.payload.method === 'browse' && !input.entries) return {...page(input), items: rows}
    return defaultResponse(call)
  })
  mount(extension())
  const source = host('demo.music')
  const {list, first} = await openList(source)
  const owner = {plugin: source.plugin, digest: source.digest, signal: source.signal, bindings: source.bindings}
  const manual = {kind: 'source', source: {provider: 'bilibili', videoId: 'BV1234567890'}}
  source.bindings.set(first, ids[1], manual)
  const nextId = pendingEntriesOrderSample.input.nextId
  const prepared = await prepareSource(owner, list, first, ids[1], new AbortController().signal, async () => undefined, nextId)
  assert.equal(prepared.adapter.resolutionOwner, 'plugin')
  assert.equal(prepared.adapter.origin.plugin, 'demo.music')
  assert.equal(isBuiltInResolution(prepared.queue, prepared.queue.entries[0], prepared.adapter), false)
  assert.equal(isBuiltInResolution(prepared.queue, prepared.queue.entries[0], {...prepared.adapter, resolutionOwner: 'builtin'}), true)
  assert.equal(prepared.id, 'pending-1')
  assert.deepEqual(
    prepared.queue.entries.map(entry => entry.sourceEntryId),
    ids
  )
  assert.deepEqual(
    prepared.queue.entries.map(entry => entry.queueEntryId),
    ids.map((_, index) => `pending-${index + 2}`)
  )
  assert.equal(prepared.queue.current, prepared.queue.entries[1].queueEntryId)
  for (const entry of prepared.queue.entries) {
    assert.equal(entry.status, pendingEntriesOrderSample.expected.statuses[1])
    assert.equal(entry.bindingVersion, 0)
    assert.equal(entry.sourceId, prepared.id)
    assert.equal(entry.track, undefined)
    assert.equal(entry.content.title, rows[ids.indexOf(entry.sourceEntryId)].title)
  }
  assert.equal(prepared.queue.entries[0].manual, undefined)
  assert.deepEqual(prepared.queue.entries[0].content.playback, {kind: 'resolve', resolver: 'find'})
  assert.equal(prepared.queue.entries[1].manual, true)
  assert.deepEqual(prepared.queue.entries[1].content.playback, manual)
  assert.equal(prepared.queue.entries[7].manual, undefined)
  assert.equal(prepared.queue.sources[prepared.id].orderDigest, digestOf(ids))
  const rebuilt = buildListPlayback({
    entries: prepared.queue.entries.map(entry => ({sourceEntryId: entry.sourceEntryId, queueEntryId: entry.queueEntryId, content: entry.content, sourceId: entry.sourceId, bindingVersion: entry.bindingVersion, status: entry.status, manual: entry.manual})),
    selection: {kind: 'sourceEntry', sourceEntryId: ids[1]},
    origins: prepared.queue.sources,
    nextId: createSeqId('rebuild')
  })
  assert.ok(rebuilt)
  assert.deepEqual(
    rebuilt.queue.entries.map(entry => entry.queueEntryId),
    prepared.queue.entries.map(entry => entry.queueEntryId)
  )
  assert.equal(rebuilt.selectedEntryId, prepared.queue.entries[1].queueEntryId)
  assert.equal(rebuilt.queue.current, prepared.queue.entries[1].queueEntryId)
  assert.equal(pendingEntriesOrderSample.expected.statuses[1], 'pending')
  assert.deepEqual(
    rebuilt.queue.entries.map(entry => entry.status),
    ids.map(() => pendingEntriesOrderSample.expected.statuses[1])
  )
  assert.equal(rebuilt.queue.entries[1].manual, true)
  assert.equal(rebuilt.queue.entries[0].manual, undefined)
})

test('R07 fixed shared samples stay compatible with plugin adapter occurrences', () => {
  const samples = [duplicateSelectionAndManualRebindSample, hiddenPartCheckpointSample, replaceQueueOnlySample, manualBindingPreservedSample, pendingEntriesOrderSample]
  for (const sample of samples) {
    const built = buildListPlayback(sample.input)
    assert.ok(built)
    if (sample.expected.queueEntryIds) {
      assert.deepEqual(
        built.queue.entries.map(entry => entry.queueEntryId),
        sample.expected.queueEntryIds
      )
    }
    for (const entry of built.queue.entries) {
      assert.equal(typeof entry.queueEntryId, 'string')
      assert.equal(typeof entry.sourceEntryId, 'string')
      assert.equal(typeof entry.bindingVersion, 'number')
      assert.ok(entry.content === undefined || typeof entry.content.sourceEntryId === 'string')
      assert.ok(entry.track === undefined || typeof entry.track.id === 'string')
    }
  }
  const plugin = trackListEntry(duplicateSelectionAndManualRebindSample.tracks.songA, {sourceEntryId: 'plugin-entry', sourceId: 'plugin-source'})
  assert.equal(plugin.sourceId, 'plugin-source')
  assert.equal(pendingEntriesOrderSample.expected.queueEntryIds[0], createSeqId('pending')())
})

test('registry passes an explicit call context and keeps the v1 payload shape', async () => {
  const {calls, mount, host, switchAccount} = setup(call => defaultResponse(call))
  mount(extension())
  const source = host('demo.music')
  const list = source.open({directory: 'music'})
  await list.refresh()
  const call = calls.at(-1)
  assert.deepEqual(Object.keys(call.payload).sort(), ['contract', 'digest', 'id', 'input', 'method', 'version'])
  assert.equal(call.payload.contract, 'bilimusic.content.browse')
  assert.equal(call.payload.method, 'browse')
  assert.equal(call.payload.digest, 'a'.repeat(64))
  assert.equal(call.context.authScope, 'foreground')
  assert.equal(call.context.owner, 'host')
  assert.equal(call.context.accountSession, '1')
  assert.equal(call.context.authVersion, 'a'.repeat(64))
  assert.equal(typeof call.context.requestId, 'string')
  assert.ok(call.context.requestId.length > 0)
  assert.ok(call.context.deadlineMs > Date.now())
  assert.equal(call.context.signal instanceof AbortSignal, true)
  assert.equal(call.context.signal.aborted, false)
  switchAccount()
  mount(extension())
  const fresh = host('demo.music').open({directory: 'music'})
  await fresh.refresh()
  assert.equal(calls.at(-1).context.accountSession, '2')
  assert.throws(() => source.open({directory: 'music'}), {code: 'stale_context'})
})

test('registry enforces the foreground auth scope and forwards matching explicit contexts', async () => {
  const {calls, mount, host} = setup(call => defaultResponse(call))
  mount(extension())
  const source = host('demo.music')
  const {list, first} = await openList(source)
  const before = calls.length
  await assert.rejects(
    list.metadata(first, rows[0], 'details', {
      context: createCallContext({
        authScope: 'queueResolution',
        owner: 'queue',
        accountSession: 'queue-session',
        authVersion: 'q'.repeat(64)
      })
    }),
    {code: 'permission_denied'}
  )
  await assert.rejects(
    list.metadata(first, rows[0], 'details', {
      context: createCallContext({authScope: 'foreground', owner: 'host', accountSession: 'other', authVersion: 'a'.repeat(64)})
    }),
    {code: 'stale_context'}
  )
  await assert.rejects(
    list.metadata(first, rows[0], 'details', {
      context: createCallContext({authScope: 'foreground', owner: 'host', accountSession: '1', authVersion: 'b'.repeat(64)})
    }),
    {code: 'stale_context'}
  )
  assert.equal(calls.length, before)
  const explicit = createCallContext({
    authScope: 'foreground',
    owner: 'host',
    accountSession: '1',
    authVersion: 'a'.repeat(64),
    budgetMs: 6000
  })
  assert.equal(await list.metadata(first, rows[0], 'details', {context: explicit}), 'ref1')
  assert.equal(calls.length, before + 1)
  const call = calls.at(-1)
  assert.equal(call.payload.method, 'details')
  assert.equal(call.context.authScope, 'foreground')
  assert.equal(call.context.owner, 'host')
  assert.equal(call.context.accountSession, '1')
  assert.equal(call.context.authVersion, 'a'.repeat(64))
  assert.equal(call.context.traceId, explicit.requestId)
})

test('registry dispatch through the host invoker cancels the backend after the last consumer leaves', async () => {
  const invokes = []
  const gates = new Map()
  const invokeFn = async (command, args) => {
    invokes.push({command, args})
    if (command === 'extension_cancel') return null
    if (args.payload.method === 'details') {
      const gate = deferred()
      gates.set(args.callContext.requestId, gate)
      return gate.promise
    }
    return defaultResponse({payload: args.payload})
  }
  const invoker = createExtensionInvoker(invokeFn)
  const registry = createContentRegistry(
    (plugin, kind, payload, context) => invoker(plugin, kind, payload, undefined, context),
    () => 1
  )
  registry.reconcile([extension()])
  const {list, first} = await openList(registry.forPlugin('demo.music'))
  const a = new AbortController()
  const b = new AbortController()
  const left = list.metadata(first, rows[0], 'details', a.signal)
  const right = list.metadata(first, rows[0], 'details', b.signal)
  const dispatch = invokes.find(entry => entry.command === 'extension_dispatch' && entry.args.payload.method === 'details')
  assert.ok(dispatch)
  assert.deepEqual(Object.keys(dispatch.args.payload).sort(), ['contract', 'digest', 'id', 'input', 'method', 'version'])
  assert.equal(dispatch.args.kind, 'extension')
  assert.equal(dispatch.args.pluginId, 'demo.music')
  assert.equal(dispatch.args.callContext.scope, 'foreground')
  assert.equal(typeof dispatch.args.callContext.requestId, 'string')
  assert.ok(dispatch.args.callContext.remainingMs > 0)
  assert.equal('signal' in dispatch.args.callContext, false)
  assert.equal('deadlineMs' in dispatch.args.callContext, false)
  assert.equal('accountSession' in dispatch.args.callContext, false)
  a.abort()
  await assert.rejects(left, {code: 'cancelled'})
  assert.equal(
    invokes.some(entry => entry.command === 'extension_cancel'),
    false
  )
  b.abort()
  await assert.rejects(right, {code: 'cancelled'})
  const cancels = invokes.filter(entry => entry.command === 'extension_cancel')
  assert.equal(cancels.length, 1)
  assert.deepEqual(cancels[0].args, {requestId: dispatch.args.callContext.requestId})
  assert.equal(gates.has(dispatch.args.callContext.requestId), true)
})

test('cache hits and eviction retain no idle source listeners and an evicted queue still observes revocation', async () => {
  const gate = deferred()
  const {mount, host, calls} = setup(call => (call.payload.method === 'resolve' ? gate.promise : defaultResponse(call)))
  mount(extension())
  const source = host('demo.music')
  const {list, first} = await openList(source)
  const signal = new AbortController().signal
  const {adapter} = await prepareSource(source, list, first, ids[0], signal, async () => undefined)
  for (let i = 0; i < 100; i++) assert.equal(source.open({directory: 'music'}), list)
  assert.equal(getEventListeners(source.signal, 'abort').length, 0)
  for (let i = 0; i < 50; i++) source.open({directory: 'other-' + i})
  assert.equal(source.directories.size, 24)
  assert.equal(source.directories.has(list.key), false)
  assert.equal(getEventListeners(source.signal, 'abort').length, 0)
  assert.deepEqual(await adapter.details([ids[3]], signal), [rows[3]])
  const pending = adapter.resolve(rows[0], signal)
  const dispatch = calls.at(-1)
  assert.equal(dispatch.payload.method, 'resolve')
  mount()
  await assert.rejects(pending, {code: 'stale_context'})
  assert.equal(dispatch.context.signal.aborted, true)
  assert.equal(getEventListeners(source.signal, 'abort').length, 0)
  gate.resolve({kind: 'unavailable'})
})

test('refreshing an identical list still rejects a late queue read', async () => {
  const gate = deferred()
  const {mount, host} = setup(call => (call.payload.input.entries ? gate.promise.then(() => defaultResponse(call)) : defaultResponse(call)))
  mount(extension())
  const source = host('demo.music')
  const {list, first} = await openList(source)
  const signal = new AbortController().signal
  const {adapter} = await prepareSource(source, list, first, ids[0], signal, async () => undefined)
  const pending = adapter.details([ids[3]], signal)
  const fresh = await list.refresh()
  assert.equal(first.revision, fresh.revision)
  assert.deepEqual(first.ids, fresh.ids)
  gate.resolve()
  await assert.rejects(pending, {code: 'stale_context'})
})
