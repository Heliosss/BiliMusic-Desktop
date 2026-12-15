import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {build} from 'esbuild'
import {PluginError} from '../packages/plugin-sdk/contract.mjs'
import {entries} from './fixtures/ui-plugin/content.mjs'

const {outputFiles} = await build({
  stdin: {contents: "export * from './callContext'; export * from './inflightQueries'; export * from './content'; export * from './hostDispatch'", resolveDir: 'src/features/plugins'},
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false
})
const {createCallContext, deriveCallContext, InflightQueryPool, ContentBindings, ContentDirectory, createExtensionInvoker} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const baseRows = entries(12).map(({sourceEntryId, title, artist, artwork}) => ({
  sourceEntryId,
  title,
  artists: [artist],
  ...(artwork ? {artwork} : {}),
  playback: {kind: 'resolve', resolver: 'find'}
}))
const baseIds = baseRows.map(row => row.sourceEntryId)

function makeRow(sourceEntryId) {
  return {sourceEntryId, title: `Title ${sourceEntryId}`}
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((_resolve, _reject) => {
    resolve = _resolve
    reject = _reject
  })
  return {promise, resolve, reject}
}

const flush = () => new Promise(resolve => setImmediate(resolve))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function browsePage(state, input) {
  const rows = state.rows
  const total = rows.length
  const limit = input.limit ?? 200
  if (input.entries) {
    const lookup = new Map(rows.map(row => [row.sourceEntryId, row]))
    return {
      directory: input.directory,
      listRevision: state.revision,
      reread: true,
      total,
      items: input.entries.map(id => lookup.get(id)).filter(Boolean)
    }
  }
  if (state.mode === 'indexed') {
    state.digest ??= createHash('sha256')
      .update(JSON.stringify(rows.map(row => row.sourceEntryId)))
      .digest('hex')
    const allIds = rows.map(row => row.sourceEntryId)
    if (input.orderOffset !== undefined) {
      const offset = input.orderOffset
      return {
        directory: input.directory,
        listRevision: state.revision,
        reread: true,
        total,
        items: [],
        order: {offset, ids: allIds.slice(offset, offset + 200), digest: state.digest}
      }
    }
    return {
      directory: input.directory,
      listRevision: state.revision,
      reread: true,
      total,
      items: rows.slice(0, limit),
      order: {offset: 0, ids: allIds.slice(0, 200), digest: state.digest}
    }
  }
  const offset = input.cursor === undefined ? 0 : Number(input.cursor.slice(1))
  const items = rows.slice(offset, offset + limit)
  const nextOffset = offset + items.length
  return {
    directory: input.directory,
    listRevision: state.revision,
    reread: false,
    total,
    items,
    ...(nextOffset < total ? {next: `c${nextOffset}`} : {})
  }
}

function createSource(rows = baseRows, options = {}) {
  const state = {
    rows,
    mode: options.mode ?? 'cursor',
    revision: options.revision ?? 'v1',
    calls: [],
    active: true,
    browseImpl: undefined,
    metadataImpl: undefined,
    resolveImpl: undefined
  }
  const source = {
    key: options.key ?? 'fixture',
    ...(options.signal ? {signal: options.signal} : {}),
    ...(options.accountSession !== undefined ? {accountSession: options.accountSession} : {}),
    ...(options.authScope !== undefined ? {authScope: options.authScope} : {}),
    ...(options.authVersion !== undefined ? {authVersion: options.authVersion} : {}),
    ...(options.owner !== undefined ? {owner: options.owner} : {}),
    check() {
      if (!state.active) throw new PluginError('permission_denied', 'revoked')
    },
    async browse(input, signal, context) {
      state.calls.push({method: 'browse', input, signal, context})
      return state.browseImpl ? state.browseImpl(input, signal, context) : browsePage(state, input)
    },
    async metadata(kind, input, signal, context) {
      state.calls.push({method: 'metadata', kind, input, signal, context})
      if (state.metadataImpl) return state.metadataImpl(kind, input, signal, context)
      return kind === 'artwork' ? 'art-ref' : {lines: []}
    },
    async resolve(id, input, signal, context) {
      state.calls.push({method: 'resolve', id, input, signal, context})
      if (state.resolveImpl) return state.resolveImpl(id, input, signal, context)
      return {kind: 'unavailable'}
    }
  }
  return {source, state}
}

function pendingMethod(state, method) {
  const pending = []
  state[`${method}Impl`] = (...args) => {
    const item = deferred()
    pending.push({args, ...item})
    return item.promise
  }
  return pending
}

function setup({mode = 'cursor', rows = baseRows, query = {directory: 'music', limit: 2}, pool, sourceOptions = {}, now} = {}) {
  const {source, state} = createSource(rows, {mode, ...sourceOptions})
  const directory = new ContentDirectory(source, query, {pool, ...(now !== undefined ? {now} : {})})
  return {source, state, directory}
}

async function openCursorSnapshot(options = {}) {
  const {source, state, directory} = setup(options)
  const page = await directory.refresh()
  const entry = page.items.get(state.rows[0].sourceEntryId)
  return {source, state, directory, page, entry}
}

async function openIndexedOrder({rows = baseRows.slice(0, 4), query = {directory: 'music', limit: 2}, pool} = {}) {
  const {source, state, directory} = setup({mode: 'indexed', rows, query, pool})
  const page = await directory.refresh()
  const order = await directory.freeze(page, rows[2].sourceEntryId)
  const entry = page.items.get(rows[0].sourceEntryId)
  return {source, state, directory, page, order, entry, rows}
}

function trackedController() {
  const controller = new AbortController()
  const stats = {active: 0, added: 0, removed: 0}
  const listeners = new Map()
  const signal = new Proxy(controller.signal, {
    get(target, prop) {
      if (prop === 'addEventListener') {
        return (type, listener, options) => {
          if (type !== 'abort') return target.addEventListener(type, listener, options)
          if (listeners.has(listener)) return
          const once = typeof options === 'object' ? options?.once === true : options === true
          const wrapped = event => {
            if (once && listeners.get(listener)?.wrapped === wrapped) {
              listeners.delete(listener)
              stats.active--
              stats.removed++
            }
            if (typeof listener === 'function') listener.call(target, event)
            else listener.handleEvent(event)
          }
          listeners.set(listener, {wrapped, once})
          stats.added++
          stats.active++
          target.addEventListener(type, wrapped, options)
        }
      }
      if (prop === 'removeEventListener') {
        return (type, listener) => {
          if (type !== 'abort') return target.removeEventListener(type, listener)
          const entry = listeners.get(listener)
          if (!entry) return
          listeners.delete(listener)
          stats.active--
          stats.removed++
          target.removeEventListener(type, entry.wrapped)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  return {controller, signal, stats}
}

function trackedSetup(options = {}) {
  const sourceTracker = trackedController()
  const {source, state} = createSource(options.rows ?? baseRows, {...options.sourceOptions, mode: options.mode ?? 'cursor', signal: sourceTracker.signal})
  const directory = new ContentDirectory(source, options.query ?? {directory: 'music', limit: 2}, {pool: options.pool})
  return {sourceTracker, source, state, directory}
}

function assertClean(label, pool, directory, consumers, sourceTracker, sourceActive) {
  assert.equal(pool.size, 0, `${label}: pool.size`)
  assert.equal(directory.inFlightCount, 0, `${label}: inFlightCount`)
  for (const [name, tracker] of Object.entries(consumers)) {
    assert.equal(tracker.stats.active, 0, `${label}: ${name} active abort listeners`)
  }
  if (sourceTracker) assert.equal(sourceTracker.stats.active, sourceActive, `${label}: source active abort listeners`)
}

test('InflightQueryPool shares identical in-flight keys and keeps no settled results', async () => {
  const pool = new InflightQueryPool()
  const context = createCallContext()
  let executions = 0
  const run = () => pool.run({key: 'shared', context}, async () => ++executions)
  const [first, second] = await Promise.all([run(), run()])
  assert.equal(first, 1)
  assert.equal(second, 1)
  assert.equal(executions, 1)
  assert.equal(pool.size, 0)
  assert.equal(await run(), 2)
  assert.equal(executions, 2)
})

test('concurrent ensure callers share one browse, snapshot reference and notification', async () => {
  const {directory, state} = setup()
  const pending = pendingMethod(state, 'browse')
  let notifications = 0
  directory.subscribe(() => {
    notifications++
  })
  const p1 = directory.ensure()
  const p2 = directory.ensure()
  assert.equal(pending.length, 1)
  assert.equal(state.calls.filter(call => call.method === 'browse').length, 1)
  assert.equal(directory.inFlightCount, 1)
  pending[0].resolve(browsePage(state, pending[0].args[0]))
  const [first, second] = await Promise.all([p1, p2])
  assert.equal(first, second)
  assert.equal(directory.current, first)
  assert.deepEqual(first.ids, ['item-1', 'item-2'])
  assert.equal(notifications, 1)
  assert.equal(directory.inFlightCount, 0)
})

test('concurrent metadata callers share one provider read without result caching', async () => {
  const {directory, state, page, entry} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'metadata')
  const p1 = directory.metadata(page, entry, 'artwork')
  const p2 = directory.metadata(page, entry, 'artwork')
  assert.equal(pending.length, 1)
  assert.equal(state.calls.filter(call => call.method === 'metadata').length, 1)
  pending[0].resolve('art-ref')
  const [first, second] = await Promise.all([p1, p2])
  assert.equal(first, 'art-ref')
  assert.equal(second, 'art-ref')
  const p3 = directory.metadata(page, entry, 'artwork')
  assert.equal(pending.length, 2)
  pending[1].resolve('art-ref-2')
  assert.equal(await p3, 'art-ref-2')
  assert.equal(state.calls.filter(call => call.method === 'metadata').length, 2)
})

test('concurrent resolve callers share one provider read without result caching', async () => {
  const {directory, state, page, entry} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'resolve')
  const p1 = directory.resolve(page, 'find', entry, 'play')
  const p2 = directory.resolve(page, 'find', entry, 'play')
  assert.equal(pending.length, 1)
  const firstResult = {kind: 'unavailable'}
  pending[0].resolve(firstResult)
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1, firstResult)
  assert.equal(r2, firstResult)
  const p3 = directory.resolve(page, 'find', entry, 'play')
  assert.equal(pending.length, 2)
  const secondResult = {kind: 'unavailable'}
  pending[1].resolve(secondResult)
  assert.equal(await p3, secondResult)
  assert.equal(state.calls.filter(call => call.method === 'resolve').length, 2)
})

test('concurrent entries callers share one ordered read without result caching', async () => {
  const {directory, state, order} = await openIndexedOrder()
  const pending = pendingMethod(state, 'browse')
  const ids = [baseIds[2], baseIds[3]]
  const p1 = directory.entries(order, ids)
  const p2 = directory.entries(order, ids)
  assert.equal(pending.length, 1)
  const entriesCalls = () => state.calls.filter(call => call.method === 'browse' && call.input.entries)
  assert.equal(entriesCalls().length, 1)
  pending[0].resolve(browsePage(state, pending[0].args[0]))
  const [first, second] = await Promise.all([p1, p2])
  assert.deepEqual(
    first.map(item => item.sourceEntryId),
    ids
  )
  assert.deepEqual(
    second.map(item => item.sourceEntryId),
    ids
  )
  assert.equal(first[0], second[0])
  const p3 = directory.entries(order, ids)
  assert.equal(pending.length, 2)
  pending[1].resolve(browsePage(state, pending[1].args[0]))
  assert.deepEqual(
    (await p3).map(item => item.sourceEntryId),
    ids
  )
  assert.equal(entriesCalls().length, 2)
})

test('partial cancellation isolates ensure consumers', async () => {
  const {directory, state} = setup()
  const pending = pendingMethod(state, 'browse')
  const first = new AbortController()
  const second = new AbortController()
  const p1 = directory.ensure({signal: first.signal})
  const p2 = directory.ensure({signal: second.signal})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[1]
  first.abort()
  await assert.rejects(p1, {code: 'cancelled'})
  assert.equal(underlying.aborted, false)
  pending[0].resolve(browsePage(state, pending[0].args[0]))
  const snapshot = await p2
  assert.deepEqual(snapshot.ids, ['item-1', 'item-2'])
  assert.equal(underlying.aborted, false)
  assert.equal(directory.current, snapshot)
})

test('partial cancellation isolates metadata consumers', async () => {
  const {directory, state, page, entry} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'metadata')
  const first = new AbortController()
  const second = new AbortController()
  const p1 = directory.metadata(page, entry, 'artwork', {signal: first.signal})
  const p2 = directory.metadata(page, entry, 'artwork', {signal: second.signal})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[2]
  first.abort()
  await assert.rejects(p1, {code: 'cancelled'})
  assert.equal(underlying.aborted, false)
  pending[0].resolve('art-ref')
  assert.equal(await p2, 'art-ref')
  assert.equal(underlying.aborted, false)
})

test('partial cancellation isolates resolve consumers', async () => {
  const {directory, state, page, entry} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'resolve')
  const first = new AbortController()
  const second = new AbortController()
  const p1 = directory.resolve(page, 'find', entry, 'play', {signal: first.signal})
  const p2 = directory.resolve(page, 'find', entry, 'play', {signal: second.signal})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[2]
  first.abort()
  await assert.rejects(p1, {code: 'cancelled'})
  assert.equal(underlying.aborted, false)
  pending[0].resolve({kind: 'unavailable'})
  assert.deepEqual(await p2, {kind: 'unavailable'})
  assert.equal(underlying.aborted, false)
})

test('partial cancellation isolates more consumers', async () => {
  const {directory, state, page} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'browse')
  const first = new AbortController()
  const second = new AbortController()
  const p1 = directory.more(page, {signal: first.signal})
  const p2 = directory.more(page, {signal: second.signal})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[1]
  first.abort()
  await assert.rejects(p1, {code: 'cancelled'})
  assert.equal(underlying.aborted, false)
  pending[0].resolve(browsePage(state, pending[0].args[0]))
  const next = await p2
  assert.deepEqual(next.ids, ['item-1', 'item-2', 'item-3', 'item-4'])
  assert.equal(underlying.aborted, false)
  assert.equal(directory.current, next)
})

test('last consumer cancellation aborts underlying signal immediately', async () => {
  const {directory, state} = setup()
  const pending = pendingMethod(state, 'browse')
  const first = new AbortController()
  const second = new AbortController()
  const p1 = directory.ensure({signal: first.signal})
  const p2 = directory.ensure({signal: second.signal})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[1]
  first.abort()
  await assert.rejects(p1, {code: 'cancelled'})
  assert.equal(underlying.aborted, false)
  second.abort()
  assert.equal(underlying.aborted, true)
  await assert.rejects(p2, {code: 'cancelled'})
  assert.equal(directory.inFlightCount, 0)
})

test('last shared consumer cancellation cancels extension dispatch with matching requestId', async () => {
  const calls = []
  const invoker = createExtensionInvoker((command, args) => {
    calls.push({command, args})
    if (command === 'extension_dispatch') return new Promise(() => {})
    return Promise.resolve()
  })
  const source = {
    key: 'plugin-source',
    check() {},
    browse(input, signal, context) {
      return invoker('demo.music', 'extension', {method: 'browse', input}, undefined, context ?? createCallContext({signal}))
    }
  }
  const directory = new ContentDirectory(source, {directory: 'music', limit: 2})
  const first = new AbortController()
  const second = new AbortController()
  const p1 = directory.ensure({signal: first.signal})
  const p2 = directory.ensure({signal: second.signal})
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'extension_dispatch')
  const requestId = calls[0].args.callContext.requestId
  assert.equal(typeof requestId, 'string')
  first.abort()
  await assert.rejects(p1, {code: 'cancelled'})
  assert.equal(calls.filter(call => call.command === 'extension_cancel').length, 0)
  second.abort()
  await assert.rejects(p2, {code: 'cancelled'})
  const cancels = calls.filter(call => call.command === 'extension_cancel')
  assert.equal(cancels.length, 1)
  assert.deepEqual(cancels[0].args, {requestId})
})

test('extension invoker rejects pre-aborted and pre-expired calls without dispatch', async () => {
  const calls = []
  const invoker = createExtensionInvoker(async (command, args) => {
    calls.push({command, args})
    return 'ok'
  })
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(invoker('demo.music', 'extension', {method: 'browse'}, undefined, createCallContext({signal: aborted.signal})), {code: 'cancelled'})
  const expired = createCallContext({deadlineMs: Date.now() - 1})
  await assert.rejects(invoker('demo.music', 'extension', {method: 'browse'}, undefined, expired), {code: 'timeout'})
  assert.equal(calls.length, 0)
})

test('host dispatch carries wire context and sends extension_cancel on abort', async () => {
  const calls = []
  let pendingDispatch
  const invoker = createExtensionInvoker((command, args) => {
    calls.push({command, args})
    if (command === 'extension_dispatch') {
      pendingDispatch = deferred()
      return pendingDispatch.promise
    }
    return Promise.resolve()
  })
  const controller = new AbortController()
  const context = createCallContext({
    traceId: 'trace-1',
    callerInstance: 'page-1',
    authScope: 'foreground',
    authVersion: 'digest-a',
    accountSession: 'acct-1',
    budgetMs: 1000,
    signal: controller.signal
  })
  const pending = invoker('demo.music', 'extension', {method: 'browse'}, 'caller-7', context)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'extension_dispatch')
  const args = calls[0].args
  assert.equal(args.pluginId, 'demo.music')
  assert.equal(args.kind, 'extension')
  assert.deepEqual(args.payload, {method: 'browse'})
  assert.equal(args.callerRequest, 'caller-7')
  assert.equal(args.callContext.requestId, context.requestId)
  assert.equal(args.callContext.scope, 'foreground')
  assert.equal(args.callContext.traceId, 'trace-1')
  assert.equal(args.callContext.callerInstance, 'page-1')
  assert.equal(args.callContext.authVersion, 'digest-a')
  assert.ok(args.callContext.remainingMs > 0 && args.callContext.remainingMs <= 1000)
  assert.equal('accountSession' in args.callContext, false)
  assert.equal('deadlineMs' in args.callContext, false)
  assert.equal('signal' in args.callContext, false)
  controller.abort()
  await assert.rejects(pending, {code: 'cancelled'})
  assert.equal(calls.length, 2)
  assert.equal(calls[1].command, 'extension_cancel')
  assert.deepEqual(calls[1].args, {requestId: context.requestId})
  pendingDispatch.resolve('late')
  await flush()
  assert.equal(calls.length, 2)
})

test('extension invoker removes abort listeners after settle, rejection and synchronous failure', async () => {
  const {controller, signal, stats} = trackedController()
  let mode = 'resolve'
  const invoker = createExtensionInvoker(() => {
    if (mode === 'throw') throw new Error('sync')
    if (mode === 'reject') return Promise.reject(new Error('boom'))
    return Promise.resolve('ok')
  })
  const context = createCallContext({signal})
  assert.equal(await invoker('demo.music', 'extension', {}, undefined, context), 'ok')
  assert.equal(stats.active, 0)
  mode = 'reject'
  await assert.rejects(invoker('demo.music', 'extension', {}, undefined, context), /boom/)
  assert.equal(stats.active, 0)
  mode = 'throw'
  await assert.rejects(invoker('demo.music', 'extension', {}, undefined, context), /sync/)
  assert.equal(stats.active, 0)
  let pendingDispatch
  const cancels = []
  const abortInvoker = createExtensionInvoker((command, args) => {
    if (command === 'extension_dispatch') {
      pendingDispatch = deferred()
      return pendingDispatch.promise
    }
    cancels.push(args)
    return Promise.resolve()
  })
  const pending = abortInvoker('demo.music', 'extension', {}, undefined, context)
  assert.equal(stats.active, 1)
  controller.abort()
  await assert.rejects(pending, {code: 'cancelled'})
  assert.equal(stats.active, 0)
  assert.equal(cancels.length, 1)
  pendingDispatch.resolve('late')
  await flush()
  assert.equal(stats.active, 0)
})

test('shared pool isolates source key, account session, auth scope and auth version', async () => {
  const pool = new InflightQueryPool()
  const query = {directory: 'music', limit: 2}
  const sourceA = setup({query, pool, sourceOptions: {key: 'source-a'}})
  const sourceB = setup({query, pool, sourceOptions: {key: 'source-b'}})
  const pageA = await sourceA.directory.refresh()
  const pageB = await sourceB.directory.refresh()
  sourceA.state.calls.length = 0
  sourceB.state.calls.length = 0
  const pendingA = pendingMethod(sourceA.state, 'resolve')
  const pendingB = pendingMethod(sourceB.state, 'resolve')
  const pA = sourceA.directory.resolve(pageA, 'find', pageA.items.get('item-1'), 'play')
  const pB = sourceB.directory.resolve(pageB, 'find', pageB.items.get('item-1'), 'play')
  assert.equal(pendingA.length, 1)
  assert.equal(pendingB.length, 1)
  pendingA[0].resolve({kind: 'unavailable'})
  pendingB[0].resolve({kind: 'unavailable'})
  await Promise.all([pA, pB])
  assert.equal(sourceA.state.calls.filter(call => call.method === 'resolve').length, 1)
  assert.equal(sourceB.state.calls.filter(call => call.method === 'resolve').length, 1)
  const partitions = [
    ['accountSession', {accountSession: 'acct-1'}, {accountSession: 'acct-2'}],
    ['authScope', {authScope: 'foreground'}, {authScope: 'queueResolution'}],
    ['authVersion', {authVersion: 'digest-a'}, {authVersion: 'digest-b'}]
  ]
  for (const [name, left, right] of partitions) {
    const leftDir = setup({query, pool, sourceOptions: {key: `shared-${name}`, ...left}})
    const rightDir = setup({query, pool, sourceOptions: {key: `shared-${name}`, ...right}})
    const page1 = await leftDir.directory.refresh()
    const page2 = await rightDir.directory.refresh()
    leftDir.state.calls.length = 0
    rightDir.state.calls.length = 0
    const pending1 = pendingMethod(leftDir.state, 'resolve')
    const pending2 = pendingMethod(rightDir.state, 'resolve')
    const p1 = leftDir.directory.resolve(page1, 'find', page1.items.get('item-1'), 'play', {context: createCallContext(left)})
    const p2 = rightDir.directory.resolve(page2, 'find', page2.items.get('item-1'), 'play', {context: createCallContext(right)})
    assert.equal(pending1.length, 1, name)
    assert.equal(pending2.length, 1, name)
    pending1[0].resolve({kind: 'unavailable'})
    pending2[0].resolve({kind: 'unavailable'})
    await Promise.all([p1, p2])
    assert.equal(leftDir.state.calls.filter(call => call.method === 'resolve').length, 1, name)
    assert.equal(rightDir.state.calls.filter(call => call.method === 'resolve').length, 1, name)
  }
})

test('entries reads are keyed by ordered entry ids', async () => {
  const {directory, state, order} = await openIndexedOrder()
  const pending = pendingMethod(state, 'browse')
  const p1 = directory.entries(order, [baseIds[2], baseIds[3]])
  const p2 = directory.entries(order, [baseIds[3], baseIds[2]])
  assert.equal(pending.length, 2)
  for (const item of pending) item.resolve(browsePage(state, item.args[0]))
  const [first, second] = await Promise.all([p1, p2])
  assert.deepEqual(
    first.map(item => item.sourceEntryId),
    [baseIds[2], baseIds[3]]
  )
  assert.deepEqual(
    second.map(item => item.sourceEntryId),
    [baseIds[3], baseIds[2]]
  )
})

test('resolve reads are keyed by purpose', async () => {
  const {directory, state, page, entry} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'resolve')
  const calls = ['play', 'prefetch', 'manual'].map(purpose => directory.resolve(page, 'find', entry, purpose))
  assert.equal(pending.length, 3)
  for (const item of pending) item.resolve({kind: 'unavailable'})
  await Promise.all(calls)
  assert.deepEqual(
    state.calls.filter(call => call.method === 'resolve').map(call => call.input.purpose),
    ['play', 'prefetch', 'manual']
  )
})

test('metadata reads are keyed by kind', async () => {
  const {directory, state, page, entry} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'metadata')
  const artwork = directory.metadata(page, entry, 'artwork')
  const lyrics = directory.metadata(page, entry, 'lyrics')
  assert.equal(pending.length, 2)
  for (const item of pending) item.resolve(item.args[0] === 'artwork' ? 'art-ref' : {lines: []})
  const [art, lyr] = await Promise.all([artwork, lyrics])
  assert.equal(art, 'art-ref')
  assert.deepEqual(lyr, {lines: []})
  assert.deepEqual(
    state.calls.filter(call => call.method === 'metadata').map(call => call.kind),
    ['artwork', 'lyrics']
  )
})

test('directory query canonicalizes filter order and isolates differing queries', async () => {
  const pool = new InflightQueryPool()
  const {source, state} = createSource(baseRows.slice(0, 4), {mode: 'cursor', key: 'query-source'})
  const base = {
    directory: 'music',
    sort: 'rank',
    filters: [
      {key: 'b', value: '2'},
      {key: 'a', value: '1'}
    ],
    limit: 2
  }
  const reordered = {
    directory: 'music',
    sort: 'rank',
    filters: [
      {key: 'a', value: '1'},
      {key: 'b', value: '2'}
    ],
    limit: 2
  }
  const first = new ContentDirectory(source, base, {pool})
  const second = new ContentDirectory(source, reordered, {pool})
  assert.equal(first.key, second.key)
  assert.deepEqual(first.query.filters, [
    {key: 'a', value: '1'},
    {key: 'b', value: '2'}
  ])
  assert.deepEqual(second.query.filters, [
    {key: 'a', value: '1'},
    {key: 'b', value: '2'}
  ])
  assert.notEqual(new ContentDirectory(source, {...base, sort: 'name'}, {pool}).key, first.key)
  assert.notEqual(
    new ContentDirectory(
      source,
      {
        ...base,
        filters: [
          {key: 'a', value: '2'},
          {key: 'b', value: '2'}
        ]
      },
      {pool}
    ).key,
    first.key
  )
  assert.notEqual(new ContentDirectory(source, {...base, limit: 3}, {pool}).key, first.key)
  const page = await first.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const p1 = first.resolve(page, 'find', entry, 'play')
  const p2 = second.resolve(page, 'find', entry, 'play')
  assert.equal(pending.length, 1)
  pending[0].resolve({kind: 'unavailable'})
  await Promise.all([p1, p2])
  const other = new ContentDirectory(source, {...base, sort: 'name'}, {pool})
  const otherPage = await other.refresh()
  const otherPending = pendingMethod(state, 'resolve')
  const p3 = first.resolve(page, 'find', entry, 'play')
  const p4 = other.resolve(otherPage, 'find', otherPage.items.get('item-1'), 'play')
  assert.equal(otherPending.length, 2)
  otherPending[0].resolve({kind: 'unavailable'})
  otherPending[1].resolve({kind: 'unavailable'})
  await Promise.all([p3, p4])
  assert.equal(state.calls.filter(call => call.method === 'resolve').length, 3)
})

test('concurrent cursor more callers append one page once', async () => {
  const {directory, state, page} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'browse')
  let notifications = 0
  directory.subscribe(() => {
    notifications++
  })
  const p1 = directory.more(page)
  const p2 = directory.more(page)
  assert.equal(pending.length, 1)
  pending[0].resolve(browsePage(state, pending[0].args[0]))
  const [first, second] = await Promise.all([p1, p2])
  assert.equal(first, second)
  assert.equal(directory.current, first)
  assert.deepEqual(first.ids, ['item-1', 'item-2', 'item-3', 'item-4'])
  assert.equal(new Set(first.ids).size, first.ids.length)
  assert.equal(notifications, 1)
  assert.equal(state.calls.filter(call => call.method === 'browse').length, 2)
})

test('concurrent indexed more callers share order chunk and entries reads and append once', async () => {
  const rows = baseRows.slice(0, 4)
  const {directory, state} = setup({mode: 'indexed', rows, query: {directory: 'music', limit: 2}})
  const page = await directory.refresh()
  assert.deepEqual(page.ids, ['item-1', 'item-2'])
  let orderInput
  let entriesInput
  let orderPending
  let entriesPending
  state.browseImpl = input => {
    if (input.orderOffset !== undefined) {
      orderInput = input
      orderPending = deferred()
      return orderPending.promise
    }
    if (input.entries) {
      entriesInput = input
      entriesPending = deferred()
      return entriesPending.promise
    }
    throw new Error('unexpected browse')
  }
  let notifications = 0
  directory.subscribe(() => {
    notifications++
  })
  const p1 = directory.more(page)
  const p2 = directory.more(page)
  assert.ok(orderPending)
  assert.equal(entriesPending, undefined)
  assert.equal(state.calls.filter(call => call.method === 'browse' && call.input.orderOffset !== undefined).length, 1)
  orderPending.resolve(browsePage(state, orderInput))
  await flush()
  assert.ok(entriesPending)
  assert.equal(state.calls.filter(call => call.method === 'browse' && call.input.entries).length, 1)
  entriesPending.resolve(browsePage(state, entriesInput))
  const [first, second] = await Promise.all([p1, p2])
  assert.equal(first, second)
  assert.equal(directory.current, first)
  assert.deepEqual(first.ids, ['item-1', 'item-2', 'item-3', 'item-4'])
  assert.equal(new Set(first.ids).size, first.ids.length)
  assert.equal(notifications, 1)
  assert.equal(state.calls.filter(call => call.method === 'browse' && call.input.orderOffset !== undefined).length, 1)
  assert.equal(state.calls.filter(call => call.method === 'browse' && call.input.entries).length, 1)
})

test('concurrent more callers on revision change trigger one recovery refresh', async () => {
  const rows = baseRows.slice(0, 4)
  const {directory, state} = setup({mode: 'cursor', rows, query: {directory: 'music', limit: 2}})
  const first = await directory.refresh()
  assert.equal(first.revision, 'v1')
  state.revision = 'v2'
  const p1 = directory.more(first)
  const p2 = directory.more(first)
  const settled = await Promise.allSettled([p1, p2])
  assert.equal(settled[0].status, 'rejected')
  assert.equal(settled[0].reason.code, 'stale_context')
  assert.equal(settled[1].status, 'rejected')
  assert.equal(settled[1].reason.code, 'stale_context')
  assert.equal(directory.current.revision, 'v2')
  assert.equal(first.revision, 'v1')
  assert.equal(state.calls.filter(call => call.method === 'browse').length, 3)
  assert.equal(state.calls.filter(call => call.method === 'browse' && call.input.listRevision === 'v1' && call.input.cursor !== undefined).length, 1)
  assert.equal(state.calls.filter(call => call.method === 'browse' && call.input.listRevision === undefined && call.input.cursor === undefined).length, 2)
})

test('active refresh invalidates old more and late identical-revision results cannot pollute new snapshot', async () => {
  const rows = ['e0', 'e1', 'e2', 'e3', 'e10', 'e11'].map(id => makeRow(id))
  const byId = new Map(rows.map(row => [row.sourceEntryId, row]))
  const {source, state} = createSource(rows, {mode: 'cursor'})
  const directory = new ContentDirectory(source, {directory: 'music', limit: 2})
  const oldMoreDeferred = deferred()
  let calls = 0
  state.browseImpl = input => {
    calls++
    if (calls === 1) {
      return {directory: 'music', listRevision: 'v1', reread: false, total: 4, items: [byId.get('e0'), byId.get('e1')], next: 'c1'}
    }
    if (calls === 2) {
      assert.equal(input.cursor, 'c1')
      assert.equal(input.listRevision, 'v1')
      return oldMoreDeferred.promise
    }
    if (calls === 3) {
      return {directory: 'music', listRevision: 'v1', reread: false, total: 4, items: [byId.get('e10'), byId.get('e11')], next: 'c1-new'}
    }
    throw new Error(`unexpected browse call ${calls}`)
  }
  let notifications = 0
  directory.subscribe(() => {
    notifications++
  })
  const first = await directory.refresh()
  assert.equal(first.revision, 'v1')
  assert.deepEqual(first.ids, ['e0', 'e1'])
  assert.equal(first.next, 'c1')
  assert.equal(notifications, 1)
  const oldMore = directory.more(first)
  const oldRejection = assert.rejects(oldMore, {code: 'stale_context'})
  assert.equal(calls, 2)
  const refreshed = await directory.refresh()
  assert.equal(calls, 3)
  assert.equal(refreshed.revision, 'v1')
  assert.deepEqual(refreshed.ids, ['e10', 'e11'])
  assert.equal(refreshed.next, 'c1-new')
  assert.equal(notifications, 2)
  await oldRejection
  oldMoreDeferred.resolve({directory: 'music', listRevision: 'v1', reread: false, total: 4, items: [byId.get('e2'), byId.get('e3')]})
  await flush()
  assert.equal(directory.current, refreshed)
  assert.deepEqual(directory.current.ids, ['e10', 'e11'])
  assert.equal(notifications, 2)
  await assert.rejects(directory.more(first), {code: 'stale_context'})
  assert.equal(calls, 3)
  assert.equal(notifications, 2)
})

test('valid empty page and unavailable resolve are normal results', async () => {
  const emptySource = {
    key: 'empty',
    check() {},
    async browse() {
      return {directory: 'music', listRevision: 'v1', reread: true, total: 0, items: []}
    }
  }
  const emptyDirectory = new ContentDirectory(emptySource, {directory: 'music', limit: 2})
  const ensured = await emptyDirectory.ensure()
  assert.deepEqual(ensured.ids, [])
  assert.equal(ensured.total, 0)
  const page = await emptyDirectory.refresh()
  assert.deepEqual(page.ids, [])
  assert.equal(page.total, 0)
  assert.equal(page.reread, true)
  const {directory, page: snapshot, entry} = await openCursorSnapshot()
  assert.deepEqual(await directory.resolve(snapshot, 'find', entry, 'play'), {kind: 'unavailable'})
})

test('entries missing expected id returns stale_context', async () => {
  const {directory, state, order} = await openIndexedOrder()
  const ids = [baseIds[2], baseIds[3]]
  const rowById = new Map(baseRows.map(row => [row.sourceEntryId, row]))
  const wrongPages = [input => ({directory: input.directory, listRevision: state.revision, reread: true, total: 4, items: [rowById.get(ids[0])]}), input => ({directory: input.directory, listRevision: state.revision, reread: true, total: 4, items: [rowById.get(ids[0]), rowById.get(baseIds[0])]})]
  for (const buildPage of wrongPages) {
    state.browseImpl = buildPage
    await assert.rejects(directory.entries(order, ids), {code: 'stale_context'})
  }
})

test('revoking source aborts shared group and blocks late commit and re-request', async () => {
  const controller = new AbortController()
  const {source, state} = createSource(baseRows, {mode: 'cursor', signal: controller.signal})
  const directory = new ContentDirectory(source, {directory: 'music', limit: 2})
  const pending = pendingMethod(state, 'browse')
  let notifications = 0
  directory.subscribe(() => {
    notifications++
  })
  const p1 = directory.ensure()
  const p2 = directory.ensure()
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[1]
  state.active = false
  controller.abort()
  await Promise.all([assert.rejects(p1, {code: 'permission_denied'}), assert.rejects(p2, {code: 'permission_denied'})])
  assert.equal(underlying.aborted, true)
  pending[0].resolve(browsePage(state, pending[0].args[0]))
  await flush()
  assert.equal(notifications, 0)
  assert.equal(directory.inFlightCount, 0)
  assert.throws(() => directory.current, {code: 'permission_denied'})
  await assert.rejects(directory.ensure(), {code: 'permission_denied'})
  await assert.rejects(directory.refresh(), {code: 'permission_denied'})
})

test('closed directory handle rejects current and all operations with stale_context', async () => {
  const {directory, page, order, entry} = await openIndexedOrder()
  directory.close()
  assert.throws(() => directory.current, {code: 'stale_context'})
  await assert.rejects(directory.ensure(), {code: 'stale_context'})
  await assert.rejects(directory.more(page), {code: 'stale_context'})
  await assert.rejects(directory.entries(order, [baseIds[0]]), {code: 'stale_context'})
  await assert.rejects(directory.metadata(page, entry, 'artwork'), {code: 'stale_context'})
  await assert.rejects(directory.resolve(page, 'find', entry, 'play'), {code: 'stale_context'})
})

test('closing page directory does not cancel admitted queue read in shared pool', async () => {
  const pool = new InflightQueryPool()
  const {source, state} = createSource(baseRows.slice(0, 4), {mode: 'cursor'})
  const query = {directory: 'music', limit: 2}
  const pageDir = new ContentDirectory(source, query, {pool})
  const queueDir = new ContentDirectory(source, query, {pool})
  const page = await pageDir.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const pagePromise = pageDir.resolve(page, 'find', entry, 'play')
  const queuePromise = queueDir.resolve(page, 'find', entry, 'play')
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[2]
  const pageRejection = assert.rejects(pagePromise, {code: 'stale_context'})
  pageDir.close()
  await pageRejection
  assert.equal(underlying.aborted, false)
  assert.equal(pool.size, 1)
  pending[0].resolve({kind: 'unavailable'})
  assert.deepEqual(await queuePromise, {kind: 'unavailable'})
  assert.equal(underlying.aborted, false)
  assert.equal(pool.size, 0)
  assert.equal(pageDir.inFlightCount, 0)
  assert.equal(queueDir.inFlightCount, 0)
  queueDir.close()
})

test('late consumer cannot extend underlying timeout budget', async () => {
  const {directory, state, page, entry} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'resolve')
  const started = Date.now()
  const p1 = directory.resolve(page, 'find', entry, 'play', {timeoutMs: 80})
  assert.equal(pending.length, 1)
  const underlyingContext = pending[0].args[3]
  const underlying = pending[0].args[2]
  const deadline = underlyingContext.deadlineMs
  assert.ok(deadline - started >= 75 && deadline - started <= 100, `initial deadline ${deadline - started}`)
  await delay(40)
  const p2 = directory.resolve(page, 'find', entry, 'play', {timeoutMs: 5000})
  assert.equal(pending.length, 1)
  assert.equal(pending[0].args[3].deadlineMs, deadline)
  const settled = await Promise.allSettled([p1, p2])
  const elapsed = Date.now() - started
  assert.equal(settled[0].status, 'rejected')
  assert.equal(settled[0].reason.code, 'timeout')
  assert.equal(settled[1].status, 'rejected')
  assert.equal(settled[1].reason.code, 'timeout')
  assert.equal(underlying.aborted, true)
  assert.ok(elapsed >= 65 && elapsed < 500, `elapsed ${elapsed}`)
  pending[0].resolve({kind: 'unavailable'})
  await flush()
  directory.close()
})

test('tighter late consumer timeout does not abort or hurt earlier consumer', async () => {
  const {directory, state, page, entry} = await openCursorSnapshot()
  const pending = pendingMethod(state, 'resolve')
  const started = Date.now()
  const p1 = directory.resolve(page, 'find', entry, 'play', {timeoutMs: 500})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[2]
  const deadline = pending[0].args[3].deadlineMs
  let p1State = 'pending'
  void p1.then(
    () => {
      p1State = 'resolved'
      return undefined
    },
    () => {
      p1State = 'rejected'
      return undefined
    }
  )
  await delay(10)
  const joinedAt = Date.now()
  const p2 = directory.resolve(page, 'find', entry, 'play', {timeoutMs: 40})
  assert.equal(pending.length, 1)
  assert.equal(pending[0].args[3].deadlineMs, deadline)
  await assert.rejects(p2, {code: 'timeout'})
  const rejectedAt = Date.now()
  assert.equal(underlying.aborted, false)
  assert.ok(rejectedAt - joinedAt >= 25 && rejectedAt - joinedAt < 300, `joined timeout ${rejectedAt - joinedAt}`)
  await flush()
  assert.equal(p1State, 'pending')
  const remaining = Math.max(0, 80 - (Date.now() - started))
  await delay(remaining)
  pending[0].resolve({kind: 'unavailable'})
  assert.deepEqual(await p1, {kind: 'unavailable'})
  assert.equal(underlying.aborted, false)
  directory.close()
})

test('deriveCallContext clamps derived budget to the parent deadline', () => {
  const parent = createCallContext({budgetMs: 80, now: 1000})
  assert.equal(parent.deadlineMs, 1080)
  const child = deriveCallContext(parent, {budgetMs: 999_999, now: 1000})
  assert.equal(child.deadlineMs, 1080)
  assert.ok(child.deadlineMs <= parent.deadlineMs)
  const unbounded = deriveCallContext(parent, {budgetMs: 999_999})
  assert.ok(unbounded.deadlineMs <= parent.deadlineMs)
  const tighter = deriveCallContext(parent, {budgetMs: 20, now: 1000})
  assert.equal(tighter.deadlineMs, 1020)
  const explicit = deriveCallContext(parent, {deadlineMs: 5000, now: 1000})
  assert.equal(explicit.deadlineMs, 1080)
})

test('cleanup: normal completion releases pool entry and abort listeners', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const consumer = trackedController()
  const promise = directory.resolve(page, 'find', entry, 'play', {signal: consumer.signal})
  assert.equal(pool.size, 1)
  assert.equal(directory.inFlightCount, 1)
  assert.equal(consumer.stats.active, 1)
  assert.equal(sourceTracker.stats.active, 2)
  pending[0].resolve({kind: 'unavailable'})
  await promise
  assertClean('normal', pool, directory, {consumer}, sourceTracker, 1)
  directory.close()
  assert.equal(sourceTracker.stats.active, 0)
})

test('cleanup: provider rejection releases pool entry and abort listeners', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const consumer = trackedController()
  const promise = directory.resolve(page, 'find', entry, 'play', {signal: consumer.signal})
  assert.equal(consumer.stats.active, 1)
  pending[0].reject(new Error('provider failed'))
  await assert.rejects(promise, /provider failed/)
  assertClean('rejection', pool, directory, {consumer}, sourceTracker, 1)
  directory.close()
  assert.equal(sourceTracker.stats.active, 0)
})

test('cleanup: partial consumer cancellation releases only cancelled consumer listeners', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const first = trackedController()
  const second = trackedController()
  const p1 = directory.resolve(page, 'find', entry, 'play', {signal: first.signal})
  const p2 = directory.resolve(page, 'find', entry, 'play', {signal: second.signal})
  assert.equal(first.stats.active, 1)
  assert.equal(second.stats.active, 1)
  first.controller.abort()
  await assert.rejects(p1, {code: 'cancelled'})
  assert.equal(first.stats.active, 0)
  assert.equal(second.stats.active, 1)
  assert.equal(pool.size, 1)
  pending[0].resolve({kind: 'unavailable'})
  await p2
  assertClean('partial', pool, directory, {first, second}, sourceTracker, 1)
  directory.close()
  assert.equal(sourceTracker.stats.active, 0)
})

test('cleanup: full consumer cancellation releases pool entry and listeners', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const first = trackedController()
  const second = trackedController()
  const p1 = directory.resolve(page, 'find', entry, 'play', {signal: first.signal})
  const p2 = directory.resolve(page, 'find', entry, 'play', {signal: second.signal})
  const underlying = pending[0].args[2]
  first.controller.abort()
  await assert.rejects(p1, {code: 'cancelled'})
  assert.equal(underlying.aborted, false)
  second.controller.abort()
  await assert.rejects(p2, {code: 'cancelled'})
  assert.equal(underlying.aborted, true)
  assertClean('full', pool, directory, {first, second}, sourceTracker, 1)
  pending[0].resolve({kind: 'unavailable'})
  await flush()
  directory.close()
  assert.equal(sourceTracker.stats.active, 0)
})

test('cleanup: consumer timeout releases its timer and listener without aborting shared read', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const patient = trackedController()
  const impatient = trackedController()
  const p1 = directory.resolve(page, 'find', entry, 'play', {context: createCallContext({budgetMs: 500, signal: patient.signal})})
  const p2 = directory.resolve(page, 'find', entry, 'play', {context: createCallContext({budgetMs: 25, signal: impatient.signal})})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[2]
  await assert.rejects(p2, {code: 'timeout'})
  assert.equal(impatient.stats.active, 0)
  assert.equal(patient.stats.active, 1)
  assert.equal(underlying.aborted, false)
  assert.equal(pool.size, 1)
  pending[0].resolve({kind: 'unavailable'})
  await p1
  assertClean('consumer-timeout', pool, directory, {patient, impatient}, sourceTracker, 1)
  directory.close()
  assert.equal(sourceTracker.stats.active, 0)
})

test('cleanup: group timeout aborts underlying and releases all listeners', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const consumer = trackedController()
  const promise = directory.resolve(page, 'find', entry, 'play', {context: createCallContext({budgetMs: 25, signal: consumer.signal})})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[2]
  await assert.rejects(promise, {code: 'timeout'})
  assert.equal(underlying.aborted, true)
  assertClean('group-timeout', pool, directory, {consumer}, sourceTracker, 1)
  directory.close()
  assert.equal(sourceTracker.stats.active, 0)
  pending[0].resolve({kind: 'unavailable'})
  await flush()
})

test('cleanup: refresh supersession releases aborted refresh listeners', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const pending = pendingMethod(state, 'browse')
  const first = trackedController()
  const second = trackedController()
  const p1 = directory.refresh({signal: first.signal})
  const p1Rejection = assert.rejects(p1, {code: 'cancelled'})
  assert.equal(pending.length, 1)
  assert.equal(first.stats.active, 1)
  const p2 = directory.refresh({signal: second.signal})
  assert.equal(pending.length, 2)
  assert.equal(second.stats.active, 1)
  await p1Rejection
  assert.equal(first.stats.active, 0)
  pending[1].resolve(browsePage(state, pending[1].args[0]))
  await p2
  assert.equal(second.stats.active, 0)
  assertClean('refresh', pool, directory, {first, second}, sourceTracker, 1)
  directory.close()
  assert.equal(sourceTracker.stats.active, 0)
})

test('cleanup: source signal abort releases source and consumer listeners', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const consumer = trackedController()
  const promise = directory.resolve(page, 'find', entry, 'play', {signal: consumer.signal})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[2]
  assert.equal(sourceTracker.stats.active, 2)
  assert.equal(consumer.stats.active, 1)
  state.active = false
  sourceTracker.controller.abort()
  await assert.rejects(promise, {code: 'permission_denied'})
  assert.equal(underlying.aborted, true)
  assertClean('source-abort', pool, directory, {consumer}, sourceTracker, 0)
  directory.close()
  assert.equal(sourceTracker.stats.active, 0)
  pending[0].resolve({kind: 'unavailable'})
  await flush()
})

test('cleanup: directory close releases in-flight read listeners', async () => {
  const pool = new InflightQueryPool()
  const {sourceTracker, state, directory} = trackedSetup({pool})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')
  const consumer = trackedController()
  const promise = directory.resolve(page, 'find', entry, 'play', {signal: consumer.signal})
  assert.equal(pending.length, 1)
  const underlying = pending[0].args[2]
  assert.equal(sourceTracker.stats.active, 2)
  assert.equal(consumer.stats.active, 1)
  const rejection = assert.rejects(promise, {code: 'stale_context'})
  directory.close()
  await rejection
  assert.equal(underlying.aborted, true)
  assertClean('close', pool, directory, {consumer}, sourceTracker, 0)
  pending[0].resolve({kind: 'unavailable'})
  await flush()
})

test('legacy two-argument DirectorySource keeps v1 request payloads intact', async () => {
  const rows = baseRows.slice(0, 4)
  const requests = []
  const source = {
    key: 'legacy-source',
    check() {},
    async browse(query, cancel) {
      requests.push({method: 'browse', query, cancel})
      return browsePage({rows, mode: 'cursor', revision: 'v1'}, query)
    },
    async metadata(kind, input, cancel) {
      requests.push({method: 'metadata', kind, input, cancel})
      return 'legacy-art'
    },
    async resolve(id, query, cancel) {
      requests.push({method: 'resolve', id, query, cancel})
      return {kind: 'unavailable'}
    }
  }
  const directory = new ContentDirectory(source, {directory: 'music', sort: 'rank', filters: [{key: 'genre', value: 'pop'}], limit: 2})
  const page = await directory.refresh()
  const entry = page.items.get('item-1')
  await directory.more(page)
  const metadata = await directory.metadata(page, entry, 'artwork')
  const resolved = await directory.resolve(page, 'find', entry, 'play')
  assert.equal(metadata, 'legacy-art')
  assert.deepEqual(resolved, {kind: 'unavailable'})
  const browse = requests.filter(request => request.method === 'browse')
  assert.equal(browse.length, 2)
  assert.deepEqual(browse[0].query, {directory: 'music', sort: 'rank', filters: [{key: 'genre', value: 'pop'}], limit: 2})
  assert.deepEqual(browse[1].query, {directory: 'music', sort: 'rank', filters: [{key: 'genre', value: 'pop'}], limit: 2, listRevision: 'v1', cursor: 'c2'})
  assert.equal(browse[0].cancel instanceof AbortSignal, true)
  assert.equal(browse[0].cancel.aborted, false)
  assert.deepEqual(requests.find(request => request.method === 'metadata').input, {directory: 'music', listRevision: 'v1', sourceEntryId: 'item-1', resource: 'cover-1'})
  assert.deepEqual(requests.find(request => request.method === 'resolve').query, {directory: 'music', listRevision: 'v1', sourceEntryId: 'item-1', purpose: 'play'})
})

test('legacy extension dispatch without callContext keeps exact payload shape', async () => {
  const calls = []
  const invoker = createExtensionInvoker(async (command, args) => {
    calls.push({command, args})
    return 'ok'
  })
  const payload = {contract: 'bilimusic.content.browse', method: 'browse', input: {directory: 'music'}}
  assert.equal(await invoker('demo.music', 'extension', payload, 'caller-1'), 'ok')
  assert.deepEqual(calls, [{command: 'extension_dispatch', args: {pluginId: 'demo.music', kind: 'extension', payload, callerRequest: 'caller-1'}}])
  assert.deepEqual(Object.keys(calls[0].args).sort(), ['callerRequest', 'kind', 'payload', 'pluginId'])
  assert.equal(await invoker('demo.music', 'extension', payload), 'ok')
  assert.equal(calls[1].command, 'extension_dispatch')
  assert.deepEqual(Object.keys(calls[1].args).sort(), ['callerRequest', 'kind', 'payload', 'pluginId'])
  assert.equal(calls[1].args.callerRequest, undefined)
})

test('directory rejects mismatched authScope, accountSession and authVersion serially and concurrently', async () => {
  // Serial: foreground snapshot must never be returned to queueResolution
  {
    const {directory, state} = setup({query: {directory: 'music', limit: 2}})
    const fgPage = await directory.ensure({context: createCallContext({authScope: 'foreground'})})
    assert.equal(directory.current, fgPage)
    await assert.rejects(directory.ensure({context: createCallContext({authScope: 'queueResolution'})}), {code: 'permission_denied'})
    await assert.rejects(directory.more(fgPage, {context: createCallContext({authScope: 'queueResolution'})}), {code: 'permission_denied'})
    await assert.rejects(directory.refresh({context: createCallContext({authScope: 'queueResolution'})}), {code: 'permission_denied'})
    await assert.rejects(directory.resolve(fgPage, 'find', fgPage.items.get('item-1'), 'play', {context: createCallContext({authScope: 'queueResolution'})}), {code: 'permission_denied'})
    assert.equal(state.calls.filter(call => call.method === 'browse').length, 1)
  }

  // Concurrent: queueResolution cannot race with or read foreground snapshot
  {
    const {directory, state} = setup({query: {directory: 'music', limit: 2}})
    const pending = pendingMethod(state, 'browse')
    const fgPromise = directory.ensure({context: createCallContext({authScope: 'foreground'})})
    const qrPromise = directory.ensure({context: createCallContext({authScope: 'queueResolution'})})
    await assert.rejects(qrPromise, {code: 'permission_denied'})
    assert.equal(pending.length, 1)
    pending[0].resolve(browsePage(state, pending[0].args[0]))
    const fgPage = await fgPromise
    assert.equal(directory.current, fgPage)
  }

  // Serial and concurrent accountSession / authVersion mismatch on same directory
  for (const [firstOpts, secondOpts] of [
    [{accountSession: 'acct-1'}, {accountSession: 'acct-2'}],
    [{authVersion: 'digest-a'}, {authVersion: 'digest-b'}]
  ]) {
    const serial = setup({query: {directory: 'music', limit: 2}})
    const first = await serial.directory.ensure({context: createCallContext(firstOpts)})
    assert.equal(serial.directory.current, first)
    await assert.rejects(serial.directory.ensure({context: createCallContext(secondOpts)}), {code: 'stale_context'})

    const concurrent = setup({query: {directory: 'music', limit: 2}})
    const pending = pendingMethod(concurrent.state, 'browse')
    const p1 = concurrent.directory.ensure({context: createCallContext(firstOpts)})
    const p2 = concurrent.directory.ensure({context: createCallContext(secondOpts)})
    await assert.rejects(p2, {code: 'stale_context'})
    assert.equal(pending.length, 1)
    pending[0].resolve(browsePage(concurrent.state, pending[0].args[0]))
    await p1
  }

  // Bound source options reject mismatched call even on the very first request
  {
    const bound = setup({query: {directory: 'music', limit: 2}, sourceOptions: {accountSession: 'acct-1', authScope: 'queueResolution', authVersion: 'v1'}})
    await assert.rejects(bound.directory.ensure({context: createCallContext({authScope: 'foreground', accountSession: 'acct-1', authVersion: 'v1'})}), {code: 'permission_denied'})
    await assert.rejects(bound.directory.ensure({context: createCallContext({authScope: 'queueResolution', accountSession: 'acct-2', authVersion: 'v1'})}), {code: 'stale_context'})
    await assert.rejects(bound.directory.ensure({context: createCallContext({authScope: 'queueResolution', accountSession: 'acct-1', authVersion: 'v2'})}), {code: 'stale_context'})
    assert.equal(bound.state.calls.length, 0)
  }
})

test('active refresh supersession and directory close send extension_cancel for each refresh requestId', async () => {
  const calls = []
  const pendingByRequestId = new Map()
  const invoker = createExtensionInvoker((command, args) => {
    calls.push({command, args})
    if (command === 'extension_dispatch') {
      const gate = deferred()
      pendingByRequestId.set(args.callContext.requestId, gate)
      return gate.promise
    }
    return Promise.resolve()
  })
  const makeHostSource = key => ({
    key,
    check() {},
    browse(input, signal, context) {
      return invoker('demo.music', 'extension', {method: 'browse', input}, undefined, context ?? createCallContext({signal}))
    }
  })
  const directory = new ContentDirectory(makeHostSource('dir-a'), {directory: 'music', limit: 2})
  const otherDirectory = new ContentDirectory(makeHostSource('dir-b'), {directory: 'other', limit: 2})

  const otherPending = otherDirectory.ensure()
  const firstRefresh = directory.refresh()
  const secondRefresh = directory.refresh()

  const dispatches = calls.filter(call => call.command === 'extension_dispatch')
  assert.equal(dispatches.length, 3)
  const otherReqId = dispatches[0].args.callContext.requestId
  const firstReqId = dispatches[1].args.callContext.requestId
  const secondReqId = dispatches[2].args.callContext.requestId
  assert.notEqual(firstReqId, secondReqId)

  await assert.rejects(firstRefresh, {code: 'cancelled'})
  assert.deepEqual(
    calls.filter(call => call.command === 'extension_cancel').map(call => call.args.requestId),
    [firstReqId]
  )

  directory.close()
  await assert.rejects(secondRefresh, {code: 'stale_context'})
  assert.deepEqual(
    calls.filter(call => call.command === 'extension_cancel').map(call => call.args.requestId),
    [firstReqId, secondReqId]
  )

  // Unrelated consumer remains unaffected and resolves normally
  pendingByRequestId.get(otherReqId).resolve({directory: 'other', listRevision: 'v1', reread: false, total: 2, items: baseRows.slice(0, 2)})
  const otherSnap = await otherPending
  assert.deepEqual(otherSnap.ids, ['item-1', 'item-2'])
  assert.equal(calls.filter(call => call.command === 'extension_cancel' && call.args.requestId === otherReqId).length, 0)
})

test('host dispatch preserves structured IPC error code, message, retryAtMs and field on context-bearing calls', async () => {
  const cases = [
    {raw: {code: 'permission_denied', message: 'denied'}, expected: {code: 'permission_denied', message: 'denied'}},
    {raw: {code: 'rate_limited', message: 'slow down', retryAtMs: 12345}, expected: {code: 'rate_limited', message: 'slow down', retryAtMs: 12345}},
    {raw: {code: 'invalid_argument', message: 'bad cursor', field: 'cursor'}, expected: {code: 'invalid_argument', message: 'bad cursor', field: 'cursor'}},
    {raw: {code: 'plugin_cooldown', message: 'cooling down'}, expected: {code: 'plugin_cooldown', message: 'cooling down'}}
  ]
  for (const {raw, expected} of cases) {
    const invoker = createExtensionInvoker(() => Promise.reject(raw))
    await assert.rejects(invoker('demo.music', 'extension', {method: 'browse'}, undefined, createCallContext({budgetMs: 1000})), error => {
      assert.equal(error instanceof Error, true)
      assert.equal(error.code, expected.code)
      assert.equal(error.message, expected.message)
      assert.equal(error.retryAtMs, expected.retryAtMs)
      assert.equal(error.field, expected.field)
      return true
    })
  }
})

test('shared query rejects expired consumer at delivery even before timeout timer fires', async () => {
  let fakeNow = 10_000
  const pool = new InflightQueryPool()
  const {directory, state} = setup({query: {directory: 'music', limit: 2}, pool, now: () => fakeNow})
  const first = await directory.refresh({context: createCallContext({budgetMs: 1000, now: fakeNow})})
  const entry = first.items.get('item-1')
  const pending = pendingMethod(state, 'resolve')

  const longCtx = createCallContext({budgetMs: 1000, now: fakeNow})
  const shortCtx = createCallContext({budgetMs: 10, now: fakeNow})
  const pLong = directory.resolve(first, 'find', entry, 'play', {context: longCtx})
  const pShort = directory.resolve(first, 'find', entry, 'play', {context: shortCtx})
  assert.equal(pending.length, 1)

  // Advance controllable clock past short consumer deadline without waiting for timer callback
  fakeNow += 50
  pending[0].resolve({kind: 'unavailable'})

  await assert.rejects(pShort, {code: 'timeout'})
  const longResult = await pLong
  assert.deepEqual(longResult, {kind: 'unavailable'})
  assert.equal(pool.size, 0)
})

test('ensure, more and refresh reject and do not commit snapshot when deadline expires before timer fires', async () => {
  // ensure
  {
    let fakeNow = 20_000
    const {directory, state} = setup({query: {directory: 'music', limit: 2}, now: () => fakeNow})
    const pending = pendingMethod(state, 'browse')
    const promise = directory.ensure({context: createCallContext({budgetMs: 10, now: fakeNow})})
    assert.equal(pending.length, 1)
    fakeNow += 50
    pending[0].resolve(browsePage(state, pending[0].args[0]))
    await assert.rejects(promise, {code: 'timeout'})
    assert.equal(directory.current, undefined)
  }

  // more
  {
    let fakeNow = 30_000
    const {directory, state} = setup({query: {directory: 'music', limit: 2}, now: () => fakeNow})
    const first = await directory.refresh({context: createCallContext({budgetMs: 1000, now: fakeNow})})
    const pending = pendingMethod(state, 'browse')
    const promise = directory.more(first, {context: createCallContext({budgetMs: 10, now: fakeNow})})
    assert.equal(pending.length, 1)
    fakeNow += 50
    pending[0].resolve(browsePage(state, pending[0].args[0]))
    await assert.rejects(promise, {code: 'timeout'})
    assert.equal(directory.current, first)
  }

  // refresh
  {
    let fakeNow = 40_000
    const {directory, state} = setup({query: {directory: 'music', limit: 2}, now: () => fakeNow})
    const first = await directory.refresh({context: createCallContext({budgetMs: 1000, now: fakeNow})})
    const pending = pendingMethod(state, 'browse')
    const promise = directory.refresh({context: createCallContext({budgetMs: 10, now: fakeNow})})
    assert.equal(pending.length, 1)
    fakeNow += 50
    pending[0].resolve(browsePage(state, pending[0].args[0]))
    await assert.rejects(promise, {code: 'timeout'})
    assert.equal(directory.current, first)
  }
})

test('cross-directory snapshot, FixedOrder and ContentBindings reject mismatched authScope, accountSession and authVersion', async () => {
  const pool = new InflightQueryPool()
  const query = {directory: 'music', limit: 2}
  const choice = {kind: 'source', source: {provider: 'bilibili', videoId: 'BV1234567890'}}

  // Foreground indexed directory produces snapshot, FixedOrder, and a lazy-loaded entry
  const fg = setup({
    query,
    pool,
    sourceOptions: {key: 'shared-source', mode: 'indexed', accountSession: 'acct-1', authScope: 'foreground', authVersion: 'v1'}
  })
  const fgSnap = await fg.directory.refresh()
  const fgOrder = await fg.directory.freeze(fgSnap, baseIds[0], new AbortController().signal)
  const [fgLazy] = await fg.directory.entries(fgOrder, [baseIds[4]])
  const fgEntry = fgSnap.items.get(baseIds[0])
  assert.deepEqual(fgSnap.auth, {accountSession: 'acct-1', authScope: 'foreground', authVersion: 'v1'})

  const mismatches = [
    {
      label: 'authScope',
      expectedCode: 'permission_denied',
      sourceOptions: {key: 'shared-source', mode: 'indexed', accountSession: 'acct-1', authScope: 'queueResolution', authVersion: 'v1'}
    },
    {
      label: 'accountSession',
      expectedCode: 'stale_context',
      sourceOptions: {key: 'shared-source', mode: 'indexed', accountSession: 'acct-2', authScope: 'foreground', authVersion: 'v1'}
    },
    {
      label: 'authVersion',
      expectedCode: 'stale_context',
      sourceOptions: {key: 'shared-source', mode: 'indexed', accountSession: 'acct-1', authScope: 'foreground', authVersion: 'v2'}
    }
  ]

  for (const {label, expectedCode, sourceOptions} of mismatches) {
    const other = setup({query, pool, sourceOptions})
    const otherSnap = await other.directory.refresh()
    other.state.calls.length = 0

    await assert.rejects(other.directory.entries(fgOrder, [baseIds[2], baseIds[3]]), {code: expectedCode}, `${label}: entries`)
    await assert.rejects(other.directory.range(fgOrder, 2, 2), {code: expectedCode}, `${label}: range`)
    await assert.rejects(other.directory.metadata(fgSnap, fgEntry, 'artwork'), {code: expectedCode}, `${label}: metadata`)
    await assert.rejects(other.directory.resolve(fgSnap, 'find', fgEntry, 'play'), {code: expectedCode}, `${label}: resolve`)
    await assert.rejects(other.directory.resolve(fgSnap, 'find', fgLazy, 'play'), {code: expectedCode}, `${label}: resolve lazy`)
    await assert.rejects(other.directory.freeze(fgSnap, baseIds[0]), {code: expectedCode}, `${label}: freeze`)
    await assert.rejects(other.directory.more(fgSnap), {code: expectedCode}, `${label}: more`)
    assert.equal(other.state.calls.length, 0, `${label}: zero provider calls on rejected foreign snapshot`)

    const bindings = new ContentBindings()
    bindings.set(fgSnap, baseIds[0], choice)
    assert.deepEqual(bindings.get(fgSnap, baseIds[0]), choice, `${label}: owner reads own choice`)
    assert.equal(bindings.get(otherSnap, baseIds[0]), undefined, `${label}: ContentBindings must not leak across auth`)
  }

  // Forged snapshot missing auth is rejected
  const forged = {...fgSnap, auth: undefined}
  await assert.rejects(fg.directory.resolve(forged, 'find', fgEntry, 'play'), {code: 'stale_context'})
})

test('same-auth directories share snapshot reads and ContentBindings while preserving admitted queue lifetime on page close', async () => {
  const pool = new InflightQueryPool()
  const query = {directory: 'music', limit: 2}
  const shared = createSource(baseRows, {key: 'shared-source', mode: 'indexed', accountSession: 'acct-1', authScope: 'foreground', authVersion: 'v1'})
  const pageDir = new ContentDirectory(shared.source, query, {pool})
  const queueDir = new ContentDirectory(shared.source, query, {pool})

  const pageSnap = await pageDir.refresh()
  const queueSnap = await queueDir.refresh()
  const pageOrder = await pageDir.freeze(pageSnap, baseIds[0], new AbortController().signal)
  const entry = pageSnap.items.get(baseIds[0])

  // ContentBindings shares manual choice within the exact same authorization identity
  const bindings = new ContentBindings()
  const choice = {kind: 'source', source: {provider: 'bilibili', videoId: 'BV1234567890'}}
  bindings.set(pageSnap, baseIds[0], choice)
  assert.deepEqual(bindings.get(queueSnap, baseIds[0]), choice)

  // Concurrent entries, metadata and resolve across same-auth directories coalesce to 1 provider call each
  shared.state.calls.length = 0
  const pendingBrowse = pendingMethod(shared.state, 'browse')
  const pEntriesPage = pageDir.entries(pageOrder, [baseIds[2], baseIds[3]])
  const pEntriesQueue = queueDir.entries(pageOrder, [baseIds[2], baseIds[3]])
  assert.equal(pendingBrowse.length, 1)
  pendingBrowse[0].resolve(browsePage(shared.state, pendingBrowse[0].args[0]))
  const [pageRows, queueRows] = await Promise.all([pEntriesPage, pEntriesQueue])
  assert.deepEqual(
    pageRows.map(row => row.sourceEntryId),
    [baseIds[2], baseIds[3]]
  )
  assert.deepEqual(queueRows, pageRows)
  const lazyEntry = pageRows[0]

  // Closing pageDir cancels only pageDir's in-flight read; admitted queueDir finishes and can keep resolving lazy entries
  const pendingResolve = pendingMethod(shared.state, 'resolve')
  const pResolvePage = pageDir.resolve(pageSnap, 'find', entry, 'play')
  const pResolveQueue = queueDir.resolve(pageSnap, 'find', entry, 'play')
  assert.equal(pendingResolve.length, 1)
  const sharedSignal = pendingResolve[0].args[2]

  pageDir.close()
  await assert.rejects(pResolvePage, {code: 'stale_context'})
  assert.equal(sharedSignal.aborted, false)

  pendingResolve[0].resolve({kind: 'unavailable'})
  assert.deepEqual(await pResolveQueue, {kind: 'unavailable'})
  assert.equal(pool.size, 0)

  // After pageDir is closed, queueDir can still resolve entries loaded from pageOrder under the same auth identity
  shared.state.resolveImpl = undefined
  const afterClose = await queueDir.resolve(pageSnap, 'find', lazyEntry, 'play')
  assert.deepEqual(afterClose, {kind: 'unavailable'})
  assert.throws(() => pageDir.current, {code: 'stale_context'})
})
