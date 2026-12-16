import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {readFileSync} from 'node:fs'
import {createElement} from 'react'
import {JSDOM} from 'jsdom'
import {render, waitFor} from '@testing-library/react'

const {QueryClient, QueryClientProvider} = createRequire(import.meta.url)('@tanstack/react-query')

globalThis.r12Core = {state: null, identity: 'session-1', clock: undefined, listeners: new Set()}
const coreBuild = await build({
  stdin: {
    contents: `
      export * from './src/features/lyrics/lyricPresentation'
      export {getPlayerReadonlyState} from './src/features/player/playerShell'
      export {createLyricClock} from './src/features/lyrics/lyricClock'
      export {lyricAt, floatingDisplaySlots} from './src/domain/lyricTimeline'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'r12-core-mocks',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => {
          if (!args.path.startsWith('.') && !args.path.startsWith('/')) return undefined
          const resolved = resolve(args.resolveDir, args.path)
            .replaceAll('\\', '/')
            .replace(/\.(?:ts|tsx|mjs|js)$/, '')
          if (resolved.endsWith('/src/features/player/playerStore')) return {path: 'playerStore', namespace: 'r12core'}
          if (resolved.endsWith('/src/services/bindings.gen')) return {path: 'bindings', namespace: 'r12core'}
          return undefined
        })
        builder.onLoad({filter: /.*/, namespace: 'r12core'}, ({path}) => {
          if (path === 'playerStore')
            return {
              loader: 'js',
              contents: `
                export const usePlayerStore = selector => selector(globalThis.r12Core.state)
                usePlayerStore.getState = () => globalThis.r12Core.state
                usePlayerStore.subscribe = listener => {
                  globalThis.r12Core.listeners.add(listener)
                  return () => globalThis.r12Core.listeners.delete(listener)
                }
                export const logicalPlaybackIdentity = () => globalThis.r12Core.identity
                export const playbackClock = () => (globalThis.r12Core.clock ? globalThis.r12Core.clock() : globalThis.r12Core.state.progressSeconds)
                export const playbackRates = [0.75, 1, 1.5, 2]
                export const reloadCurrentAudioSource = () => {}
              `
            }
          return {loader: 'js', contents: `export const commands = {}`}
        })
      }
    }
  ]
})
const coreModule = {exports: {}}
new Function('require', 'module', 'exports', coreBuild.outputFiles[0].text)(createRequire(import.meta.url), coreModule, coreModule.exports)
const core = coreModule.exports

const makeTrack = (id = 'track-1', extra = {}) => ({
  id,
  source: {provider: 'bilibili', bvid: 'BVtest', cid: 1, page: 1, aid: 1, uploaderName: 'UP主'},
  title: '测试歌曲',
  artist: '歌手甲',
  durationSeconds: 240,
  ...extra
})

const lyricLines = [
  {timeMs: 0, text: '第一句'},
  {timeMs: 1000, text: '第二句'},
  {timeMs: 1500, text: '第三句'},
  {timeMs: 2000, text: '第四句'},
  {timeMs: 2500, text: '第五句'},
  {timeMs: 3000, text: '第六句'}
]

const playbackState = (overrides = {}) => ({
  current: makeTrack(),
  status: 'paused',
  progressSeconds: 0,
  durationSeconds: 240,
  rate: 1,
  ...overrides
})

function snapshotAt(overrides = {}, identity = 'session-1') {
  globalThis.r12Core.state = playbackState(overrides)
  globalThis.r12Core.identity = identity
  return core.getLyricPlaybackSnapshot()
}

function resolvePair(snapshot, extra = {}) {
  const input = {
    playback: snapshot,
    storedLines: extra.storedLines ?? lyricLines,
    storedBiasMs: extra.storedBiasMs ?? 0,
    syncedLyrics: extra.syncedLyrics ?? true,
    ...(extra.chapter ? {chapter: extra.chapter} : {}),
    ...(extra.subtitles ? {subtitles: extra.subtitles} : {}),
    ...(extra.holdUntilNext !== undefined ? {holdUntilNext: extra.holdUntilNext} : {})
  }
  return [core.resolveLyricTimeline(input), core.resolveLyricTimeline(input)]
}

function highlight(timeline, seconds) {
  const index = timeline.lineIndexAt(seconds)
  return {index, text: index >= 0 ? (timeline.lines[index]?.text ?? null) : null}
}

function assertSynced(pair, seconds) {
  const [first, second] = pair
  assert.deepEqual(highlight(first, seconds), highlight(second, seconds))
  assert.equal(first.source, second.source)
  assert.equal(first.biasMs, second.biasMs)
  assert.equal(first.timed, second.timed)
  assert.equal(first.holdUntilNext, second.holdUntilNext)
  assert.equal(first.title, second.title)
  assert.equal(first.artist, second.artist)
  assert.equal(first.activeChapterIndex, second.activeChapterIndex)
  assert.equal(first.timeMsAt(seconds), second.timeMsAt(seconds))
  assert.equal(first.playback, second.playback)
  return highlight(first, seconds)
}

test('read-only playback snapshot freezes state and rejects mutations', () => {
  globalThis.r12Core.state = playbackState({status: 'playing', progressSeconds: 12})
  globalThis.r12Core.identity = 'session-freeze'
  const readonly = core.getPlayerReadonlyState()
  assert.throws(() => {
    readonly.progressSeconds = 20
  }, TypeError)
  assert.throws(() => {
    readonly.current.title = '被修改'
  }, TypeError)
  assert.throws(() => {
    delete readonly.current
  }, TypeError)
  assert.throws(() => {
    readonly.current.source.cid = 2
  }, TypeError)

  const snapshot = core.getLyricPlaybackSnapshot()
  assert.ok(Object.isFrozen(snapshot))
  assert.equal(snapshot.trackId, 'track-1')
  assert.equal(snapshot.playbackIdentity, 'session-freeze')
  assert.equal(snapshot.title, '测试歌曲')
  assert.equal(snapshot.artist, '歌手甲')
  assert.equal(snapshot.status, 'playing')
  assert.equal(snapshot.playing, true)
  assert.equal(snapshot.progressSeconds, 12)
  assert.equal(snapshot.durationSeconds, 240)
  assert.equal(snapshot.rate, 1)
  assert.throws(() => {
    snapshot.progressSeconds = 99
  }, TypeError)
  assert.throws(() => {
    snapshot.title = '被修改'
  }, TypeError)
  assert.throws(() => {
    delete snapshot.trackId
  }, TypeError)

  const empty = core.createLyricPlaybackSnapshot({current: null, status: 'paused', progressSeconds: 0, durationSeconds: 0, rate: 1}, 'empty', () => 0)
  assert.ok(Object.isFrozen(empty))
  assert.equal(empty.trackId, '')
  assert.equal(empty.title, '')
  assert.equal(empty.artist, '')
  assert.equal(empty.playing, false)
  assert.equal(empty.status, 'paused')
  assert.throws(() => {
    empty.status = 'playing'
  }, TypeError)
})

test('shared lyric timeline stays synchronized across pause and forward/backward seeks', () => {
  let snapshot = snapshotAt({status: 'playing', progressSeconds: 1.1})
  let pair = resolvePair(snapshot)
  assertSynced(pair, 1.1)
  assert.equal(highlight(pair[0], 1.1).text, '第二句')
  const beforePause = pair[0]

  snapshot = snapshotAt({status: 'paused', progressSeconds: 1.1})
  pair = resolvePair(snapshot)
  assert.equal(pair[0].playback.playing, false)
  assert.equal(pair[0].playback.status, 'paused')
  assertSynced(pair, 1.1)
  assert.equal(highlight(pair[0], 1.1).text, '第二句')
  assert.equal(highlight(pair[0], 1.1).index, highlight(beforePause, 1.1).index)

  snapshot = snapshotAt({status: 'playing', progressSeconds: 2.6})
  pair = resolvePair(snapshot)
  assertSynced(pair, 2.6)
  assert.equal(highlight(pair[0], 2.6).text, '第五句')
  const forward = pair[0]

  snapshot = snapshotAt({status: 'playing', progressSeconds: 0.4})
  pair = resolvePair(snapshot)
  assertSynced(pair, 0.4)
  assert.equal(highlight(pair[0], 0.4).text, '第一句')
  assert.ok(highlight(pair[0], 0.4).index < highlight(forward, 2.6).index)
  assert.equal(forward.playback.progressSeconds, 2.6, 'older snapshots stay unchanged after a backward seek')
  assert.equal(forward.lineIndexAt(2.6), 4)
})

test('shared lyric timeline follows playback rate changes including lyric clock interpolation', () => {
  const lines = [
    {timeMs: 0, text: '零'},
    {timeMs: 1000, text: '一'},
    {timeMs: 1500, text: '二'},
    {timeMs: 2000, text: '三'}
  ]
  const expected = new Map([
    [0.75, {position: 1.375, text: '一'}],
    [1, {position: 1.5, text: '二'}],
    [1.5, {position: 1.75, text: '二'}],
    [2, {position: 2, text: '三'}]
  ])
  try {
    for (const rate of [0.75, 1, 1.5, 2]) {
      const clock = core.createLyricClock()
      const id = 'track-rate'
      clock.update({id, position: 1, playing: true, rate}, 0)
      clock.update({id, position: 1 + 0.25 * rate, playing: true, rate}, 250)
      globalThis.r12Core.clock = () => clock.position(500)
      globalThis.r12Core.state = playbackState({current: makeTrack(id), status: 'playing', progressSeconds: 1, rate})
      globalThis.r12Core.identity = `session-rate-${rate}`
      const snapshot = core.getLyricPlaybackSnapshot()
      assert.equal(snapshot.rate, rate)
      assert.equal(snapshot.playing, true)
      const pair = resolvePair(snapshot, {storedLines: lines})
      const position = snapshot.clockSeconds()
      assert.ok(Math.abs(position - expected.get(rate).position) < 1e-9, `rate ${rate} interpolated to ${position}`)
      for (const timestamp of [0, 0.5, 1, 1.5, position, 2.2]) assertSynced(pair, timestamp)
      assert.equal(highlight(pair[0], position).text, expected.get(rate).text)
    }
  } finally {
    globalThis.r12Core.clock = undefined
  }
})

test('shared lyric timeline follows chapter switches, chapter bias and subtitle overrides', () => {
  const chapter0Lines = [
    {timeMs: 0, text: '章节零甲'},
    {timeMs: 2000, text: '章节零乙'}
  ]
  const chapter1Lines = [
    {timeMs: 1000, text: '章节一甲'},
    {timeMs: 3000, text: '章节一乙'}
  ]
  const chapter0 = {index: 0, title: '第一章', artist: '歌手甲', lines: chapter0Lines, timed: true, biasDeltaMs: 250}
  const chapter1 = {index: 1, title: '第二章', artist: '歌手乙', lines: chapter1Lines, timed: true, biasDeltaMs: -150}
  const snapshot = snapshotAt({status: 'playing', progressSeconds: 1.5})

  let pair = resolvePair(snapshot, {chapter: chapter0, storedBiasMs: 900, storedLines: lyricLines})
  assert.equal(pair[0].source, 'chapter')
  assert.equal(pair[0].activeChapterIndex, 0)
  assert.equal(pair[0].biasMs, 250)
  assert.equal(pair[0].title, '第一章')
  assert.equal(pair[0].artist, '歌手甲')
  assert.equal(pair[0].lines, chapter0Lines)
  assertSynced(pair, 1.5)
  assert.equal(highlight(pair[0], 1.5).text, '章节零甲')
  assert.equal(highlight(pair[0], 2.3).text, '章节零乙')

  pair = resolvePair(snapshot, {chapter: chapter1, storedBiasMs: 900, storedLines: lyricLines})
  assert.equal(pair[0].source, 'chapter')
  assert.equal(pair[0].activeChapterIndex, 1)
  assert.equal(pair[0].biasMs, -150)
  assert.equal(pair[0].title, '第二章')
  assert.equal(pair[0].artist, '歌手乙')
  assert.equal(pair[0].lines, chapter1Lines)
  assertSynced(pair, 1.5)
  assert.equal(highlight(pair[0], 1.5).text, '章节一甲')
  assert.equal(highlight(pair[0], 2.9).text, '章节一乙')

  pair = resolvePair(snapshot, {chapter: chapter0, storedBiasMs: 900, storedLines: lyricLines})
  assert.equal(pair[0].activeChapterIndex, 0)
  assert.equal(pair[0].biasMs, 250)
  assert.equal(highlight(pair[0], 1.5).text, '章节零甲')

  const captionLines = [
    {timeMs: 0, text: '字幕零'},
    {timeMs: 1200, text: '字幕一'}
  ]
  const subtitles = {active: true, scope: 'scope-a', expectedScope: 'scope-a', lines: captionLines}
  pair = resolvePair(snapshot, {chapter: chapter0, storedBiasMs: 900, subtitles})
  assert.equal(pair[0].source, 'subtitles')
  assert.equal(pair[0].biasMs, 0)
  assert.equal(pair[0].lines, captionLines)
  assert.equal(pair[0].title, '第一章')
  assertSynced(pair, 1.5)
  assert.equal(highlight(pair[0], 1.5).text, '字幕一')

  pair = resolvePair(snapshot, {chapter: chapter0, storedBiasMs: 900, subtitles: {...subtitles, scope: 'scope-b'}})
  assert.equal(pair[0].source, 'chapter')
  assert.equal(pair[0].biasMs, 250)
  assert.equal(highlight(pair[0], 1.5).text, '章节零甲')

  pair = resolvePair(snapshot, {chapter: chapter0, storedBiasMs: 900, subtitles: {...subtitles, active: false}})
  assert.equal(pair[0].source, 'chapter')
  assert.equal(pair[0].biasMs, 250)

  pair = resolvePair(snapshot, {storedBiasMs: 900, subtitles: {...subtitles, active: false}})
  assert.equal(pair[0].source, 'lyrics')
  assert.equal(pair[0].biasMs, 900)
  assert.equal(pair[0].lines, lyricLines)

  const single = [{timeMs: 1000, endTimeMs: 1500, text: '结束'}]
  const held = core.resolveLyricTimeline({playback: snapshot, storedLines: single, storedBiasMs: 0, syncedLyrics: true})
  assert.equal(held.holdUntilNext, true)
  assert.equal(held.lineIndexAt(5), 0)
  const notHeld = core.resolveLyricTimeline({playback: snapshot, storedLines: single, storedBiasMs: 0, syncedLyrics: true, holdUntilNext: false})
  assert.equal(notHeld.lineIndexAt(5), -1)

  const chapters = [
    {startMs: 0, title: '第一章'},
    {startMs: 60000, title: '第二章'}
  ]
  const songs = [
    {official: true, startMs: 0, chapterTitle: '第一章', title: '歌一', artist: '甲', lyrics: '[00:01.00]第一章歌词', translation: '', romanization: '', biasMs: 0},
    {official: true, startMs: 60000, chapterTitle: '第二章', title: '歌二', artist: '乙', lyrics: '[00:02.00]第二章歌词', translation: '', romanization: '', biasMs: 500}
  ]
  const resolved0 = core.resolveChapterForSnapshot(snapshotAt({status: 'paused', progressSeconds: 1, durationSeconds: 240}), chapters, songs, true)
  assert.equal(resolved0.index, 0)
  assert.equal(resolved0.title, '歌一')
  assert.equal(resolved0.lines[0].text, '第一章歌词')
  const resolved1 = core.resolveChapterForSnapshot(snapshotAt({status: 'paused', progressSeconds: 61, durationSeconds: 240}), chapters, songs, true)
  assert.equal(resolved1.index, 1)
  assert.equal(resolved1.title, '歌二')
  assert.equal(resolved1.biasMs, 500)
  assert.equal(resolved1.lines[0].text, '第二章歌词')
})

test('shared lyric timeline resets cleanly on same-track replay with a new playback identity', () => {
  const track = makeTrack('repeat-track', {artist: '歌手甲'})
  const oldClock = () => 2.7
  const newClock = () => 0
  globalThis.r12Core.clock = oldClock
  let snapshot = snapshotAt({current: track, status: 'playing', progressSeconds: 2.7}, 'session-1')
  let pair = resolvePair(snapshot)
  assert.equal(snapshot.playbackIdentity, 'session-1')
  assert.equal(snapshot.clockSeconds(), 2.7)
  assertSynced(pair, 2.7)
  assert.equal(highlight(pair[0], 2.7).text, '第五句')
  const before = pair[0]
  const beforeSnapshot = snapshot

  globalThis.r12Core.clock = newClock
  snapshot = snapshotAt({current: track, status: 'playing', progressSeconds: 0}, 'session-2')
  pair = resolvePair(snapshot)
  assert.equal(snapshot.trackId, 'repeat-track')
  assert.equal(snapshot.trackId, beforeSnapshot.trackId)
  assert.equal(snapshot.playbackIdentity, 'session-2')
  assert.notEqual(snapshot.playbackIdentity, beforeSnapshot.playbackIdentity)
  assert.equal(snapshot.progressSeconds, 0)
  assert.equal(snapshot.clockSeconds(), 0)
  assertSynced(pair, 0)
  assert.equal(highlight(pair[0], 0).text, '第一句')
  assert.equal(highlight(pair[0], 2.7).text, '第五句')

  assert.equal(beforeSnapshot.progressSeconds, 2.7)
  assert.equal(beforeSnapshot.playbackIdentity, 'session-1')
  assert.equal(before.playback.progressSeconds, 2.7)
  assert.equal(before.playback.playbackIdentity, 'session-1')
  assert.equal(before.lineIndexAt(2.7), 4)
  globalThis.r12Core.clock = undefined
})

const uiMocks = {
  platform: `export const isMobile=false,isIOS=false,isOHOS=false,isAndroid=false,isLargeScreen=false;`,
  ScrollingTrackTitle: `import {createElement} from 'react';export const ScrollingTrackTitle=({enabled,text})=>createElement('h1',{'data-marquee-enabled':enabled},text);`,
  useCompactLayout: `export const useCompactLayout=()=>false;export const useTabletWidth=()=>true;`,
  playerStore: `
    export const usePlayerStore = selector => selector(globalThis.r12Ui.state)
    usePlayerStore.getState = () => globalThis.r12Ui.state
    usePlayerStore.subscribe = listener => {
      globalThis.r12Ui.listeners.add(listener)
      return () => globalThis.r12Ui.listeners.delete(listener)
    }
    export const logicalPlaybackIdentity = () => globalThis.r12Ui.session
    export const playbackClock = () => (globalThis.r12Ui.clock ? globalThis.r12Ui.clock() : globalThis.r12Ui.state.progressSeconds)
    export const playbackRates = [0.75, 1, 1.5, 2]
    export const reloadCurrentAudioSource = () => {}
  `,
  floatingLyrics: `export const useFloatingLyrics=selector=>selector({error:''});export const clearFloatingLyricsError=()=>{};`,
  useBiliSubtitles: `export const useBiliSubtitles=()=>globalThis.r12Ui.subtitles;`,
  useAutoLyricAlignment: `export const useAutoLyricAlignment=()=>({busy:false,message:'',failed:false,openBiasEditor(){}});export const editingBias=()=>false;export const watchEditors=()=>()=>{};`,
  useSourceTitleMetadata: `export const useSourceTitleMetadata=()=>globalThis.r12Ui.detail;`,
  CommentsPanel: `import {createElement} from 'react';export const CommentsPanel=({aid})=>createElement('output',{'data-comment-aid':aid});`,
  useArtworkFit: `export const useArtworkFit=()=>({stage:{current:null},onRatio(){}});`,
  mobileAudio: `export const controlMobileAudio=async(...args)=>globalThis.r12Ui.native?.push(args);`,
  offlinePlayback: `export const useOfflinePlayback=selector=>selector(globalThis.r12Ui);export const isPlaybackOffline=()=>false;`,
  usePlaybackChapters: `export const usePlaybackChapters=()=>({items:[],directoryOpen:false});`,
  useChapterSongs: `export const useChapterSongs=()=>({query:{data:undefined},save:async()=>{globalThis.r12Ui.counts.saveChapterSongs++;return undefined}});`,
  danmaku: `export const useLargeDanmaku=()=>({visible:false});export const LargeDanmakuSettings=()=>null;`,
  videoDiagnostics: `export const getDiagnosticVideoSource=async()=>({videoUrl:'/video',codecs:'avc1',diagnostic:{}});export const videoSourceIssue=cause=>({message:(cause&&cause.message)||String(cause)});`,
  SyncedVideo: `import {createElement} from 'react';export const SyncedVideo=()=>createElement('video');`,
  trackActionStore: `export const chooseTrackPlaylist=()=>{};`,
  desktopApi: `
    const hit = name => {
      globalThis.r12Ui.counts[name] = (globalThis.r12Ui.counts[name] || 0) + 1
    }
    export const getStoredLyrics = async () => {
      hit('getStoredLyrics')
      return globalThis.r12Ui.stored
    }
    export const saveStoredLyrics = async () => {
      hit('saveStoredLyrics')
      return null
    }
    export const setStoredLyricsBias = async (trackId, biasMs, expected) => {
      hit('setStoredLyricsBias')
      return {...expected, biasMs}
    }
    export const saveLyricsWithMetadata = async () => {
      hit('saveStoredLyrics')
      return null
    }
    export const enrichStoredLyricLines = async () => {
      hit('enrichStoredLyricLines')
      return null
    }
    export const getDanmaku = async () => null
    export const clearStoredLyrics = async () => null
    export const getVideoSource = async () => null
    export const getVideoParts = async () => ({parts: []})
    export const getVideoDescription = async () => null
    export const lyricMatchVersion = async () => null
    export const searchMetadataCatalog = async () => null
    export const searchLyrics = async () => ({candidates: []})
    export const commandErrorMessage = cause => (cause && cause.message) || String(cause)
    export const toTrackInput = track => track
    export const inDesktopShell = true
  `,
  'bindings.gen': `
    export const commands = {
      getChapterSongs: async () => {
        globalThis.r12Ui.counts.getChapterSongs++
        return {session: 'session', revision: 'r1', chapterRevision: 'c1', songs: []}
      },
      saveChapterSongs: async () => {
        globalThis.r12Ui.counts.saveChapterSongs++
        return {session: 'session', revision: 'r1', chapterRevision: 'c1', songs: []}
      },
      extensionDispatch: async () => {
        globalThis.r12Ui.counts.extension_dispatch++
        return null
      }
    }
  `,
  event: `export const listen=async()=>()=>{};`,
  core: `export const isTauri=()=>false;export const invoke=async(command)=>{if(command==='extension_dispatch')globalThis.r12Ui.counts.extension_dispatch++;return null};`
}
for (const [module, names] of Object.entries({
  SeekRange: ['SeekRange'],
  FloatingLyricsToggle: ['FloatingLyricsToggle'],
  SeasonBrowser: ['SeasonBrowser'],
  MobilePlaybackRate: ['MobilePlaybackRate', 'PlaybackRateEntry'],
  PlaybackSettings: ['PlaybackSettings'],
  SleepTimer: ['SleepTimerEntry'],
  MetadataDialog: ['MetadataDialog'],
  PlayingVideoReplacement: ['PlayingVideoReplacement'],
  TouchOptions: ['TouchOptions'],
  MobilePartsPage: ['MobilePartsPage'],
  TrackLyricsDialog: ['TrackLyricsDialog'],
  DanmakuCanvas: ['DanmakuCanvas'],
  LyricsBiasControl: ['LyricsBiasControl'],
  LyricSearch: ['LargeLyricSearch'],
  PlaybackError: ['CopyPlaybackDiagnostics'],
  ChapterDirectory: ['ChapterDirectory'],
  ChapterSongEditor: ['ChapterSongEditor'],
  ChapterTrigger: ['ChapterTrigger'],
  ChapterSeekRange: ['ChapterSeekRange']
}))
  uiMocks[module] = names.map(name => `export const ${name}=()=>null;`).join('')
uiMocks.PlaybackError += `export const PlaybackErrorText=({issue})=>issue.message;`

async function buildLyricsView() {
  const bundle = await build({
    entryPoints: ['src/features/lyrics/LyricsView.tsx'],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    loader: {'.css': 'empty'},
    external: ['react', 'react-dom', 'react/jsx-runtime', '@tanstack/react-query'],
    plugins: [
      {
        name: 'r12-ui-mocks',
        setup(builder) {
          builder.onResolve({filter: /.*/}, args => {
            const name = args.path.split('/').at(-1)
            if (Object.hasOwn(uiMocks, name)) return {path: name, namespace: 'fixture'}
            return undefined
          })
          builder.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: uiMocks[args.path], loader: 'js'}))
        }
      }
    ]
  })
  const module = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}

const allowedPresentationActions = new Set(['seek', 'togglePlay', 'adjustBias', 'selectChapter', 'cycleSupplement'])
const shellNavigationKeys = ['onClose', 'onMiniPlayer', 'onOpenSleepTimer', 'onOpenCollection']

function assertPresentationModels(models) {
  for (const model of models) {
    for (const key of Object.keys(model.actions)) assert.ok(allowedPresentationActions.has(key), `unexpected action ${key}`)
    for (const key of shellNavigationKeys) assert.equal(key in model.actions, false)
    if (model.timeline.source === 'lyrics') assert.equal(model.timeline.biasMs, 250)
    if (model.timeline.source === 'chapter' || model.timeline.source === 'subtitles') assert.equal(model.timeline.biasMs, 0)
  }
}

test('presentation swaps stay isolated from lyric loading, persistence, audio and plugins', async () => {
  const dom = new JSDOM('<main></main><div id="lyrics-dock-actions"></div>', {url: 'http://localhost', pretendToBeVisual: true})
  const globals = ['window', 'document', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'HTMLElement', 'HTMLVideoElement', 'ResizeObserver']
  const previous = globals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  for (const name of globals) {
    const value = name === 'window' ? dom.window : dom.window[name]
    Object.defineProperty(globalThis, name, {configurable: true, writable: true, value})
  }
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
  dom.window.matchMedia = media => ({media, matches: media === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {}})
  dom.window.HTMLElement.prototype.scrollTo = function ({top}) {
    this.scrollTop = top
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const audioCounts = {audio: 0, audioContext: 0}
  const previousAudio = globalThis.Audio
  const previousAudioContext = globalThis.AudioContext
  const previousWebkitAudioContext = globalThis.webkitAudioContext
  class CountingAudio {
    constructor() {
      audioCounts.audio++
    }
  }
  class CountingAudioContext {
    constructor() {
      audioCounts.audioContext++
    }
  }
  globalThis.Audio = CountingAudio
  globalThis.AudioContext = CountingAudioContext
  globalThis.webkitAudioContext = CountingAudioContext
  const {LyricsView} = await buildLyricsView()

  const lines = [
    {timeMs: 0, text: '第一句'},
    {timeMs: 1000, text: '第二句'},
    {timeMs: 2000, text: '第三句'}
  ]
  const stored = {
    trackId: 'track-ui',
    provider: 'local',
    providerLyricId: '1',
    rawText: '[00:00.00]第一句\n[00:01.00]第二句\n[00:02.00]第三句',
    parsedJson: JSON.stringify(lines),
    biasMs: 250,
    biasSource: 'manual',
    selectedManually: true,
    writeToken: 'token-1',
    accountSession: 'session-ui-1'
  }
  const track = {
    id: 'track-ui',
    source: {provider: 'bilibili', bvid: 'BVtest', cid: 1, page: 1, aid: 1, uploaderName: 'UP主'},
    title: '界面歌曲',
    artist: '歌手界面',
    durationSeconds: 240,
    coverUrl: ''
  }
  const chapterLines0 = [
    {timeMs: 0, text: '章节零甲'},
    {timeMs: 1200, text: '章节零乙'}
  ]
  const chapterLines1 = [
    {timeMs: 0, text: '章节一甲'},
    {timeMs: 1200, text: '章节一乙'}
  ]
  const chapterModel = (index, title, artist, linesForChapter) => ({
    index,
    title,
    artist,
    biasMs: 100,
    timed: true,
    lines: linesForChapter
  })
  let chapters = {
    items: [
      {startMs: 0, title: '第一章'},
      {startMs: 60000, title: '第二章'}
    ],
    directoryOpen: false,
    duration: 240,
    origin: 'official',
    activeIndex: 0,
    songLibrary: {query: {}},
    isCurrent: () => true,
    seek() {}
  }
  const fixture = {seekCalls: [], toggleCalls: 0}
  const makeState = (overrides = {}) => ({
    current: track,
    status: 'paused',
    progressSeconds: 1.5,
    durationSeconds: 240,
    rate: 1,
    seek(seconds) {
      fixture.seekCalls.push(seconds)
      globalThis.r12Ui.state = {...globalThis.r12Ui.state, progressSeconds: seconds}
    },
    toggle() {
      fixture.toggleCalls++
      globalThis.r12Ui.state = {...globalThis.r12Ui.state, status: globalThis.r12Ui.state.status === 'playing' ? 'paused' : 'playing'}
    },
    ...overrides
  })
  const setPlayback = patch => {
    globalThis.r12Ui.state = {...globalThis.r12Ui.state, ...patch}
  }
  const counts = {
    getStoredLyrics: 0,
    saveStoredLyrics: 0,
    setStoredLyricsBias: 0,
    saveChapterSongs: 0,
    getChapterSongs: 0,
    extension_dispatch: 0,
    enrichStoredLyricLines: 0
  }
  globalThis.r12Ui = {
    state: makeState(),
    session: 'session-ui-1',
    clock: undefined,
    listeners: new Set(),
    counts,
    stored,
    subtitles: {choices: [], toggle() {}, active: false, preferred: false, busy: false, message: '', lines: undefined},
    detail: {bvid: 'BVtest', aid: 1, parts: []},
    offline: false,
    native: [],
    models: []
  }
  const shellCalls = {onClose: 0, onMiniPlayer: 0, onOpenSleepTimer: 0, onOpenCollection: 0}
  const noop = () => {}
  const customRenderer = model => {
    globalThis.r12Ui.models.push(model)
    return createElement('div', {'data-custom-presentation': '1', 'data-active-index': String(model.activeIndex), 'data-source': model.timeline.source}, model.timeline.lines[model.activeIndex]?.text ?? '')
  }
  const tree = renderPresentation =>
    createElement(
      QueryClientProvider,
      {client},
      createElement(LyricsView, {
        open: true,
        chapters,
        fullscreenRequested: false,
        setVideoFullscreen: noop,
        onClose: () => {
          shellCalls.onClose++
        },
        onMiniPlayer: () => {
          shellCalls.onMiniPlayer++
        },
        onOpenSleepTimer: () => {
          shellCalls.onOpenSleepTimer++
        },
        onFavorite: noop,
        favoritePending: false,
        onOpenCollection: () => {
          shellCalls.onOpenCollection++
        },
        renderPresentation
      })
    )
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
  const view = render(tree(undefined), {container: document.querySelector('main')})
  try {
    await waitFor(() => assert.equal(counts.getStoredLyrics, 1))
    await waitFor(() => assert.match(document.querySelector('.lyrics-scroll')?.textContent ?? '', /第二句/))
    const baseline = {...counts}
    assert.equal(baseline.saveStoredLyrics, 0)
    assert.equal(baseline.setStoredLyricsBias, 0)
    assert.equal(baseline.saveChapterSongs, 0)
    assert.equal(baseline.extension_dispatch, 0)
    assert.equal(audioCounts.audio, 0)
    assert.equal(audioCounts.audioContext, 0)

    const defaultActive = () => document.querySelector('.lyrics-scroll p.active')?.textContent ?? ''
    const custom = () => document.querySelector('[data-custom-presentation]')
    const swap = renderPresentation => {
      view.rerender(tree(renderPresentation))
    }

    // Default -> second presentation.
    swap(customRenderer)
    assert.equal(custom()?.textContent, '第二句')
    assert.equal(custom()?.getAttribute('data-active-index'), '1')
    assert.equal(custom()?.getAttribute('data-source'), 'lyrics')
    assert.equal(globalThis.r12Ui.models.at(-1).timeline.biasMs, 250)

    // Playing: swap repeatedly between the default and the second presentation,
    // and verify the presentation model exposes one unified clock/timeMsAt/lineIndexAt!
    setPlayback({status: 'playing', progressSeconds: 1.6})
    for (let round = 0; round < 3; round++) {
      swap(undefined)
      assert.match(defaultActive(), /第二句/)
      swap(customRenderer)
      assert.equal(custom()?.textContent, '第二句')
      const playingModel = globalThis.r12Ui.models.at(-1)
      assert.equal(playingModel.clock(), 1350)
      assert.equal(playingModel.timeline.timeMsAt(), 1350)
      assert.equal(playingModel.timeline.lineIndexAt(), 1)
      assert.equal(playingModel.activeIndex, 1)
      assert.equal(playingModel.timeline.holdUntilNext, true)
    }

    // Normal lyrics with endTimeMs continue holding highlight through gaps.
    globalThis.r12Ui.subtitles = {
      choices: [],
      toggle() {},
      active: false,
      preferred: false,
      busy: false,
      message: '',
      lines: undefined
    }
    const normalGapSnapshot = core.createLyricPlaybackSnapshot({current: track, status: 'playing', progressSeconds: 1.5, durationSeconds: 240, rate: 1}, 'session-ui-1', () => 1.5)
    const normalGapTimeline = core.resolveLyricTimeline({
      playback: normalGapSnapshot,
      storedLines: [
        {timeMs: 0, endTimeMs: 1200, text: '普通甲'},
        {timeMs: 2200, endTimeMs: 3000, text: '普通乙'}
      ],
      storedBiasMs: 0,
      syncedLyrics: true
    })
    assert.equal(normalGapTimeline.holdUntilNext, true)
    assert.equal(normalGapTimeline.lineIndexAt(), 0)

    // Paused: swap repeatedly again.
    setPlayback({status: 'paused', progressSeconds: 1.5})
    for (let round = 0; round < 3; round++) {
      swap(customRenderer)
      assert.equal(custom()?.textContent, '第二句')
      swap(undefined)
      assert.match(defaultActive(), /第二句/)
    }

    // Seeking: forward through the presentation actions, then swap while showing the new line.
    swap(customRenderer)
    const seekAction = globalThis.r12Ui.models.at(-1).actions.seek
    seekAction(2.4)
    assert.deepEqual(fixture.seekCalls, [2.4])
    assert.equal(globalThis.r12Ui.state.progressSeconds, 2.4)
    for (let round = 0; round < 2; round++) {
      swap(undefined)
      assert.match(defaultActive(), /第三句/)
      swap(customRenderer)
      assert.equal(custom()?.textContent, '第三句')
      assert.equal(custom()?.getAttribute('data-active-index'), '2')
    }
    swap(undefined)
    swap(customRenderer)

    // Chapter change: chapter 0 -> chapter 1 -> chapter 0 with distinct lyrics.
    setPlayback({progressSeconds: 1.5})
    chapters = {...chapters, activeIndex: 1, song: chapterModel(1, '章节一歌', '歌手一', chapterLines1)}
    swap(undefined)
    assert.match(defaultActive(), /章节一乙/)
    swap(customRenderer)
    assert.equal(custom()?.getAttribute('data-source'), 'chapter')
    assert.equal(custom()?.textContent, '章节一乙')
    const chapterOneModel = globalThis.r12Ui.models.at(-1)
    assert.equal(chapterOneModel.timeline.title, '章节一歌')
    assert.equal(chapterOneModel.timeline.artist, '歌手一')
    assert.equal(chapterOneModel.timeline.biasMs, 0)

    chapters = {...chapters, activeIndex: 0, song: chapterModel(0, '章节零歌', '歌手零', chapterLines0)}
    for (let round = 0; round < 2; round++) {
      swap(undefined)
      assert.match(defaultActive(), /章节零乙/)
      swap(customRenderer)
      assert.equal(custom()?.textContent, '章节零乙')
      assert.equal(globalThis.r12Ui.models.at(-1).timeline.title, '章节零歌')
    }

    // Subtitle override uses zero bias, clears highlight during gaps (endTimeMs=1200 at 1.5s)
    // in BOTH playing and paused states, matching floating lyrics exactly.
    const gappedSubtitles = [
      {timeMs: 0, endTimeMs: 1200, text: '字幕甲'},
      {timeMs: 2200, endTimeMs: 3000, text: '字幕乙'}
    ]
    globalThis.r12Ui.subtitles = {
      choices: [],
      toggle() {},
      active: true,
      preferred: false,
      busy: false,
      message: '',
      lines: gappedSubtitles
    }
    for (const status of ['playing', 'paused']) {
      setPlayback({status, progressSeconds: 1.5})
      swap(undefined)
      assert.equal(defaultActive(), '', `LyricsView must clear subtitle highlight in gap while ${status}`)
      swap(customRenderer)
      const gapModel = globalThis.r12Ui.models.at(-1)
      assert.equal(gapModel.timeline.source, 'subtitles')
      assert.equal(gapModel.timeline.biasMs, 0)
      assert.equal(gapModel.timeline.holdUntilNext, false)
      assert.equal(gapModel.timeline.timeMsAt(), 1500)
      assert.equal(gapModel.timeline.lineIndexAt(), -1)
      assert.equal(gapModel.activeIndex, -1)
      assert.equal(custom()?.getAttribute('data-active-index'), '-1')
      // Match floating lyrics runtime resolution on the exact same playback snapshot:
      const floatingTimeline = core.resolveLyricTimeline({
        playback: core.createLyricPlaybackSnapshot({current: track, status, progressSeconds: 1.5, durationSeconds: 240, rate: 1}, 'session-ui-1', () => 1.5),
        storedLines: lines,
        storedBiasMs: 250,
        syncedLyrics: true,
        subtitles: {active: true, scope: 's1', expectedScope: 's1', lines: gappedSubtitles}
      })
      assert.equal(floatingTimeline.holdUntilNext, false)
      assert.equal(floatingTimeline.lineIndexAt(), -1)
      assert.equal(core.lyricAt(gappedSubtitles, 1500, false), -1)
      const slots = core.floatingDisplaySlots(gappedSubtitles, 1500, true, 'original')
      assert.equal(
        slots.some(slot => slot.active),
        false
      )
    }

    setPlayback({status: 'paused', progressSeconds: 1.5})
    globalThis.r12Ui.subtitles = {
      choices: [],
      toggle() {},
      active: true,
      preferred: false,
      busy: false,
      message: '',
      lines: [
        {timeMs: 0, text: '字幕甲'},
        {timeMs: 1000, text: '字幕乙'}
      ]
    }
    for (let round = 0; round < 2; round++) {
      swap(undefined)
      assert.match(defaultActive(), /字幕乙/)
      swap(customRenderer)
      assert.equal(custom()?.getAttribute('data-source'), 'subtitles')
      assert.equal(custom()?.textContent, '字幕乙')
      assert.equal(globalThis.r12Ui.models.at(-1).timeline.biasMs, 0)
    }
    globalThis.r12Ui.subtitles = {...globalThis.r12Ui.subtitles, active: false, lines: undefined}
    swap(undefined)
    swap(customRenderer)

    // Actions stay presentation-scoped; shell navigation never leaks into the model.
    assertPresentationModels(globalThis.r12Ui.models)
    globalThis.r12Ui.models.at(-1).actions.togglePlay()
    assert.equal(fixture.toggleCalls, 1)
    assert.equal(globalThis.r12Ui.state.status, 'playing')

    assert.equal(counts.getStoredLyrics, baseline.getStoredLyrics, 'presentation swaps must not reload stored lyrics')
    assert.equal(counts.saveStoredLyrics, 0)
    assert.equal(counts.setStoredLyricsBias, 0)
    assert.equal(counts.saveChapterSongs, 0)
    assert.equal(counts.extension_dispatch, 0)
    assert.equal(audioCounts.audio, 0)
    assert.equal(audioCounts.audioContext, 0)
    assert.deepEqual(shellCalls, {onClose: 0, onMiniPlayer: 0, onOpenSleepTimer: 0, onOpenCollection: 0})
  } finally {
    view.unmount()
    client.clear()
    dom.window.close()
    globalThis.Audio = previousAudio
    globalThis.AudioContext = previousAudioContext
    globalThis.webkitAudioContext = previousWebkitAudioContext
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    delete globalThis.r12Ui
  }
})

const floatingStorageKey = 'bilimusic-floating-lyrics-style-v1'
const floatingStorage = new Map([
  [
    floatingStorageKey,
    JSON.stringify({
      fontSize: 30,
      locked: false,
      showUnlockButton: true,
      activeColor: '#112233',
      inactiveColor: '#445566',
      alignment: 'center',
      language: 'bilingual'
    })
  ]
])
let floatingStorageWrites = 0
globalThis.window = new EventTarget()
globalThis.localStorage = {
  getItem: key => floatingStorage.get(key) ?? null,
  setItem: (key, value) => {
    floatingStorageWrites++
    floatingStorage.set(key, value)
  },
  removeItem: key => {
    floatingStorage.delete(key)
  }
}
const floatingBuild = await build({
  stdin: {
    contents: `
      export * from './src/services/floatingLyrics'
      export * from './src/services/floatingLyricsPreferences'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  plugins: [
    {
      name: 'r12-floating-mocks',
      setup(builder) {
        builder.onResolve({filter: /.*/}, args => {
          if (args.path === '@tauri-apps/api/core') return {path: 'tauri', namespace: 'r12floating'}
          if (!args.path.startsWith('.')) return undefined
          const resolved = resolve(args.resolveDir, args.path)
            .replaceAll('\\', '/')
            .replace(/\.(?:ts|tsx|mjs|js)$/, '')
          if (resolved.endsWith('/src/services/platform')) return {path: 'platform', namespace: 'r12floating'}
          if (resolved.endsWith('/src/services/accountScope')) return {path: 'accountScope', namespace: 'r12floating'}
          if (resolved.endsWith('/src/services/desktopApi')) return {path: 'desktopApi', namespace: 'r12floating'}
          return undefined
        })
        builder.onLoad({filter: /.*/, namespace: 'r12floating'}, ({path}) => {
          if (path === 'tauri') return {loader: 'js', contents: `export const invoke=async()=>null`}
          if (path === 'platform') return {loader: 'js', contents: `export const isMobile=false,isIOS=false,isAndroid=false,isOHOS=false`}
          if (path === 'accountScope') return {loader: 'js', contents: `export const accountEpoch=()=>0`}
          return {loader: 'js', contents: `export const inDesktopShell=true`}
        })
      }
    }
  ]
})
const floatingModule = {exports: {}}
new Function('require', 'module', 'exports', floatingBuild.outputFiles[0].text)(createRequire(import.meta.url), floatingModule, floatingModule.exports)
const floating = floatingModule.exports

test('cleared R12 exceptions route state writes through owning services without side effects', () => {
  floating.useFloatingPreferences.setState({
    fontSize: 30,
    locked: false,
    showUnlockButton: true,
    activeColor: '#112233',
    inactiveColor: '#445566',
    alignment: 'center',
    language: 'bilingual'
  })
  floating.useFloatingLyrics.setState({enabled: false, busy: true, error: '旧错误'})
  floating.syncFloatingLyricsEnabled(true)
  assert.deepEqual({...floating.useFloatingLyrics.getState()}, {enabled: true, busy: true, error: '旧错误'})
  floating.syncFloatingLyricsEnabled(false)
  assert.deepEqual({...floating.useFloatingLyrics.getState()}, {enabled: false, busy: true, error: '旧错误'})
  floating.clearFloatingLyricsError()
  assert.deepEqual({...floating.useFloatingLyrics.getState()}, {enabled: false, busy: true, error: ''})
  floating.useFloatingLyrics.setState({busy: false})

  const beforeStorage = floatingStorage.get(floatingStorageKey)
  const beforeWrites = floatingStorageWrites
  floating.applyFloatingPreferencesSnapshot({fontSize: 100, locked: true, activeColor: 'not-a-color'})
  let preferences = floating.useFloatingPreferences.getState()
  assert.equal(preferences.fontSize, 48)
  assert.equal(preferences.locked, true)
  assert.equal(preferences.activeColor, '#b4f3e9')
  assert.equal(preferences.inactiveColor, '#445566')
  assert.equal(preferences.alignment, 'center')
  assert.equal(preferences.language, 'bilingual')
  assert.equal(preferences.showUnlockButton, true)
  assert.equal(floatingStorageWrites, beforeWrites)
  assert.equal(floatingStorage.get(floatingStorageKey), beforeStorage)

  floating.applyFloatingPreferencesSnapshot({language: 'translation', inactiveColor: '#AABBCC'})
  preferences = floating.useFloatingPreferences.getState()
  assert.equal(preferences.fontSize, 48)
  assert.equal(preferences.locked, true)
  assert.equal(preferences.activeColor, '#b4f3e9')
  assert.equal(preferences.inactiveColor, '#aabbcc')
  assert.equal(preferences.alignment, 'center')
  assert.equal(preferences.language, 'translation')
  assert.equal(floatingStorageWrites, beforeWrites)
  assert.equal(floatingStorage.get(floatingStorageKey), beforeStorage)

  const exceptions = JSON.parse(readFileSync(new URL('./fixtures/architecture-exceptions.json', import.meta.url), 'utf8'))
  assert.equal(exceptions.stateWriteExceptions.filter(entry => entry.targetTask === 'R12').length, 0)
  assert.equal(exceptions.directionExceptions.filter(entry => entry.targetTask === 'R12').length, 0)
  assert.ok(exceptions.stateWriteExceptions.every(entry => entry.targetTask !== 'R12'))
})
