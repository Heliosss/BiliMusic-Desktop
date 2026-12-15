import {PluginError} from '../../../packages/plugin-sdk/contract.mjs'
import {orderDigest, type ContentBindings, type ContentDirectory, type FixedOrder, type Snapshot} from './content'
import type {ContentEntry, ResolveCandidate} from '../../../packages/plugin-sdk/sdk.mjs'
import type {Occurrence} from '../../domain/playbackQueue'
import {newQueue} from '../../domain/playbackQueue'
import {requireRandomUuid} from '../../shared/randomUuid'
import type {QueueSourceAdapter} from '../player/entryPlayer'
import type {Track} from '../../domain/track'
type Owner = {
  plugin: string
  digest: string
  signal: AbortSignal
  bindings: ContentBindings
}
export type Candidate = ResolveCandidate | Extract<NonNullable<ContentEntry['playback']>, {kind: 'match'}>
export type Materialize = (input: Candidate, signal: AbortSignal) => Promise<Track | undefined>

function cancelled(): never {
  throw new PluginError('cancelled', '操作已取消')
}
function stale(message: string): never {
  throw new PluginError('stale_context', message)
}
function checkConsumer(signal: AbortSignal) {
  if (signal.aborted) cancelled()
}
function checkOwner(owner: Owner, signal: AbortSignal) {
  checkConsumer(signal)
  if (owner.signal.aborted) stale('内容来源已失效')
}

async function fixed(directory: ContentDirectory, shown: Snapshot, id: string, signal: AbortSignal): Promise<FixedOrder> {
  checkConsumer(signal)
  if (!shown.continuous) return directory.freeze(shown, id, signal)
  const index = shown.ids.indexOf(id)
  if (index < 0) stale('列表已更新')
  const digest = await orderDigest(shown.ids)
  checkConsumer(signal)
  return {snapshot: shown, ids: shown.ids, index, digest}
}

export async function prepareSource(owner: Owner, directory: ContentDirectory, shown: Snapshot, selected: string, signal: AbortSignal, materialize: Materialize, nextId: () => string = requireRandomUuid) {
  checkOwner(owner, signal)
  const order = await fixed(directory, shown, selected, signal)
  let current = order.snapshot
  checkOwner(owner, signal)
  if (directory.current !== current) stale('列表已更新')
  const id = nextId()
  const indices = new Map(order.ids.map((key, i) => [key, i]))
  const loaded = new Map(current.items)
  // An HTML view can select an occurrence outside the host’s first page.
  // Validate its identity and permissions before replacing the installed queue.
  if (!loaded.has(selected)) {
    if (!indices.has(selected)) stale('列表已更新')
    const [item] = await directory.entries(order, [selected], signal)
    checkOwner(owner, signal)
    if (directory.current !== current) stale('列表已更新')
    loaded.set(selected, item)
  }
  const choices = new Map(order.ids.map(key => [key, owner.bindings.get(current, key)]))
  const occurrence = (sourceEntryId: string): Occurrence => ({
    sourceEntryId,
    sourceId: id,
    queueEntryId: nextId(),
    bindingVersion: 0,
    status: 'pending',
    content: choices.has(sourceEntryId) && choices.get(sourceEntryId) && loaded.has(sourceEntryId) ? {...loaded.get(sourceEntryId)!, playback: choices.get(sourceEntryId)} : loaded.get(sourceEntryId),
    manual: choices.get(sourceEntryId) ? true : undefined
  })
  const adapter: QueueSourceAdapter = {
    signal: owner.signal,
    origin: {plugin: owner.plugin, digest: owner.digest, query: directory.query, listRevision: current.revision, orderDigest: order.digest, continuous: current.continuous},
    resolutionOwner: 'plugin',
    async details(ids, cancel) {
      checkOwner(owner, cancel)
      const missing = ids.filter(key => !loaded.has(key))
      if (missing.length) {
        if (missing.some(key => !indices.has(key))) stale('条目不在所选列表')
        const fetched = await directory.entries(order, missing, cancel)
        checkOwner(owner, cancel)
        if (directory.current !== current) stale('列表已更新')
        for (const item of fetched) loaded.set(item.sourceEntryId, item)
      }
      return ids.map(key => loaded.get(key) ?? stale('列表已更新'))
    },
    async resolve(entry, cancel) {
      if (cancel.aborted || owner.signal.aborted) return
      const key = entry.sourceEntryId
      const target = choices.get(key) ?? entry.playback
      if (!target) return
      if (target.kind !== 'resolve') {
        const track = await materialize(target, cancel)
        if (cancel.aborted || owner.signal.aborted) return
        if (directory.current !== current) stale('列表已更新')
        return track
      }
      const result = await directory.resolve(current, target.resolver, entry, 'play', cancel)
      if (cancel.aborted || owner.signal.aborted) return
      if (directory.current !== current) stale('列表已更新')
      if (result.kind === 'unavailable') return
      const choice = result.kind === 'candidates' ? result.items[0] : result
      if (!choice) return
      const track = await materialize(choice, cancel)
      if (cancel.aborted || owner.signal.aborted) return
      if (directory.current !== current) stale('列表已更新')
      return track
    },
    more: current.continuous
      ? async cancel => {
          checkOwner(owner, cancel)
          if (!current.next) return []
          const previous = current
          if (directory.current !== previous) stale('列表已更新')
          const next = await directory.more(previous, {signal: cancel})
          checkOwner(owner, cancel)
          if (!next || next.revision !== previous.revision || !next.continuous || previous.ids.some((key, index) => next.ids[index] !== key)) stale('连续列表已更新')
          const added = next.ids.slice(previous.ids.length)
          if (added.some(key => !next.items.has(key))) stale('连续列表已更新')
          const digest = await orderDigest(next.ids)
          checkOwner(owner, cancel)
          if (directory.current !== next) stale('列表已更新')
          if (current !== previous || current === next) return []
          current = next
          adapter.origin = {...adapter.origin, orderDigest: digest}
          for (const key of added) {
            choices.set(key, owner.bindings.get(next, key))
            loaded.set(key, next.items.get(key)!)
          }
          return added.map(occurrence)
        }
      : undefined
  }
  const rows = order.ids.map(occurrence)
  const queue = newQueue(rows, rows[order.index].queueEntryId, {[id]: adapter.origin})
  return {queue, id, adapter}
}
