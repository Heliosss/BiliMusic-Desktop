import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const compiled = await build({
  stdin: {
    contents: `
      export {
        replacePlaylistTrackVideo,
        updateTrackMetadata,
        getLyricMatchVersion,
        saveManualLyricsWithMetadata,
        prepareAutomaticMatch,
        commitAutomaticMatch,
        preflightAutomaticMatch,
        prepareRecommendationBindings,
        hydrateSourceTitleBindings
      } from './src/services/trackMetadataCommands'
      export {
        replacePlaylistVideo,
        updateStoredMetadata,
        lyricMatchVersion,
        saveLyricsWithMetadata,
        prepareRecommendationTracks
      } from './src/services/desktopApi'
      export {hydrateSources} from './src/services/sourceHydration'
      export {batchMatchPreflight, matchBatchTrack, matchTracksAutomatically, notifyBatchLyrics} from './src/services/batchMatching'
      export {advanceAccountEpoch, accountEpoch} from './src/services/accountScope'
    `,
    resolveDir: process.cwd(),
    loader: 'ts'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node'
})

globalThis.window = new EventTarget()
let ipc = async (command, _args, _options) => {
  throw new Error(`unexpected command: ${command}`)
}
globalThis.window.__TAURI_INTERNALS__ = {invoke: (command, args, options) => ipc(command, args, options)}
globalThis.isTauri = true

const module = {exports: {}}
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
const m = module.exports

const track = {
  id: 'bilibili:BV1GJ411x7h7:1',
  source: {provider: 'bilibili', bvid: 'BV1GJ411x7h7', aid: 5, cid: 1, page: 1, uploaderId: 9, uploaderName: 'UP'},
  title: '原视频标题',
  displayTitle: '原视频标题',
  videoTitle: '视频标题',
  durationSeconds: 240,
  liked: false
}
const boundTrack = {
  ...track,
  id: 'bilibili:BV1GJ411x7h7:2',
  recommendationBinding: {sourceId: 'source', day: '2026-01-01', neteaseSongId: '42', entryRevision: 1}
}
const storedTrack = {
  id: track.id,
  bvid: 'BV1GJ411x7h7',
  aid: 5,
  cid: 1,
  page: 1,
  title: '红豆',
  sourceDisplayTitle: '原视频标题',
  sourceVideoTitle: '原视频标题',
  sourceTitleContext: {videoTitle: '原视频标题', partTitle: 'P1', partCount: 3},
  titleOverridden: true,
  artist: '王菲',
  album: '唱游',
  coverUrl: 'http://example.com/cover.jpg',
  durationSeconds: 240,
  liked: true
}
const storedLyrics = {
  trackId: track.id,
  provider: 'qq',
  providerLyricId: '42',
  rawText: '[00:01]歌词',
  parsedJson: '[{"timeMs":1000,"text":"歌词"}]',
  biasMs: 0,
  biasSource: 'none',
  selectedManually: true,
  writeToken: 'write-token',
  accountSession: 'session-a'
}
const candidate = {
  provider: 'qq',
  id: 42,
  trackName: '红豆',
  artistName: '王菲',
  albumName: '唱游',
  duration: 240,
  instrumental: false,
  syncedLyrics: '[00:01]歌词'
}
const lines = [{timeMs: 1000, text: '歌词'}]
const metadata = {title: '红豆', artist: '王菲', album: '唱游', coverUrl: 'https://example.com/cover.jpg'}

let recordedCalls = []
let recordedEvents = []
window.addEventListener('bilimusic-data-changed', () => recordedEvents.push({type: 'bilimusic-data-changed'}))
window.addEventListener('bilimusic-lyrics-updated', event => recordedEvents.push({type: 'bilimusic-lyrics-updated', detail: event.detail}))

function resetIpc(handler) {
  recordedCalls = []
  recordedEvents = []
  ipc = async (command, args, options) => {
    recordedCalls.push({command, args})
    return handler(command, args, options)
  }
}

async function capture(run) {
  recordedCalls = []
  recordedEvents = []
  try {
    return {ok: true, value: await run(), calls: recordedCalls, events: recordedEvents}
  } catch (error) {
    return {ok: false, error: {message: error?.message, code: error?.code}, calls: recordedCalls, events: recordedEvents}
  }
}

function standardHandler(overrides = {}) {
  return (command, args) => {
    if (command in overrides) {
      const value = overrides[command]
      if (value instanceof Error) throw value
      return typeof value === 'function' ? value(args) : value
    }
    switch (command) {
      case 'account_session':
        return 'session-a'
      case 'playlist_replace_video':
        return true
      case 'library_update_metadata':
        return storedTrack
      case 'lyric_match_version':
        return 'pair-version-1'
      case 'lyrics_save_with_metadata':
        return [storedLyrics, storedTrack]
      case 'recommendation_prepare_tracks':
        return [{track: {...storedTrack, id: args.bindings[0]?.track.id ?? storedTrack.id}, lyrics: storedLyrics, changed: true}]
      case 'sync_hydrate_sources':
        return 3
      case 'batch_match_prepare':
        return {session: 'session-a', lyricToken: 'token-1', pairVersion: 'pair-version-1', protected: false, trackExists: true}
      case 'batch_match_preflight':
        return {total: 1, legacy: 0, protected: 0}
      case 'batch_match_commit_v2':
        return true
      default:
        throw new Error(`unexpected command: ${command}`)
    }
  }
}

test('metadata commands and legacy forwarders keep identical results, errors, payloads and events', async () => {
  for (const saved of [true, false]) {
    resetIpc(standardHandler({playlist_replace_video: saved}))
    const direct = await capture(() => m.replacePlaylistTrackVideo('playlist', 'previous', track, saved ? true : undefined))
    const forwarded = await capture(() => m.replacePlaylistVideo('playlist', 'previous', track, saved ? true : undefined))
    assert.deepEqual(forwarded, direct)
    assert.equal(direct.value, saved)
    assert.deepEqual(direct.calls[1], {command: 'playlist_replace_video', args: {expectedAccountSession: 'session-a', playlistId: 'playlist', previous: 'previous', track: direct.calls[1].args.track, keepExisting: saved ? true : null}})
    assert.deepEqual(direct.events, saved ? [{type: 'bilimusic-data-changed'}] : [])
  }

  resetIpc(standardHandler({playlist_replace_video: Object.assign(new Error('歌单条目已变化'), {code: 'invalid_input'})}))
  const replaceError = await capture(() => m.replacePlaylistTrackVideo('playlist', 'previous', track))
  const forwardedReplaceError = await capture(() => m.replacePlaylistVideo('playlist', 'previous', track))
  assert.deepEqual(forwardedReplaceError, replaceError)
  assert.equal(replaceError.ok, false)

  resetIpc(standardHandler())
  const updated = await capture(() => m.updateTrackMetadata(track.id, metadata))
  const forwardedUpdated = await capture(() => m.updateStoredMetadata(track.id, metadata))
  assert.deepEqual(forwardedUpdated, updated)
  assert.equal(updated.value.id, track.id)
  assert.equal(updated.value.displayTitle, '红豆')
  assert.equal(updated.value.partCount, 3)
  assert.deepEqual(updated.events, [{type: 'bilimusic-data-changed'}])

  resetIpc(standardHandler({library_update_metadata: new Error('歌曲名不能为空')}))
  const updateError = await capture(() => m.updateTrackMetadata(track.id, metadata))
  const forwardedUpdateError = await capture(() => m.updateStoredMetadata(track.id, metadata))
  assert.deepEqual(forwardedUpdateError, updateError)

  resetIpc(standardHandler())
  const version = await capture(() => m.getLyricMatchVersion(track.id))
  const forwardedVersion = await capture(() => m.lyricMatchVersion(track.id))
  assert.deepEqual(forwardedVersion, version)
  assert.equal(version.value, 'pair-version-1')

  resetIpc(standardHandler({lyric_match_version: new Error('曲目不存在')}))
  const versionError = await capture(() => m.getLyricMatchVersion(track.id))
  const forwardedVersionError = await capture(() => m.lyricMatchVersion(track.id))
  assert.deepEqual(forwardedVersionError, versionError)

  resetIpc(standardHandler())
  const savedPair = await capture(() => m.saveManualLyricsWithMetadata(track.id, candidate, lines, metadata, 'pair-version-1'))
  const forwardedPair = await capture(() => m.saveLyricsWithMetadata(track.id, candidate, lines, metadata, 'pair-version-1'))
  assert.deepEqual(forwardedPair, savedPair)
  assert.deepEqual(savedPair.value, {stored: storedLyrics, track: updated.value})
  assert.deepEqual(savedPair.events, [{type: 'bilimusic-lyrics-updated', detail: storedLyrics}, {type: 'bilimusic-data-changed'}])

  resetIpc(standardHandler({lyrics_save_with_metadata: new Error('这首歌的歌词或资料刚刚更新，请重新选择')}))
  const pairError = await capture(() => m.saveManualLyricsWithMetadata(track.id, candidate, lines, metadata, 'stale'))
  const forwardedPairError = await capture(() => m.saveLyricsWithMetadata(track.id, candidate, lines, metadata, 'stale'))
  assert.deepEqual(forwardedPairError, pairError)

  resetIpc(standardHandler())
  const prepared = await capture(() => m.prepareRecommendationBindings([boundTrack, track]))
  const forwardedPrepared = await capture(() => m.prepareRecommendationTracks([boundTrack, track]))
  assert.deepEqual(forwardedPrepared, prepared)
  assert.equal(prepared.value[0].recommendationBinding, undefined)
  assert.equal(prepared.value[0].displayTitle, '红豆')
  assert.equal(prepared.value[0].partCount, 3)
  assert.equal(prepared.value[1], track)
  assert.deepEqual(prepared.events, [{type: 'bilimusic-lyrics-updated', detail: storedLyrics}, {type: 'bilimusic-data-changed'}])

  resetIpc(standardHandler({recommendation_prepare_tracks: new Error('每日推荐的匹配已更新，请重试')}))
  const preparedError = await capture(() => m.prepareRecommendationBindings([boundTrack]))
  const forwardedPreparedError = await capture(() => m.prepareRecommendationTracks([boundTrack]))
  assert.deepEqual(forwardedPreparedError, preparedError)

  resetIpc(standardHandler())
  const hydrated = await capture(() => m.hydrateSourceTitleBindings(0, {trackIds: [track.id]}))
  const forwardedHydrated = await capture(() => m.hydrateSources(0, {trackIds: [track.id]}))
  assert.deepEqual(forwardedHydrated, hydrated)
  assert.equal(hydrated.value, 3)
  assert.deepEqual(hydrated.calls[1], {command: 'sync_hydrate_sources', args: {expectedAccountSession: 'session-a', trackIds: [track.id], titleIds: null}})

  resetIpc(standardHandler({sync_hydrate_sources: new Error('数据库正忙')}))
  const hydrateError = await capture(() => m.hydrateSourceTitleBindings(0))
  const forwardedHydrateError = await capture(() => m.hydrateSources(0))
  assert.deepEqual(forwardedHydrateError, hydrateError)
})

test('batch matching routes preflight, prepare and commit through the metadata command layer', async () => {
  resetIpc(standardHandler())
  assert.deepEqual(await m.batchMatchPreflight([track.id, track.id]), {total: 1, legacy: 0, protected: 0})
  assert.deepEqual(recordedCalls, [{command: 'batch_match_preflight', args: {trackIds: [track.id]}}])

  resetIpc(standardHandler())
  assert.deepEqual(await m.batchMatchPreflight([]), {total: 0, legacy: 0, protected: 0})
  assert.deepEqual(recordedCalls, [])

  resetIpc(standardHandler())
  const prepared = await m.prepareAutomaticMatch(track.id, {allowMissing: true, overwriteLegacy: true, forceOverwrite: false})
  assert.equal(prepared.pairVersion, 'pair-version-1')
  assert.deepEqual(recordedCalls, [
    {
      command: 'batch_match_prepare',
      args: {trackId: track.id, allowMissing: true, overwriteLegacy: true, forceOverwrite: false}
    }
  ])

  resetIpc(standardHandler())
  const request = {
    trackId: track.id,
    expectedSession: 'session-a',
    expectedLyricToken: 'token-1',
    expectedPairVersion: 'pair-version-1',
    overwriteLegacy: false,
    metadata,
    lyrics: {provider: 'qq', providerLyricId: '42', rawText: '[00:01]歌词', parsedJson: JSON.stringify(lines)}
  }
  assert.equal(await m.commitAutomaticMatch(request), true)
  assert.deepEqual(recordedCalls, [{command: 'batch_match_commit_v2', args: {request}}])
})

test('stale, late-failing and account-switching automatic matches never overwrite manual selection or emit data events', async () => {
  const matchTrack = {...track, title: '王菲《红豆》', displayTitle: '王菲《红豆》'}
  let manual = {title: '手动标题', lyricId: 'manual'}
  let version = {pairVersion: 'v1', lyricToken: 't1'}
  let session = 'session-a'
  const baseHandler = () => {
    resetIpc((command, args) => {
      switch (command) {
        case 'account_session':
          return session
        case 'batch_match_prepare':
          return {session, lyricToken: version.lyricToken, pairVersion: version.pairVersion, protected: false, trackExists: true}
        case 'lyrics_search':
          return {
            candidates: [
              {
                provider: 'qq',
                id: 1,
                trackName: '红豆',
                artistName: '王菲',
                albumName: '唱游',
                duration: 240,
                instrumental: false,
                syncedLyrics: '[00:01]红豆'
              }
            ]
          }
        case 'metadata_catalog_search':
          return []
        case 'batch_match_commit_v2': {
          const request = args.request
          if (request.expectedPairVersion !== version.pairVersion || request.expectedLyricToken !== version.lyricToken || request.expectedSession !== session) return false
          manual = {title: request.metadata.title, lyricId: request.lyrics.providerLyricId}
          version = {pairVersion: 'v-next', lyricToken: 't-next'}
          return true
        }
        case 'lyrics_get':
          return null
        default:
          throw new Error(`unexpected command: ${command}`)
      }
    })
  }

  // A manual selection committed while the automatic search is running makes
  // the prepared version stale: the late commit returns false and is a conflict.
  baseHandler()
  const currentHandler = ipc
  resetIpc((command, args) => {
    if (command === 'lyrics_search') {
      manual = {title: '手动标题', lyricId: 'manual'}
      version = {pairVersion: 'manual-version', lyricToken: 'manual-token'}
      return currentHandler(command, args)
    }
    return currentHandler(command, args)
  })
  const conflict = await m.matchTracksAutomatically([matchTrack], new AbortController().signal, () => {})
  assert.equal(conflict.matched, 0)
  assert.equal(conflict.conflicts, 1)
  assert.deepEqual(manual, {title: '手动标题', lyricId: 'manual'})
  assert.deepEqual(recordedEvents, [])

  // A late rejection is counted as failed and leaves the manual choice alone.
  baseHandler()
  const failingInner = ipc
  resetIpc((command, args) => {
    if (command === 'batch_match_commit_v2') throw new Error('late commit failed')
    return failingInner(command, args)
  })
  const failed = await m.matchTracksAutomatically([matchTrack], new AbortController().signal, () => {})
  assert.equal(failed.failed, 1)
  assert.equal(failed.matched, 0)
  assert.deepEqual(manual, {title: '手动标题', lyricId: 'manual'})
  assert.deepEqual(recordedEvents, [])

  // Account A -> B -> A during search aborts before any commit or event.
  baseHandler()
  const switchingInner = ipc
  resetIpc((command, args) => {
    if (command === 'lyrics_search') {
      session = 'session-b'
      m.advanceAccountEpoch()
      session = 'session-a'
      m.advanceAccountEpoch()
      return switchingInner(command, args)
    }
    return switchingInner(command, args)
  })
  await assert.rejects(
    m.matchTracksAutomatically([matchTrack], new AbortController().signal, () => {}),
    {name: 'AbortError'}
  )
  assert.deepEqual(manual, {title: '手动标题', lyricId: 'manual'})
  assert.deepEqual(recordedEvents, [])

  // Account switching during any explicit write command rejects without events.
  for (const run of [() => m.replacePlaylistTrackVideo('playlist', 'previous', track), () => m.updateTrackMetadata(track.id, metadata), () => m.saveManualLyricsWithMetadata(track.id, candidate, lines, metadata, 'v1'), () => m.prepareRecommendationBindings([boundTrack])]) {
    resetIpc(command => {
      if (command === 'account_session') return 'session-a'
      m.advanceAccountEpoch()
      if (command === 'playlist_replace_video') return true
      if (command === 'library_update_metadata') return storedTrack
      if (command === 'lyrics_save_with_metadata') return [storedLyrics, storedTrack]
      if (command === 'recommendation_prepare_tracks') return [{track: storedTrack, lyrics: storedLyrics, changed: true}]
      throw new Error(`unexpected command: ${command}`)
    })
    await assert.rejects(run(), /ACCOUNT_SESSION_EXPIRED/)
    assert.deepEqual(recordedEvents, [])
  }

  // Hydration matches the previous contract: an account switch during the
  // request returns 0 instead of applying the stale count.
  const hydrateEpoch = m.accountEpoch()
  resetIpc(command => {
    if (command === 'account_session') return 'session-a'
    assert.equal(command, 'sync_hydrate_sources')
    m.advanceAccountEpoch()
    return 5
  })
  assert.equal(await m.hydrateSourceTitleBindings(hydrateEpoch), 0)
  assert.deepEqual(recordedEvents, [])
  assert.equal(recordedCalls.filter(call => call.command === 'sync_hydrate_sources').length, 1)
})
