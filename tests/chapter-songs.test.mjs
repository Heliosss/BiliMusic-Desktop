import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const {outputFiles} = await build({entryPoints: ['src/domain/chapterSongs.ts'], bundle: true, format: 'esm', write: false})
const {chapterLength, boundSong, songDraft, applyChapterLyrics, replaceChapterSong} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const list = [
  {startMs: 30000, title: '遇见 - 孙燕姿'},
  {startMs: 260000, title: '开场', endMs: 275000}
]
test('match queries use the chapter title and segment duration, not the compilation', () => {
  const draft = songDraft(list[0], true)
  assert.deepEqual([draft.title, draft.artist], ['遇见', '孙燕姿'])
  assert.equal(chapterLength(list, 0, 500), 230)
  assert.equal(chapterLength(list, 1, 500), 15)
  assert.equal(chapterLength(list, 1, 270), 10)
})
test('edits isolate original and custom sources; ambiguous moves do not inherit lyrics', () => {
  const custom = songDraft(list[0], false)
  const official = songDraft(list[0], true)
  const moved = [{...list[0], startMs: 31000}]
  assert.equal(boundSong([custom, official], moved, 0, true), official)
  assert.equal(boundSong([custom], moved, 0, true), undefined)
  assert.equal(boundSong([custom], [...moved, list[0]], 0, false), undefined)
  assert.equal(boundSong([custom], [{...list[0], title: '其他歌曲'}], 0, false), undefined)
  const replacement = songDraft(moved[0], false, custom)
  assert.deepEqual(replaceChapterSong([custom, official], custom, replacement, false), [official, replacement])
  assert.deepEqual(replaceChapterSong([custom, official], custom, custom, true), [official])
})
test('pasting a lyric leaves metadata untouched, matching can adopt a candidate', () => {
  const draft = songDraft(list[1], false)
  const candidate = {syncedLyrics: '[00:01.00]第一句', translatedLyrics: '[00:01.00]one', trackName: '序曲', artistName: '歌手'}
  assert.equal(applyChapterLyrics(draft, candidate, false).title, '开场')
  const applied = applyChapterLyrics(draft, candidate, true)
  assert.equal(applied.title, '序曲')
  assert.equal(applied.translation, candidate.translatedLyrics)
  assert.throws(() => applyChapterLyrics(draft, {}, true))
  assert.equal(draft.lyrics, '')
})
