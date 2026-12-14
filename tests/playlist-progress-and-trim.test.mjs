import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const storage = new Map()
const mockLocalStorage = {
  getItem: key => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
  clear: () => storage.clear()
}
Object.defineProperty(globalThis, 'localStorage', {value: mockLocalStorage, configurable: true})

async function loadModule(entry) {
  const output = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    plugins: [
      {
        name: 'mock-tauri-core',
        setup(builder) {
          builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'mock'}))
          builder.onLoad({filter: /.*/, namespace: 'mock'}, () => ({contents: 'export const isTauri = () => false; export const invoke = async () => undefined;'}))
        }
      }
    ]
  })
  return import('data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].contents).toString('base64'))
}

const playlistProgress = await loadModule('src/services/playlistProgress.ts')
const trackTrim = await loadModule('src/services/trackTrim.ts')

const makeTrack = (id, bvid = `BV1${id}`, durationSeconds = 220) => ({
  id,
  title: `歌曲 ${id}`,
  artist: '歌手',
  durationSeconds,
  source: {provider: 'bilibili', bvid, cid: 1, page: 1}
})

test('playlist progress resolves resume track past first playable item and respects availability and account scope', () => {
  storage.clear()
  playlistProgress.setPlaylistProgressScope('user:100')
  const tracks = [makeTrack('t1'), makeTrack('t2'), makeTrack('t3')]

  assert.equal(playlistProgress.resolvePlaylistResume(tracks, playlistProgress.usePlaylistProgress.getState().entries['playlist:a']), undefined)

  // Saving the first track keeps "播放全部" instead of showing redundant "继续播放"
  playlistProgress.recordPlaylistProgress('playlist:a', 't1', 'BV1t1')
  assert.equal(playlistProgress.resolvePlaylistResume(tracks, playlistProgress.usePlaylistProgress.getState().entries['playlist:a']), undefined)

  // Saving a later track enables "继续播放" from that track
  playlistProgress.recordPlaylistProgress('playlist:a', 't2', 'BV1t2')
  assert.equal(playlistProgress.resolvePlaylistResume(tracks, playlistProgress.usePlaylistProgress.getState().entries['playlist:a'])?.id, 't2')

  // If the saved track is offline-unavailable or deleted, falls back cleanly
  assert.equal(
    playlistProgress.resolvePlaylistResume(tracks, playlistProgress.usePlaylistProgress.getState().entries['playlist:a'], track => track.id !== 't2'),
    undefined
  )
  assert.equal(playlistProgress.resolvePlaylistResume([tracks[0], tracks[2]], playlistProgress.usePlaylistProgress.getState().entries['playlist:a']), undefined)

  // Linked folder fallback by bvid when multi-P track id differs
  playlistProgress.recordPlaylistProgress('linkedFolder:7', 'bv-part-2', 'BV1t3')
  assert.equal(playlistProgress.resolvePlaylistResume(tracks, playlistProgress.usePlaylistProgress.getState().entries['linkedFolder:7'], () => true, true)?.id, 't3')

  // Account switch isolates progress completely
  playlistProgress.setPlaylistProgressScope('user:200')
  assert.equal(playlistProgress.usePlaylistProgress.getState().entries['playlist:a'], undefined)
  playlistProgress.setPlaylistProgressScope('user:100')
  assert.equal(playlistProgress.usePlaylistProgress.getState().entries['playlist:a']?.trackId, 't2')

  // Clearing removes persisted entry
  playlistProgress.clearPlaylistProgress('playlist:a')
  assert.equal(playlistProgress.usePlaylistProgress.getState().entries['playlist:a'], undefined)
})

test('track trim bounds enforce minimum playable span, clear cleanly, and isolate by account', () => {
  storage.clear()
  trackTrim.setTrackTrimScope('user:100')

  assert.deepEqual(trackTrim.effectiveTrackBounds(undefined, 200), {introSeconds: 0, endSeconds: undefined})
  assert.equal(trackTrim.formatTrackTrimSummary(undefined), '未设置')

  trackTrim.saveTrackTrim('t1', 15, 25)
  const saved = trackTrim.getTrackTrim('t1')
  assert.equal(saved.introSeconds, 15)
  assert.equal(saved.outroSeconds, 25)
  assert.equal(trackTrim.formatTrackTrimSummary(saved), '片头 15s · 片尾 25s')
  assert.deepEqual(trackTrim.effectiveTrackBounds(saved, 200), {introSeconds: 15, endSeconds: 175})

  // Preserves at least MIN_PLAYABLE_SPAN_SECONDS (5s) on short tracks
  assert.deepEqual(trackTrim.effectiveTrackBounds({introSeconds: 30, outroSeconds: 30}, 40), {introSeconds: 30, endSeconds: 35})
  assert.deepEqual(trackTrim.effectiveTrackBounds({introSeconds: 50, outroSeconds: 10}, 40), {introSeconds: 35, endSeconds: undefined})
  assert.deepEqual(trackTrim.effectiveTrackBounds({introSeconds: 10, outroSeconds: 10}, 4), {introSeconds: 0, endSeconds: undefined})

  // Account isolation
  trackTrim.setTrackTrimScope('user:200')
  assert.equal(trackTrim.getTrackTrim('t1'), undefined)
  trackTrim.setTrackTrimScope('user:100')
  assert.equal(trackTrim.getTrackTrim('t1')?.introSeconds, 15)

  // Clear removes entry
  trackTrim.clearTrackTrim('t1')
  assert.equal(trackTrim.getTrackTrim('t1'), undefined)
})
