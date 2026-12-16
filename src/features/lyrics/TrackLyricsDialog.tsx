import {useQuery, useQueryClient} from '@tanstack/react-query'
import {useEffect, useRef, useState, useSyncExternalStore} from 'react'
import type {Track} from '../../domain/track'
import {lyricsWereCleared, type LyricCandidate, type StoredLyrics} from '../../domain/lyrics'
import {hasTimedLyrics} from '../../domain/lrc'
import type {SongQuery} from '../../domain/songIdentity'
import {accountEpoch} from '../../services/accountScope'
import {clearStoredLyrics, commandErrorMessage, getStoredLyrics} from '../../services/desktopApi'
import {accountQueryKey} from '../../services/queryKeys'
import {isMobile} from '../../services/platform'
import {lyricSearchQuery, rememberLyricSearchQuery} from './lyricSearchQuery'
import {createLyricSearchSession} from './lyricSearch'
import {resolveLyricPluginProvider, subscribeLyricProviders, useLyricProviders} from '../plugins/lyricProviders'
import {LyricsChooser} from './LyricsChooser'
import {saveTrackLyrics} from './saveTrackLyrics'

export function TrackLyricsDialog({
  track,
  stored: currentSelection,
  onClose,
  onSaved,
  onPick
}: {
  readonly onPick?: (candidate: LyricCandidate, updateMetadata: boolean) => void
  readonly track: Track
  readonly stored?: StoredLyrics | null
  readonly onClose: () => void
  readonly onSaved?: (lyrics: StoredLyrics) => void
}) {
  const client = useQueryClient()
  const [epoch] = useState(accountEpoch)
  const [query, setQuery] = useState(() => (onPick ? {title: track.title, artist: track.artist ?? ''} : lyricSearchQuery(track, epoch)))
  const {title, artist} = query
  const [manualOpen, setManualOpen] = useState(false),
    [manualText, setManualText] = useState('')
  const [saving, setSaving] = useState(false),
    [error, setError] = useState('')
  const [session, setSession] = useState(() => createLyricSearchSession({epoch, resolvePluginProvider: resolveLyricPluginProvider, subscribeProviderChanges: subscribeLyricProviders, formatError: commandErrorMessage}))
  const searchState = useSyncExternalStore(session.subscribe, session.getState, session.getState)
  const providers = useLyricProviders()
  const pending = useRef(false),
    alive = useRef(true),
    disposedSession = useRef<ReturnType<typeof createLyricSearchSession> | null>(null)
  const snapshot = useQuery({
    queryKey: accountQueryKey('lyric-editor', track.id),
    queryFn: () => getStoredLyrics(track.id),
    networkMode: 'always',
    enabled: !onPick && currentSelection === undefined,
    staleTime: 0,
    retry: false
  })
  const stored = currentSelection !== undefined ? currentSelection : (snapshot.data ?? null)
  const missingLyrics = stored?.provider === 'local' ? '请在本机重新导入歌词正文。' : '暂未获取到歌词正文，可重新匹配。'
  const warning = searchState.warning || (stored && !stored.rawText && !lyricsWereCleared(stored) ? missingLyrics : '')
  const valid = () => alive.current && epoch === accountEpoch()
  const search = () => {
    setError('')
    return session.search({title, artist, durationSeconds: track.durationSeconds, forceRefresh: true})
  }
  const chooseSource = (value: string) => {
    setError('')
    if (!value) {
      session.selectSource({kind: 'builtin'})
      return
    }
    const provider = providers.find(item => item.key === value)
    if (!provider) return
    session.selectSource({
      kind: 'plugin',
      key: provider.key,
      plugin: provider.plugin,
      providerId: provider.id,
      title: provider.title,
      registrationId: provider.registrationId
    })
  }
  useEffect(() => {
    alive.current = true
    let active = session
    if (disposedSession.current === active) {
      active = createLyricSearchSession({epoch, resolvePluginProvider: resolveLyricPluginProvider, subscribeProviderChanges: subscribeLyricProviders, formatError: commandErrorMessage})
      disposedSession.current = null
      setSession(active)
    }
    if (isMobile && title.trim()) void active.search({title, artist, durationSeconds: track.durationSeconds, forceRefresh: true})
    const leave = () => {
      active.dispose()
      onClose()
    }
    window.addEventListener('bilimusic-account-changing', leave)
    return () => {
      alive.current = false
      disposedSession.current = active
      active.dispose()
      window.removeEventListener('bilimusic-account-changing', leave)
    }
  }, [])

  const save = async (work: () => Promise<StoredLyrics | undefined>, selectedQuery?: SongQuery) => {
    if (pending.current || !valid()) return
    pending.current = true
    session.cancel()
    setSaving(true)
    setError('')
    try {
      const value = await work()
      if (value && valid()) {
        if (selectedQuery) rememberLyricSearchQuery(track, epoch, selectedQuery)
        const key = accountQueryKey('lyric-editor', track.id)
        void client.cancelQueries({queryKey: key, exact: true}, {revert: false})
        client.setQueryData(key, value)
        onSaved?.(value)
        onClose()
      }
    } catch (cause) {
      if (valid()) setError(commandErrorMessage(cause))
    } finally {
      pending.current = false
      if (valid()) setSaving(false)
    }
  }
  const commitCandidate = async (candidate: LyricCandidate, updateMetadata: boolean, selectedQuery?: SongQuery) => {
    if (!valid()) return
    if (!onPick) return save(() => saveTrackLyrics(track, candidate, updateMetadata, client, valid), selectedQuery)
    session.cancel()
    try {
      onPick(candidate, updateMetadata)
      onClose()
    } catch (cause) {
      setError(commandErrorMessage(cause))
    }
  }
  const choose = async (candidate: LyricCandidate, updateMetadata: boolean) => {
    if (!valid() || !session.canUseCandidate(candidate)) return
    return commitCandidate(candidate, updateMetadata, candidate.provider === 'local' ? undefined : query)
  }
  const importLyrics = () => {
    if (!valid()) return Promise.resolve()
    const text = manualText.trim()
    if (!text) return Promise.resolve()
    return commitCandidate(
      {
        provider: 'local',
        id: 0,
        trackName: track.title,
        artistName: track.artist || '',
        albumName: track.album || '',
        duration: track.durationSeconds,
        instrumental: false,
        ...(hasTimedLyrics(text) ? {syncedLyrics: text} : {plainLyrics: text})
      },
      false
    )
  }
  return (
    <LyricsChooser
      title={title}
      artist={artist}
      onTitle={title => setQuery(previous => ({...previous, title}))}
      onArtist={artist => setQuery(previous => ({...previous, artist}))}
      loading={searchState.loading}
      searched={searchState.searched}
      error={error || searchState.error || (snapshot.error ? commandErrorMessage(snapshot.error) : '')}
      warning={warning}
      candidates={searchState.candidates}
      sources={providers}
      activeSource={searchState.selection.kind === 'plugin' ? searchState.selection.registrationId : ''}
      activeSourceLabel={searchState.selection.kind === 'plugin' ? searchState.selection.title : undefined}
      onSource={chooseSource}
      stored={stored}
      saving={saving}
      onSearch={search}
      onChoose={choose}
      onClose={() => {
        if (!pending.current) onClose()
      }}
      onClear={() => {
        if (!onPick && stored) void save(() => clearStoredLyrics(stored))
      }}
      manualOpen={manualOpen}
      onManualOpen={setManualOpen}
      manualText={manualText}
      onManualText={setManualText}
      onImport={importLyrics}
    />
  )
}
