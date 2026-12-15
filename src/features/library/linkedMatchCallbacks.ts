import type {QueryClient} from '@tanstack/react-query'
import type {Track} from '../../domain/track'
import {accountQueryKey} from '../../services/queryKeys'
import {usePlayerStore} from '../player/playerStore'

export type LinkedMatchCallbacks = {
  onMatched: (track: Track, version?: number) => void
  onChanged: () => void
}

/** Keep the player and library views in sync while a linked folder is matched. */
export function linkedMatchCallbacks(client: QueryClient): LinkedMatchCallbacks {
  return {
    onMatched: (track: Track, version?: number) => {
      const player = usePlayerStore.getState()
      const existing = player.current?.id === track.id ? player.current : (player.queue.find(item => item.id === track.id) ?? player.queueBase?.find(item => item.id === track.id))
      if (existing) player.updateTrack({...existing, title: track.title, displayTitle: track.displayTitle, artist: track.artist, album: track.album, coverUrl: track.coverUrl || existing.coverUrl, titleOverridden: true}, version)
    },
    onChanged: () => {
      void client.invalidateQueries({queryKey: accountQueryKey('library')})
      void client.invalidateQueries({queryKey: accountQueryKey('playlists')})
    }
  }
}
