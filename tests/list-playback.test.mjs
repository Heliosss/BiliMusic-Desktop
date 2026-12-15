import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createSeqId, duplicateSelectionAndManualRebindSample, hiddenPartCheckpointSample, manualBindingPreservedSample, pendingEntriesOrderSample, replaceQueueOnlySample} from './fixtures/m3-list-playback-samples.mjs'
const output = await build({entryPoints: ['src/features/player/listPlayback.ts'], bundle: true, write: false, platform: 'node', format: 'esm'})
const {prepareListPlayback, collectionPlayAction, buildListPlayback, trackListEntry, pendingListEntry} = await import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString('base64')}`)
const queueOutput = await build({entryPoints: ['src/domain/playbackQueue.ts'], bundle: true, write: false, platform: 'node', format: 'esm'})
const {defaultQueueId, newQueue, legacyQueue, replaceOccurrence, trackOccurrence} = await import(`data:text/javascript;base64,${Buffer.from(queueOutput.outputFiles[0].text).toString('base64')}`)
const row = (cid, resolveParts = false) => ({id: `bilibili:BV123:${cid}`, source: {provider: 'bilibili', bvid: 'BV123', cid}, title: 'part', resolveParts})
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
  assert.equal(built.queue.current, sample.expected.selectedEntryId)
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

test('defaultQueueId uses crypto.randomUUID when available and a monotonic fallback otherwise', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  try {
    Object.defineProperty(globalThis, 'crypto', {value: {randomUUID: () => 'native-uuid'}, configurable: true})
    assert.equal(defaultQueueId(), 'native-uuid')
    assert.equal(newQueue([]).queueId, 'native-uuid')
    const track = row(1)
    assert.equal(trackOccurrence(track, undefined, defaultQueueId).queueEntryId, 'native-uuid')
    assert.equal(trackOccurrence(track, 'explicit-id').queueEntryId, 'explicit-id')
    assert.equal(legacyQueue({queue: [track], current: null, queueId: 'existing'}).queueId, 'existing')
    Object.defineProperty(globalThis, 'crypto', {value: undefined, configurable: true})
    const first = defaultQueueId()
    const second = defaultQueueId()
    assert.match(first, /^queue-\d+$/)
    assert.match(second, /^queue-\d+$/)
    assert.ok(Number(second.slice('queue-'.length)) > Number(first.slice('queue-'.length)))
    assert.match(newQueue([]).queueId, /^queue-\d+$/)
    assert.match(trackOccurrence(track).queueEntryId, /^queue-\d+$/)
    assert.match(legacyQueue({queue: [track], current: track}).queueId, /^queue-\d+$/)
  } finally {
    if (original) Object.defineProperty(globalThis, 'crypto', original)
    else delete globalThis.crypto
  }
})
