import type {QueueSource} from '../features/player/playerStore'

// A playlist of unrelated songs must not bypass the single-video resume rule.
export function playlistContext(title: string, linked: boolean, playlistKey?: string): QueueSource {
  const key = playlistKey ? {playlistKey} : {}
  return linked ? {kind: 'season', title, origin: 'linked-favorite', ...key} : {kind: 'playlist', title, ...key}
}
export function collectionContext(title: string, reference: string, season: boolean, partCount: number): QueueSource {
  return {kind: season ? 'season' : 'video', title, ...(season || partCount > 1 ? {collectionRef: reference} : {})}
}
