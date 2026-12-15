import type {StoredTrack} from '../domain/library'
import type {Track} from '../domain/track'
import type {TrackRecord_Serialize} from './bindings.gen'
import {withTrackTitle} from '../domain/sourceTitle'
import {sourceTrack} from '../domain/importedPresentation'

export function toTrackInput(track: Track) {
  track = sourceTrack(track)
  return {
    id: track.id,
    bvid: track.source.bvid,
    aid: track.source.aid,
    cid: track.source.cid,
    page: track.source.page,
    sourceTitleContext: track.sourceTitleContext,
    sourceTitle: track.videoTitle || track.displayTitle || track.title,
    title: track.displayTitle || track.title,
    artist: track.artist,
    album: track.album,
    coverUrl: track.coverUrl,
    durationSeconds: track.durationSeconds,
    uploaderId: track.source.uploaderId,
    uploaderName: track.source.uploaderName
  }
}

export function fromStoredTrack(track: StoredTrack | TrackRecord_Serialize): Track {
  // Generated command records use nullable optional fields while legacy IPC
  // call sites type the same payload as StoredTrack; keep the runtime values
  // unchanged and only narrow the static view.
  const stored = track as StoredTrack
  return withTrackTitle({
    id: stored.id,
    source: {provider: 'bilibili', bvid: stored.bvid, aid: stored.aid, cid: stored.cid, page: stored.page, uploaderId: stored.uploaderId, uploaderName: stored.uploaderName},
    displayTitle: stored.titleOverridden ? stored.title : stored.sourceDisplayTitle,
    sourceTitleContext: stored.sourceTitleContext,
    titleOverridden: stored.titleOverridden,
    videoTitle: stored.sourceVideoTitle,
    partCount: stored.sourceTitleContext?.partCount,
    title: stored.title,
    artist: stored.artist,
    album: stored.album,
    coverUrl: stored.coverUrl?.replace(/^http:\/\//, 'https://'),
    durationSeconds: stored.durationSeconds,
    liked: stored.liked
  })
}
