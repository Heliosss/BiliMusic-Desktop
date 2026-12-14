import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const mocks = {
  react:
    'export const useRef=(v)=>globalThis.chapterAlignFixture.react.useRef(v);export const useState=(v)=>globalThis.chapterAlignFixture.react.useState(v);export const useEffect=(f,d)=>globalThis.chapterAlignFixture.react.useEffect(f,d);export const useLayoutEffect=(f,d)=>globalThis.chapterAlignFixture.react.useEffect(f,d);export const useCallback=f=>globalThis.chapterAlignFixture.react.useCallback(f);export const useSyncExternalStore=(_,read)=>read();',
  account: 'export const accountEpoch=()=>globalThis.chapterAlignFixture.epoch;',
  player: 'export const logicalPlaybackIdentity=()=>globalThis.chapterAlignFixture.playback;export const usePlayerStore=select=>select();usePlayerStore.getState=()=>({current:globalThis.chapterAlignFixture.playback, durationSeconds:globalThis.chapterAlignFixture.duration});',
  offline: 'export const isPlaybackOffline=()=>Boolean(globalThis.chapterAlignFixture.offline);',
  api: 'export const commandErrorMessage=e=>e instanceof Error ? e.message : String(e);',
  alignment: 'export const automaticLyricBias=(...a)=>globalThis.chapterAlignFixture.calculate(...a);',
  trackAlign: 'export const editingBias=()=>Boolean(globalThis.chapterAlignFixture.editing);export const watchEditors=()=>()=>{};'
}

const built = await build({
  stdin: {
    contents: "export {useChapterAutoAlignment, chapterAlignmentKey, markChapterAlignmentAttempted} from './src/features/chapters/useChapterAutoAlignment'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'chapter-alignment-races',
      setup(b) {
        for (const [filter, path] of [
          [/^react$/, 'react'],
          [/services\/accountScope$/, 'account'],
          [/player\/playerStore$/, 'player'],
          [/player\/offlinePlayback$/, 'offline'],
          [/services\/desktopApi$/, 'api'],
          [/lyrics\/autoAlignment$/, 'alignment'],
          [/lyrics\/useAutoLyricAlignment$/, 'trackAlign']
        ]) {
          b.onResolve({filter}, () => ({path, namespace: 'mock'}))
        }
        b.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => ({contents: mocks[path]}))
      }
    }
  ]
})

const mod = {exports: {}}
new Function('require', 'module', 'exports', built.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports)

const deferred = () => {
  let resolve, reject
  const promise = new Promise((_resolve, _reject) => {
    resolve = _resolve
    reject = _reject
  })
  return {promise, resolve, reject}
}
const turn = () => new Promise(setImmediate)
let seq = 0

function makeSong(overrides = {}) {
  return {
    official: true,
    startMs: 120_000,
    chapterTitle: `第${++seq}首`,
    title: '测试歌曲',
    artist: '测试歌手',
    lyrics: '[00:10.00]风吹过树梢轻轻哼着旋律\n[00:18.00]当熟悉的歌再次响起\n[00:26.00]把每段旅程写进音符里',
    translation: '',
    romanization: '',
    biasMs: 0,
    ...overrides
  }
}

function setup(overrides = {}) {
  const slots = []
  const effects = []
  let cursor = 0
  const song = overrides.song ?? makeSong()
  const items = [{startMs: song.startMs, title: song.chapterTitle, endMs: song.startMs + 200_000}]
  const f = (globalThis.chapterAlignFixture = {
    epoch: 0,
    playback: {id: 'track-1', durationSeconds: 1800, source: {provider: 'bilibili', bvid: 'BV1chapter', cid: 42}},
    duration: 1800,
    offline: false,
    editing: false,
    calls: [],
    writes: [],
    aligned: [],
    calculate: async (...args) => {
      f.calls.push(args)
      return {ok: true, biasMs: 3400}
    }
  })
  f.react = {
    useRef(v) {
      const i = cursor++
      slots[i] ??= {current: v}
      return slots[i]
    },
    useState(v) {
      const i = cursor++
      slots[i] ??= {value: typeof v === 'function' ? v() : v}
      return [
        slots[i].value,
        next => {
          slots[i].value = typeof next === 'function' ? next(slots[i].value) : next
        }
      ]
    },
    useCallback(fn) {
      const i = cursor++
      slots[i] ??= fn
      return slots[i]
    },
    useEffect(fn, deps) {
      const i = cursor++
      const previous = slots[i]
      if (!previous || !deps || deps.some((d, j) => d !== previous.deps[j])) {
        effects.push(() => {
          previous?.cleanup?.()
          slots[i] = {deps, cleanup: fn()}
        })
      }
    }
  }
  f.options = {
    track: f.playback,
    snapshot: {session: 's1', revision: 'r1', chapterRevision: 'c1', songs: [song]},
    items,
    activeIndex: 0,
    official: true,
    duration: 1800,
    enabled: true,
    manualEnabled: true,
    biasOpen: false,
    isCurrent: () => true,
    save: async (base, songs) => {
      f.writes.push({base, songs})
      const next = {...base, revision: `r${f.writes.length + 1}`, songs}
      f.options.snapshot = next
      return next
    },
    onAligned: biasMs => f.aligned.push(biasMs),
    ...overrides
  }
  f.render = () => {
    cursor = 0
    const hook = mod.exports.useChapterAutoAlignment(f.options)
    while (effects.length) effects.shift()()
    return hook
  }
  return f
}

test('silent chapter alignment runs once for unadjusted timed chapters and passes chapter window bounds', async () => {
  const f = setup()
  f.render()
  await turn()
  await turn()
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0][4], {startMs: 120_000, endMs: 320_000})
  assert.equal(f.writes.length, 1)
  assert.equal(f.writes[0].songs[0].biasMs, 3400)
  assert.deepEqual(f.aligned, [3400])

  // Re-rendering the same chapter does not re-run silent alignment.
  f.render()
  await turn()
  assert.equal(f.calls.length, 1)
})

test('silent chapter alignment skips chapters with existing bias or manually marked attempts, while manual run still works', async () => {
  const alreadyBiased = setup({song: makeSong({biasMs: -1500})})
  const hook = alreadyBiased.render()
  await turn()
  assert.equal(alreadyBiased.calls.length, 0)

  // Manual run still executes even when biasMs !== 0 and updates the saved bias.
  await hook.run()
  assert.equal(alreadyBiased.calls.length, 1)
  assert.equal(alreadyBiased.writes[0].songs[0].biasMs, 3400)

  // Manually marked zero-bias chapter is skipped by silent alignment.
  const song = makeSong({biasMs: 0})
  mod.exports.markChapterAlignmentAttempted(mod.exports.chapterAlignmentKey(0, 'BV1chapter', 42, true, song))
  const manualZero = setup({song})
  manualZero.render()
  await turn()
  assert.equal(manualZero.calls.length, 0)
})

test('switching chapters mid-flight discards stale alignment results and never saves to the wrong chapter', async () => {
  const pending = deferred()
  const f = setup({
    enabled: false,
    manualEnabled: true
  })
  f.calculate = () => pending.promise
  const hook = f.render()
  const runPromise = hook.run()
  await turn()
  // User seeks into the next chapter before subtitles resolve.
  f.options.activeIndex = 1
  f.render()
  pending.resolve({ok: true, biasMs: 5000})
  await runPromise
  assert.equal(f.writes.length, 0)
})
