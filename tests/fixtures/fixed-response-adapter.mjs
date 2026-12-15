export function defaultFixedResponseOrigin(sourceId = 'builtin') {
  return {plugin: 'builtin', digest: 'builtin', query: {directory: sourceId}, listRevision: 'v1', orderDigest: sourceId}
}

export function createFixedResponseAdapter(options = {}) {
  const signal = options.signal ?? new AbortController().signal
  const origin = options.origin ?? defaultFixedResponseOrigin()
  const tracksByRef = options.tracksByRef ?? {}
  const detailsById = options.detailsById ?? {}
  const adapter = {
    signal,
    origin,
    resolutionOwner: 'builtin',
    read: ref => {
      options.onReadTrack?.(ref)
      const track = tracksByRef[ref]
      if (!track) throw new Error('曲目引用已失效')
      return track
    },
    details: (ids, cancel) => {
      options.onDetails?.(ids)
      if (cancel.aborted) return Promise.resolve([])
      return Promise.resolve(ids.flatMap(id => (detailsById[id] ? [detailsById[id]] : [])))
    },
    resolve: (item, cancel) => {
      if (cancel.aborted) return Promise.resolve(undefined)
      if (item.playback?.kind === 'track') {
        options.onReadTrack?.(item.playback.track)
        return Promise.resolve(tracksByRef[item.playback.track])
      }
      options.onResolve?.(item.sourceEntryId)
      return Promise.resolve(options.resolveById?.[item.sourceEntryId])
    }
  }
  if (options.more) adapter.more = options.more
  return adapter
}
